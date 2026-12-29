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

/** the places a colleague's later move won over, offered back. */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../lib/i18n'
import i18n from 'i18next'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { useModelStore } from '../../stores/modelStore'
import { undoHistory } from '../../lib/history/undoHistory'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../../lib/modelQuery/kvStore'
import { loadRepointOverrides, recordRepointOverrides, rowsFromFindings } from '../../lib/automerge/repointOverrides'
import * as controller from '../../lib/automerge/epochOverridesController'
import { EpochOverridesPanel } from './EpochOverridesPanel'

type Ports = controller.EpochOverridePorts
const at = (id: string, x: number) => ({ kind: 'object' as const, at: 1, id, space: '2d' as const, position: { x, y: 0 }, size: { width: 10, height: 10 } })
const layout = (x: number) => ({ position: { x, y: 0 }, size: { width: 10, height: 10 } })
let uninstall = () => {}
let now: Awaited<ReturnType<NonNullable<Ports['diagramPlaces']>>>
const all: NonNullable<Ports['applyPlaces']> = async (rows) => rows.map(({ rowId }) => rowId)
const applyPlaces = vi.fn(all)
const flushTagged = vi.fn(() => ['carrier'])
const flushPending = vi.fn()
const whenDurable = vi.fn<Ports['whenDurable']>(async () => true)

async function show(places: ReturnType<typeof at>[]): Promise<string> {
  const rows = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(
    [{ kind: 'diagram', id: 'd1', revision: 1, fields: [], places: { diagramId: 'd1', diagramName: 'Payments', places } }], 'L1/V2'))
  uninstall = controller.installEpochOverrides({
    serverRows: () => false, actorIds: () => ['a'], writable: () => true, flushPending, flushTagged,
    whenDurable, changesWithMessage: () => [], carriersDurable: () => true, carrierHeads: (ids) => ids.map((documentId) => ({ documentId, heads: ['h'] })),
    serverHolds: async () => false, diagramPlaces: async () => now, applyPlaces,
  })
  await act(async () => { await controller.refreshOverrides({ force: true }) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  render(<EpochOverridesPanel />)
  fireEvent.click(screen.getByTestId('epoch-overrides-review'))
  return rows.find((row) => row.id.includes('|diagram:d1|'))!.id
}

describe('the places of a diagram in « Edits to review »', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    undoHistory.configure(null)
    now = { objectIds: ['x', 'y'], groupIds: [], layouts: { x: layout(900), y: layout(900) } }
    applyPlaces.mockClear()
    flushTagged.mockClear()
    useModelStore.setState({ objects: [], connections: [], diagrams: [], groups: [], currentDiagramId: null })
    useEpochOverridesStore.setState({
      rows: [], checked: new Set(), touched: new Set(), statuses: new Map(), pulled: new Set(), panelOpen: false, noticeCollapsed: false,
      highlight: false, busy: false, error: null, lastBatch: null, compact: false, refusal: null, lastDiscard: null,
    })
  })
  afterEach(() => {
    cleanup()
    uninstall()
    __setWorkspaceKvBaseForTest(null)
  })

  it.each([
    ['en', 1, '1 shape placed differently'], ['en', 2, '2 shapes placed differently'],
    ['fr', 1, '1 forme placée autrement'], ['fr', 2, '2 formes placées autrement'],
  ])('%s, %i: says how many shapes and which diagram, never raw values', async (language, count, title) => {
    await i18n.changeLanguage(language)
    const id = await show([at('x', 1), at('y', 1)].slice(0, count))
    const text = screen.getByTestId(`override-places-${id}`).textContent
    expect(text).toContain('Payments')
    expect(document.body.textContent).toContain(title)
    expect(document.body.textContent).not.toMatch(/epochs\.overrides|position|shape-places/)
    expect(screen.queryByTestId(`override-current-${id}`)).toBeNull()
  })

  it('re-applies the shapes still there and still elsewhere, alone, and the row leaves', async () => {
    now!.layouts = { x: layout(1), y: layout(900) }
    const id = await show([at('x', 1), at('y', 1), at('gone', 1)])
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied).toEqual([id])
    expect(applyPlaces.mock.calls[0]![0]).toEqual([{ rowId: id, diagramId: 'd1', diagramName: 'Payments', places: [at('y', 1)] }])
    expect(flushTagged, 'nothing else was edited').not.toHaveBeenCalled()
    expect(useEpochOverridesStore.getState().rows).toEqual([])
  })

  it('moved again while the review was open: the places are read at the click', async () => {
    await show([at('x', 1), at('y', 1)])
    now = { ...now!, layouts: { x: layout(1), y: layout(900) } }
    await act(async () => controller.reapplyChecked())
    expect(applyPlaces.mock.calls[0]![0][0]!.places).toEqual([at('y', 1)])
  })

  it('could not be journaled, with an edit that was: only the edit is decided, now and at the next review', async () => {
    useModelStore.setState({ comments: [{ id: 'c1', diagramId: 'd1', text: 'their text', x: 0, y: 0, replies: [], resolved: false } as never] })
    const [field] = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(
      [{ kind: 'comment', id: 'c1', revision: 1, fields: [{ field: 'text', mine: 'my text', theirs: 'their text' }] }], 'L1/V2'))
    applyPlaces.mockResolvedValueOnce([])
    const id = await show([at('x', 1)])
    await act(async () => controller.reapplyChecked())
    await act(async () => { await controller.refreshOverrides({ force: true }) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    const left = (await loadRepointOverrides(workspaceKvStore())).map((row) => row.id)
    expect(left).toContain(id)
    expect(left, 'void-run guard: the edit was resolved').not.toContain(field!.id)
  })

  it('with an edit, the tab closed before the places are on the disk: the next session offers them again', async () => {
    useModelStore.setState({ comments: [{ id: 'c1', diagramId: 'd1', text: 'their text', x: 0, y: 0, replies: [], resolved: false } as never] })
    const [field] = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(
      [{ kind: 'comment', id: 'c1', revision: 1, fields: [{ field: 'text', mine: 'my text', theirs: 'their text' }] }], 'L1/V2'))
    let kept = (_: string[]) => {}
    applyPlaces.mockReturnValueOnce(new Promise((resolve) => { kept = resolve }))
    const id = await show([at('x', 1)])
    void controller.reapplyChecked()
    await vi.waitFor(() => expect(flushTagged, 'void-run guard: the edit is written').toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    const journal = Object.values(await workspaceKvStore().get<Record<string, { reapplied: string[] }>>('epoch-reapply-batches:v2') ?? {})
    expect(journal.map(({ reapplied }) => reapplied), 'what the next session resolves').toEqual([[field!.id]])
    kept([id])
    await vi.waitFor(async () => expect((await loadRepointOverrides(workspaceKvStore())).map((row) => row.id)).not.toContain(id))
  })

  it('the same, another tab having put back one of the edits meanwhile: only the other edit is named', async () => {
    const comment = (id: string, text: string) => ({ id, diagramId: 'd1', text, x: 0, y: 0, replies: [], resolved: false }) as never
    useModelStore.setState({ comments: [comment('c1', 'their text'), comment('c2', 'their text')] })
    const recorded = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(['c1', 'c2'].map((id) => (
      { kind: 'comment', id, revision: 1, fields: [{ field: 'text', mine: 'my text', theirs: 'their text' }] })), 'L1/V2'))
    let kept = (_: string[]) => {}
    applyPlaces.mockReturnValueOnce(new Promise((resolve) => { kept = resolve }))
    const id = await show([at('x', 1)])
    // After the batch is planned and journaled, before it is written.
    flushPending.mockImplementationOnce(() => useModelStore.setState({ comments: [comment('c1', 'their text'), comment('c2', 'my text')] }))
    void controller.reapplyChecked()
    await vi.waitFor(() => expect(flushTagged, 'void-run guard: the edit is written').toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    const journal = Object.values(await workspaceKvStore().get<Record<string, { reapplied: string[] }>>('epoch-reapply-batches:v2') ?? {})
    expect(journal.map(({ reapplied }) => reapplied), 'what the next session resolves').toEqual([[recorded.find((row) => row.id.includes('c1'))!.id]])
    kept([id])
    await vi.waitFor(async () => expect((await loadRepointOverrides(workspaceKvStore())).map((row) => row.id)).not.toContain(id))
  })

  it('one diagram of two cannot be read: only its row stays, and it is said', async () => {
    const [other] = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(
      [{ kind: 'diagram', id: 'd2', revision: 2, fields: [], places: { diagramId: 'd2', diagramName: 'Orders', places: [at('x', 1)] } }], 'L1/V2'))
    const id = await show([at('x', 1)])
    applyPlaces.mockImplementationOnce(async (rows) => rows.filter(({ diagramId }) => diagramId !== 'd2').map(({ rowId }) => rowId))
    await act(async () => controller.reapplyChecked())
    expect(applyPlaces.mock.calls.map(([rows]) => rows.map(({ diagramId }) => diagramId).sort()), 'void-run guard: both, together').toEqual([['d1', 'd2']])
    expect(useEpochOverridesStore.getState().error).toMatch(/could not be put back/)
    expect((await loadRepointOverrides(workspaceKvStore())).map((row) => row.id)).toEqual([other!.id])
    expect(useEpochOverridesStore.getState().rows.map((row) => row.id)).toEqual([other!.id])
    expect(id).not.toBe(other!.id)
  })

  it('not kept, with an edit that is not durable yet: both are said', async () => {
    useModelStore.setState({ comments: [{ id: 'c1', diagramId: 'd1', text: 'their text', x: 0, y: 0, replies: [], resolved: false } as never] })
    const [field] = await recordRepointOverrides(workspaceKvStore(), rowsFromFindings(
      [{ kind: 'comment', id: 'c1', revision: 1, fields: [{ field: 'text', mine: 'my text', theirs: 'their text' }] }], 'L1/V2'))
    applyPlaces.mockResolvedValueOnce([])
    whenDurable.mockResolvedValueOnce(false)
    await show([at('x', 1)])
    await act(async () => controller.reapplyChecked())
    expect(useEpochOverridesStore.getState().error).toMatch(/not durable yet.*could not be put back/)
    expect(await loadRepointOverrides(workspaceKvStore())).toHaveLength(2)
    const journal = Object.values(await workspaceKvStore().get<Record<string, { reapplied: string[] }>>('epoch-reapply-batches:v2') ?? {})
    expect(journal.map(({ reapplied }) => reapplied), 'what a later review resolves').toEqual([[field!.id]])
  })

  it('fails while it is put back: the row stays, and it is said', async () => {
    const id = await show([at('x', 1)])
    applyPlaces.mockRejectedValueOnce(new Error('the document went away'))
    await controller.reapplyChecked()
    expect(useEpochOverridesStore.getState().error).toMatch(/could not be put back/)
    expect((await loadRepointOverrides(workspaceKvStore())).map((row) => row.id)).toEqual([id])
  })

  it('could not be journaled: the row stays', async () => {
    applyPlaces.mockResolvedValueOnce([])
    const id = await show([at('x', 1)])
    await act(async () => controller.reapplyChecked())
    expect(useEpochOverridesStore.getState().rows.map((row) => row.id)).toEqual([id])
  })

  it('already in place: says so, and is not checked', async () => {
    now!.layouts = { x: layout(1) }
    const id = await show([at('x', 1)])
    expect(screen.getByTestId(`override-places-done-${id}`).textContent).toContain('Nothing left to put back')
    expect((screen.getByTestId(`override-check-${id}`) as HTMLInputElement).checked).toBe(false)
  })
})
