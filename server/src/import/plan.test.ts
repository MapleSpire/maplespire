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

import { describe, expect, it } from 'vitest'
import { withoutDeleted, type ImportPlan } from './plan.js'

const plan = {
  objects: [{ id: 'ledger', parentId: 'bank' }, { id: 'table', parentId: 'ledger' }, { id: 'mail' }],
  connections: [{ id: 'orders', fromId: 'shop', toId: 'ledger' }, { id: 'sends', fromId: 'shop', toId: 'mail' }, { id: 'pays', fromId: 'mail', toId: 'bank' }],
  groups: [{ id: 'g', objectIds: ['ledger', 'mail'] }], tags: [], flows: [], entryDiagramId: 'd', warnings: [], stats: {}, layoutChosen: {},
  diagrams: [{ id: 'd', name: 'Bank', type: 'container', parentObjectId: 'bank', objectIds: ['bank', 'ledger', 'shop'], connectionIds: ['orders', 'sends'], groupIds: ['g'] }],
  diagramDocs: { d: { name: 'Bank', parentObjectId: 'bank', objectIds: ['bank', 'ledger', 'shop'], connectionIds: ['orders', 'sends'] } },
} as unknown as ImportPlan
const known = { 1: 'bank', 2: 'shop', 3: 'uses' }

describe('withoutDeleted', () => {
  it('leaves out what was to go in, or to, what someone deleted since', () => {
    const left = withoutDeleted(plan, known, { objects: { shop: {} }, connections: { uses: {} } })
    expect([left.objects, left.connections].map((entities) => entities.map(({ id }) => id))).toEqual([['mail'], ['sends']])
    expect(left.groups).toEqual([{ id: 'g', objectIds: ['mail'] }])
    expect(left.diagrams).toEqual([{ id: 'd', name: 'Bank', type: 'container', objectIds: ['shop'], connectionIds: ['sends'], groupIds: ['g'] }])
    expect(left.diagramDocs).toEqual({ d: { name: 'Bank', objectIds: ['shop'], connectionIds: ['sends'] } })
  })

  it('changes nothing while all is there', () => {
    expect(withoutDeleted(plan, known, { objects: { shop: {}, bank: {} }, connections: { uses: {} } })).toBe(plan)
  })
})
