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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readLegacyEntities } from './automergeMigrate.js'

// What the legacy `entities` table becomes, field by field. Writing it into
// documents is `createWorkspaceDocuments`' job (`workspaceDocuments.test.ts`).

const { rows } = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; type: string; data: Record<string, unknown> }>,
}))
vi.mock('./db.js', () => ({
  pool: { query: vi.fn(async () => ({ rows })) },
}))

afterEach(() => { rows.length = 0 })

describe('readLegacyEntities', () => {
  it('returns null when the legacy table is empty', async () => {
    await expect(readLegacyEntities()).resolves.toBeNull()
  })

  it('returns every legacy family, one DiagramDoc per diagram, and a registry entry each', async () => {
    rows.push(
      { id: 'o1', type: 'object', data: { name: 'API' } },
      { id: 'c1', type: 'connection', data: { fromId: 'o1', toId: 'o1' } },
      { id: 'g1', type: 'group', data: { name: 'Group' } },
      { id: 'd1', type: 'domain', data: { name: 'Domain' } },
      { id: 'adr1', type: 'decisionRecord', data: { title: 'ADR' } },
      { id: 't1', type: 'tag', data: { name: 'discarded' } },
      { id: 'dg1', type: 'diagram', data: { name: 'Context', type: 'context', objectIds: ['o1'], connectionIds: ['c1'], groupIds: ['g1'], layouts: { o1: { x: 1, y: 2 } } } },
      { id: 'dg2', type: 'diagram', data: { name: 'Containers', type: 'container', parentObjectId: 'o1', objectIds: [], connectionIds: [], groupIds: [] } },
      { id: 'cm1', type: 'comment', data: { diagramId: 'dg1', text: 'on dg1' } },
      { id: 'cm2', type: 'comment', data: { diagramId: 'dg2', text: 'on dg2' } },
      { id: 'f1', type: 'flow', data: { diagramId: 'dg2', name: 'Flow' } },
    )

    const content = await readLegacyEntities()

    expect(content?.model).toEqual({
      objects: { o1: { id: 'o1', name: 'API' } },
      connections: { c1: { id: 'c1', fromId: 'o1', toId: 'o1' } },
      groups: { g1: { id: 'g1', name: 'Group' } },
      domains: { d1: { id: 'd1', name: 'Domain' } },
      decisionRecords: { adr1: { id: 'adr1', title: 'ADR' } },
    })
    expect(content?.diagrams).toEqual([
      {
        meta: { id: 'dg1', name: 'Context', type: 'context', objectIds: ['o1'], connectionIds: ['c1'], groupIds: ['g1'] },
        doc: {
          name: 'Context', type: 'context', objectIds: ['o1'], connectionIds: ['c1'], groupIds: ['g1'],
          layouts: { o1: { x: 1, y: 2 } },
          comments: { cm1: { id: 'cm1', diagramId: 'dg1', text: 'on dg1' } },
          flows: {},
          checkpoints: [],
        },
      },
      {
        meta: { id: 'dg2', name: 'Containers', type: 'container', parentObjectId: 'o1', objectIds: [], connectionIds: [], groupIds: [] },
        doc: {
          name: 'Containers', type: 'container', parentObjectId: 'o1', objectIds: [], connectionIds: [], groupIds: [],
          layouts: {},
          comments: { cm2: { id: 'cm2', diagramId: 'dg2', text: 'on dg2' } },
          flows: { f1: { id: 'f1', diagramId: 'dg2', name: 'Flow' } },
          checkpoints: [],
        },
      },
    ])
  })

  it('odd rows: the id in the data wins, the last of two rows wins, and a composition that is no list is empty', async () => {
    rows.push(
      { id: 'row', type: 'object', data: { id: 'own', name: 'first' } },
      { id: 'own', type: 'object', data: { name: 'last' } },
      { id: 'dg', type: 'diagram', data: { name: 'D', type: 'context', objectIds: null, connectionIds: 'c1', groupIds: {}, parentObjectId: null } },
    )

    const content = await readLegacyEntities()

    expect(content?.model.objects).toEqual({ own: { id: 'own', name: 'last' } })
    expect(content?.diagrams[0].meta).toEqual({
      id: 'dg', name: 'D', type: 'context', objectIds: [], connectionIds: [], groupIds: [],
    })
  })
})
