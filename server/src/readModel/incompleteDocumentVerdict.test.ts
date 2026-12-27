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

// Real Automerge histories, read by the real inspection, judged against the
// incident an earlier reading left.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { inspectStoredRows } from './storedDocumentState.mjs'
import { goneSince, judgeStoredDocument, type DocumentIncident, type StoredDocumentState } from './incompleteDocumentVerdict.js'

type Doc = Record<string, unknown>
/** base (a snapshot), then c[0]..c[n-1], each on the one before. */
function history(n: number) {
  let doc = A.from<Doc>({ a: 1 })
  const base = A.save(doc)
  const c: Uint8Array[] = []
  for (let i = 0; i < n; i += 1) { doc = A.change(doc, (d) => { d[`k${i}`] = i }); c.push(A.getLastLocalChange(doc)!) }
  return { base, c, hash: c.map((change) => A.decodeChange(change).hash!) }
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const cut = (bytes: Uint8Array) => bytes.subarray(0, bytes.length - 3)
/** Rows by the name automerge-repo gives an increment; `original`: what a damaged one was. */
const originals = new Map<string, string>()
const damage = (bytes: Uint8Array) => { const damaged = cut(bytes); originals.set(sha(damaged), sha(bytes)); return damaged }
const row = (data: Uint8Array, kind = 'incremental') => ({ key: `doc/${kind}/${originals.get(sha(data)) ?? sha(data)}`, data })
const lostName = (damaged: Uint8Array) => `incremental-${sha(damaged)}-${originals.get(sha(damaged))}`
function read(rows: Uint8Array[], aside: Uint8Array[] = [], lost: readonly string[] = []): StoredDocumentState {
  const { held, neededBy, fields: _fields, ...state } = inspectStoredRows(rows.map((data) => row(data)),
    aside.map((data) => ({ key: `doc/unreadable/${lostName(data)}`, data })), lost)
  const all = new Set(held)
  return { ...state, neededBy: new Map(Object.entries(neededBy)), holds: (hash) => all.has(hash) }
}
const incident = (seen: StoredDocumentState, accepted = false): DocumentIncident => ({
  missing: seen.missing, orphans: seen.orphans, heads: seen.heads,
  accepted: accepted ? { missing: seen.missing, orphans: seen.orphans, heads: seen.heads, unreadable: seen.unreadable } : null,
})

describe('what the rows hold', () => {
  it('names the missing change, who needs it, the orphans, and the damaged bytes by sha256', () => {
    const { base, c, hash } = history(4)
    expect(read([base, ...c])).toMatchObject({ heads: [hash[3]], missing: [], orphans: [], unreadable: [] })
    const holed = read([base, c[0]!, damage(c[1]!), c[2]!, c[3]!])
    expect(holed).toMatchObject({ heads: [hash[0]], missing: [hash[1]], orphans: [hash[2], hash[3]].sort(), unreadable: [lostName(cut(c[1]!))] })
    expect(holed.neededBy.get(hash[1]!)).toEqual([hash[2]])
    expect(holed.holds(hash[3]!)).toBe(true)
    expect(holed.holds(hash[1]!)).toBe(false)
  })

  it('finds the orphans a snapshot carries, as a restart reads them', () => {
    const { base, c, hash } = history(3)
    let doc = A.loadIncremental(A.load<Doc>(base), c[0]!)
    doc = A.loadIncremental(doc, c[2]!)
    expect(read([A.save(doc)])).toMatchObject({ heads: [hash[0]], missing: [hash[1]], orphans: [hash[2]] })
  })
})

describe('the verdict', () => {
  it('no incident: complete, or refused for what is wrong', () => {
    const { base, c } = history(3)
    expect(judgeStoredDocument(read([base, ...c]), null)).toEqual({ kind: 'complete', resolves: false })
    expect(judgeStoredDocument(read([base, c[0]!, c[2]!]), null)).toEqual({ kind: 'refused', reason: 'missing' })
    expect(judgeStoredDocument(read([base, c[0]!, damage(c[1]!)]), null)).toEqual({ kind: 'refused', reason: 'unreadable' })
  })

  it('accepted: served as it was accepted; the change comes back: complete, the incident ends', () => {
    const { base, c } = history(3)
    const seen = read([base, c[0]!, c[2]!])
    expect(judgeStoredDocument(seen, incident(seen, true))).toEqual({ kind: 'accepted', alsoMissing: [] })
    expect(judgeStoredDocument(read([base, ...c]), incident(seen, true))).toEqual({ kind: 'complete', resolves: true })
    expect(judgeStoredDocument(read([base, ...c]), incident(seen))).toEqual({ kind: 'complete', resolves: true })
  })

  it('B2: of three lost changes the last comes back, and the one behind it is named: still accepted', () => {
    const { base, c, hash } = history(5)
    const seen = read([base, c[0]!, c[4]!])
    expect(seen.missing).toEqual([hash[3]])
    const partly = read([base, c[0]!, c[3]!, c[4]!])
    expect(partly.missing).toEqual([hash[2]])
    expect(judgeStoredDocument(partly, incident(seen, true))).toEqual({ kind: 'accepted', alsoMissing: [hash[2]] })
  })

  it('a NEW hole after an acceptance is refused', () => {
    const { base, c } = history(3)
    const seen = read([base, c[0]!, c[2]!])
    const other = A.change(A.loadIncremental(A.load<Doc>(base, 'aa'), c[0]!), (d) => { d.b = 1 })
    const b1 = A.getLastLocalChange(other)!
    const b2 = A.getLastLocalChange(A.change(other, (d) => { d.b = 2 }))!
    expect(b1).not.toEqual(b2)
    expect(judgeStoredDocument(read([base, c[0]!, c[2]!, b2]), incident(seen, true))).toEqual({ kind: 'refused', reason: 'missing' })
  })

  it.each([['B3, accepted', true], ['N1, never accepted', false]])('%s: the orphan goes too, nothing is missing any more: refused', (_name, accepted) => {
    const { base, c } = history(3)
    const seen = read([base, c[0]!, c[2]!])
    const after = read([base, c[0]!])
    expect(after.missing).toEqual([])
    expect(judgeStoredDocument(after, incident(seen, accepted))).toEqual({ kind: 'refused', reason: 'lost_since' })
  })

  it('the loss hidden by a loss, accepted as it is: served, never whole; the changes come back: whole', () => {
    const { base, c, hash } = history(3)
    const seen = incident(read([base, c[0]!, c[2]!]))
    const after = read([base, c[0]!])
    const gone = goneSince(after, seen)
    expect(gone).toEqual([hash[1], hash[2]].sort())
    const taken = { ...seen, accepted: { missing: gone, orphans: [], heads: after.heads, unreadable: [] } }
    expect(judgeStoredDocument(after, taken)).toEqual({ kind: 'accepted', alsoMissing: [] })
    expect(judgeStoredDocument(read([base, ...c]), taken)).toEqual({ kind: 'complete', resolves: true })
  })

  it('accepted, then an accepted head goes while the hole stays: refused', () => {
    const { base, c } = history(3)
    const seen = read([base, c[0]!, c[2]!])
    expect(judgeStoredDocument(read([base, c[2]!]), incident(seen, true))).toMatchObject({ kind: 'refused' })
    const twoOrphans = history(4)
    const both = read([twoOrphans.base, twoOrphans.c[0]!, twoOrphans.c[2]!, twoOrphans.c[3]!])
    expect(judgeStoredDocument(read([twoOrphans.base, twoOrphans.c[0]!, twoOrphans.c[2]!]), incident(both, true)))
      .toEqual({ kind: 'refused', reason: 'lost_since' })
  })

  it('damaged last bytes, accepted: served, never whole, until their change is back', () => {
    const { base, c } = history(2)
    const aside = [damage(c[1]!)]
    const seen = read([base, c[0]!], aside)
    expect(judgeStoredDocument(seen, null)).toEqual({ kind: 'refused', reason: 'unreadable' })
    expect(judgeStoredDocument(seen, incident(seen, true))).toEqual({ kind: 'accepted', alsoMissing: [] })
    // The same bytes, in their place before a save set them aside.
    expect(judgeStoredDocument(read([base, c[0]!, damage(c[1]!)]), incident(seen, true))).toEqual({ kind: 'accepted', alsoMissing: [] })
    expect(judgeStoredDocument(read([base, ...c], aside), incident(seen, true))).toEqual({ kind: 'complete', resolves: true })
    // Other bytes damaged later are not covered by it.
    expect(judgeStoredDocument(read([base, damage(c[0]!)], aside), incident(seen, true))).toEqual({ kind: 'refused', reason: 'unreadable' })
  })

  it('damaged bytes an incident names never just vanish: refused until they are proven back', () => {
    const { base, c } = history(2)
    const damaged = damage(c[1]!)
    const seen = read([base, c[0]!, damaged])
    const gone = read([base, c[0]!], [], seen.unreadable)
    expect(gone.unreadable).toEqual([lostName(damaged)])
    expect(judgeStoredDocument(gone, incident(seen))).toEqual({ kind: 'refused', reason: 'unreadable' })
    expect(judgeStoredDocument(read([base, ...c], [], seen.unreadable), incident(seen))).toEqual({ kind: 'complete', resolves: true })
  })

  it('accepted, then more is lost of what was seen AFTER the acceptance: refused', () => {
    const { base, c, hash } = history(4)
    const before = read([base, c[0]!, c[2]!])
    const after = read([base, c[0]!, c[2]!, c[3]!])
    const open = { ...incident(after), accepted: incident(before, true).accepted }
    expect(judgeStoredDocument(after, open)).toEqual({ kind: 'accepted', alsoMissing: [] })
    expect(before.holds(hash[3]!)).toBe(false)
    expect(judgeStoredDocument(before, open)).toEqual({ kind: 'refused', reason: 'lost_since' })
  })

  it('a long history behind the one that is lost: an answer, not a stack overflow', () => {
    const orphans = Array.from({ length: 50_000 }, (_, at) => `o${at}`)
    const chain = (end: string[]) => new Map<string, string[]>([['X', ['o0']], ...orphans.map((orphan, at): [string, string[]] => [orphan, at + 1 < orphans.length ? [`o${at + 1}`] : end])])
    const held = new Set(orphans)
    const loss = { missing: ['M'], orphans: [], heads: [], unreadable: [] }
    const judge = (end: string[]) => judgeStoredDocument({ heads: [], missing: ['M', 'X'], neededBy: chain(end), orphans, unreadable: [], holds: (hash) => held.has(hash) }, { ...loss, accepted: loss })
    expect(judge([])).toEqual({ kind: 'refused', reason: 'missing' })
    expect(judge(['M'])).toEqual({ kind: 'accepted', alsoMissing: ['X'] })
  })

  it('a head seen earlier is gone and nothing misses it: refused; needed by an accepted change AND by another: refused', () => {
    const state = (over: Partial<StoredDocumentState>): StoredDocumentState => ({ heads: ['h'], missing: [], neededBy: new Map(), orphans: [], unreadable: [], holds: () => false, ...over })
    const loss = { missing: [] as string[], orphans: [], heads: ['gone'], unreadable: [] }
    expect(judgeStoredDocument(state({}), { ...loss, accepted: null })).toEqual({ kind: 'refused', reason: 'lost_since' })
    const accepted = { ...loss, missing: ['M'], heads: [] }
    const judge = (by: string[]) => judgeStoredDocument(state({ missing: ['X'], neededBy: new Map([['X', by]]) }), { ...accepted, accepted })
    expect(judge(['M'])).toEqual({ kind: 'accepted', alsoMissing: ['X'] })
    expect(judge(['M', 'other'])).toEqual({ kind: 'refused', reason: 'missing' })
  })

  it('two of the lost changes come back together, the one behind them not: still accepted', () => {
    const { base, c, hash } = history(5)
    const seen = read([base, c[0]!, c[4]!])
    const partly = read([base, c[0]!, c[2]!, c[3]!, c[4]!])
    expect(partly.missing).toEqual([hash[1]])
    expect(judgeStoredDocument(partly, incident(seen, true))).toEqual({ kind: 'accepted', alsoMissing: [hash[1]] })
  })

  it('bytes set aside whose change came back refuse nothing', () => {
    const { base, c } = history(3)
    expect(judgeStoredDocument(read([base, ...c], [damage(c[1]!)]), null)).toEqual({ kind: 'complete', resolves: false })
  })
})
