// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

// @vitest-environment jsdom

/**
 * the edits a repoint kept
 * out of the new version are THIS browser's rows (`repointOverrides.ts`), not
 * the server's. They join the same review as the epoch overrides, and every
 * decision on them — re-apply, discard, undo — is taken in this browser's
 * store; the server's route is asked only for the server's own rows.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { undoHistory } from '../../lib/history/undoHistory'
import type { KvStore } from '../../lib/modelQuery/kvStore'
import type { OverrideRow } from '../../lib/automerge/epochOverrides'
import {
  REPOINT_OVERRIDES_KEY, recordRepointOverrides, rowsFromFindings, type RepointOverrideRow,
} from '../../lib/automerge/repointOverrides'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, o?: Record<string, unknown>) => (o?.value !== undefined ? `${key}:${String(o.value)}` : key),
    i18n: { language: 'en' },
  }),
}))

const resolveCalls: unknown[] = []
let serverRows: OverrideRow[] = []
let fetches = 0
vi.mock('../../lib/automerge/epochOverrides', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/automerge/epochOverrides')>(),
  fetchOverrides: vi.fn(async () => { fetches += 1; return serverRows }),
  resolveOverrides: vi.fn(async (request: { revert?: string; reapplied?: string[]; dismissed?: string[] }) => {
    resolveCalls.push(request)
    if (!request.revert) serverRows = serverRows.filter((r) => !request.reapplied?.includes(r.id) && !request.dismissed?.includes(r.id))
    return { reapplied: 0, dismissed: 0, reverted: 0 }
  }),
}))

const kv = new Map<string, unknown>()
const store = {
  get: async (key: string) => kv.get(key),
  set: async (key: string, value: unknown) => { kv.set(key, value) },
  del: async (key: string) => { kv.delete(key) },
  update: async (key: string, updater: (old: unknown) => unknown) => { kv.set(key, updater(kv.get(key))) },
} as unknown as KvStore
vi.mock('../../lib/modelQuery/kvStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/modelQuery/kvStore')>(),
  workspaceKvStore: () => store,
}))

const { EpochOverridesPanel } = await import('./EpochOverridesPanel')
const epochOverridesModule = await import('../../lib/automerge/epochOverrides')
const controller = await import('../../lib/automerge/epochOverridesController')

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
let uuidCounter = 0
let serverAsked = true
let uninstall: () => void = () => undefined
const host = { scope: () => 'test', apply: vi.fn(() => ({ applied: new Map([['k', {}]]) as never, skipped: 0 })) }

const ports = () => ({
  serverRows: () => serverAsked,
  actorIds: () => ['aa'],
  writable: () => true,
  flushPending: () => undefined,
  flushTagged: () => ['carrier-doc'],
  whenDurable: async () => true,
  changesWithMessage: () => [],
  carriersDurable: () => true,
  carrierHeads: (ids: readonly string[]) => ids.map((documentId) => ({ documentId, heads: ['h'] })),
  serverHolds: async () => false as const,
})

/** What a repoint kept out of V2: the user typed `mine`, V2 holds `theirs`. */
function kept(id: string, field: string, mine: string, theirs: string, revision = 1): RepointOverrideRow[] {
  return rowsFromFindings([{ kind: 'object', id, revision, fields: [{ field, mine, theirs }] }], 'L1/V2', new Date('2026-12-18T00:00:00Z'))
}

const serverRow = (id: string, entity: string, field: string, late: string, current: string): OverrideRow => ({
  id, entityKind: 'object', entityId: entity, path: ['objects', entity, field], reason: 'leaf', lateValue: late,
  currentValueAtForward: current, currentHeadsAtForward: ['h'], targetDoc: 'T', state: 'pending', createdAt: '2026-12-18T00:00:00Z',
})

const pendingIds = () => Object.keys(((kv.get(REPOINT_OVERRIDES_KEY) ?? { rows: {} }) as { rows: Record<string, unknown> }).rows).sort()
const decidedIds = () => Object.keys(((kv.get(REPOINT_OVERRIDES_KEY) ?? { decided: {} }) as { decided: Record<string, unknown> }).decided).sort()
const offered = () => useEpochOverridesStore.getState().rows.map((r) => r.id).sort()
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

const nameRow = kept('o1', 'name', 'Mine', 'Theirs')[0]!
const noteRow = kept('o2', 'description', 'my note', 'their note')[0]!

describe('the default-version carry work: the edits a repoint kept out, in the review', () => {
  beforeEach(async () => {
    resolveCalls.length = 0
    kv.clear()
    fetches = 0
    serverRows = []
    serverAsked = true
    uuidCounter = 0
    host.apply.mockClear()
    undoHistory.clear()
    undoHistory.configure(host as never)
    useModelStore.setState({
      objects: [
        { id: 'o1', name: 'Theirs' } as never,
        { id: 'o2', name: 'O2', description: 'their note' } as never,
        { id: 's1', name: 'Paul' } as never,
      ],
    })
    useEpochOverridesStore.setState({
      rows: [], checked: new Set(), touched: new Set(), statuses: new Map(), pulled: new Set(), panelOpen: false, noticeCollapsed: false,
      highlight: false, busy: false, error: null, lastBatch: null, compact: false, refusal: null, lastDiscard: null,
    })
    vi.stubGlobal('crypto', { ...globalThis.crypto, randomUUID: () => uuid(++uuidCounter) })
    useUIStore.setState({ rightSidebarOpen: true, leftSidebarOpen: true, canvasViewMode: '2d' })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await recordRepointOverrides(store, [nameRow, noteRow])
  })

  afterEach(() => {
    cleanup()
    uninstall()
    undoHistory.clear()
    undoHistory.configure(null)
    vi.unstubAllGlobals()
  })

  it('a workspace WITHOUT epochs never asks the server, and still offers the kept edits — all checked', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    expect(fetches).toBe(0)
    expect(offered()).toEqual([nameRow.id, noteRow.id].sort())
    render(<EpochOverridesPanel />)
    fireEvent.click(screen.getByTestId('epoch-overrides-review'))
    for (const row of [nameRow, noteRow]) expect((screen.getByTestId(`override-check-${row.id}`) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByTestId(`override-yours-${nameRow.id}`).textContent).toBe('Mine')
    expect(screen.getByTestId(`override-current-${nameRow.id}`).textContent).toBe('Theirs')
  })

  it('a row recorded while the review is open joins it at once, without a refresh', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    const later = kept('o1', 'technology', 'Go', 'Rust')[0]!
    const pending = await recordRepointOverrides(store, [later])
    act(() => controller.publishRepointRows(pending))
    expect(offered()).toEqual([nameRow.id, noteRow.id, later.id].sort())
  })

  it('RE-APPLY of server rows AND kept rows: the kept ones are decided HERE, the route resolves only the server\'s', async () => {
    serverRows = [serverRow('srv-1', 's1', 'name', 'Marie', 'Paul')]
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    expect(offered()).toEqual(['srv-1', nameRow.id, noteRow.id].sort())
    await act(async () => { await controller.reapplyChecked() })
    expect(useModelStore.getState().objects.find((o) => o.id === 'o1')?.name).toBe('Mine')
    expect(useModelStore.getState().objects.find((o) => o.id === 'o2')?.description).toBe('my note')
    expect(resolveCalls).toEqual([{ batchId: uuid(1), reapplied: ['srv-1'], dismissed: [] }])
    expect(pendingIds()).toEqual([])
    expect(decidedIds()).toEqual([nameRow.id, noteRow.id].sort())
    expect(offered()).toEqual([])
  })

  it('UNDO of a batch of kept rows only: they are offered again, and the server is not asked to revert anything', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    await act(async () => { await controller.reapplyChecked() })
    expect(offered()).toEqual([])
    await act(async () => { undoHistory.undo(); await settle() })
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    expect(resolveCalls).toEqual([])
    expect(pendingIds()).toEqual([nameRow.id, noteRow.id].sort())
    expect(offered()).toEqual([nameRow.id, noteRow.id].sort())
  })

  it('UNDO of a MIXED batch: the kept rows come back here AND the server reverts its own', async () => {
    serverRows = [serverRow('srv-1', 's1', 'name', 'Marie', 'Paul')]
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    await act(async () => { await controller.reapplyChecked() })
    resolveCalls.length = 0
    await act(async () => { undoHistory.undo(); await settle() })
    expect(resolveCalls).toEqual([{ revert: uuid(1) }])
    expect(pendingIds()).toEqual([nameRow.id, noteRow.id].sort())
  })

  it('an UNCHECKED kept row is not written: it is discarded with the batch (planReapply\'s rule), and the batch\'s undo offers it again', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    act(() => controller.setRowChecked(noteRow.id, false))
    await act(async () => { await controller.reapplyChecked() })
    expect(useModelStore.getState().objects.find((o) => o.id === 'o1')?.name).toBe('Mine')
    expect(useModelStore.getState().objects.find((o) => o.id === 'o2')?.description).toBe('their note')
    expect(decidedIds()).toEqual([nameRow.id, noteRow.id].sort())
    expect(offered()).toEqual([])
    await act(async () => { undoHistory.undo(); await settle() })
    expect(pendingIds()).toEqual([nameRow.id, noteRow.id].sort())
  })

  it('"Discard my edits" on kept rows: decided here, nothing written, nothing asked of the server; Undo offers them again', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    await act(async () => { await controller.dismissAll() })
    expect(useModelStore.getState().objects.find((o) => o.id === 'o1')?.name).toBe('Theirs')
    expect(resolveCalls).toEqual([])
    expect(decidedIds()).toEqual([nameRow.id, noteRow.id].sort())
    expect(offered()).toEqual([])
    await act(async () => { await controller.undoDiscard() })
    expect(resolveCalls).toEqual([])
    expect(offered()).toEqual([nameRow.id, noteRow.id].sort())
  })

  it('a kept row whose field moved again since is pulled out at the click, never written over the newer value', async () => {
    serverAsked = false
    uninstall = controller.installEpochOverrides(ports())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    useModelStore.setState({ objects: useModelStore.getState().objects.map((o) => (o.id === 'o1' ? { ...o, name: 'Third' } : o)) })
    await act(async () => { await controller.reapplyChecked() })
    expect(useModelStore.getState().objects.find((o) => o.id === 'o1')?.name).toBe('Third')
    expect(pendingIds()).toEqual([nameRow.id])
  })

  describe('the default-version carry rule: comments, flows, a diagram\'s own fields, domains and ADRs are re-applied too; tags are shown only', () => {
    const one = (kind: 'comment' | 'flow' | 'diagram' | 'domain' | 'decisionRecord', id: string, field: string, mine: string, theirs: string) =>
      rowsFromFindings([{ kind, id, revision: 1, fields: [{ field, mine, theirs }] }], 'L1/V2', new Date('2026-12-18T00:00:00Z'))[0]!

    beforeEach(async () => {
      useModelStore.setState({
        comments: [{ id: 'c1', diagramId: 'd1', text: 'their text', x: 0, y: 0, replies: [], resolved: false } as never],
        flows: [{ id: 'f1', diagramId: 'd1', name: 'their flow', steps: [] } as never],
        diagrams: [{ id: 'd1', name: 'their diagram', type: 'context', objectIds: [], connectionIds: [], groupIds: [] } as never],
        domains: [{ id: 'dom1', name: 'their domain' } as never],
        decisionRecords: [{ id: 'adr1', number: 1, title: 'their title', summary: '', status: 'proposed', content: '', related: [] } as never],
      })
    })

    it('each kind is offered, checked by default, and written by its own store updater', async () => {
      kv.clear() // these rows alone
      const rows = [
        one('comment', 'c1', 'text', 'my text', 'their text'),
        one('flow', 'f1', 'name', 'my flow', 'their flow'),
        one('diagram', 'd1', 'name', 'my diagram', 'their diagram'),
        one('domain', 'dom1', 'name', 'my domain', 'their domain'),
        one('decisionRecord', 'adr1', 'title', 'my title', 'their title'),
      ]
      await recordRepointOverrides(store, rows)
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      expect([...useEpochOverridesStore.getState().checked].sort()).toEqual(rows.map((r) => r.id).sort())
      await act(async () => { await controller.reapplyChecked() })
      const s = useModelStore.getState()
      expect(s.comments.find((c) => c.id === 'c1')?.text).toBe('my text')
      expect(s.flows.find((f) => f.id === 'f1')?.name).toBe('my flow')
      expect(s.diagrams.find((d) => d.id === 'd1')?.name).toBe('my diagram')
      expect(s.domains.find((d) => d.id === 'dom1')?.name).toBe('my domain')
      expect(s.decisionRecords.find((d) => d.id === 'adr1')?.title).toBe('my title')
      expect(pendingIds()).toEqual([])
      expect(useEpochOverridesStore.getState().refusal).toBeNull()
    })

    it('OUTSIDE the canvas (no undo scope): a batch of comments alone is re-applied, never refused as "needs the diagram"', async () => {
      kv.clear() // these rows alone
      undoHistory.configure({ ...host, scope: () => null } as never)
      const row = one('comment', 'c1', 'text', 'my text', 'their text')
      await recordRepointOverrides(store, [row])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      await act(async () => { await controller.reapplyChecked() })
      expect(useEpochOverridesStore.getState().refusal).toBeNull()
      expect(useModelStore.getState().comments.find((c) => c.id === 'c1')?.text).toBe('my text')
      expect(decidedIds()).toEqual([row.id])
    })

    it('OUTSIDE the canvas, a batch that also writes an object is refused as a whole: nothing written', async () => {
      undoHistory.configure({ ...host, scope: () => null } as never)
      const row = one('comment', 'c1', 'text', 'my text', 'their text')
      await recordRepointOverrides(store, [row])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      await act(async () => { await controller.reapplyChecked() })
      expect(useEpochOverridesStore.getState().refusal).toBe('needsDiagram')
      expect(useModelStore.getState().comments.find((c) => c.id === 'c1')?.text).toBe('their text')
      expect(useModelStore.getState().objects.find((o) => o.id === 'o1')?.name).toBe('Theirs')
    })

    it('QA M20: OUTSIDE the canvas, a batch that only RE-CREATES a deleted object is refused: it could not be undone', async () => {
      kv.clear() // this row alone
      const gone = rowsFromFindings([{ kind: 'object', id: 'gone', revision: 1, fields: [], deleted: { id: 'gone', type: 'system', name: 'typed in it' } }], 'L1/V2')[0]!
      await recordRepointOverrides(store, [gone])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      controller.setRowChecked(gone.id, true)
      undoHistory.configure({ ...host, scope: () => null } as never)
      await act(async () => { await controller.reapplyChecked() })
      expect(useEpochOverridesStore.getState().refusal).toBe('needsDiagram')
      expect(useModelStore.getState().objects.some((o) => o.id === 'gone')).toBe(false)
      expect(pendingIds()).toEqual([gone.id])
    })

    it('UNDO of a mixed batch: the object\'s rows come back; the comment, which the canvas undo does not take back, stays written and decided', async () => {
      const row = one('comment', 'c1', 'text', 'my text', 'their text')
      await recordRepointOverrides(store, [row])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      await act(async () => { await controller.reapplyChecked() })
      await act(async () => { undoHistory.undo(); await settle() })
      expect(pendingIds()).toEqual([nameRow.id, noteRow.id].sort())
      expect(useModelStore.getState().comments.find((c) => c.id === 'c1')?.text).toBe('my text')
    })

    it('a comment the new version DELETED is shown with what was typed in it, unchecked, never re-created', async () => {
      kv.clear() // these rows alone
      const deleted = rowsFromFindings([{ kind: 'comment', id: 'gone', revision: 1, fields: [], deleted: { id: 'gone', text: 'typed in it' } }], 'L1/V2')[0]!
      await recordRepointOverrides(store, [deleted])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      expect(useEpochOverridesStore.getState().statuses.get(deleted.id)?.kind).toBe('unsupported')
      expect(useEpochOverridesStore.getState().checked.has(deleted.id)).toBe(false)
      await act(async () => { await controller.reapplyChecked() })
      expect(useModelStore.getState().comments.some((c) => c.id === 'gone')).toBe(false)
      expect(pendingIds()).toContain(deleted.id)
    })

    it('a tag edit is shown, never re-applied (Q1-A)', async () => {
      kv.clear() // these rows alone
      const tag = rowsFromFindings([{ kind: 'tagSnapshot', id: 't1', revision: 1, fields: [{ field: 'name', mine: 'mine', theirs: 'theirs' }] }], 'L1/V2')[0]!
      await recordRepointOverrides(store, [tag])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      expect(offered()).toContain(tag.id)
      expect(useEpochOverridesStore.getState().statuses.get(tag.id)?.kind).toBe('unsupported')
      expect(useEpochOverridesStore.getState().checked.has(tag.id)).toBe(false)
    })
  })
  describe('review findings: rows the window cannot judge, a refresh racing a record, the server down', () => {
    it('an object OUTSIDE the window, published by a record, is read and then checked (browser, the default-version carry work: « Re-apply 0 edits »)', async () => {
      kv.clear()
      useModelStore.setState({ objects: [] })
      const fetched: string[][] = []
      serverAsked = false
      uninstall = controller.installEpochOverrides({
        ...ports(),
        fetchEntities: async (_collection: string, ids: string[]) => {
          fetched.push(ids)
          return new Map(ids.map((id) => [id, { id, name: 'Theirs' }]))
        },
      } as never)
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      const pending = await recordRepointOverrides(store, [nameRow])
      act(() => controller.publishRepointRows(pending))
      await act(async () => { await settle() })
      expect(fetched).toContainEqual(['o1'])
      expect(useEpochOverridesStore.getState().statuses.get(nameRow.id)?.kind).toBe('ready')
      expect(useEpochOverridesStore.getState().checked.has(nameRow.id)).toBe(true)
    })

    // `getModelQuery().connection` now reads the server for a connection
    // the window lacks, so the bridge's `fetchEntities('connections', …)` answers
    // where it used to answer nothing. The two arms pin both sides: read → the
    // row is judged like an object's (checked when unchanged since), not
    // read → « changed since », unchecked, as when nothing was read.
    it('a CONNECTION outside the window is judged once read, like an object', async () => {
      kv.clear()
      useModelStore.setState({ objects: [], connections: [] })
      const [labelRow] = rowsFromFindings([{ kind: 'connection', id: 'k1', revision: 1, fields: [{ field: 'label', mine: 'my label', theirs: 'their label' }] }], 'L1/V2')
      const asked: Array<[string, string[]]> = []
      let answer = true
      serverAsked = false
      uninstall = controller.installEpochOverrides({
        ...ports(),
        fetchEntities: async (collection: string, ids: string[]) => {
          asked.push([collection, ids])
          return new Map(answer ? ids.map((id) => [id, { id, fromId: 'a', toId: 'b', label: 'their label' }]) : [])
        },
      } as never)
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      const pending = await recordRepointOverrides(store, [labelRow!])
      act(() => controller.publishRepointRows(pending))
      await act(async () => { await settle() })
      expect(asked).toContainEqual(['connections', ['k1']])
      expect(useEpochOverridesStore.getState().statuses.get(labelRow!.id)?.kind).toBe('ready')
      expect(useEpochOverridesStore.getState().checked.has(labelRow!.id)).toBe(true)

      // The former answer (nothing read): unchanged behaviour.
      uninstall()
      kv.clear()
      useEpochOverridesStore.setState({ rows: [], statuses: new Map(), checked: new Set(), touched: new Set() })
      answer = false
      uninstall = controller.installEpochOverrides({
        ...ports(),
        fetchEntities: async (collection: string, ids: string[]) => {
          asked.push([collection, ids])
          return new Map(answer ? ids.map((id) => [id, { id }]) : [])
        },
      } as never)
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      const again = await recordRepointOverrides(store, [labelRow!])
      act(() => controller.publishRepointRows(again))
      await act(async () => { await settle() })
      expect(useEpochOverridesStore.getState().statuses.get(labelRow!.id)).toEqual({ kind: 'changed-since', now: null })
      expect(useEpochOverridesStore.getState().checked.has(labelRow!.id)).toBe(false)
    })

    // The inverse (19/12/2026): read from the server, a connection
    // a colleague CHANGED in the new version after the copy is still offered to
    // its author and left unchecked — the colleague's value is kept.
    it('a CONNECTION outside the window that changed in the new version after the copy stays offered, unchecked', async () => {
      kv.clear()
      useModelStore.setState({ objects: [], connections: [] })
      const [labelRow] = rowsFromFindings([{ kind: 'connection', id: 'k2', revision: 1, fields: [{ field: 'label', mine: 'my label', theirs: 'their label' }] }], 'L1/V2')
      const asked: Array<[string, string[]]> = []
      serverAsked = false
      uninstall = controller.installEpochOverrides({
        ...ports(),
        fetchEntities: async (collection: string, ids: string[]) => {
          asked.push([collection, ids])
          return new Map(ids.map((id) => [id, { id, fromId: 'a', toId: 'b', label: 'a colleague changed it since' }]))
        },
      } as never)
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      const pending = await recordRepointOverrides(store, [labelRow!])
      act(() => controller.publishRepointRows(pending))
      await act(async () => { await settle() })
      expect(asked, 'void-run guard: the connection WAS read').toContainEqual(['connections', ['k2']])
      expect(offered()).toContain(labelRow!.id)
      expect(useEpochOverridesStore.getState().statuses.get(labelRow!.id)).toEqual({ kind: 'changed-since', now: 'a colleague changed it since' })
      expect(useEpochOverridesStore.getState().checked.has(labelRow!.id)).toBe(false)
    })

    it('a row that becomes applicable under the open panel is checked — unless the user unchecked it', async () => {
      kv.clear()
      useModelStore.setState({ objects: [] })
      await recordRepointOverrides(store, [nameRow, noteRow])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      expect(useEpochOverridesStore.getState().checked.size).toBe(0)
      act(() => controller.setRowChecked(noteRow.id, false))
      act(() => useModelStore.setState({ objects: [{ id: 'o1', name: 'Theirs' } as never, { id: 'o2', name: 'O2', description: 'their note' } as never] }))
      act(() => controller.recomputeStatuses())
      expect(useEpochOverridesStore.getState().checked.has(nameRow.id)).toBe(true)
      expect(useEpochOverridesStore.getState().checked.has(noteRow.id), 'a choice the user made stays').toBe(false)
    })
    it('a comment of ANOTHER diagram is kept checked and pending by a re-apply, shown with its diagram, and re-applied there (architect)', async () => {
      kv.clear()
      const setCurrentDiagram = vi.fn()
      useModelStore.setState({
        comments: [], flows: [], currentDiagramId: 'd1', setCurrentDiagram,
        diagrams: ['d1', 'd2'].map((id) => ({ id, name: id === 'd2' ? 'Billing' : 'open one', type: 'context', objectIds: [], connectionIds: [], groupIds: [] }) as never),
      } as never)
      const [row] = rowsFromFindings([{ kind: 'comment', id: 'c2', revision: 1, diagramId: 'd2', fields: [{ field: 'text', mine: 'my text', theirs: 'their text' }] }], 'L1/V2')
      await recordRepointOverrides(store, [row!])
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      expect(useEpochOverridesStore.getState().statuses.get(row!.id)).toEqual({ kind: 'elsewhere', diagramId: 'd2' })
      expect(useEpochOverridesStore.getState().checked.has(row!.id)).toBe(true)
      await act(async () => { await controller.reapplyChecked() })
      expect(pendingIds(), 'never discarded with the batch').toEqual([row!.id])
      expect(useEpochOverridesStore.getState().checked.has(row!.id), 'still checked for its own diagram').toBe(true)
      expect(useEpochOverridesStore.getState().pulled.has(row!.id)).toBe(false)
      // « None » then « All »: it is selectable like a ready row.
      act(() => controller.setAllChecked(false))
      act(() => controller.setAllChecked(true))
      expect(useEpochOverridesStore.getState().checked.has(row!.id)).toBe(true)
      render(<EpochOverridesPanel />)
      fireEvent.click(screen.getByTestId('epoch-overrides-review'))
      expect(screen.getByTestId(`override-elsewhere-${row!.id}`).textContent).toBe('epochs.overrides.elsewhere')
      expect(controller.showInDiagram({ key: 'comments:c2', collection: 'comments', entityId: 'c2', rows: [row!] })).toBe(true)
      expect(setCurrentDiagram).toHaveBeenCalledWith('d2')
      // Its diagram is open: the comment is in the window, the row is ready and applied.
      act(() => useModelStore.setState({ currentDiagramId: 'd2', comments: [{ id: 'c2', diagramId: 'd2', text: 'their text', x: 0, y: 0, replies: [], resolved: false } as never] }))
      await act(async () => { await controller.reapplyChecked() })
      expect(useModelStore.getState().comments.find((c) => c.id === 'c2')?.text).toBe('my text')
      expect(pendingIds()).toEqual([])
    })

    it('a refresh that read the store BEFORE a record does not put its older list back (correctness B4)', async () => {
      serverAsked = false
      uninstall = controller.installEpochOverrides(ports())
      await act(async () => { await controller.refreshOverrides({ force: true }) })
      const realGet = store.get.bind(store)
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      ;(store as { get: unknown }).get = async (key: string) => {
        const stale = await realGet(key)
        if (key === REPOINT_OVERRIDES_KEY) await gate
        return stale
      }
      try {
        const refreshing = controller.refreshOverrides({ force: true })
        await settle()
        const later = kept('o1', 'technology', 'Go', 'Rust')[0]!
        const pending = await recordRepointOverrides(store, [later])
        act(() => controller.publishRepointRows(pending))
        release()
        await act(async () => { await refreshing })
        expect(offered()).toEqual([nameRow.id, noteRow.id, later.id].sort())
      } finally {
        ;(store as { get: unknown }).get = realGet
      }
    })

    it('the server rows failing (offline) does not keep the rows of this browser out of the review', async () => {
      const fetchMock = vi.mocked(epochOverridesModule.fetchOverrides)
      fetchMock.mockImplementation(async () => { throw new Error('offline') })
      try {
        uninstall = controller.installEpochOverrides(ports())
        await act(async () => { await controller.refreshOverrides({ force: true }) })
        expect(offered()).toEqual([nameRow.id, noteRow.id].sort())
        expect(useEpochOverridesStore.getState().error).toBe('offline')
      } finally {
        fetchMock.mockImplementation(async () => { fetches += 1; return serverRows })
      }
    })
  })
})
