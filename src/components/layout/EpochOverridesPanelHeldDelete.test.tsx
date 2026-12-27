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
 * Marie's object delete, held because V2 holds a
 * connection to the object she never saw (Paul's Z → X), is a row of « Edits
 * to review », checked by default. The row names the connections that lead
 * to X. Re-applied, X goes WITH every connection to it, in ONE recorded edit
 * (what the window lacks is put in it first), none left hanging; the list is
 * checked again at the click (a connection drawn since, or a list that cannot
 * be read, pulls the row instead). Discarded, X stays.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { undoHistory } from '../../lib/history/undoHistory'
import type { KvStore } from '../../lib/modelQuery/kvStore'
import { recordRepointOverrides, rowsFromFindings } from '../../lib/automerge/repointOverrides'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, o?: Record<string, unknown>) => (o?.connections !== undefined
      ? `${key}|${String(o.count)}|${String(o.object)}|${String(o.connections)}`
      : o?.value !== undefined ? `${key}:${String(o.value)}` : key),
    i18n: { language: 'en' },
  }),
}))

vi.mock('../../lib/automerge/epochOverrides', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/automerge/epochOverrides')>(),
  fetchOverrides: vi.fn(async () => []),
  resolveOverrides: vi.fn(async () => ({ reapplied: 0, dismissed: 0, reverted: 0 })),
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
const controller = await import('../../lib/automerge/epochOverridesController')

const host = { scope: () => 'test', apply: vi.fn(() => ({ applied: new Map([['k', {}]]) as never, skipped: 0 })) }
let uninstall: () => void = () => undefined

type Conn = { id: string; fromId: string; toId: string; label: string }
const PAUL: Conn = { id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }
const MINE: Conn = { id: 'yx', fromId: 'y', toId: 'x', label: '' }
const OTHER: Conn = { id: 'zy', fromId: 'z', toId: 'y', label: '' }
const obj = (id: string) => ({ id, name: id.toUpperCase(), type: 'system', description: '' })

/** What the server says touches X now (boot-from-server), and what it holds. */
let serverIncident: Conn[] | null = [PAUL, MINE]
const serverObjects = new Map<string, Record<string, unknown>>([['x', obj('x')], ['y', obj('y')], ['z', obj('z')]])
const incidentAsked: string[] = []

const basePorts = {
  serverRows: () => false,
  actorIds: () => ['aa'],
  writable: () => true,
  flushPending: () => undefined,
  flushTagged: () => ['carrier-doc'],
  whenDurable: async () => true,
  changesWithMessage: () => [],
  carriersDurable: () => true,
  carrierHeads: (ids: readonly string[]) => ids.map((documentId) => ({ documentId, heads: ['h'] })),
  serverHolds: async () => false as const,
}
/** Boot-from-server: the window lacks what the server holds; seeding puts it in. */
const bfsPorts = () => ({
  ...basePorts,
  fetchEntities: async (collection: string, ids: string[]) =>
    new Map(collection === 'objects' ? ids.filter((id) => serverObjects.has(id)).map((id) => [id, serverObjects.get(id)!]) : []),
  seedForEdit: (collection: string, entity: Record<string, unknown>) => {
    const s = useModelStore.getState()
    if (collection === 'objects' && !s.objects.some((o) => o.id === entity.id)) useModelStore.setState({ objects: [...s.objects, entity as never] })
    if (collection === 'connections' && !s.connections.some((c) => c.id === entity.id)) useModelStore.setState({ connections: [...s.connections, entity as never] })
  },
  incidentConnections: async (objectId: string) => {
    incidentAsked.push(objectId)
    return serverIncident ? serverIncident.map((c) => ({ ...c })) : null
  },
})

const held = { connections: [{ id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }, { id: 'yx', fromId: 'y', toId: 'x' }], unseen: ['paul'] }
const [row] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 5, fields: [], heldDelete: held }], 'L1/V2', new Date('2026-12-20T00:00:00Z'))

const objects = () => useModelStore.getState().objects.map((o) => o.id).sort()
const connections = () => useModelStore.getState().connections.map((c) => c.id).sort()
const offered = () => useEpochOverridesStore.getState().rows.map((r) => r.id)
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

async function open(ports: Parameters<typeof controller.installEpochOverrides>[0]) {
  uninstall = controller.installEpochOverrides(ports)
  await act(async () => { await controller.refreshOverrides({ force: true }); await settle() })
}

describe('a held object delete in « Edits to review »', () => {
  beforeEach(async () => {
    kv.clear()
    serverIncident = [PAUL, MINE]
    incidentAsked.length = 0
    host.apply.mockClear()
    undoHistory.clear()
    undoHistory.configure(host as never)
    useModelStore.setState({
      objects: ['x', 'y', 'z'].map((id) => obj(id) as never),
      connections: [{ ...PAUL } as never, { ...MINE } as never, { ...OTHER } as never],
      diagrams: [], groups: [],
    })
    useEpochOverridesStore.setState({
      rows: [], checked: new Set(), touched: new Set(), statuses: new Map(), pulled: new Set(), panelOpen: false, noticeCollapsed: false,
      highlight: false, busy: false, error: null, lastBatch: null, compact: false, refusal: null, lastDiscard: null,
    })
    useUIStore.setState({ rightSidebarOpen: true, leftSidebarOpen: true, canvasViewMode: '2d' })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    await recordRepointOverrides(store, [row!])
  })

  afterEach(() => {
    cleanup()
    uninstall()
    undoHistory.clear()
    undoHistory.configure(null)
  })

  describe('resident (the store is the whole model)', () => {
    it('is offered checked by default, and names the object and every connection that leads to it', async () => {
      await open(basePorts)
      render(<EpochOverridesPanel />)
      fireEvent.click(screen.getByTestId('epoch-overrides-review'))
      expect((screen.getByTestId(`override-check-${row!.id}`) as HTMLInputElement).checked).toBe(true)
      expect(screen.getByTestId(`override-held-${row!.id}`).textContent)
        .toBe('epochs.overrides.heldDelete.body|2|X|Z → X (calls), Y → X')
      expect(screen.queryByText('epochs.overrides.recreate.objects')).toBeNull()
    })

    it('re-applied: X goes with every connection to it, nothing else, as ONE recorded edit', async () => {
      await open(basePorts)
      const before = undoHistory.top()
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toEqual([row!.id])
      expect(useEpochOverridesStore.getState().refusal).toBeNull()
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['zy'])
      expect(undoHistory.top()).not.toBe(before)
      expect(offered()).toEqual([])
    })

    // Rule A: someone changed it since the delete, so it stayed.
    it.each([
      { kind: 'object', id: 'x', text: 'changed|2|X|Z → X (calls), Y → X', left: { objects: ['y', 'z'], connections: ['zy'] } },
      { kind: 'connection', id: 'paul', text: 'changedConnection', left: { objects: ['x', 'y', 'z'], connections: ['yx', 'zy'] } },
    ] as const)('a delete to confirm because the $kind was changed since: the row says so, and re-applied it takes that and nothing else', async ({ kind, id, text, left }) => {
      const [changed] = rowsFromFindings([{
        kind, id, revision: 7, fields: [], heldDelete: { connections: kind === 'object' ? held.connections : [], unseen: [], changed: true },
      }], 'L1/V2', new Date('2026-12-20T00:00:03Z'))
      kv.clear()
      await recordRepointOverrides(store, [changed!])
      await open(basePorts)
      render(<EpochOverridesPanel />)
      fireEvent.click(screen.getByTestId('epoch-overrides-review'))
      expect(screen.getByTestId(`override-held-${changed!.id}`).textContent).toContain(`epochs.overrides.heldDelete.${text}`)
      expect((screen.getByTestId(`override-check-${changed!.id}`) as HTMLInputElement).checked).toBe(true)
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toEqual([changed!.id])
      expect(objects()).toEqual(left.objects)
      expect(connections()).toEqual(left.connections)
      expect(offered()).toEqual([])
    })

    it('a connection drawn to X that the review never named: pulled, nothing deleted; once named, re-applied with it', async () => {
      await open(basePorts)
      // Not displayed yet: the author consented to the list as recorded.
      act(() => { useModelStore.setState({ connections: [...useModelStore.getState().connections, { id: 'late', fromId: 'w', toId: 'x', label: '' } as never] }) })
      const first = await act(async () => controller.reapplyChecked())
      expect(first?.reapplied ?? []).toEqual([])
      expect(objects()).toEqual(['x', 'y', 'z'])
      expect(connections()).toEqual(['late', 'paul', 'yx', 'zy'])
      expect(useEpochOverridesStore.getState().pulled.has(row!.id)).toBe(true)
      expect(offered()).toEqual([row!.id])
      // The review names it now; checked again, the re-apply takes it too.
      render(<EpochOverridesPanel />)
      fireEvent.click(screen.getByTestId('epoch-overrides-review'))
      expect(screen.getByTestId(`override-held-${row!.id}`).textContent).toContain('w → X')
      // Still checked: the next click re-applies it, it never discards it.
      expect(useEpochOverridesStore.getState().checked.has(row!.id)).toBe(true)
      const second = await act(async () => controller.reapplyChecked())
      expect(second?.reapplied).toEqual([row!.id])
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['zy'])
    })

    it('a derived roll-up edge to X is neither named nor a reason to pull', async () => {
      useModelStore.setState({ connections: [...useModelStore.getState().connections, { id: 'lower:q', fromId: 'q', toId: 'x', label: '', kind: 'lower' } as never] })
      await open(basePorts)
      expect(controller.heldConnectionsNow(useEpochOverridesStore.getState().rows[0]!).map((c) => c.id)).toEqual(['paul', 'yx'])
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toEqual([row!.id])
      expect(objects()).toEqual(['y', 'z'])
    })

    it('a held row that arrives while the list is read: pulled AND kept checked, never discarded by the next click', async () => {
      await open(bfsPorts())
      const [late] = rowsFromFindings([{ kind: 'object', id: 'y', revision: 6, fields: [], heldDelete: { connections: [], unseen: [] } }], 'L1/V2', new Date('2026-12-20T00:00:02Z'), 'other-tab')
      await recordRepointOverrides(store, [late!])
      const clicked = controller.reapplyChecked()
      // The row lands (checked) while the click awaits the list.
      useEpochOverridesStore.setState((st) => ({ rows: [...st.rows, late!], checked: new Set([...st.checked, late!.id]) }))
      const result = await act(async () => clicked)
      expect(result?.reapplied).toEqual([row!.id])
      expect(offered()).toEqual([late!.id])
      expect(useEpochOverridesStore.getState().checked.has(late!.id)).toBe(true)
      expect(objects()).toContain('y')
    })

    it('X deleted by someone else since: the row is pulled and unchecked like any other, not kept checked', async () => {
      await open(basePorts)
      act(() => { useModelStore.setState({ objects: useModelStore.getState().objects.filter((o) => o.id !== 'x') }) })
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied ?? []).toEqual([])
      expect(useEpochOverridesStore.getState().checked.has(row!.id)).toBe(false)
    })

    it('discarded: X and every connection stay', async () => {
      await open(basePorts)
      await act(async () => { await controller.dismissAll() })
      expect(objects()).toEqual(['x', 'y', 'z'])
      expect(connections()).toEqual(['paul', 'yx', 'zy'])
      expect(offered()).toEqual([])
    })
  })

  describe('boot-from-server (the window holds only part of the model)', () => {
    it('X and Paul\'s connection off the window: put in it, then deleted with the rest in ONE recorded edit', async () => {
      useModelStore.setState({
        objects: useModelStore.getState().objects.filter((o) => o.id !== 'x'),
        connections: useModelStore.getState().connections.filter((c) => c.id === 'zy'),
      })
      await open(bfsPorts())
      const before = undoHistory.top()
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toEqual([row!.id])
      expect(useEpochOverridesStore.getState().refusal, 'never « nothing was changed » over a written delete').toBeNull()
      expect(undoHistory.top()).not.toBe(before)
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['zy'])
      expect(offered()).toEqual([])
      expect(incidentAsked).toContain('x')
    })

    it('the list is read again at the click: a connection repointed away from X since is not deleted', async () => {
      await open(bfsPorts())
      serverIncident = [MINE]
      useModelStore.setState({ connections: useModelStore.getState().connections.map((c) => (c.id === 'paul' ? { ...c, toId: 'w' } : c)) })
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toEqual([row!.id])
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['paul', 'zy'])
    })

    it('a connection to X drawn since, off the window: pulled, nothing deleted, never an orphan', async () => {
      await open(bfsPorts())
      serverIncident = [PAUL, MINE, { id: 'late', fromId: 'w', toId: 'x', label: '' }]
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied ?? []).toEqual([])
      expect(objects()).toEqual(['x', 'y', 'z'])
      expect(connections()).toEqual(['paul', 'yx', 'zy'])
      expect(useEpochOverridesStore.getState().pulled.has(row!.id)).toBe(true)
      expect(offered()).toEqual([row!.id])
    })

    it('a boot-from-server tab without the server port never trusts its window: pulled, nothing deleted', async () => {
      const { incidentConnections: _dropped, ...withoutPort } = bfsPorts()
      void _dropped
      await open(withoutPort)
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied ?? []).toEqual([])
      expect(objects()).toEqual(['x', 'y', 'z'])
      expect(connections()).toEqual(['paul', 'yx', 'zy'])
      expect(offered()).toEqual([row!.id])
    })

    it('the connections to X cannot be told at the click: pulled, nothing deleted', async () => {
      await open(bfsPorts())
      serverIncident = null
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied ?? []).toEqual([])
      expect(objects()).toEqual(['x', 'y', 'z'])
      expect(connections()).toEqual(['paul', 'yx', 'zy'])
      expect(offered()).toEqual([row!.id])
      // Clicked again while still unknown: pulled again, never discarded.
      const again = await act(async () => controller.reapplyChecked())
      expect(again?.reapplied ?? []).toEqual([])
      expect(offered()).toEqual([row!.id])
      expect(objects()).toEqual(['x', 'y', 'z'])
      // Once known again, the same click deletes X with its connections.
      serverIncident = [PAUL, MINE]
      const known = await act(async () => controller.reapplyChecked())
      expect(known?.reapplied).toEqual([row!.id])
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['zy'])
    })

    it('the same delete held in two sessions: one check, X deleted once, both rows resolved', async () => {
      const [twin] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 5, fields: [], heldDelete: held }], 'L1/V2', new Date('2026-12-20T00:00:01Z'), 'other-tab')
      await recordRepointOverrides(store, [twin!])
      await open(bfsPorts())
      expect(offered()).toHaveLength(2)
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied).toHaveLength(2)
      expect(objects()).toEqual(['y', 'z'])
      expect(connections()).toEqual(['zy'])
    })

    it('the same delete held in two sessions, a connection drawn since: BOTH rows pulled, nothing reported re-applied', async () => {
      const [twin] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 5, fields: [], heldDelete: held }], 'L1/V2', new Date('2026-12-20T00:00:01Z'), 'other-tab')
      await recordRepointOverrides(store, [twin!])
      await open(bfsPorts())
      serverIncident = [PAUL, MINE, { id: 'late', fromId: 'w', toId: 'x', label: '' }]
      const result = await act(async () => controller.reapplyChecked())
      expect(result?.reapplied ?? []).toEqual([])
      expect(offered()).toHaveLength(2)
      expect(objects()).toEqual(['x', 'y', 'z'])
    })
  })

  it('an object kept whose diagram is gone names both, cannot be re-applied, and leaves once discarded', async () => {
    kv.clear()
    const missingDiagram = { diagramId: 'd9', diagramName: 'Payments', entityName: 'Ledger' }
    const [missing] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 6, fields: [], missingDiagram }], 'L1/V2', new Date('2026-12-22T00:00:00Z'))
    await recordRepointOverrides(store, [missing!])
    await open(basePorts)
    render(<EpochOverridesPanel />)
    fireEvent.click(screen.getByTestId('epoch-overrides-review'))
    const group = screen.getByTestId(/^override-group-/)
    expect(group.textContent).toContain('Ledger')
    expect(group.textContent).toContain('epochs.overrides.kind.objects')
    expect(screen.getByTestId(`override-missing-diagram-${missing!.id}`).textContent).toBe('epochs.overrides.missingDiagram.body')
    expect(screen.queryByTestId(`override-current-${missing!.id}`), 'no current/mine grid').toBeNull()
    expect(group.textContent, 'one text only').not.toContain('epochs.overrides.unsupported')
    const box = screen.getByTestId(`override-check-${missing!.id}`) as HTMLInputElement
    expect([box.disabled, box.checked]).toEqual([true, false])
    expect(screen.queryByTestId(/^override-show-/), 'no diagram to show it in').toBeNull()
    await act(async () => { await controller.dismissAll(); await settle() })
    expect(offered()).toEqual([])
    expect(objects(), 'the object stays').toContain('x')
  })

  it('the diagram’s name unknown: an object kept whose diagram is gone names both, cannot be re-applied, and leaves once discarded', async () => {
    kv.clear()
    const missingDiagram = { diagramId: 'd9', diagramName: '', entityName: 'Ledger' }
    const [missing] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 6, fields: [], missingDiagram }], 'L1/V2', new Date('2026-12-22T00:00:00Z'))
    await recordRepointOverrides(store, [missing!])
    await open(basePorts)
    render(<EpochOverridesPanel />)
    fireEvent.click(screen.getByTestId('epoch-overrides-review'))
    const group = screen.getByTestId(/^override-group-/)
    expect(group.textContent).toContain('Ledger')
    expect(group.textContent).toContain('epochs.overrides.kind.objects')
    expect(screen.getByTestId(`override-missing-diagram-${missing!.id}`).textContent).toBe('epochs.overrides.missingDiagram.bodyUnnamed')
    expect(screen.queryByTestId(`override-current-${missing!.id}`), 'no current/mine grid').toBeNull()
    expect(group.textContent, 'one text only').not.toContain('epochs.overrides.unsupported')
    const box = screen.getByTestId(`override-check-${missing!.id}`) as HTMLInputElement
    expect([box.disabled, box.checked]).toEqual([true, false])
    expect(screen.queryByTestId(/^override-show-/), 'no diagram to show it in').toBeNull()
    await act(async () => { await controller.dismissAll(); await settle() })
    expect(offered()).toEqual([])
    expect(objects(), 'the object stays').toContain('x')
  })
})
