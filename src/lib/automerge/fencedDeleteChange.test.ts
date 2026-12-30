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

import * as A from '@automerge/automerge'
import { describe, expect, it } from 'vitest'
import { deleteChanges, deleteVerdict } from './fencedDeleteChange'

type Shard = { objects: Record<string, { name: string }>; other?: Record<string, unknown> }
const actor = (n: number) => `${n}${n}`.repeat(16)
const start = () => A.from<Shard>({ objects: { x: { name: 'X' }, y: { name: 'Y' } }, other: { x: 1 } }, { actor: actor(1) })
const at = (time: number, edit: (doc: Shard) => void) => (doc: A.Doc<Shard>) => A.change(doc, { time }, edit)
const hashes = (doc: A.Doc<Shard>, since?: string[]) => Object.fromEntries([...deleteChanges(doc, 'objects', { since })].map(([id, list]) => [id, list.map(({ hash }) => hash)]))

describe('the change that made a delete', () => {
  it('names it with its date, whatever came before and after, and only for this collection', () => {
    const edited = at(10, (doc) => { doc.objects.x.name = 'edited' })(start())
    const gone = at(20, (doc) => { delete doc.objects.x })(edited)
    const later = at(30, (doc) => { delete doc.other!.x; delete (doc.objects.y as Partial<{ name: string }>).name })(gone)
    expect([...deleteChanges(later, 'objects')]).toEqual([['x', [{ hash: A.getHeads(gone)[0], time: 20 }]]])
    expect(hashes(later, A.getHeads(gone)), 'made before').toEqual({})
    expect(hashes(later, A.getHeads(edited))).toEqual({ x: A.getHeads(gone) })
    expect(deleteChanges(later, 'objects', { from: 21 }).size, 'older than asked').toBe(0)
    expect(deleteChanges(later, 'connections').size, 'no such collection').toBe(0)
  })

  it('two people deleted it, neither seeing the other: both; put back, then deleted again: the last alone', () => {
    const doc = start()
    const mine = at(20, (d) => { delete d.objects.x })(A.clone(doc, { actor: actor(2) }))
    const hers = at(21, (d) => { delete d.objects.x })(A.clone(doc, { actor: actor(3) }))
    const both = A.merge(mine, hers)
    expect(hashes(both).x.sort()).toEqual([...A.getHeads(both)].sort())
    const back = at(30, (d) => { d.objects.x = { name: 'back' } })(both)
    expect(hashes(back).x, 'still named while it is back').toHaveLength(2)
    const again = at(40, (d) => { delete d.objects.x })(back)
    expect(hashes(again).x).toEqual(A.getHeads(again))
  })
})

describe('did everyone receive it', () => {
  const answer = (more: object) => ({ documentId: 'd' as never, durable: false, ...more })
  const held = answer({ durable: true })
  const none = answer({})
  it.each([
    ['nothing asked', [], 'unknown', 'unknown'],
    ['no answer', [undefined], 'unknown', 'unknown'],
    ['a bare no', [none], 'unknown', 'unknown'],
    ['held', [held], 'received', 'received'],
    ['stored apart', [answer({ storedApart: true })], 'aside', 'unknown'],
    ['never seen', [answer({ missing: true })], 'aside', 'unknown'],
    ['named', [answer({ deletionsLeftAside: ['x'] })], 'aside', 'aside'],
    ['another one named', [answer({ deletionsLeftAside: ['y'] })], 'unknown', 'unknown'],
    ['a retired document', [answer({ epochRetired: true })], undefined, undefined],
    ['one of two held', [none, held], 'received', 'unknown'],
    ['one of two named, no answer for the other', [answer({ deletionsLeftAside: ['x'] }), undefined], 'unknown', 'aside'],
    ['one of two apart, no answer for the other', [answer({ storedApart: true }), undefined], 'unknown', 'unknown'],
  ] as const)('%s: %s', (_name, answers, exact, every) => {
    expect(deleteVerdict('x', [...answers])).toBe(exact)
    expect(deleteVerdict('x', [...answers], true), 'asked by document').toBe(every)
  })
})
