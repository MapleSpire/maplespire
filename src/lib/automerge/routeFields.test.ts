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
import * as A from '@automerge/automerge'
import * as server from '../../../server/src/routeFields'
import type { Diagram } from '../../types'
import { LOWER_ROUTING_FIELDS_2D, LOWER_ROUTING_FIELDS_3D } from '../diagrams/lowerRouting'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'
import { diffDiagramDoc } from './localDocEdits'
import { diagramDocToDiagram, diagramToDiagramDoc } from './projection'
import { reconcile } from './reconcile'
import { gatherRoutes, routeHalf, spreadRoutes } from './routeFields'
import { applyOwedDiagramEdits, heldRoute, putRoute, reconcileDiagramDoc } from './routeWrites'
import type { DiagramDoc } from './types'

type Plain = Record<string, unknown>
type Doc = A.Doc<Record<string, any>> // eslint-disable-line @typescript-eslint/no-explicit-any
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as Plain
const routes = (doc: Doc) => plain(gatherRoutes(doc).lowerRouting ?? {})
/** A diagram as the builds before `lowerRouting` left it. */
const old = (): Doc => A.from({ name: 'D', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {}, comments: {}, flows: {}, checkpoints: [] } as Plain)
const put = (doc: Doc, id: string, route: object | undefined, space?: '2d' | '3d'): Doc => A.change(doc, (d) => putRoute(d, id, route, space))
/** As the editors do: what the document holds, with this half of it changed. */
const edit = (doc: Doc, id: string, half: Plain): Doc => {
  const space = Object.keys(half)[0].endsWith('3d') ? '3d' : '2d'
  return A.change(doc, (d) => putRoute(d, id, { ...routeHalf(heldRoute(d, id) ?? {}, space === '3d' ? '2d' : '3d'), ...half }, space))
}
const diagram = (lowerRouting?: Diagram['lowerRouting'], more: object = {}): Diagram =>
  ({ id: 'd', name: 'D', type: 'context', objectIds: [], connectionIds: [], groupIds: [], layouts: {}, ...(lowerRouting ? { lowerRouting } : {}), ...more }) as unknown as Diagram
const asDoc = (d: Diagram) => diagramToDiagramDoc(d, [], []) as unknown as Plain

const LEFT = { shape: 'curved' as const, fromAnchor: 1, toAnchor: 5, waypoints: [{ x: 1, y: 1 }] }
const RIGHT = { shape: 'straight' as const, fromAnchor: 2, toAnchor: 6, waypoints: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }
const BOARD = { fromAnchor3d: 7, waypoints3d: [{ x: 9, y: 9 }] }

describe('the routes of a DiagramDoc', () => {
  const both = { 'a→b': { fromAnchor: 1 }, c1: { fromAnchor: 2, fromAnchor3d: 3 } }

  it('a direct one is a field of the document, a derived one an entry of the map; the diagram has one map', () => {
    const doc = diagramToDiagramDoc(diagram(both), [], [])
    expect(doc).toMatchObject({ lowerRouting: { 'a→b': both['a→b'] }, 'route:c1': { fromAnchor: 2 }, 'route3d:c1': { fromAnchor3d: 3 } })
    expect(doc.lowerRouting).not.toHaveProperty('c1')
    const back = diagramDocToDiagram('d', doc)
    expect(back.lowerRouting).toEqual(both)
    expect(Object.keys(back).filter((key) => key.startsWith('route'))).toEqual([])
  })

  it('a document with none is read as it is', () => {
    const doc = old()
    expect(gatherRoutes(doc)).toBe(doc)
    expect(diagramDocToDiagram('d', doc as unknown as DiagramDoc)).not.toHaveProperty('lowerRouting')
  })

  it.each([
    ['its 2D field', { 'route:c': { ...LEFT, ...BOARD } }, { ...LEFT, ...BOARD }],
    ['its 3D field', { 'route3d:c': { ...LEFT, ...BOARD } }, { ...LEFT, ...BOARD }],
    ['both, each for its own space', { 'route:c': { ...LEFT, fromAnchor3d: 99 }, 'route3d:c': { ...BOARD, toAnchor: 99 } }, { ...LEFT, ...BOARD }],
    ['a 3D route cleared since', { 'route:c': { ...LEFT, ...BOARD }, 'route3d:c': {} }, LEFT],
    ['the map, left there by an older server', { lowerRouting: { c: LEFT } }, LEFT],
    ['a field, over the map', { lowerRouting: { c: LEFT }, 'route:c': RIGHT }, RIGHT],
  ])('is read from %s, here and on the server', (_from, fields, route) => {
    expect(gatherRoutes(fields)).toEqual({ lowerRouting: { c: route } })
    expect(server.gatherRoutes(fields)).toEqual({ lowerRouting: { c: route } })
  })

  it('the two spaces are told apart by the names of their attributes', () => {
    expect(LOWER_ROUTING_FIELDS_3D.filter((name) => !name.endsWith('3d'))).toEqual([])
    expect(LOWER_ROUTING_FIELDS_2D.filter((name) => name.endsWith('3d'))).toEqual([])
  })

  it('the server writes them at the same places', () => {
    expect(server.spreadRoutes({ lowerRouting: both })).toEqual(spreadRoutes({ lowerRouting: both }))
    const written: Plain = {}
    for (const [key, value] of Object.entries(both)) server.setRoute(written, key, value)
    expect(written).toEqual(spreadRoutes({ lowerRouting: both }))
    // Both forms at once, as a row of an older server: the document's fields win.
    const mixed = { lowerRouting: { 'a→b': LEFT, c1: LEFT }, 'route:c1': RIGHT, 'route3d:c2': BOARD }
    expect(spreadRoutes(mixed)).toEqual({ lowerRouting: { 'a→b': LEFT }, 'route:c1': RIGHT, 'route:c2': {}, 'route3d:c2': BOARD })
    expect(server.spreadRoutes(mixed)).toEqual(spreadRoutes(mixed))
    const doc = { lowerRouting: { 'a→b': {}, c1: {}, 'x→y': {} }, 'route:c1': {}, 'route3d:c1': {}, 'route3d:c2': {} }
    server.setRoute(doc, 'c1', { ...LEFT, ...BOARD })
    expect(doc).toEqual({ lowerRouting: { 'a→b': {}, 'x→y': {} }, 'route:c1': LEFT, 'route3d:c1': BOARD, 'route3d:c2': {} })
    for (const key of ['a→b', 'c1', 'c2', 'never']) server.setRoute(doc, key, undefined)
    expect(doc).toEqual({ lowerRouting: { 'x→y': {} } })
  })

  // QA lens, 2026-12-24: a merged draft wrote both halves, and undid a colleague's.
  it('the server writes the half that changed, and lets the other go with it only without a field of its own', () => {
    const both = { ...LEFT, ...BOARD }
    const merge = (fields: Plain, route: object, was?: object) => {
      const doc = { ...fields }
      server.setRoute(doc, 'c', route, was)
      return doc
    }
    const hers = { fromAnchor: 77, fromAnchor3d: 88 }
    const apart = { 'route:c': { fromAnchor: 77 }, 'route3d:c': { fromAnchor3d: 88 } }
    expect(merge(apart, { ...RIGHT, ...BOARD }, both)).toEqual({ ...apart, 'route:c': RIGHT })
    expect(merge(apart, { ...LEFT, fromAnchor3d: 0 }, both)).toEqual({ ...apart, 'route3d:c': { fromAnchor3d: 0 } })
    expect(merge(apart, LEFT, both), 'its 3D route cleared').toEqual({ ...apart, 'route3d:c': {} })
    expect(merge(apart, both, both)).toEqual(apart)
    expect(merge(apart, { ...RIGHT, fromAnchor3d: 0 }, both)).toEqual({ 'route:c': RIGHT, 'route3d:c': { fromAnchor3d: 0 } })
    expect(merge(apart, RIGHT, both), 'its 3D route cleared, its 2D one changed').toEqual({ 'route:c': RIGHT })
    expect(merge({ 'route:c': both }, { ...RIGHT, ...BOARD }, both)).toEqual({ 'route:c': { ...RIGHT, ...BOARD } })
    expect(merge({ 'route3d:c': both }, { ...LEFT, fromAnchor3d: 0 }, both)).toEqual({ 'route3d:c': { ...LEFT, fromAnchor3d: 0 } })
    expect(merge({ lowerRouting: { c: LEFT } }, { ...LEFT, ...BOARD }, LEFT)).toEqual({ lowerRouting: {}, 'route3d:c': { ...LEFT, ...BOARD } })
    // Architect lens: left in the map by an older server, and changed by nobody.
    expect(merge({ lowerRouting: { c: both } }, both, both)).toEqual({ lowerRouting: { c: both } })
    expect(merge({}, both, both), 'she removed it since').toEqual({})
    // The line had no route when the draft was compared.
    expect(merge({ 'route3d:c': hers }, LEFT)).toEqual({ 'route3d:c': hers, 'route:c': LEFT })
    expect(merge({}, {})).toEqual({ 'route:c': {} })
  })

  it('whatever characters an id has, its route is its own', () => {
    const ids = ['c', 'c:c', 'route:c', 'route3d:c', '3d:c', ':', ' ', '', 'é"\\/\n', 'constructor', 'a→b']
    let doc = old()
    ids.forEach((id, i) => {
      if (id !== 'a→b') doc = put(put(doc, id, { fromAnchor: i }), id, { fromAnchor3d: 100 + i }, '3d')
    })
    // An id that looks like a derived one is kept with them, under the same name.
    doc = A.change(doc, (d) => { d.lowerRouting = { 'a→b': { fromAnchor: 10, fromAnchor3d: 110 } } })
    const all = Object.fromEntries(ids.map((id, i) => [id, { fromAnchor: i, fromAnchor3d: 100 + i }]))
    expect(routes(doc)).toEqual(all)
    expect(plain(server.gatherRoutes(doc)).lowerRouting).toEqual(all)
    const { c: _gone, ...others } = all
    expect(routes(put(doc, 'c', undefined))).toEqual(others)
  })

  // `delete` of a key the document lacks, as the only effect of a change: 20 of 20
  // such documents failed on the next change received (Automerge 3.2.6, 2026-12-24).
  it('removing one that is not there leaves the document usable, here and on the server', () => {
    for (const removal of [(d: Plain) => putRoute(d, 'none', undefined), (d: Plain) => server.setRoute(d, 'none', undefined)]) {
      const base = A.change(A.init<Plain>({ actor: '55'.repeat(16) }), (d) => { d.name = 'D'; d.lowerRouting = {} })
      const mine = A.change(A.clone(base, { actor: '66'.repeat(16) }), removal)
      const hers = A.change(A.clone(base, { actor: 'ee'.repeat(16) }), (d) => { d.name = 'hers' })
      const [met] = A.applyChanges(mine, A.getChanges(base, hers))
      expect(A.change(met, (d) => { d.more = 1 })).toMatchObject({ name: 'hers', more: 1 })
    }
  })
})

describe('two people and an old diagram', () => {
  it('who each route a first line before they meet keep both, whoever made what', () => {
    for (let run = 0; run < 20; run++) {
      const base = old()
      const mine = put(A.clone(base), 'mine', LEFT)
      const hers = put(A.clone(base), 'hers', RIGHT)
      for (const met of [A.merge(A.clone(mine), hers), A.merge(A.clone(hers), mine)]) {
        expect(routes(met)).toEqual({ mine: LEFT, hers: RIGHT })
      }
    }
  })

  // Architect lens, 2026-12-24: the builds already in use give the document a map
  // of their own, with a derived route or on any whole write (a rename).
  it('a map made by an older build at the same time hides none; CONTROL: in that map, all of them went', () => {
    let hidden = 0
    for (let run = 0; run < 20; run++) {
      const base = old()
      const team = Array.from({ length: 30 }, (_, i) => `c${i}`)
      let now = A.clone(base)
      for (const key of team) now = put(now, key, LEFT)
      const olderTab = A.change(A.clone(base), (d) => { d.name = 'renamed'; d.lowerRouting = {} })
      expect(Object.keys(routes(A.merge(now, olderTab)))).toEqual(expect.arrayContaining(team))
      const inTheMap = A.change(A.clone(base), (d) => { d.lowerRouting = Object.fromEntries(team.map((key) => [key, {}])) })
      if (Object.keys(A.merge(inTheMap, A.clone(olderTab)).lowerRouting).length === 0) hidden++
    }
    expect(hidden, 'VOID: the map of the older build never won').toBeGreaterThan(0)
  })

  it('an older build that writes the whole diagram keeps the routes, whether it passes them on or not', () => {
    const doc = put(put(old(), 'c1', LEFT), 'c1', BOARD, '3d')
    const passedOn = { ...plain(doc), name: 'renamed' }
    const { 'route:c1': _flat, 'route3d:c1': _board, ...unknown } = passedOn as Plain
    for (const target of [passedOn, unknown]) {
      // What that build runs: the schema has no such field.
      const after = A.change(A.clone(doc), (d) => reconcile(d, target, DIAGRAM_DOC_SCHEMA))
      expect(after.name).toBe('renamed')
      expect(routes(after)).toEqual({ c1: { ...LEFT, ...BOARD } })
    }
  })
})

describe('two people and one line', () => {
  /** One change of each on copies of `base`, met both ways, over 40 runs. */
  function meet(base: () => Doc, mine: (d: Doc) => Doc, hers: (d: Doc) => Doc, check: (route: Plain | undefined) => void) {
    for (let run = 0; run < 40; run++) {
      const start = base()
      let [one, two] = [A.clone(start), A.clone(start)]
      // Other edits first: whose change counts as the later one varies.
      for (let i = 0; i < run % 3; i++) one = A.change(one, (d) => { d.name = `one ${i}` })
      for (let i = 0; i < (run >> 1) % 3; i++) two = A.change(two, (d) => { d.name = `two ${i}` })
      one = mine(one)
      two = hers(two)
      const [here, there] = [A.merge(A.clone(one), two), A.merge(A.clone(two), one)]
      expect(routes(here)).toEqual(routes(there))
      check(routes(here).c as Plain | undefined)
    }
  }
  const routed = () => put(old(), 'c', { fromAnchor: 0, toAnchor: 0 })
  const mixed = (route: Plain | undefined) => JSON.stringify(route) !== JSON.stringify(plain(LEFT)) && JSON.stringify(route) !== JSON.stringify(plain(RIGHT))

  it.each([['its first route', old], ['a new one', routed]])('who each give it %s: one of the two, never a mix', (_what, base) => {
    const seen = new Set<string>()
    meet(base, (d) => put(d, 'c', LEFT, '2d'), (d) => put(d, 'c', RIGHT, '2d'), (route) => {
      seen.add(JSON.stringify(route))
      expect([LEFT, RIGHT]).toContainEqual(route)
    })
    expect(seen.size, 'VOID: the same one always won').toBe(2)
  })

  it('CONTROL: written attribute by attribute, the two routes mix', () => {
    let mixes = 0
    const write = (route: Plain, names: string[]) => (doc: Doc) => A.change(doc, (d) => { for (const name of names) d['route:c'][name] = route[name] })
    const names = Object.keys(LEFT)
    meet(routed, write(LEFT, names), write(RIGHT, [...names].reverse()), (route) => { if (mixed(route)) mixes++ })
    expect(mixes).toBeGreaterThan(0)
  })

  it.each([['its first routes', old], ['new ones', routed]])('one in 2D, the other in 3D, give it %s: both are kept', (_what, base) => {
    // Each also has what the other space showed until now.
    const drawn = { flat: { fromAnchor: 0 }, board: { fromAnchor3d: 0 } }
    meet(base, (d) => put(d, 'c', { ...LEFT, ...drawn.board }, '2d'), (d) => put(d, 'c', { ...drawn.flat, ...BOARD }, '3d'), (route) => {
      expect(route).toEqual({ ...LEFT, ...BOARD })
    })
  })

  // Correctness lens, 2026-12-24: undoing the first 3D edit leaves a 3D field that
  // says nothing; it hid the copy, and the board moved with the next 2D edit.
  it('a 3D field that says nothing does not hide the board my 2D edit freezes, nor does freezing it undo her 3D edit', () => {
    const undone = () => put(put(old(), 'c', RIGHT), 'c', RIGHT, '3d')
    expect(plain(undone())['route3d:c'], 'VOID: no such field').toEqual({})
    const frozen = { ...LEFT, fromAnchor3d: 2 }
    const mine = (d: Doc) => put(d, 'c', frozen, '2d')
    expect(routes(mine(undone()))).toEqual({ c: frozen })
    expect(plain(mine(undone()))).not.toHaveProperty(['route3d:c'])
    meet(undone, mine, (d) => put(d, 'c', { ...RIGHT, ...BOARD }, '3d'), (route) => expect(route).toEqual({ ...LEFT, ...BOARD }))
    // Nothing to freeze: the field stays, and so does what she writes in it.
    expect(plain(put(undone(), 'c', LEFT, '2d'))['route3d:c']).toEqual({})
  })

  it('an empty 2D field is a line without bends: a 3D edit that came with an older 2D route leaves it', () => {
    const doc = put(put(old(), 'c', {}), 'c', { ...LEFT, ...BOARD }, '3d')
    expect(plain(doc)).toMatchObject({ 'route:c': {}, 'route3d:c': BOARD })
    expect(routes(doc)).toEqual({ c: BOARD })
  })

  // QA lens, 2026-12-24: an undo, or a draft's merge, writes the whole route.
  it('one writes all of it, the other its 2D route: the 3D one is still there', () => {
    const base = () => put(put(old(), 'c', { fromAnchor: 0 }), 'c', { fromAnchor3d: 0 }, '3d')
    meet(base, (d) => put(d, 'c', { ...LEFT, ...BOARD }), (d) => put(d, 'c', RIGHT, '2d'), (route) => {
      expect(routeHalf(route!, '3d')).toEqual(BOARD)
      expect([LEFT, RIGHT]).toContainEqual(routeHalf(route!, '2d'))
    })
  })

  // QA lens, 2026-12-24: the first 3D edit used to write the 2D route it had to
  // show with it in the 2D field, where it took the place of a colleague's edit.
  it('CONTROL: with that copy in the other space\'s own field, an edit is lost', () => {
    let lost = 0
    const hers = (doc: Doc) => A.change(doc, (d) => { d['route3d:c'] = { ...BOARD }; d['route:c'] = { fromAnchor: 0 } })
    meet(old, (d) => put(d, 'c', LEFT, '2d'), hers, (route) => { if (route?.fromAnchor !== LEFT.fromAnchor) lost++ })
    expect(lost).toBeGreaterThan(0)
  })

  it('one deletes the line, the other re-routes it: whole or gone, and a new route starts clean', () => {
    meet(routed, (d) => put(d, 'c', undefined), (d) => put(d, 'c', BOARD, '3d'), (route) => {
      expect(route).toEqual(BOARD)
    })
    // The line comes back by an undo: with the route it had, not with that one.
    const orphan = put(old(), 'c', BOARD, '3d')
    expect(routes(put(orphan, 'c', LEFT))).toEqual({ c: LEFT })
  })
})

// Three people, one of them on an older build that makes maps, any order of
// edits, exchanges and reloads, on lines of their own and on shared ones.
describe('over 300 random runs', () => {
  it('a line one person routes is never lost and never comes back; a shared one is always one that was drawn', () => {
    let [met, shared] = [0, 0]
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed * 2654435761 % 4294967296
      const next = (n: number) => { state = (state * 1664525 + 1013904223) % 4294967296; return Math.floor(state / 65536) % n }
      const base = old()
      const people = [A.clone(base), A.clone(base), A.clone(base)]
      const expected = new Map<string, Plain>()
      const drawn = { '2d': new Set(['{}']), '3d': new Set(['{}']) }
      for (let step = 0; step < 24; step++) {
        const who = next(3)
        const key = `p${who}-${next(3)}`
        const deep = next(3) === 0
        const half: Plain = deep ? { fromAnchor3d: step, toAnchor3d: step } : { fromAnchor: step, toAnchor: step }
        switch (next(7)) {
          case 0: case 1:
            people[who] = edit(people[who], key, half)
            expected.set(key, { ...expected.get(key), ...half })
            break
          case 2:
            people[who] = put(people[who], key, undefined)
            expected.delete(key)
            break
          case 3: people[2] = A.change(people[2], (d) => { d.name = `n${step}`; if (!d.lowerRouting) d.lowerRouting = {} }); break
          case 4: people[who] = A.load(A.save(people[who])); break
          case 5:
            people[who] = edit(people[who], 'shared', half)
            drawn[deep ? '3d' : '2d'].add(JSON.stringify(half))
            break
          default: people[who] = A.merge(people[who], A.clone(people[next(3)])); met++
        }
      }
      const { shared: one, ...own } = routes(A.merge(A.merge(A.clone(people[0]), people[1]), people[2]))
      expect(own, `seed ${seed}`).toEqual(Object.fromEntries(expected))
      if (!one) continue
      shared++
      for (const space of ['2d', '3d'] as const) expect([...drawn[space]], `seed ${seed}`).toContain(JSON.stringify(routeHalf(one as object, space)))
    }
    expect(Math.min(met, shared), 'VOID: nobody ever met').toBeGreaterThan(150)
  })
})

describe('a recorded edit of a route is written at its place', () => {
  function write(doc: Doc, before: Diagram, after: Diagram): Doc {
    const owed = diffDiagramDoc(before as never, after as never) ?? undefined
    return A.change(doc, (d) => applyOwedDiagramEdits(d, owed, asDoc(after)))
  }

  it('the first of a diagram: beside a colleague\'s, and without a map', () => {
    const after = write(put(old(), 'hers', RIGHT), diagram(), diagram({ c1: { fromAnchor: 1 } }))
    expect(routes(after)).toEqual({ hers: RIGHT, c1: { fromAnchor: 1 } })
    expect(after).not.toHaveProperty('lowerRouting')
  })

  it('one space of a direct one: the half this browser did not edit stays the colleague\'s', () => {
    const before = diagram({ c1: { fromAnchor: 1, fromAnchor3d: 1 } })
    for (const [mine, hers, expected] of [
      [{ fromAnchor: 4, fromAnchor3d: 1 }, { fromAnchor3d: 8 }, { fromAnchor: 4, fromAnchor3d: 8 }],
      [{ fromAnchor: 1, fromAnchor3d: 4 }, { fromAnchor: 8 }, { fromAnchor: 8, fromAnchor3d: 4 }],
      [{ fromAnchor: 1 }, { fromAnchor: 8 }, { fromAnchor: 8 }],
    ]) {
      const doc = edit(put(old(), 'c1', before.lowerRouting!.c1), 'c1', hers as Plain)
      expect(routes(write(doc, before, diagram({ c1: mine })))).toEqual({ c1: expected })
    }
    // Also when hers has no field of its own, and goes with mine.
    const together = put(old(), 'c1', { fromAnchor: 1, fromAnchor3d: 8 }, '2d')
    const after = write(together, before, diagram({ c1: { fromAnchor: 4, fromAnchor3d: 1 } }))
    expect(plain(after)).toMatchObject({ 'route:c1': { fromAnchor: 4, fromAnchor3d: 8 } })
    expect(after).not.toHaveProperty(['route3d:c1'])
  })

  it('a first one, of one space: nothing where a colleague may write the other', () => {
    expect(write(old(), diagram(), diagram({ c1: { fromAnchor3d: 1 } }))).not.toHaveProperty(['route:c1'])
    expect(write(old(), diagram(), diagram({ c1: { fromAnchor: 1 } }))).not.toHaveProperty(['route3d:c1'])
  })

  it('a derived one, a removed one: each alone', () => {
    let doc = put(put(old(), 'c1', { fromAnchor: 1 }), 'c2', { fromAnchor: 2 })
    doc = A.change(doc, (d) => { d.lowerRouting = { 'a→b': { fromAnchor: 3, toAnchor: 9 } } })
    const before = diagram({ c1: { fromAnchor: 1 }, c2: { fromAnchor: 2 }, 'a→b': { fromAnchor: 3 } })
    const after = write(doc, before, diagram({ c1: { fromAnchor: 1 }, 'a→b': { fromAnchor: 6 } }))
    expect(routes(after)).toEqual({ c1: { fromAnchor: 1 }, 'a→b': { fromAnchor: 6, toAnchor: 9 } })
  })

  it('an empty one does not go over a route already there', () => {
    expect(routes(write(old(), diagram(), diagram({ c1: {} })))).toEqual({ c1: {} })
    expect(routes(write(put(old(), 'c1', LEFT), diagram(), diagram({ c1: {} })))).toEqual({ c1: LEFT })
  })

  it('all of them taken away at once', () => {
    const doc = A.change(put(old(), 'c1', { fromAnchor: 1 }), (d) => { d.lowerRouting = { 'a→b': { fromAnchor: 3 } } })
    expect(routes(write(doc, diagram({ c1: { fromAnchor: 1 }, 'a→b': { fromAnchor: 3 } }), diagram()))).toEqual({})
  })
})

describe('the whole diagram is written', () => {
  const write = (doc: Doc, after: Diagram): Doc => A.change(A.clone(doc), (d) => reconcileDiagramDoc(d, asDoc(after)))
  const saved = (d: Diagram): Doc => A.from(asDoc(d)) as Doc

  it('unchanged: nothing', () => {
    let doc = saved(diagram({ c1: { ...LEFT, ...BOARD }, 'a→b': LEFT }))
    expect(A.getHeads(write(doc, diagram({ c1: { ...LEFT, ...BOARD }, 'a→b': LEFT })))).toEqual(A.getHeads(doc))
    // Nor when the document keeps the two halves apart.
    doc = put(put(doc, 'c1', { ...LEFT, ...BOARD }, '2d'), 'c1', { ...LEFT, ...BOARD }, '3d')
    expect(doc).toHaveProperty(['route3d:c1'])
    expect(A.getHeads(write(doc, diagram({ c1: { ...LEFT, ...BOARD }, 'a→b': LEFT })))).toEqual(A.getHeads(doc))
  })

  it('a half that changed: its field alone', () => {
    for (const doc of [
      saved(diagram({ c1: { ...LEFT, ...BOARD } })),
      // The 3D half still travels with the 2D one.
      put(old(), 'c1', { ...LEFT, ...BOARD }, '2d'),
    ]) {
      const [flatBefore, boardBefore] = [plain(doc['route:c1']), plain(doc['route3d:c1'])]
      const flat = write(doc, diagram({ c1: { ...RIGHT, ...BOARD } }))
      expect(routes(flat)).toEqual({ c1: { ...RIGHT, ...BOARD } })
      expect(plain(flat['route3d:c1'])).toEqual(boardBefore)
      const board = write(doc, diagram({ c1: { ...LEFT, fromAnchor3d: 0 } }))
      expect(routes(board)).toEqual({ c1: { ...LEFT, fromAnchor3d: 0 } })
      expect(plain(board['route:c1'])).toEqual(flatBefore)
      // "Align 3D with 2D".
      for (const aligned of [doc, board]) expect(routes(write(aligned, diagram({ c1: LEFT })))).toEqual({ c1: LEFT })
    }
  })

  // QA lens, 2026-12-24: two people's first 3D edits, on two lines, each wrote the
  // other's line too. One of them was lost every time.
  it('the copies the first 3D edit gives the other lines are not written, and two such edits are both kept', () => {
    const base = saved(diagram({ mine: LEFT, hers: LEFT }))
    const copies = { fromAnchor3d: 1, toAnchor3d: 5, shape3d: 'curved' as const, waypoints3d: LEFT.waypoints }
    const forked = (edited: string) => diagram(Object.fromEntries(['mine', 'hers'].map((id) =>
      [id, { ...LEFT, ...copies, ...(id === edited ? { fromAnchor3d: 9 } : {}) }])) as never, { layouts3d: {} })
    const mine = write(A.clone(base), forked('mine'))
    expect(mine).not.toHaveProperty(['route3d:hers'])
    expect(routes(A.merge(mine, write(A.clone(base), forked('hers'))))).toEqual({
      mine: { ...LEFT, ...copies, fromAnchor3d: 9 }, hers: { ...LEFT, ...copies, fromAnchor3d: 9 },
    })
    // Of a line without bends too, whose copy says "no bends".
    const straight = saved(diagram({ c1: { fromAnchor: 1 } }))
    const straightCopy = { fromAnchor: 1, fromAnchor3d: 1, waypoints3d: [] }
    expect(routes(write(A.clone(straight), diagram({ c1: straightCopy }, { layouts3d: {} })))).toEqual({ c1: { fromAnchor: 1 } })
    const bent = write(A.clone(base), diagram({ mine: { ...LEFT, fromAnchor: 3, ...copies, fromAnchor3d: 3 }, hers: LEFT }))
    expect(routes(bent).mine, 'nor with an edit of the line in 2D').toEqual({ ...LEFT, fromAnchor: 3 })
  })

  // QA lens, 2026-12-25: a first 3D move of a shape wrote them, over her 3D route.
  it('nor are those of the derived lines: the 3D route a colleague gives one meanwhile stays', () => {
    const base = saved(diagram({ 'a→b': LEFT, 'b→a': { fromAnchor: 1 } }))
    const hers = A.change(A.clone(base), (d) => { Object.assign(d.lowerRouting['a→b'], plain(BOARD)); Object.assign(d.lowerRouting['b→a'], plain(BOARD)) })
    // His write is the later one.
    let his = A.clone(base)
    for (const name of ['x', 'y', 'z', 'one']) his = A.change(his, (d) => { d.name = name })
    const copies = { fromAnchor3d: 1, toAnchor3d: 5, shape3d: 'curved' as const, waypoints3d: LEFT.waypoints }
    const forked = diagram({ 'a→b': { ...LEFT, ...copies }, 'b→a': { fromAnchor: 1, fromAnchor3d: 1 } }, { layouts3d: {} })
    const saw = write(his, forked)
    expect(routes(saw)).toEqual({ 'a→b': LEFT, 'b→a': { fromAnchor: 1 } })
    expect(routes(A.merge(A.clone(saw), A.clone(hers)))).toEqual({ 'a→b': { ...LEFT, ...BOARD }, 'b→a': { fromAnchor: 1, ...BOARD } })
    // The line bent in 2D before that write: the document has the bend, the copies are older.
    const bent = A.change(his, (d) => { d.lowerRouting['a→b'].fromAnchor = 8 })
    expect(routes(write(bent, diagram({ 'a→b': { ...LEFT, fromAnchor: 8, ...copies, fromAnchor3d: 8 }, 'b→a': { fromAnchor: 1 } })))['a→b']).toEqual({ ...LEFT, fromAnchor: 8 })
    // A 3D route of its own is an edit, and so is its removal.
    expect(routes(write(base, diagram({ 'a→b': { ...LEFT, ...BOARD }, 'b→a': { fromAnchor: 1 } })))['a→b']).toEqual({ ...LEFT, ...BOARD })
    expect(routes(write(hers, diagram({ 'a→b': LEFT, 'b→a': { fromAnchor: 1 } })))['a→b']).toEqual(LEFT)
  })

  it('a route an older server left in the map moves to its field with its line\'s next edit, and not before', () => {
    const left = A.change(saved(diagram({ 'a→b': LEFT })), (d) => { d.lowerRouting.c1 = { ...RIGHT } })
    expect(A.getHeads(write(left, diagram({ 'a→b': LEFT, c1: RIGHT })))).toEqual(A.getHeads(left))
    const moved = write(left, diagram({ 'a→b': RIGHT, c1: LEFT }))
    expect(plain(moved)).toMatchObject({ lowerRouting: { 'a→b': RIGHT }, 'route:c1': LEFT })
    expect(moved.lowerRouting).not.toHaveProperty('c1')
    expect(routes(write(left, diagram({ 'a→b': LEFT })))).toEqual({ 'a→b': LEFT })
    const alone = A.change(old(), (d) => { d.lowerRouting = { c1: { ...RIGHT } } })
    expect(A.getHeads(write(alone, diagram({ c1: RIGHT })))).toEqual(A.getHeads(alone))
    expect(routes(put(A.clone(left), 'c1', undefined))).toEqual({ 'a→b': LEFT })
    expect(routes(edit(A.clone(left), 'c1', BOARD))).toEqual({ 'a→b': LEFT, c1: { ...RIGHT, ...BOARD } })
  })

  it('what a newer build put in a route stays', () => {
    const newer = A.change(saved(diagram({ c1: LEFT })), (d) => { d['route:c1'].arrow = 'open' })
    expect(plain(write(newer, diagram({ c1: RIGHT })))['route:c1']).toEqual({ ...RIGHT, arrow: 'open' })
  })
})
