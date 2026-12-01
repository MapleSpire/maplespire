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
 * T-SUM-1 milestone B: the re-homing of a fenced registry
 * document adopts only what THIS browser's actors wrote, read from the
 * document's CHANGES. A stale local copy also lists entries another writer
 * created (and maybe deleted since); adopting those would resurrect them.
 *
 * Milestone C: and only what those actors wrote AFTER the frontier
 * the server last acknowledged (`since`). An own entry the server already
 * held, and another writer deleted since, must stay deleted; a nested edit of
 * an entry (no put of the key) is `edited`, never `created`.
 */

import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { ownRegistryKeys } from './bridge'

type Shard = { diagrams: Record<string, { id: string; name: string; docUrl: string }> }
const meta = (id: string, name = id) => ({ id, name, docUrl: `automerge:${id}` })
const SERVER = '00000000000000000000000000000aaa'
const BROWSER = '00000000000000000000000000000bbb'

describe('ownRegistryKeys', () => {
  it('names only the entries this browser put, edited or deleted — never another writer\'s', () => {
    let server = A.from<Shard>({ diagrams: { theirs: meta('theirs'), renamedByMe: meta('renamedByMe'), deletedByMe: meta('deletedByMe') } }, { actor: SERVER })
    let browser = A.clone(server, { actor: BROWSER })
    const since = A.getHeads(browser)
    browser = A.change(browser, (doc) => {
      doc.diagrams.mine = meta('mine')
      doc.diagrams.renamedByMe.name = 'offline rename'
      delete doc.diagrams.deletedByMe
    })
    server = A.change(server, (doc) => { doc.diagrams.alsoTheirs = meta('alsoTheirs') })
    const merged = A.merge(browser, server)

    const own = ownRegistryKeys(merged, new Set([BROWSER]), since)!

    expect([...own.created].sort()).toEqual(['mine'])
    expect([...own.edited].sort()).toEqual(['renamedByMe'])
    expect([...own.deleted]).toEqual(['deletedByMe'])
  })

  it('with no own writer, nothing is adopted', () => {
    const doc = A.from<Shard>({ diagrams: { a: meta('a') } }, { actor: SERVER })
    const own = ownRegistryKeys(doc, new Set([BROWSER]), [])!
    expect(own.created.size + own.edited.size + own.deleted.size).toBe(0)
  })

  it('B2: an own entry the server ACKNOWLEDGED (before `since`) is not this browser\'s pending work — even under the same actor', () => {
    // Online: this tab creates X; the server acknowledges these heads.
    let browser = A.from<Shard>({ diagrams: {} }, { actor: BROWSER })
    browser = A.change(browser, (doc) => { doc.diagrams.acked = meta('acked') })
    const acknowledged = A.getHeads(browser)
    // Offline, same tab, same actor: Y, and a rename of X.
    browser = A.change(browser, (doc) => {
      doc.diagrams.offline = meta('offline')
      doc.diagrams.acked.name = 'offline rename'
    })

    const own = ownRegistryKeys(browser, new Set([BROWSER]), acknowledged)!

    expect([...own.created]).toEqual(['offline'])
    expect([...own.edited]).toEqual(['acked'])
    expect(own.deleted.size).toBe(0)
  })

  it('B2: a whole-entry put over an existing key (a re-creation, an undo) is `created`', () => {
    let browser = A.from<Shard>({ diagrams: { x: meta('x') } }, { actor: BROWSER })
    const acknowledged = A.getHeads(browser)
    browser = A.change(browser, (doc) => { doc.diagrams.x = meta('x', 'put again') })
    const own = ownRegistryKeys(browser, new Set([BROWSER]), acknowledged)!
    expect([...own.created]).toEqual(['x'])
    expect(own.edited.size).toBe(0)
  })

  it('B2: a frontier this copy does not hold answers null — nothing may be adopted or forgotten', () => {
    const doc = A.from<Shard>({ diagrams: { a: meta('a') } }, { actor: BROWSER })
    expect(ownRegistryKeys(doc, new Set([BROWSER]), ['ab'.repeat(32)])).toBeNull()
  })

  it('an ABSENT frontier (a ledger an older build persisted) falls back to every own change: the milestone B rule', () => {
    let doc = A.from<Shard>({ diagrams: { theirs: meta('theirs') } }, { actor: SERVER })
    doc = A.change(A.clone(doc, { actor: BROWSER }), (draft) => { draft.diagrams.mine = meta('mine') })
    for (const absent of [null, undefined]) {
      const own = ownRegistryKeys(doc, new Set([BROWSER]), absent)!
      expect([...own.created]).toEqual(['mine'])
    }
  })
})
