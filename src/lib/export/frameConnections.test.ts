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

/**
 * A connection may end on a frame. The files that can name it do; the ones
 * that cannot write it say which connections they left out.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { C4Object, Connection, Diagram, Group } from '../../types'
import type { ExportBundle } from './types'
import { buildConnectionsCsv } from './csv'
import { buildSummaryModel, sliceForSummary } from './summary'
import { buildMermaid } from './mermaid'
import { buildStructurizrDsl } from './structurizr'
import { performExport } from './index'
import i18n from '../i18n'

vi.mock('./download', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./download')>()),
  downloadBlob: vi.fn(),
  downloadText: vi.fn(),
}))

const object = (id: string, name: string): C4Object => ({
  id, type: 'system', name, position: { x: 0, y: 0 }, size: { width: 180, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
})
const frame = (id: string, name: string, over: Partial<Group> = {}): Group =>
  ({ id, name, color: '#888888', objectIds: [], tagAssignments: {}, tagOrder: [], ...over })
const line = (id: string, fromId: string, toId: string, over: Partial<Connection> = {}): Connection =>
  ({ id, fromId, toId, type: 'solid', ...over })
const diagram = (over: Partial<Diagram>): Diagram =>
  ({ id: 'd1', name: 'Deployment', type: 'context', objectIds: [], connectionIds: [], groupIds: [], ...over })

const bundle: ExportBundle = {
  landscapeName: 'Bank', generatedAt: '2026-12-24T00:00:00.000Z', activeDiagramId: 'd1', flowsByDiagram: {},
  objects: [object('web', 'Web'), object('mail', 'Mail')],
  groups: [frame('primary', 'Primary DB', { domainId: 'data' }), frame('standby', 'Standby DB')],
  connections: [
    line('plain', 'web', 'mail', { label: 'sends' }),
    line('replicates', 'primary', 'standby', { label: 'replicates to' }),
    line('derived', 'web', 'standby', { kind: 'lower' }),
  ],
  diagrams: [
    diagram({ connectionIds: ['replicates'], groupIds: ['primary', 'standby'] }),
    diagram({ id: 'd2', objectIds: ['web', 'mail'], connectionIds: ['plain'] }),
  ],
  domains: [{ id: 'data', name: 'Data' }], tags: [], decisionRecords: [],
}

const NAMED = 'Primary DB → Standby DB (replicates to)'

describe('exports of a connection that ends on a frame', () => {
  const before = i18n.language
  beforeAll(async () => { await i18n.changeLanguage('en') })
  afterAll(async () => { await i18n.changeLanguage(before) })

  it('the CSV names both frames and their type', () => {
    const row = buildConnectionsCsv(bundle).split(/\r?\n/).find((l) => l.startsWith('replicates,'))!
    expect(row).toContain(',Primary DB,group,')
    expect(row).toContain(',Standby DB,group,')
  })

  it('the CSV gives the tags of a frame', () => {
    const tagged = {
      ...bundle, groups: [frame('primary', 'Primary DB', { tagOrder: ['t'] }), frame('standby', 'Standby DB')],
      tags: [{ tagId: 't', value: 'gold', color: '#D97A3D', groupId: 'g', groupName: 'G', catalogRevision: 1 }],
    }
    expect(buildConnectionsCsv(tagged)).toContain(',Primary DB,group,,gold,,')
  })

  it.each([['landscape', undefined], ['diagram', 'd1'], ['domain', 'data']] as const)('the %s summary lists it by name', (scope, pickId) => {
    const { connections } = buildSummaryModel(bundle, sliceForSummary(bundle, scope, pickId))
    expect(connections).toContainEqual(expect.objectContaining({ from: 'Primary DB', to: 'Standby DB' }))
  })

  it('the summary of a diagram without the frames does not list it', () => {
    const { connections } = buildSummaryModel(bundle, sliceForSummary(bundle, 'diagram', 'd2'))
    expect(connections.map((c) => c.from)).not.toContain('Primary DB')
  })

  it.each(['structurizr', 'mermaid'] as const)('the %s file leaves it out and says so', async (type) => {
    const text = type === 'mermaid' ? buildMermaid(bundle, 'landscape') : buildStructurizrDsl(bundle, {})
    expect(text).not.toContain('replicates to')
    const { warnings } = await performExport({ type, scope: 'landscape' }, bundle)
    expect(warnings).toHaveLength(1)
    // One, not two: the derived connection is not something the user drew.
    expect(warnings![0]).toContain('1 connection ends on a frame')
    expect(warnings![0]).toContain(NAMED)
  })

  it('no warning where no connection of the exported diagram ends on a frame', async () => {
    const other = { ...bundle, activeDiagramId: 'd2' }
    expect((await performExport({ type: 'mermaid', scope: 'diagram' }, other)).warnings).toBeUndefined()
    expect((await performExport({ type: 'mermaid', scope: 'diagram' }, bundle)).warnings?.[0]).toContain(NAMED)
  })

  it('a diagram that shows a derived connection to a frame names it: its original may not be there', async () => {
    const shown = { ...bundle, diagrams: [diagram({ objectIds: ['web'], connectionIds: ['derived'], groupIds: ['standby'] })] }
    expect((await performExport({ type: 'structurizr', scope: 'diagram' }, shown)).warnings?.[0]).toContain('Web → Standby DB')
  })

  it('one end is enough, and the frame need not be on the diagram', async () => {
    const connections = [line('m', 'web', 'primary', { label: 'reads' })]
    const shown = { ...bundle, connections, diagrams: [diagram({ objectIds: ['web'], connectionIds: ['m'] })] }
    for (const scope of ['landscape', 'diagram'] as const) {
      expect((await performExport({ type: 'structurizr', scope }, shown)).warnings?.[0]).toContain('Web → Primary DB (reads)')
    }
    expect((await performExport({ type: 'structurizr', scope: 'diagram' }, { ...bundle, activeDiagramId: 'd2' })).warnings).toBeUndefined()
  })

  it('a long list is cut', async () => {
    const connections = Array.from({ length: 12 }, (_, i) => line(`l${i}`, 'primary', 'standby', { label: `n${i}` }))
    const { warnings } = await performExport({ type: 'mermaid', scope: 'landscape' }, { ...bundle, connections })
    expect(warnings![0]).toMatch(/^12 connections .*\(n9\)…/)
    expect(warnings![0]).not.toContain('n10')
  })
})
