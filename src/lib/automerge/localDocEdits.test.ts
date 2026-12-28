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
import * as Automerge from '@automerge/automerge'
import {
  applyMembers,
  applyOwed,
  diffDiagramDoc,
  diffMembers,
  diffValue,
  LocalDocEdits,
  mergeEntityThreeWay,
  onlyFields,
  onlyMemberMarks,
  withMembers,
  withOwedFields,
  withoutFields,
} from './localDocEdits'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'

const box = (x: number) => ({ position: { x, y: 0 }, size: { width: 1, height: 1 } })
const comment = (id: string, extra: Record<string, unknown> = {}) => ({
  id, diagramId: 'd', type: 'idea', text: id, position: { x: 0, y: 0 }, author: 'a',
  createdAt: 't', resolved: false, pinned: false, replies: [] as unknown[], ...extra,
})

/** Apply what changed from `before` to `after` (this session) onto `theirs`
 * (the document, with a colleague's changes), in a real Automerge change. */
function writeOnto(theirs: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>) {
  const owed = diffDiagramDoc(before, after)
  const doc = Automerge.change(Automerge.from(theirs), (d) => {
    applyOwed(d as unknown as Record<string, unknown>, owed ?? undefined, after, DIAGRAM_DOC_SCHEMA)
  })
  return JSON.parse(JSON.stringify(doc))
}

describe('localDocEdits: only what this session changed is written', () => {
  it('a field, a map key and a nested leaf; everything else keeps the document\'s value', () => {
    const base = { name: 'n', skinId: 's', layouts: { a: box(1), b: box(2) }, comments: {}, flows: {} }
    const mine = { ...base, skinId: 'mine', layouts: { ...base.layouts, a: box(10) } }
    const theirs = { ...base, connectionHighlightStyle: 'glow', layouts: { a: box(1), b: box(99), c: box(3) }, comments: { x: comment('x') } }
    expect(writeOnto(theirs, base, mine)).toEqual({ ...theirs, skinId: 'mine', layouts: { a: box(10), b: box(99), c: box(3) } })
  })

  it('a key removed here is deleted; a key added here is written whole', () => {
    const base = { layouts: { a: box(1), b: box(2) } }
    const mine = { layouts: { b: box(2), n: box(5) } }
    const theirs = { layouts: { a: box(1), b: box(7), m: box(8) } }
    expect(writeOnto(theirs, base, mine)).toEqual({ layouts: { b: box(7), m: box(8), n: box(5) } })
  })

  it('case 2: membership — my addition and removal, her addition and removal, all kept', () => {
    const base = { objectIds: ['a', 'b', 'c'] }
    const mine = { objectIds: ['b', 'c', 'p'] }
    const theirs = { objectIds: ['a', 'b', 'm'] }
    expect(writeOnto(theirs, base, mine)).toEqual({ objectIds: ['b', 'm', 'p'] })
  })

  it('membership: add then remove before the write cancels; a duplicate of a touched id collapses', () => {
    const present = new Map([...diffMembers(['a'], ['a', 'x']), ...diffMembers(['a', 'x'], ['a'])])
    expect(withMembers(['a', 'm'], present)).toEqual(['a', 'm'])
    const list = ['x', 'a', 'x']
    applyMembers(list, diffMembers([], ['x']))
    expect(list).toEqual(['x', 'a'])
  })

  it('a nested membership-named field is NOT a membership list (only the root\'s are)', () => {
    const owed = diffValue({ g: { objectIds: ['a'] } }, { g: { objectIds: ['b'] } })
    expect(owed).toEqual({ kind: 'node', children: new Map([['g', { kind: 'node', children: new Map([['objectIds', { kind: 'leaf' }]]) }]]) })
  })

  it('an id-keyed list: my reply and her reply, my step inserted after its predecessor', () => {
    const base = { comments: { c: comment('c') }, flows: { f: { id: 'f', steps: [{ id: 's1' }, { id: 's2' }] } } }
    const mine = {
      comments: { c: comment('c', { replies: [{ id: 'r-me', text: 'me' }] }) },
      flows: { f: { id: 'f', steps: [{ id: 's1' }, { id: 's-me' }, { id: 's2' }] } },
    }
    const theirs = {
      comments: { c: comment('c', { resolved: true, replies: [{ id: 'r-her', text: 'her' }] }) },
      flows: { f: { id: 'f', steps: [{ id: 's1' }, { id: 's2' }, { id: 's-her' }] } },
    }
    const out = writeOnto(theirs, base, mine)
    expect(out.comments.c.resolved).toBe(true)
    expect(out.comments.c.replies.map((r: { id: string }) => r.id)).toEqual(['r-her', 'r-me'])
    expect(out.flows.f.steps.map((s: { id: string }) => s.id)).toEqual(['s1', 's-me', 's2', 's-her'])
  })

  it('a reorder here (a list ordered by position): my order for my elements, hers kept after the element it follows', () => {
    const replies = (...ids: string[]) => ({ comments: { c: { id: 'c', replies: ids.map((id) => ({ id })) } } })
    const out = writeOnto(replies('a', 'h', 'b', 'c'), replies('a', 'b', 'c'), replies('c', 'a', 'b'))
    expect(out.comments.c.replies.map((s: { id: string }) => s.id)).toEqual(['c', 'a', 'h', 'b'])
  })

  it('a list ordered by key (flow steps) never has its list order written; a move is its key', () => {
    const base = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } }
    // Paul's store: c moved first — by key, the list untouched (the store action).
    const mine = { flows: { f: { id: 'f', steps: [{ id: 'a', orderKey: 'a0' }, { id: 'b', orderKey: 'a1' }, { id: 'c', orderKey: 'Zz' }] } } }
    const theirs = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'h' }, { id: 'b' }, { id: 'c', title: 'hers' }] } } }
    const out = writeOnto(theirs, base, mine)
    expect(out.flows.f.steps).toEqual([
      { id: 'a', orderKey: 'a0' }, { id: 'h' }, { id: 'b', orderKey: 'a1' }, { id: 'c', title: 'hers', orderKey: 'Zz' },
    ])
    // And a list-position change of a key-ordered list records nothing to move.
    expect(diffDiagramDoc(base, { flows: { f: { id: 'f', steps: [{ id: 'c' }, { id: 'a' }, { id: 'b' }] } } })).toBeNull()
  })

  it('an element removed here is removed; hers stays', () => {
    const base = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } }
    const mine = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'c' }] } } }
    const theirs = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'h' }] } } }
    expect(writeOnto(theirs, base, mine).flows.f.steps.map((s: { id: string }) => s.id)).toEqual(['a', 'c', 'h'])
  })

  it('a step deleted there whose only change here is its order key is NOT brought back', () => {
    const base = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } } }
    // Paul's first reorder (from a stale store) keys every step, b included.
    const mine = { flows: { f: { id: 'f', steps: [{ id: 'a', orderKey: 'a0' }, { id: 'b', orderKey: 'a1' }, { id: 'c', orderKey: 'Zz' }] } } }
    const theirs = { flows: { f: { id: 'f', steps: [{ id: 'a' }, { id: 'c' }] } } }
    expect(writeOnto(theirs, base, mine).flows.f.steps.map((s: { id: string }) => s.id)).toEqual(['a', 'c'])
    // A content edit with it still brings it back (the newer edit).
    const edited = { flows: { f: { id: 'f', steps: [{ id: 'a', orderKey: 'a0' }, { id: 'b', orderKey: 'a1', t: 2 }, { id: 'c', orderKey: 'Zz' }] } } }
    expect(writeOnto(theirs, base, edited).flows.f.steps.map((s: { id: string }) => s.id)).toEqual(['a', 'b', 'c'])
  })

  it('a store that drops a step\'s key (a whole-steps rewrite) never deletes the document\'s key', () => {
    for (const field of ['orderKey', 'implicitKey']) {
      const base = { flows: { f: { id: 'f', steps: [{ id: 'a', [field]: 'a0', t: 1 }] } } }
      const mine = { flows: { f: { id: 'f', steps: [{ id: 'a', t: 2 }] } } }
      const theirs = { flows: { f: { id: 'f', steps: [{ id: 'a', [field]: 'Zz', t: 1 }] } } }
      expect(writeOnto(theirs, base, mine).flows.f.steps).toEqual([{ id: 'a', [field]: 'Zz', t: 2 }])
    }
  })

  it('an element deleted there and edited here comes back (the newer edit)', () => {
    const base = { flows: { f: { id: 'f', steps: [{ id: 'a', t: 1 }, { id: 'b', t: 1 }] } } }
    const mine = { flows: { f: { id: 'f', steps: [{ id: 'a', t: 1 }, { id: 'b', t: 2 }] } } }
    const theirs = { flows: { f: { id: 'f', steps: [{ id: 'a', t: 1 }] } } }
    expect(writeOnto(theirs, base, mine).flows.f.steps).toEqual([{ id: 'a', t: 1 }, { id: 'b', t: 2 }])
  })

  it('a container the document lacks takes the local value whole', () => {
    const base = { sceneDecor: { packId: 'p', props: {} } }
    const mine = { sceneDecor: { packId: 'q', props: {} } }
    expect(writeOnto({}, base, mine)).toEqual({ sceneDecor: { packId: 'q', props: {} } })
  })

  // The 3D-routing fork-copy trim fires only on the fork
  // tick and only for a 3D field equal to its 2D twin.
  it('lower routing: a fork copy is not an edit; a real 3D route on the fork tick, or a 3D field set later equal to 2D, is', () => {
    const w = [{ x: 1, y: 1 }]
    const before = { layouts: { a: box(1) }, lowerRouting: { p: { waypoints: w } } }
    const forkCopy = { layouts: before.layouts, layouts3d: { a: box(1) }, lowerRouting: { p: { waypoints: w, waypoints3d: [{ x: 1, y: 1 }] } } }
    const fieldsOf = (owed: unknown, key = 'p') => {
      const routing = (owed as { children: Map<string, { children?: Map<string, { children?: Map<string, unknown> }> }> }).children.get('lowerRouting')
      return [...(routing?.children?.get(key)?.children?.keys() ?? [])]
    }
    expect(fieldsOf(diffDiagramDoc(before, forkCopy))).toEqual([])
    // The copy of a direct line without bends says "no bends". A derived one's
    // does not: there it is an edit (a 3D layout).
    for (const [key, edits] of [['p', []], ['a→b', ['waypoints3d']]] as const) {
      const straight = { ...before, lowerRouting: { [key]: { fromAnchor: 1 } } }
      const copy = { ...forkCopy, lowerRouting: { [key]: { fromAnchor: 1, fromAnchor3d: 1, waypoints3d: [] } } }
      expect(fieldsOf(diffDiagramDoc(straight, copy), key)).toEqual(edits)
    }
    const realRoute = { ...forkCopy, lowerRouting: { p: { waypoints: w, waypoints3d: [{ x: 7, y: 7 }] } } }
    expect(fieldsOf(diffDiagramDoc(before, realRoute))).toEqual(['waypoints3d'])
    // Not a fork tick (the 3D layer already held): an edit, even equal to 2D.
    const forked = { ...before, layouts3d: { a: box(1) } }
    const later = { ...forked, lowerRouting: { p: { waypoints: w, waypoints3d: [{ x: 1, y: 1 }] } } }
    expect(fieldsOf(diffDiagramDoc(forked, later))).toEqual(['waypoints3d'])
  })

  it('field filters keep the nodes they select', () => {
    const owed = diffDiagramDoc({ a: 1, b: 1, c: 1 }, { a: 2, b: 2, c: 2 })!
    expect([...(onlyFields(owed, new Set(['a']))! as unknown as { children: Map<string, unknown> }).children.keys()]).toEqual(['a'])
    expect([...(withoutFields(owed, new Set(['a']))! as unknown as { children: Map<string, unknown> }).children.keys()]).toEqual(['b', 'c'])
    expect(withoutFields(owed, new Set(['a', 'b', 'c']))).toBeUndefined()
    expect(onlyFields(owed, new Set(['z']))).toBeUndefined()
  })
})

describe('LocalDocEdits: settle retires exactly what a write read', () => {
  it('a change noted after the read stays owed; the rest is retired', () => {
    const edits = new LocalDocEdits()
    edits.note('d', diffDiagramDoc({ a: 1, l: { x: 1, y: 1 } }, { a: 2, l: { x: 2, y: 1 } }))
    const read = edits.owedFor('d')
    // Noted between the read and the settle: the same leaf again, and a new one.
    edits.note('d', diffDiagramDoc({ a: 2, l: { x: 2, y: 1 } }, { a: 3, l: { x: 2, y: 5 } }))
    edits.settle('d', read)
    const rest = edits.owedFor('d') as unknown as { children: Map<string, { children?: Map<string, unknown> }> }
    expect([...rest.children.keys()].sort()).toEqual(['a', 'l'])
    expect([...rest.children.get('l')!.children!.keys()]).toEqual(['y'])
    edits.settle('d', edits.owedFor('d'))
    expect(edits.size).toBe(0)
  })

  it('a membership re-noted after the read stays owed', () => {
    const edits = new LocalDocEdits()
    edits.note('d', diffDiagramDoc({ objectIds: [] }, { objectIds: ['x'] }))
    const read = edits.owedFor('d')
    edits.note('d', diffDiagramDoc({ objectIds: ['x'] }, { objectIds: [] }))
    edits.note('d', diffDiagramDoc({ objectIds: [] }, { objectIds: ['x'] }))
    edits.settle('d', read)
    expect(edits.owedFor('d')).toBeDefined()
  })

  it('a reorder noted after the read stays owed', () => {
    const edits = new LocalDocEdits()
    const steps = (...ids: string[]) => ({ comments: { c: { id: 'c', replies: ids.map((id) => ({ id })) } } })
    edits.note('d', diffDiagramDoc(steps('a', 'b'), steps('b', 'a')))
    const read = edits.owedFor('d')
    edits.note('d', diffDiagramDoc(steps('b', 'a'), steps('a', 'b')))
    edits.settle('d', read)
    expect(edits.owedFor('d')).toBeDefined()
  })

  it('retainOnly keeps one diagram; forget and reset drop', () => {
    const edits = new LocalDocEdits()
    edits.note('a', diffDiagramDoc({ x: 1 }, { x: 2 }))
    edits.note('b', diffDiagramDoc({ x: 1 }, { x: 2 }))
    edits.note('c', null)
    edits.retainOnly('b')
    expect(edits.owedFor('a')).toBeUndefined()
    expect(edits.owedFor('b')).toBeDefined()
    edits.forget('b')
    expect(edits.size).toBe(0)
    edits.note('a', diffDiagramDoc({ x: 1 }, { x: 2 }))
    edits.reset()
    expect(edits.size).toBe(0)
  })
})

// The per-field lower-routing diff loses nothing.
describe('onlyMemberMarks: retires the gestures a replay is done with, and nothing else', () => {
  const lists = (objectIds: string[], groupIds: string[] = [], layouts = {}) => ({ objectIds, connectionIds: [], groupIds, layouts })
  const on = { list: 'objectIds', id: 'a', present: true }
  const remaining = (edits: LocalDocEdits) => {
    const owed = edits.owedFor('d')
    return owed?.kind === 'node' ? Object.fromEntries([...owed.children].map(([key, child]) =>
      [key, child.kind === 'members' ? Object.fromEntries([...child.present].map(([id, { present }]) => [id, present])) : child.kind])) : null
  }

  it('leaves the other members, their places, the other lists and the settings owed', () => {
    const edits = new LocalDocEdits()
    edits.note('d', diffDiagramDoc({ ...lists([]), skinId: 's' }, { ...lists(['a', 'b'], ['a'], { a: { x: 1 }, b: { x: 2 } }), skinId: 't' }))
    edits.settle('d', onlyMemberMarks(edits.owedFor('d'), [on]))
    expect(remaining(edits)).toEqual({ objectIds: { b: true }, groupIds: { a: true }, layouts: 'node', skinId: 'leaf' })
    const layouts = (edits.owedFor('d') as any).children.get('layouts') // eslint-disable-line @typescript-eslint/no-explicit-any
    expect([...layouts.children.keys()]).toEqual(['b'])
  })

  it('takes the places of objects and groups, on both boards, put on or taken off', () => {
    const bare = { ...lists([]), layouts3d: {} }
    const placed = { ...lists(['a'], ['g'], { a: { x: 1 }, g: { x: 2 } }), layouts3d: { a: { x: 3 }, g: { x: 4 } } }
    for (const present of [true, false]) {
      const edits = new LocalDocEdits()
      edits.note('d', present ? diffDiagramDoc(bare, placed) : diffDiagramDoc(placed, bare))
      expect(Object.keys(remaining(edits)!).sort(), 'void-run guard: all of it is owed').toEqual(['groupIds', 'layouts', 'layouts3d', 'objectIds'])
      edits.settle('d', onlyMemberMarks(edits.owedFor('d'), [{ ...on, present }, { list: 'groupIds', id: 'g', present }]))
      expect(remaining(edits)).toBeNull()
    }
  })

  it('keeps a move made since', () => {
    const edits = new LocalDocEdits()
    edits.note('d', diffDiagramDoc(lists([]), lists(['a'], [], { a: { x: 1 } })))
    const read = edits.owedFor('d')
    edits.note('d', diffDiagramDoc(lists(['a'], [], { a: { x: 1 } }), lists(['a'], [], { a: { x: 9 } })))
    edits.settle('d', onlyMemberMarks(read, [on]))
    expect(remaining(edits)).toEqual({ layouts: 'node' })
  })

  it('keeps a gesture made since, the same one or its opposite', () => {
    for (const again of [false, true]) {
      const edits = new LocalDocEdits()
      edits.note('d', diffDiagramDoc(lists([]), lists(['a'])))
      const read = edits.owedFor('d')
      edits.note('d', diffDiagramDoc(lists(['a']), lists([])))
      if (again) edits.note('d', diffDiagramDoc(lists([]), lists(['a'])))
      edits.settle('d', onlyMemberMarks(read, [on]))
      expect(remaining(edits)).toEqual({ objectIds: { a: again } })
    }
  })

  it('takes no mark that says the opposite, and none of nothing', () => {
    const edits = new LocalDocEdits()
    edits.note('d', diffDiagramDoc(lists(['a']), lists([])))
    expect(onlyMemberMarks(edits.owedFor('d'), [on])).toBeUndefined()
    expect(onlyMemberMarks(undefined, [on])).toBeUndefined()
  })
})

describe('lower routing, per field', () => {
  it('removing his 3D route keeps her 2D route and her anchor', () => {
    const before = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }], waypoints3d: [{ x: 9, y: 9 }] } } }
    const after = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }] } } }
    const theirs = { lowerRouting: { p: { waypoints: [{ x: 2, y: 2 }], waypoints3d: [{ x: 9, y: 9 }], fromAnchor: 'left' } } }
    expect(writeOnto(theirs, before, after).lowerRouting.p).toEqual({ waypoints: [{ x: 2, y: 2 }], fromAnchor: 'left' })
  })
  it('a pair deleted here is deleted', () => {
    const before = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }] }, q: { waypoints: [] } } }
    const after = { lowerRouting: { q: { waypoints: [] } } }
    const theirs = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }], waypoints3d: [{ x: 3, y: 3 }] }, q: { waypoints: [] }, r: { waypoints: [] } } }
    expect(Object.keys(writeOnto(theirs, before, after).lowerRouting).sort()).toEqual(['q', 'r'])
  })
  it('a created empty entry lands where the document lacks it, empties nothing it holds', () => {
    const before = { lowerRouting: {} }
    const after = { lowerRouting: { p: {}, s: {} } }
    const theirs = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }] } } }
    expect(writeOnto(theirs, before, after).lowerRouting).toEqual({ p: { waypoints: [{ x: 1, y: 1 }] }, s: {} })
  })
  it('the whole map created here: her pair kept, his pair per field over hers', () => {
    const before = {}
    const after = { lowerRouting: { p: { waypoints3d: [{ x: 9, y: 9 }] } } }
    const theirs = { lowerRouting: { p: { waypoints: [{ x: 1, y: 1 }] }, q: { waypoints: [] } } }
    expect(writeOnto(theirs, before, after).lowerRouting)
      .toEqual({ p: { waypoints: [{ x: 1, y: 1 }], waypoints3d: [{ x: 9, y: 9 }] }, q: { waypoints: [] } })
  })
})

describe('mergeEntityThreeWay (the crash-journal replay of a comment or flow)', () => {
  it('my reply onto hers; my text; her resolve kept', () => {
    const base = comment('c')
    const mine = comment('c', { text: 'mine', replies: [{ id: 'r-me' }] })
    const theirs = comment('c', { resolved: true, replies: [{ id: 'r-her' }] })
    expect(mergeEntityThreeWay(mine, base, theirs)).toEqual({ ...theirs, text: 'mine', replies: [{ id: 'r-her' }, { id: 'r-me' }] })
  })

  it('no baseline: the snapshot over the current value, as before', () => {
    expect(mergeEntityThreeWay({ a: 1 } as Record<string, unknown>, undefined, { a: 0, b: 2 })).toEqual({ a: 1, b: 2 })
  })

  it('nothing changed here: the current value untouched (no livelock)', () => {
    const theirs = comment('c', { resolved: true })
    expect(mergeEntityThreeWay(comment('c'), comment('c'), theirs)).toEqual(theirs)
  })
})

describe('withOwedFields (a projection keeps the settings no document holds yet)', () => {
  const before = { name: 'n', skinId: 'studio', domainId: 'd', sceneDecor: { packId: 'p', density: 'sparse' }, objectScopes: { a: 'internal', b: 'internal' } }
  const after = { name: 'n', skinId: 'c4', sceneDecor: { packId: 'p', density: 'rich' }, objectScopes: { a: 'external' } }
  const theirs = { name: 'hers', skinId: 'hers', domainId: 'd', sceneDecor: { packId: 'p', density: 'none', lightingV2: 'dusk' }, objectScopes: { a: 'internal', b: 'internal', c: 'external' } }

  it('shows exactly what the write will save, and leaves the projection it read untouched', () => {
    const projected = JSON.parse(JSON.stringify(theirs))
    const shown = withOwedFields<Record<string, unknown>>(projected, diffDiagramDoc(before, after) ?? undefined, after)
    expect(shown).toEqual(writeOnto(theirs, before, after))
    expect(shown).toMatchObject({ name: 'hers', skinId: 'c4', objectScopes: { a: 'external', c: 'external' } })
    expect('domainId' in shown).toBe(false)
    expect((shown.objectScopes as object)).not.toHaveProperty('b')
    expect(projected).toEqual(theirs)
  })

  it('nothing recorded, or nothing that differs: the same object', () => {
    const projected = { skinId: 'c4' }
    expect(withOwedFields(projected, undefined, { skinId: 'x' })).toBe(projected)
    expect(withOwedFields(projected, diffDiagramDoc({ skinId: 'a' }, { skinId: 'c4' })!, { skinId: 'c4' })).toBe(projected)
  })
})

describe('LocalDocEdits.keepOnlyFieldsExcept', () => {
  it('another diagram keeps the named fields only; the open one keeps everything', () => {
    const edits = new LocalDocEdits()
    const change = () => diffDiagramDoc({ skinId: 'a', objectIds: ['x'] }, { skinId: 'b', objectIds: ['x', 'y'] })
    edits.note('open', change())
    edits.note('closed', change())
    edits.note('closed-setting', diffDiagramDoc({ skinId: 'a' }, { skinId: 'b' }))
    edits.keepOnlyFieldsExcept('open', new Set(['objectIds']))
    const fields = (id: string) => {
      const owed = edits.owedFor(id)
      return owed?.kind === 'node' ? [...owed.children.keys()].sort() : undefined
    }
    expect(fields('open')).toEqual(['objectIds', 'skinId'])
    expect(fields('closed')).toEqual(['objectIds'])
    expect(edits.owedFor('closed-setting')).toBeUndefined()
  })
})
