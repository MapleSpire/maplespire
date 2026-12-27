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

/** More held-delete re-apply cases. */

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
/** Called once on the next kv write, then cleared (a hook into the journal's await). */
let onNextWrite: (() => void) | null = null
const store = {
  get: async (key: string) => kv.get(key),
  set: async (key: string, value: unknown) => { kv.set(key, value) },
  del: async (key: string) => { kv.delete(key) },
  update: async (key: string, updater: (old: unknown) => unknown) => {
    kv.set(key, updater(kv.get(key)))
    const hook = onNextWrite
    onNextWrite = null
    hook?.()
  },
} as unknown as KvStore
vi.mock('../../lib/modelQuery/kvStore', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/modelQuery/kvStore')>(),
  workspaceKvStore: () => store,
}))

const { EpochOverridesPanel } = await import('./EpochOverridesPanel')
const controller = await import('../../lib/automerge/epochOverridesController')

let scope: string | null = 'test'
const host = { scope: () => scope, apply: vi.fn(() => ({ applied: new Map([['k', {}]]) as never, skipped: 0 })) }
let uninstall: () => void = () => undefined

type Conn = { id: string; fromId: string; toId: string; label: string }
const PAUL: Conn = { id: 'paul', fromId: 'z', toId: 'x', label: 'calls' }
const MINE: Conn = { id: 'yx', fromId: 'y', toId: 'x', label: '' }
const OTHER: Conn = { id: 'zy', fromId: 'z', toId: 'y', label: '' }
const LATE: Conn = { id: 'late', fromId: 'w', toId: 'x', label: '' }
const obj = (id: string) => ({ id, name: id.toUpperCase(), type: 'system', description: '' })

let serverIncident: Conn[] | null = [PAUL, MINE]
let incidentHook: (() => void) | null = null
let incidentThrows = false
const seeded: string[] = []
const serverObjects = new Map<string, Record<string, unknown>>([['x', obj('x')], ['y', obj('y')], ['z', obj('z')]])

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
const bfsPorts = () => ({
  ...basePorts,
  fetchEntities: async (collection: string, ids: string[]) =>
    new Map(collection === 'objects' ? ids.filter((id) => serverObjects.has(id)).map((id) => [id, serverObjects.get(id)!]) : []),
  seedForEdit: (collection: string, entity: Record<string, unknown>) => {
    seeded.push(`${collection}:${String(entity.id)}`)
    const s = useModelStore.getState()
    if (collection === 'objects' && !s.objects.some((o) => o.id === entity.id)) useModelStore.setState({ objects: [...s.objects, entity as never] })
    if (collection === 'connections' && !s.connections.some((c) => c.id === entity.id)) useModelStore.setState({ connections: [...s.connections, entity as never] })
  },
  incidentConnections: async () => {
    incidentHook?.()
    if (incidentThrows) throw new Error('network down')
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

describe('held delete re-apply, further cases', () => {
  beforeEach(async () => {
    kv.clear()
    onNextWrite = null
    scope = 'test'
    serverIncident = [PAUL, MINE]
    incidentHook = null
    incidentThrows = false
    seeded.length = 0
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

  it('outside the diagram view (nothing recordable) the re-apply is refused and deletes nothing', async () => {
    await open(basePorts)
    scope = null
    await act(async () => { await controller.reapplyChecked() })
    expect(useEpochOverridesStore.getState().refusal).toBe('needsDiagram')
    expect(objects()).toEqual(['x', 'y', 'z'])
    expect(connections()).toEqual(['paul', 'yx', 'zy'])
  })

  it('boot-from-server: X and Paul\'s connection off the window are PUT in it and then deleted (not merely absent)', async () => {
    useModelStore.setState({
      objects: useModelStore.getState().objects.filter((o) => o.id !== 'x'),
      connections: useModelStore.getState().connections.filter((c) => c.id === 'zy'),
    })
    await open(bfsPorts())
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied).toEqual([row!.id])
    expect(seeded).toEqual(expect.arrayContaining(['objects:x', 'connections:paul', 'connections:yx']))
    expect(objects()).toEqual(['y', 'z'])
    expect(connections()).toEqual(['zy'])
  })

  it('the review names the connections in id order whatever order the store holds them in', async () => {
    useModelStore.setState({ connections: [{ ...MINE } as never, { ...OTHER } as never, { ...PAUL } as never] })
    await open(basePorts)
    render(<EpochOverridesPanel />)
    fireEvent.click(screen.getByTestId('epoch-overrides-review'))
    expect(screen.getByTestId(`override-held-${row!.id}`).textContent).toBe('epochs.overrides.heldDelete.body|2|X|Z → X (calls), Y → X')
  })

  it('a far end off the window is fetched, so the row names it', async () => {
    useModelStore.setState({ objects: useModelStore.getState().objects.filter((o) => o.id !== 'z') })
    await open(bfsPorts())
    render(<EpochOverridesPanel />)
    fireEvent.click(screen.getByTestId('epoch-overrides-review'))
    expect(screen.getByTestId(`override-held-${row!.id}`).textContent).toBe('epochs.overrides.heldDelete.body|2|X|Z → X (calls), Y → X')
  })

  it('the connections port REJECTS at the click: the re-apply resolves, the row is pulled, nothing deleted', async () => {
    await open(bfsPorts())
    incidentThrows = true
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied ?? []).toEqual([])
    expect(objects()).toEqual(['x', 'y', 'z'])
    expect(offered()).toEqual([row!.id])
  })

  it('another re-apply became busy while the list was read: this click does nothing', async () => {
    await open(bfsPorts())
    incidentHook = () => { useEpochOverridesStore.setState({ busy: true }) }
    const result = await act(async () => controller.reapplyChecked())
    expect(result).toBeNull()
    expect(objects()).toEqual(['x', 'y', 'z'])
    expect(connections()).toEqual(['paul', 'yx', 'zy'])
  })

  it('a connection drawn to X during the journal write: pulled by the second check and KEPT checked', async () => {
    await open(basePorts)
    onNextWrite = () => { useModelStore.setState({ connections: [...useModelStore.getState().connections, { ...LATE } as never] }) }
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied ?? []).toEqual([])
    expect(objects()).toContain('x')
    expect(useEpochOverridesStore.getState().pulled.has(row!.id)).toBe(true)
    expect(useEpochOverridesStore.getState().checked.has(row!.id), 'unchecked, the next click would discard it').toBe(true)
  })

  it('two sessions hold the delete; only ONE row named the connection drawn since: both pulled, nothing deleted', async () => {
    const [twin] = rowsFromFindings([{ kind: 'object', id: 'x', revision: 5, fields: [], heldDelete: held }], 'L1/V2', new Date('2026-12-20T00:00:01Z'), 'other-tab')
    await recordRepointOverrides(store, [twin!])
    await open(bfsPorts())
    serverIncident = [PAUL, MINE, LATE]
    await act(async () => { await controller.refreshOverrides({ force: true }); await settle() })
    controller.heldConnectionsShown(row!)
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied ?? []).toEqual([])
    expect(objects()).toEqual(['x', 'y', 'z'])
  })
})
