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
import {
  planStaticBaselineCompaction,
  staticCompactionDigest,
  type StaticCompactionSegmentFacts,
} from './staticBaselineCompaction.js'

/** `S` a sealed product (10 entities), `u` an unsealed segment (3), `!` a
 * sealed one that is blocked, `H` the head. Ids are the position. */
function chain(shape: string) {
  const segments = new Map<string, StaticCompactionSegmentFacts>()
  const listed: string[] = []
  let current: string | undefined
  ;[...shape].forEach((kind, at) => {
    const id = `${kind}${at}`
    listed.push(id)
    if (kind === 'H') current = id
    segments.set(id, {
      entities: kind === 'u' ? 3 : 10,
      revision: at,
      acknowledged: at,
      blocker: kind === '!' ? 'unprojected' : null,
    })
  })
  return { listed, current, segments }
}

const plan = (shape: string, options: { minSealed?: number; entryBudget?: number } = {}) =>
  planStaticBaselineCompaction({ ...chain(shape), sealedAt: 10, minSealed: 2, entryBudget: 1_000, ...options })

describe('planStaticBaselineCompaction — the oldest prefix of sealed products', () => {
  it('takes the sealed products from the oldest end and leaves the open tail and the head', () => {
    const result = plan('SSSuuH')
    expect(result.prefix).toEqual(['S0', 'S1', 'S2'])
    expect(result.remaining).toEqual(['u3', 'u4', 'H5'])
    expect(result.entries).toBe(30)
    expect(result.skippedReason).toBeNull()
  })

  it('carries an unsealed segment that sits BELOW a sealed one: skipping it would move older values above newer ones', () => {
    expect(plan('SuSSuH').prefix).toEqual(['S0', 'u1', 'S2', 'S3'])
    expect(plan('uSSH').prefix).toEqual(['u0', 'S1', 'S2'])
  })

  it('never takes the write head, even one that is large and listed first', () => {
    const facts = chain('SSS')
    const result = planStaticBaselineCompaction({ ...facts, current: 'S0', sealedAt: 10, minSealed: 2, entryBudget: 1_000 })
    expect(result.prefix).toEqual(['S1', 'S2'])
    expect(result.remaining).toEqual(['S0'])
  })

  it('stops at the first blocked segment and names it; nothing above it is taken', () => {
    const result = plan('SS!SSH')
    expect(result.prefix).toEqual(['S0', 'S1'])
    expect(result.blockedBy).toEqual({ documentId: '!2', reason: 'unprojected' })
    const none = plan('!SSSH')
    expect(none.prefix).toEqual([])
    expect(none.skippedReason).toBe('blocked')
    expect(none.blockedBy).toEqual({ documentId: '!0', reason: 'unprojected' })
  })

  it('a blocker in the open tail above the last sealed product is not reported', () => {
    const facts = chain('SSuH')
    facts.segments.set('u2', { entities: 3, revision: 1, acknowledged: 1, blocker: 'unprojected' })
    const result = planStaticBaselineCompaction({ ...facts, sealedAt: 10, minSealed: 2, entryBudget: 1_000 })
    expect(result.prefix).toEqual(['S0', 'S1'])
    expect(result.blockedBy).toBeNull()
  })

  it('a listed segment with no facts blocks: its content is not known', () => {
    const facts = chain('SSSH')
    facts.segments.delete('S1')
    const result = planStaticBaselineCompaction({ ...facts, sealedAt: 10, minSealed: 2, entryBudget: 1_000 })
    expect(result.prefix).toEqual(['S0'])
    expect(result.blockedBy).toEqual({ documentId: 'S1', reason: 'no-row' })
  })

  it('waits for `minSealed` sealed products, counted over the whole retired chain', () => {
    expect(plan('SSH', { minSealed: 3 })).toMatchObject({ prefix: [], skippedReason: 'below-threshold', sealed: 2 })
    expect(plan('SSSH', { minSealed: 3 }).prefix).toHaveLength(3)
    // Past the threshold, a blocker after the first product does not park the pass.
    expect(plan('S!SH', { minSealed: 3 }).prefix).toEqual(['S0'])
    // A sealed write head is not a retired product.
    const facts = chain('SS')
    expect(planStaticBaselineCompaction({ ...facts, current: 'S1', sealedAt: 10, minSealed: 2, entryBudget: 1_000 }).skippedReason)
      .toBe('below-threshold')
  })

  it('bounds one pass by entries, ends on a sealed product, and always takes the first one', () => {
    expect(plan('SSSSH', { entryBudget: 20 }).prefix).toEqual(['S0', 'S1'])
    expect(plan('SSSSH', { entryBudget: 29 }).prefix).toEqual(['S0', 'S1'])
    // 10 + 3 fits 15 but ends on an unsealed segment: the prefix stops at the product.
    expect(plan('SuSSH', { entryBudget: 15 }).prefix).toEqual(['S0'])
    // An oversized first product (a bulk import) would otherwise never leave the chain.
    expect(plan('SSSH', { entryBudget: 1 }).prefix).toEqual(['S0'])
    expect(plan('uuSSH', { entryBudget: 1 }).prefix).toEqual(['u0', 'u1', 'S2'])
  })

  it('refuses a ModelMeta that names no head, or one its own list does not carry', () => {
    const facts = chain('SSSH')
    const options = { sealedAt: 10, minSealed: 2, entryBudget: 1_000 }
    expect(planStaticBaselineCompaction({ ...facts, current: undefined, ...options }))
      .toMatchObject({ prefix: [], skippedReason: 'no-current-head' })
    expect(planStaticBaselineCompaction({ ...facts, current: 'elsewhere', ...options }))
      .toMatchObject({ prefix: [], skippedReason: 'head-not-listed' })
  })

  it('a duplicated id counts once', () => {
    const facts = chain('SSH')
    const result = planStaticBaselineCompaction({
      ...facts, listed: ['S0', 'S0', 'S1', 'H2'], sealedAt: 10, minSealed: 2, entryBudget: 1_000,
    })
    expect(result.prefix).toEqual(['S0', 'S1'])
    expect(result.entries).toBe(20)
  })

  it('OFFLINE SAFETY OF THE ORDER: baseline then prefix then remaining gives the same winner as the whole chain', () => {
    // Every shape of five retired segments over the three kinds: the property
    // a compaction rests on, whatever the plan chose.
    const kinds = ['S', 'u', '!']
    for (let code = 0; code < 3 ** 5; code += 1) {
      let shape = ''
      for (let at = 0, rest = code; at < 5; at += 1, rest = Math.floor(rest / 3)) shape += kinds[rest % 3]
      const facts = chain(`${shape}H`)
      const result = planStaticBaselineCompaction({ ...facts, sealedAt: 10, minSealed: 1, entryBudget: 25 })
      expect([...result.prefix, ...result.remaining], shape).toEqual(facts.listed)
      expect(result.prefix.some((id) => id.startsWith('!')), shape).toBe(false)
      if (result.prefix.length) expect(result.prefix.at(-1), shape).toMatch(/^S/)
    }
  })
})

describe('staticCompactionDigest', () => {
  const base = {
    workspace: { landscapeId: 'l', versionId: 'v' },
    mark: 'm1',
    seedId: 's1',
    segments: [
      { collection: 'object' as const, documentId: 'a', entities: 1, revision: 1, acknowledged: 1 },
      { collection: 'object' as const, documentId: 'b', entities: 2, revision: 2, acknowledged: 2 },
    ],
  }
  it('moves with the order, a revision, an entity count, the mark and the seed; null when nothing is taken', () => {
    const digest = staticCompactionDigest(base)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(staticCompactionDigest({ ...base })).toBe(digest)
    const moved = [
      { ...base, mark: 'm2' },
      { ...base, seedId: 's2' },
      { ...base, workspace: { landscapeId: 'l', versionId: 'w' } },
      { ...base, segments: [...base.segments].reverse() },
      { ...base, segments: [{ ...base.segments[0]!, revision: 9 }, base.segments[1]!] },
      { ...base, segments: [{ ...base.segments[0]!, entities: 9 }, base.segments[1]!] },
      { ...base, segments: [{ ...base.segments[0]!, acknowledged: 9 }, base.segments[1]!] },
      { ...base, segments: [{ ...base.segments[0]!, collection: 'connection' as const }, base.segments[1]!] },
    ].map(staticCompactionDigest)
    expect(new Set([digest, ...moved]).size).toBe(9)
    expect(staticCompactionDigest({ ...base, segments: [] })).toBeNull()
  })
})
