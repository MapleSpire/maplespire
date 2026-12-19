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

/** QA11: the forward_unlisted line, its count and its throttle. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import type { Pool } from 'pg'

import { buildFencedChangeForwarder } from './fencedForward.js'

type Objects = { objects: Record<string, { id: string; name: string }> }

/** A change-carrying sync message with `count` changes the server does not hold. */
const message = (count: number): Uint8Array => {
  const baseline = A.from<Objects>({ objects: { o1: { id: 'o1', name: 'zero' } } })
  let writer = A.clone(baseline)
  for (let index = 0; index < count; index += 1) {
    writer = A.change(writer, (doc) => { doc.objects.o1.name = `n${index}` })
  }
  return A.encodeSyncMessage({ heads: A.getHeads(writer), need: [], have: [], changes: A.getChanges(baseline, writer) })
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

/** Lists nothing, except a document named in `ambiguous` (two allow-list rows). */
const unlistedPool = (ambiguous: Set<string> = new Set()): Pool => ({
  query: async (_sql: string, params: unknown[]) => {
    const id = String(params?.[0])
    if (ambiguous.has(id)) {
      ambiguous.delete(id)
      const row = { landscape_id: 'l', version_id: 'v', kind: 'model' }
      return { rows: [row, row], rowCount: 2 }
    }
    return { rows: [], rowCount: 0 }
  },
  connect: async () => { throw new Error('no transaction for an unlisted document') },
}) as unknown as Pool

const build = (pool: Pool, logged: Array<Record<string, unknown>>) => buildFencedChangeForwarder({
  pool, onRecorded: () => { throw new Error('nothing is recorded') }, log: (line) => logged.push(line), retryDelayMs: 1,
  authorize: async () => true,
})
const unlisted = (logged: Array<Record<string, unknown>>) => logged.filter((line) => line.event === 'sync.baseline_fence.forward_unlisted')

describe('QA11 forward_unlisted', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('logs the exact number of changes the fence dropped', async () => {
    const logged: Array<Record<string, unknown>> = []
    build(unlistedPool(), logged)({ peerId: 'p', documentId: 'd', data: message(3) })
    await flush()
    expect(unlisted(logged).map((line) => line.changes)).toEqual([3])
  })

  it('throttles per DOCUMENT: one peer on two documents logs both; two peers on one document log once', async () => {
    const logged: Array<Record<string, unknown>> = []
    const forward = build(unlistedPool(), logged)
    forward({ peerId: 'p', documentId: 'a', data: message(1) })
    await flush()
    forward({ peerId: 'p', documentId: 'b', data: message(1) })
    await flush()
    forward({ peerId: 'q', documentId: 'a', data: message(1) })
    await flush()
    expect(unlisted(logged).map((line) => [line.documentId, line.peerId])).toEqual([['a', 'p'], ['b', 'p']])
  })

  it('the window is a minute: silent at 59 s, logged again at 61 s', async () => {
    let now = 1_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const logged: Array<Record<string, unknown>> = []
    const forward = build(unlistedPool(), logged)
    forward({ peerId: 'p', documentId: 'd', data: message(1) })
    await flush()
    now += 59_000
    forward({ peerId: 'p', documentId: 'd', data: message(1) })
    await flush()
    expect(unlisted(logged)).toHaveLength(1)
    now += 2_000
    forward({ peerId: 'p', documentId: 'd', data: message(1) })
    await flush()
    expect(unlisted(logged)).toHaveLength(2)
  })

  it('an earlier line of another outcome on the same document does not silence it', async () => {
    const logged: Array<Record<string, unknown>> = []
    const forward = build(unlistedPool(new Set(['d'])), logged)
    forward({ peerId: 'p', documentId: 'd', data: message(1) })
    await flush()
    forward({ peerId: 'p', documentId: 'd', data: message(1) })
    await flush()
    expect(logged.map((line) => line.event)).toEqual(['sync.baseline_fence.forward_ambiguous', 'sync.baseline_fence.forward_unlisted'])
  })
})
