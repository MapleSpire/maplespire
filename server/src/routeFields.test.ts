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
import { mergeDiagramDocOverRow } from './readModel/staticDeltaProjector.js'
import { diagramDocFromRow } from './readModel/versionCopyFork.js'

/** The functions themselves: `src/lib/automerge/routeFields.test.ts`, with the browser's. */
describe('the routes of a DiagramDoc, on the server', () => {
  const routes = { 'a→b': { fromAnchor: 1 }, c1: { fromAnchor: 2, fromAnchor3d: 3 } }
  const doc = { id: 'd', name: 'D', lowerRouting: { 'a→b': { fromAnchor: 1 } }, 'route:c1': { fromAnchor: 2 }, 'route3d:c1': { fromAnchor3d: 3 } }

  it('a row holds them in one map, whatever the document had', () => {
    const row = mergeDiagramDocOverRow({ id: 'd', docUrl: 'automerge:x' }, doc, 'd')
    expect(row).toEqual({ id: 'd', name: 'D', docUrl: 'automerge:x', lowerRouting: routes })
  })

  it('one removed from the document leaves the row, the last one included', () => {
    const row = mergeDiagramDocOverRow(undefined, doc, 'd') as unknown as Record<string, unknown>
    expect(mergeDiagramDocOverRow(row, { id: 'd', name: 'D', lowerRouting: { 'a→b': { fromAnchor: 1 } } } as never, 'd'))
      .toEqual({ id: 'd', name: 'D', lowerRouting: { 'a→b': { fromAnchor: 1 } } })
    expect(mergeDiagramDocOverRow(row, { id: 'd', name: 'D' }, 'd')).toEqual({ id: 'd', name: 'D' })
    // A row written by a server from before this one, which copied the fields.
    expect(mergeDiagramDocOverRow({ id: 'd', 'route:gone': {}, 'route3d:gone': {} }, { id: 'd', name: 'D' }, 'd')).toEqual({ id: 'd', name: 'D' })
  })

  it('a document made from a row has them back at their places', () => {
    const row = mergeDiagramDocOverRow({ docUrl: 'automerge:x' }, doc, 'd') as unknown as Record<string, unknown>
    expect(diagramDocFromRow(row)).toMatchObject({ lowerRouting: { 'a→b': { fromAnchor: 1 } }, 'route:c1': { fromAnchor: 2 }, 'route3d:c1': { fromAnchor3d: 3 } })
    expect(diagramDocFromRow(row).lowerRouting).not.toHaveProperty('c1')
    expect(diagramDocFromRow({ id: 'd', name: 'D' })).not.toHaveProperty('lowerRouting')
    // Left by a server from before this one: an old gathered route, the document's fields over it.
    const mixed = diagramDocFromRow({ id: 'd', lowerRouting: { c1: { fromAnchor: 1 } }, 'route:c1': { fromAnchor: 9 }, 'route3d:c2': { fromAnchor3d: 8 } })
    expect(mixed).toMatchObject({ 'route:c1': { fromAnchor: 9 }, 'route3d:c2': { fromAnchor3d: 8 }, lowerRouting: {} })
  })
})
