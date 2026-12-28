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
import { entitiesLeftAsServed, shardsRankedAbove } from './ordinaryShardPrecedence.js'

type Entity = { id: string; name: string; at?: { x: number; y: number } }
const byId = (...entities: Entity[]) => new Map(entities.map((entity) => [entity.id, entity]))
const left = (published: Map<string, Entity>, next: Map<string, Entity>, above: string[], head: string[] = [], overlay = true) =>
  [...entitiesLeftAsServed(published, next, (id) => above.includes(id), (id) => head.includes(id), overlay)].sort()

describe('entitiesLeftAsServed', () => {
  const a: Entity = { id: 'a', name: 'A' }
  const b: Entity = { id: 'b', name: 'B', at: { x: 1, y: 2 } }

  it('leaves an unchanged entity a shard above holds, and only that one', () => {
    expect(left(byId(a, b), byId(a, b), ['b'])).toEqual(['b'])
    expect(left(byId(a, b), byId(a, b), [])).toEqual([])
  })
  it('leaves whatever a base shard holds under another, changed or new', () => {
    expect(left(byId(a, b), byId(a, { ...b, at: { x: 1, y: 3 } }), ['b'], [], false)).toEqual(['b'])
    expect(left(byId(a), byId(a, b), ['b'], [], false)).toEqual(['b'])
    expect(left(byId(), byId(a, b), [], [], false)).toEqual([])
  })
  it('writes what an overlay segment changed or created, held above or not', () => {
    expect(left(byId(a, b), byId(a, { ...b, at: { x: 1, y: 3 } }), ['b'], ['b'])).toEqual([])
    expect(left(byId(a), byId(a, b), ['b'], ['b'])).toEqual([])
  })
  it('compares by value, key order ignored (a boot baseline is a copy)', () => {
    expect(left(byId(b), byId({ at: { y: 2, x: 1 }, name: 'B', id: 'b' }), ['b'])).toEqual(['b'])
  })
  it('keeps the row of an entity that left this shard for the write head only', () => {
    expect(left(byId(a, b), byId(a), ['b'], ['b'])).toEqual(['b'])
    expect(left(byId(a, b), byId(a), ['b'], [])).toEqual([])
  })
})

describe('shardsRankedAbove', () => {
  const above = (url: string, listed: string[], overlays = ['o1', 'o2', 'head'], head: string | undefined = 'head') =>
    shardsRankedAbove(url, listed, overlays, head)

  it('is the list order in the usual list', () => {
    const listed = ['s1', 's2', 'o1', 'o2', 'head']
    expect(listed.map((url) => above(url, listed))).toEqual([
      ['s2', 'o1', 'o2', 'head'], ['o1', 'o2', 'head'], ['o2', 'head'], ['head'], [],
    ])
  })
  it('puts overlays over a base shard listed after them, and the write head over all', () => {
    const listed = ['s1', 'o1', 'head', 's2', 'o2']
    expect(above('s2', listed)).toEqual(['o1', 'o2', 'head'])
    expect(above('s1', listed)).toEqual(['s2', 'o1', 'o2', 'head'])
    expect(above('o1', listed)).toEqual(['o2', 'head'])
    expect(above('o2', listed)).toEqual(['head'])
    expect(above('head', listed)).toEqual([])
  })
  it('falls back to the list order with no overlay list and no head', () => {
    expect(shardsRankedAbove('s1', ['s1', 's2'], [], undefined)).toEqual(['s2'])
    expect(shardsRankedAbove('s2', ['s1', 's2'], [], undefined)).toEqual([])
  })
})
