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

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { incrementIsBack, lostRowName, rowIsBack } from './asideContent.mjs'

type Doc = Record<string, unknown>
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const edit = (doc: A.Doc<Doc>, key: string, value: unknown = 1) => A.change(A.clone(doc), (d) => { d[key] = value })
const flip = (bytes: Uint8Array, at: number) => bytes.map((byte, index) => (index === at ? byte ^ 0xff : byte))
/** Every change, as the worker reads them: from the saved document. */
const changesOf = (doc: A.Doc<Doc>) => A.getAllChanges(A.load<Doc>(A.save(doc)))

/** `count` changes in ONE increment on `base`; the middle one is large. */
function increment(count: number) {
  const base = edit(A.from<Doc>({ a: 1 }), 'base')
  let doc = base
  for (let i = 0; i < count; i += 1) doc = edit(doc, `k${i}`, i === 1 ? 'large '.repeat(900) : i)
  return { base, doc, bytes: A.saveSince(doc, A.getHeads(base)) }
}

describe('incrementIsBack', () => {
  for (const count of [1, 3]) {
    const { base, doc, bytes } = increment(count)
    const later = edit(doc, 'later')
    const cuts = [['its last bytes cut', bytes.subarray(0, bytes.length - 5)], ['cut after its first header', bytes.subarray(0, 12)],
      ['a byte flipped in the first body', flip(bytes, 30)]] as const
    for (const [how, damaged] of cuts) {
      it(`${count} change(s), ${how}: back in a document that has them all, and only then`, () => {
        expect(incrementIsBack(changesOf(later), damaged, sha(bytes))).toBe(true)
        expect(incrementIsBack(changesOf(edit(base, 'other')), damaged, sha(bytes))).toBe(false)
      })
    }
  }

  it('the LAST change of a cut increment is still missing: not back, though the first header matches', () => {
    const { doc, bytes } = increment(3)
    const partial = A.applyChanges(A.init<Doc>(), A.getAllChanges(doc).slice(0, -1))[0]
    expect(incrementIsBack(changesOf(edit(partial, 'other')), bytes.subarray(0, 12), sha(bytes))).toBe(false)
  })

  it('a concurrent change does not hide a run whose headers survive', () => {
    const { base, doc, bytes } = increment(3)
    const merged = A.merge(A.clone(doc), edit(base, 'elsewhere'))
    expect(incrementIsBack(changesOf(merged), flip(bytes, bytes.length - 3), sha(bytes))).toBe(true)
  })

  it('another name, no bytes, or a damaged header proves nothing', () => {
    const { doc, bytes } = increment(1)
    const changes = changesOf(doc)
    expect(incrementIsBack(changes, bytes, sha(new Uint8Array([1])))).toBe(false)
    expect(incrementIsBack(changes, new Uint8Array(), sha(bytes))).toBe(false)
    expect(incrementIsBack(changes, flip(bytes, 5), sha(bytes))).toBe(false)
    expect(incrementIsBack([], bytes, sha(bytes))).toBe(false)
  })
})

describe('rowIsBack', () => {
  const decode = (change: Uint8Array) => { const { hash, deps } = A.decodeChange(change); return { hash: hash!, deps } }
  const headsName = (doc: A.Doc<Doc>) => sha(new TextEncoder().encode(A.getHeads(doc).join('')))
  const snapshot = (doc: A.Doc<Doc>) => lostRowName(`d/snapshot/${headsName(doc)}`, new Uint8Array([1]))
  const back = (name: string, doc: A.Doc<Doc>) => rowIsBack(name, null, changesOf(doc), new Set(), decode)

  it('a snapshot: back in any document that passed by its heads, and in no other', () => {
    const base = edit(A.from<Doc>({ a: 1 }), 'b')
    expect(back(snapshot(base), base)).toBe(true)
    expect(back(snapshot(base), edit(edit(base, 'c'), 'd'))).toBe(true)
    expect(back(snapshot(edit(base, 'c')), base)).toBe(false)
    expect(back(snapshot(edit(base, 'c')), edit(base, 'other'))).toBe(false)
  })

  it('a snapshot with two heads', () => {
    const base = A.from<Doc>({ a: 1 })
    const merged = A.merge(edit(base, 'x'), edit(base, 'y'))
    expect(A.getHeads(merged)).toHaveLength(2)
    expect(back(snapshot(merged), edit(merged, 'z'))).toBe(true)
  })

  it('an increment whose bytes are gone: by its row, or by its one change', () => {
    const { doc, bytes } = increment(1)
    const name = lostRowName(`d/incremental/${sha(bytes)}`, bytes.subarray(0, 0))
    expect(back(name, doc)).toBe(true)
    expect(back(name, edit(A.from<Doc>({ a: 1 }), 'base'))).toBe(false)
    const three = increment(3)
    const run = lostRowName(`d/incremental/${sha(three.bytes)}`, three.bytes.subarray(0, 4))
    expect(back(run, three.doc), 'several changes, nothing left to follow').toBe(false)
    expect(rowIsBack(run, null, changesOf(three.doc), new Set([sha(three.bytes)]), decode)).toBe(true)
  })

  it('a name that says nothing of what was there is never back', () => {
    const doc = A.from<Doc>({ a: 1 })
    expect(back(`snapshot-${sha(new Uint8Array())}`, doc)).toBe(false)
    expect(lostRowName('d/unreadable/snapshot-x-y', new Uint8Array([3]))).toBe('snapshot-x-y')
  })
})
