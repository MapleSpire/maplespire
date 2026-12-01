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
 * Review probe (T-ORD-DOC-FIELDS): a map this session's STORE lacked and then
 * created (`layouts3d` at the first 3D move — `ensureFork3d`; `lowerRouting`
 * at the first lower route) is recorded as a leaf, so the write puts the
 * store's whole map over the document's — a colleague's entries in it are
 * deleted. The document already holding the map is the case that matters:
 * she created it first.
 */

import { describe, expect, it } from 'vitest'
import { applyOwed, diffDiagramDoc } from './localDocEdits'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'

const box = (x: number) => ({ position: { x, y: 0 }, size: { width: 100, height: 50 } })

describe('REVIEW localDocEdits: a map created in a stale store', () => {
  it('keeps the colleague\'s entries of a map the document already holds', () => {
    const before = { name: 'd', objectIds: ['a', 'b'], layouts: { a: box(1), b: box(2) } }
    const after = { ...before, layouts3d: { a: box(42), b: box(2) } }
    const owed = diffDiagramDoc(before, after)
    // The document: she forked to 3D first and placed b there.
    const doc: Record<string, unknown> = { ...before, layouts3d: { a: box(500), b: box(600) } }
    applyOwed(doc, owed ?? undefined, after, DIAGRAM_DOC_SCHEMA)
    const layer = doc.layouts3d as Record<string, { position: { x: number } }>
    expect(layer.a.position.x).toBe(42)
    expect(layer.b.position.x).toBe(600)
  })

  it('keeps the colleague\'s lower route when this store creates its first one', () => {
    const before = { name: 'd', objectIds: ['a', 'b', 'c'], layouts: {} }
    const after = { ...before, lowerRouting: { 'a→c': { waypoints: [{ x: 5, y: 5 }] } } }
    const owed = diffDiagramDoc(before, after)
    const doc: Record<string, unknown> = { ...before, lowerRouting: { 'a→b': { waypoints: [{ x: 1, y: 1 }] } } }
    applyOwed(doc, owed ?? undefined, after, DIAGRAM_DOC_SCHEMA)
    expect(Object.keys(doc.lowerRouting as object).sort()).toEqual(['a→b', 'a→c'])
  })
})
