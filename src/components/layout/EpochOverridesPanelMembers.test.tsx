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
 * A place on a diagram offered back in « Edits to review ». The
 * texts are the real ones: every reason must have its own.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../lib/i18n'
import i18n from 'i18next'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { undoHistory } from '../../lib/history/undoHistory'
import type { MemberRowValue } from '../../lib/automerge/entityIntents'
import { createMemoryKvStore, workspaceKvStore, __setWorkspaceKvBaseForTest } from '../../lib/modelQuery/kvStore'
import { recordRepointOverrides, rowsFromFindings } from '../../lib/automerge/repointOverrides'
import * as controller from '../../lib/automerge/epochOverridesController'
import { EpochOverridesPanel } from './EpochOverridesPanel'

type Ports = controller.EpochOverridePorts
const link = (id: string, fromId: string, toId: string, label?: string) => ({ id, fromId, toId, ...(label ? { label } : {}) })
const base: MemberRowValue = {
  diagramId: 'd1', diagramName: 'Payments', entityName: 'Ledger', list: 'objectIds', present: false, why: 'connected',
  connections: [link('k1', 'y', 'x', 'calls')],
}
let uninstall = () => {}
let lists: { objectIds: string[]; connectionIds: string[]; groupIds: string[] } | null
let incident: ReturnType<typeof link>[] | null
const applyMembers = vi.fn<NonNullable<Ports['applyMembers']>>(async () => true)
const flushTagged = vi.fn(() => ['carrier'])

async function show(member: Partial<MemberRowValue> = {}): Promise<string> {
  const [row] = rowsFromFindings(
    [{ kind: 'object', id: 'x', revision: 1, fields: [], member: { ...base, ...member } }], 'L1/V2', new Date('2026-12-23T00:00:00Z'))
  await recordRepointOverrides(workspaceKvStore(), [row!])
  uninstall = controller.installEpochOverrides({
    serverRows: () => false, actorIds: () => ['a'], writable: () => true, flushPending: () => undefined, flushTagged,
    whenDurable: async () => true, changesWithMessage: () => [], carriersDurable: () => true, carrierHeads: () => [],
    serverHolds: async () => false, incidentConnections: async () => incident, diagramMembers: async () => lists, applyMembers,
  })
  await act(async () => { await controller.refreshOverrides({ force: true }) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  render(<EpochOverridesPanel />)
  fireEvent.click(screen.getByTestId('epoch-overrides-review'))
  return row!.id
}
const box = (id: string) => screen.getByTestId(`override-check-${id}`) as HTMLInputElement

describe('a place on a diagram in « Edits to review »', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    undoHistory.configure(null)
    lists = { objectIds: ['x', 'y'], connectionIds: ['k1'], groupIds: [] }
    incident = [link('k1', 'y', 'x', 'calls'), link('elsewhere', 'x', 'z')]
    applyMembers.mockClear()
    flushTagged.mockClear()
    useModelStore.setState({
      objects: ['x', 'y', 'z'].map((id) => ({ id, name: id.toUpperCase(), type: 'system', description: '' }) as never),
      connections: [], diagrams: [], groups: [], currentDiagramId: null,
    })
    useEpochOverridesStore.setState({
      rows: [], checked: new Set(), touched: new Set(), statuses: new Map(), pulled: new Set(), panelOpen: false, noticeCollapsed: false,
      highlight: false, busy: false, error: null, lastBatch: null, compact: false, refusal: null, lastDiscard: null,
    })
    useUIStore.setState({ rightSidebarOpen: true, leftSidebarOpen: true, canvasViewMode: '2d' })
  })
  afterEach(() => {
    cleanup()
    uninstall()
    __setWorkspaceKvBaseForTest(null)
  })

  it('names the object, the diagram and the connections drawn THERE; checked', async () => {
    const id = await show()
    expect(screen.getByTestId(`override-member-${id}`).textContent).toContain('You took X off the diagram “Payments”')
    expect(screen.getByTestId(`override-member-with-${id}`).textContent)
      .toBe('This connection leaves the diagram with it, and stays in the model: Y → X (calls).')
    expect(box(id).checked).toBe(true)
    expect(screen.queryByTestId(`override-current-${id}`)).toBeNull()
  })

  it.each([
    ['taken-off', true], ['put-back', false], ['connected', false], ['contested', false],
    ['unknown-copy', true], ['unknown-copy', false], ['end-off', true], ['entity-deleted', true],
  ])('%s (on: %s) has a text of its own, in both languages', async (why, present) => {
    lists = null
    const id = await show({ why, present })
    for (const language of ['en', 'fr']) {
      await act(async () => { await i18n.changeLanguage(language) })
      const text = screen.getByTestId(`override-member-${id}`).textContent
      expect(text).toContain('Payments')
      expect(text).not.toContain('epochs.overrides')
    }
    const saidOnly = why === 'end-off' || why === 'entity-deleted'
    expect([box(id).disabled, box(id).checked]).toEqual([saidOnly, !saidOnly])
  })

  it('members alone are re-applied off the canvas, with the connections there now, and leave the review', async () => {
    const id = await show()
    const result = await act(async () => controller.reapplyChecked())
    expect(result?.reapplied).toEqual([id])
    expect(applyMembers.mock.calls[0]![0].map((m) => [m.id, m.value.diagramId, m.value.present, m.connectionIds])).toEqual([['x', 'd1', false, ['k1']]])
    expect(flushTagged, 'nothing else was edited').not.toHaveBeenCalled()
    expect(useEpochOverridesStore.getState().rows).toEqual([])
  })

  it('could not be journaled: the row stays, and it is said', async () => {
    applyMembers.mockResolvedValueOnce(false)
    const id = await show()
    await act(async () => { await controller.reapplyChecked() })
    expect(useEpochOverridesStore.getState().rows.map((row) => row.id)).toEqual([id])
    expect(useEpochOverridesStore.getState().error).toBeTruthy()
  })

  it.each([
    ['a connection drawn since', () => { lists!.connectionIds.push('k2'); incident!.push(link('k2', 'z', 'x')) }],
    ['a diagram that cannot be read', () => { lists = null }],
    ['a server that does not answer', () => { incident = null }],
  ])('%s: nothing is done, and it stays checked', async (_title, change) => {
    const id = await show()
    change()
    await act(async () => { await controller.reapplyChecked() })
    expect(applyMembers).not.toHaveBeenCalled()
    expect(box(id).checked).toBe(true)
  })

  it('already so on the diagram: unchecked, and said', async () => {
    lists = { objectIds: ['y'], connectionIds: [], groupIds: [] }
    const id = await show()
    expect(box(id).checked).toBe(false)
    expect(screen.getByTestId(`override-member-done-${id}`)).toBeTruthy()
  })
})
