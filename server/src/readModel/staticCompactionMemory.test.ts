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
  STATIC_COMPACTION_MEMORY_MODEL as MODEL,
  judgeStaticCompactionMemory,
  type CompactionMemoryUsage,
  type StaticCompactionMemoryEstimate,
} from './staticCompactionMemory.js'

const MiB = 1024 ** 2
const GiB = 1024 ** 3

const estimate = (baseBytes: number, segmentBytes: number, more: Partial<StaticCompactionMemoryEstimate> = {}): StaticCompactionMemoryEstimate => ({
  documents: 1, baseBytes, segmentBytes, metaBytes: 0, largestBytes: 0, snapshotBytes: 0, metaDocumentId: 'meta', metaResident: true, ...more,
})

/** The streamed passes of the static-plane ageing measurement
 *: stored bytes as the estimator read them, and the growth each pass
 * measured over its start (wasm high-water; heap peak, garbage included). */
const STREAMED = [
  { point: 'd250, 8 segments', base: 8_089_706, segment: 6_389_789, largest: 808_782, snapshot: 18_796_470, wasmMiB: 249.3, heapMiB: 1160.0 },
  { point: 'post-pass-1, 8 segments', base: 18_639_899, segment: 6_327_252, largest: 794_347, snapshot: 18_386_073, wasmMiB: 227.0, heapMiB: 1410.6 },
  { point: 'first 3-year pass', base: 8_089_706, segment: 51_041_367, largest: 811_081, snapshot: 149_498_083, wasmMiB: 334.9, heapMiB: 1443.3 },
  { point: 'mid-rate 3-year pass', base: 8_089_706, segment: 51_001_196, largest: 811_030, snapshot: 149_240_120, wasmMiB: 457.0, heapMiB: 1918.2 },
  { point: 'post-pass-1, 64 segments', base: 18_639_899, segment: 51_336_366, largest: 815_799, snapshot: 149_577_270, wasmMiB: 488.6, heapMiB: 1503.8 },
  { point: 'post-pass-1, 64 segments (rerun)', base: 18_639_899, segment: 51_336_366, largest: 815_799, snapshot: 149_577_270, wasmMiB: 382.9, heapMiB: 1541.7 },
]
const POST_PASS_1 = estimate(18_639_899, 51_336_366, { largestBytes: 815_799, snapshotBytes: 149_577_270, metaBytes: 1_232_697 })

/** Where the post-pass-1 pass started, default heap: it applied. */
const atPostPass1: CompactionMemoryUsage = { wasmBytes: 385.7 * MiB, heapUsedBytes: 1343.5 * MiB, heapLimitBytes: 4144 * MiB }

describe('the in-process compaction memory guard', () => {
  it('predicts at least the wasm and heap every measured streamed pass grew by', () => {
    const roomy: CompactionMemoryUsage = { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }
    for (const point of STREAMED) {
      const judged = judgeStaticCompactionMemory(estimate(point.base, point.segment, { largestBytes: point.largest, snapshotBytes: point.snapshot }), roomy)
      expect(judged.predictedWasmBytes, point.point).toBeGreaterThanOrEqual(point.wasmMiB * MiB)
      expect(judged.predictedHeapBytes, point.point).toBeGreaterThanOrEqual(point.heapMiB * MiB)
    }
  })

  it('lets the 3-year pass that ran out of wasm before streaming through, at the default heap', () => {
    const judged = judgeStaticCompactionMemory(POST_PASS_1, atPostPass1)
    expect(judged.fits).toBe(true)
    expect(judged.reason).toContain('predicted wasm 526 MiB for 3198 MiB free')
    expect(judged.reason).toContain('predicted heap 1971 MiB for 2289 MiB free')
  })

  it('refuses a pass in a process whose heap is already too full, and says why', () => {
    const busy: CompactionMemoryUsage = { ...atPostPass1, heapUsedBytes: 1700 * MiB }
    const judged = judgeStaticCompactionMemory(POST_PASS_1, busy)
    expect(judged.fits).toBe(false)
    expect(judged.reason).toContain('predicted heap 1971 MiB for 1932 MiB free')
    expect(judged.reason).toContain('run it out of process')
  })

  it('counts the margin on each budget, and refuses one byte past either', () => {
    const one = estimate(1, 0)
    const wasmNeed = MODEL.wasmFixedBytes + MODEL.wasmPerStoredByte
    const wasmAt = (free: number): CompactionMemoryUsage => ({
      wasmBytes: MODEL.wasmCeilingBytes - MODEL.marginBytes - free, heapUsedBytes: 0, heapLimitBytes: 64 * GiB,
    })
    expect(judgeStaticCompactionMemory(one, wasmAt(wasmNeed)).fits).toBe(true)
    expect(judgeStaticCompactionMemory(one, wasmAt(wasmNeed - 1)).fits).toBe(false)
    const heapAt = (free: number): CompactionMemoryUsage => ({
      wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: MODEL.marginBytes + free,
    })
    expect(judgeStaticCompactionMemory(one, heapAt(MODEL.heapFixedBytes)).fits).toBe(true)
    expect(judgeStaticCompactionMemory(one, heapAt(MODEL.heapFixedBytes - 1)).fits).toBe(false)
  })

  it('counts the replay of a ModelMeta the live repo does not hold, and an unknown residency as not held', () => {
    const roomy: CompactionMemoryUsage = { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }
    const held = judgeStaticCompactionMemory(POST_PASS_1, roomy)
    const replayed = judgeStaticCompactionMemory({ ...POST_PASS_1, metaResident: false }, roomy)
    const unknown = judgeStaticCompactionMemory({ ...POST_PASS_1, metaResident: undefined }, roomy)
    expect(replayed.predictedWasmBytes - held.predictedWasmBytes).toBe(1_232_697 * MODEL.wasmPerMetaReplayByte)
    expect(unknown.predictedWasmBytes).toBe(replayed.predictedWasmBytes)
    expect(replayed.reason).toContain('the ModelMeta (1 MiB) to replay')
    // At the post-pass-1 start, the replay does not fit beside the pass (1 003 MiB measured).
    expect(judgeStaticCompactionMemory({ ...POST_PASS_1, metaResident: false }, { ...atPostPass1, wasmBytes: 2600 * MiB }).fits).toBe(false)
  })

  it('judges the largest single document when it outweighs the sum (architect lens Q4)', () => {
    const roomy: CompactionMemoryUsage = { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }
    const oneHuge = judgeStaticCompactionMemory(estimate(30_000_000, 0, { largestBytes: 30_000_000 }), roomy)
    expect(oneHuge.predictedWasmBytes).toBe(MODEL.wasmFixedBytes + 30_000_000 * MODEL.wasmPerLargestByte)
  })

  it('grows the heap prediction with P\'s snapshots', () => {
    const roomy: CompactionMemoryUsage = { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }
    const tenTimes = judgeStaticCompactionMemory({ ...POST_PASS_1, snapshotBytes: 1_495_772_700 }, roomy)
    expect(tenTimes.predictedHeapBytes).toBe(MODEL.heapFixedBytes + 1_495_772_700 * MODEL.heapPerSnapshotByte)
    expect(judgeStaticCompactionMemory({ ...POST_PASS_1, snapshotBytes: 1_495_772_700 }, atPostPass1).fits).toBe(false)
  })

  it('grows the wasm prediction with stored bases and segments alike, never with the ModelMeta', () => {
    const usage: CompactionMemoryUsage = { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }
    const bases = judgeStaticCompactionMemory(estimate(1_000_000, 0), usage)
    const segments = judgeStaticCompactionMemory(estimate(0, 1_000_000), usage)
    const meta = judgeStaticCompactionMemory(estimate(0, 0, { metaBytes: 1_000_000 }), usage)
    expect(bases.predictedWasmBytes).toBe(MODEL.wasmFixedBytes + 1_000_000 * MODEL.wasmPerStoredByte)
    expect(segments.predictedWasmBytes).toBe(bases.predictedWasmBytes)
    expect(meta.predictedWasmBytes).toBe(MODEL.wasmFixedBytes)
  })

  it('refuses when the wasm level is unknown (the gauge was not installed), and says so', () => {
    const judged = judgeStaticCompactionMemory(estimate(1, 0), { wasmBytes: null, heapUsedBytes: 0, heapLimitBytes: 64 * GiB })
    expect(judged.fits).toBe(false)
    expect(judged.reason).toContain('UNKNOWN wasm level (gauge not installed)')
  })

  it('refuses a model it cannot evaluate rather than letting the pass through', () => {
    const broken = { ...MODEL, wasmPerStoredByte: Number.NaN }
    expect(judgeStaticCompactionMemory(estimate(1, 0), { wasmBytes: 0, heapUsedBytes: 0, heapLimitBytes: 64 * GiB }, broken).fits).toBe(false)
  })

  it('pins the fitted figures and the wasm32 ceiling as literals', () => {
    expect(MODEL).toMatchObject({
      wasmFixedBytes: 192 * MiB, wasmPerStoredByte: 5, wasmPerLargestByte: 100, wasmPerMetaReplayByte: 900,
      heapFixedBytes: 1400 * MiB, heapPerSnapshotByte: 4, wasmCeilingBytes: 4 * GiB, marginBytes: 512 * MiB,
    })
  })
})
