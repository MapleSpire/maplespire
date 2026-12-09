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

// the capacity harness (4): the knee/progressive classifier against the archived §5undecies
// series (it must say FALAISE), a noisy flat series (PASS), an empty population
// and a missing sample (VOID) — and one series sitting EXACTLY on each
// threshold, so a mutant of k, of the budget comparison, of the 3 x budget
// ceiling or of rho flips a verdict instead of hiding behind the other three
// conditions, all of which the archived series also fails.

import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyDimension, isRed, KNEE_DEFAULTS, medianOf } from './capacityKnee.mjs'

const LATENCY_BUDGETS = {
  // the capacity bench (0), budgets PROPOSED: edit latency seen by another client.
  'editLatency.p50': { budget: 250, latency: true },
  'editLatency.p99': { budget: 1_000, latency: true },
}

const sample = (p50, p99, { rho = 0.1, lostEdits = 0, divergence = false } = {}) => ({
  metrics: { 'editLatency.p50': p50, 'editLatency.p99': p99 },
  rho,
  lostEdits,
  divergence,
})

/**
 * The internal diagram-peer tier table (18/08/2026): one diagram, 5/25/50/100 peers, 4 runs a tier. The
 * section publishes the MEDIAN and the RANGE of each quantile, not the four
 * runs, so each tier is rebuilt as three samples (min, median, max) — whose
 * lower median IS the published median. rho is the tier's published
 * CPU / 30 s; the 100-peer tier had 1 divergence in 4 runs. No lost edit is
 * published, so none is invented.
 */
function undeciesSeries() {
  const tier = (load, p50, p99, rho, divergedSamples = 0) => ({
    load,
    samples: [0, 1, 2].map((i) => sample(p50[i], p99[i], { rho, divergence: i < divergedSamples })),
  })
  return [
    tier(5, [4.18, 4.6, 4.76], [12.07, 12.3, 16.71], 0.007),
    tier(25, [6.30, 6.4, 6.44], [17.83, 20.3, 394.81], 0.116),
    tier(50, [15.66, 16.7, 19.87], [107.6, 114.9, 210.7], 0.5),
    tier(100, [13_777, 14_079, 14_702], [42_495, 44_376, 44_376], 2.12, 1),
  ]
}

/** A PASSing series whose every condition can be pushed onto its threshold:
 *  first red at load 80 (p99 1 200 >= 1 000), ratios 2 / 2 / 3, rho 0.8. */
function progressive({ lastP99 = 1_200, rhoAtRed = 0.8, thirdP99 = 400, lostAt80 = 0, divergeAt80 = false } = {}) {
  const tier = (load, p99, opts) => ({ load, samples: [0, 1, 2].map(() => sample(50, p99, opts)) })
  return [
    tier(10, 100),
    tier(20, 200),
    tier(40, thirdP99),
    tier(80, lastP99, { rho: rhoAtRed, lostEdits: lostAt80, divergence: divergeAt80 }),
  ]
}

const classify = (tiers, budgets = LATENCY_BUDGETS, options = {}) => classifyDimension({ dimension: 'test', tiers, budgets, options })

test('the archived §5undecies series is a CLIFF, and every one of its four reasons is named', () => {
  const verdict = classify(undeciesSeries())
  assert.equal(verdict.verdict, 'FALAISE')
  assert.equal(verdict.firstRedTier, 100)
  assert.deepEqual(verdict.firstYieldingMetric, ['editLatency.p50', 'editLatency.p99'])
  assert.equal(verdict.stableCapacity, 50)
  assert.deepEqual(verdict.failedConditions, ['i', 'ii', 'iii', 'iv'])
  // (i) is broken at 25 -> 50 already (p99 20.3 -> 114.9 ms, x5.66), BEFORE
  // the knee: a cliff, not a slope, which is what the section concluded.
  const broken = verdict.conditions.i.checks.filter((c) => !c.ok)
  assert.ok(broken.some((c) => c.from === 25 && c.to === 50 && c.metric === 'editLatency.p99' && c.latencyRatio > 5.6))
  assert.equal(verdict.conditions.iii.rho, 2.12)
  // 5 -> 25 is a x5 load step, so it is NOT a ratio check.
  assert.ok(!verdict.conditions.i.checks.some((c) => c.from === 5))
  assert.ok(verdict.bisectPairs.some((p) => p.from === 50 && p.to === 100))
})

test('a noisy FLAT series is PASS, with no knee and the whole range as capacity', () => {
  // A fixed pseudo-random sequence (no Math.random: a test that can draw its
  // own pass is not a test).
  let state = 7
  const noise = () => { state = (state * 48_271) % 2_147_483_647; return state / 2_147_483_647 }
  const tiers = [5, 10, 20, 40, 80].map((load) => ({
    load,
    samples: [0, 1, 2, 3].map(() => sample(20 + 10 * noise(), 40 + 20 * noise(), { rho: 0.05 + 0.1 * noise() })),
  }))
  const verdict = classify(tiers)
  assert.equal(verdict.verdict, 'PASS', verdict.reasons.join('; '))
  assert.equal(verdict.firstRedTier, null)
  assert.equal(verdict.stableCapacity, 80)
  assert.equal(verdict.conditions.ii.vacuous, true)
  assert.equal(verdict.conditions.iii.vacuous, true)
  assert.ok(verdict.conditions.i.checks.length > 0, 'the ratio condition must actually have been evaluated')
})

test('VOID: an empty population, a tier without samples, too few samples, a missing metric, a missing rho', () => {
  assert.equal(classify([]).verdict, 'VOID')
  assert.equal(classify(undefined).verdict, 'VOID')
  assert.equal(classify([{ load: 5, samples: [] }]).verdict, 'VOID')
  const twoSamples = progressive()
  twoSamples[1].samples.pop()
  assert.equal(classify(twoSamples).verdict, 'VOID')
  assert.match(classify(twoSamples).reasons[0], /fewer than the 3/)
  const missing = progressive()
  delete missing[2].samples[1].metrics['editLatency.p99']
  const verdict = classify(missing)
  assert.equal(verdict.verdict, 'VOID')
  assert.match(verdict.reasons[0], /missing sample/)
  const noRho = progressive()
  noRho[3].samples[0].rho = null
  assert.equal(classify(noRho).verdict, 'VOID')
  const noWitness = progressive()
  delete noWitness[0].samples[0].divergence
  assert.equal(classify(noWitness).verdict, 'VOID')
  // The archived cliff with one sample missing is VOID, not FALAISE: missing
  // data is never a result, in either direction.
  const cliff = undeciesSeries()
  cliff[3].samples[2].metrics['editLatency.p50'] = Number.NaN
  assert.equal(classify(cliff).verdict, 'VOID')
  assert.equal(classify(progressive(), {}).verdict, 'VOID')
  const unordered = progressive()
  unordered[2].load = 15
  assert.equal(classify(unordered).verdict, 'VOID')
})

test('the green control: the progressive series passes every condition', () => {
  const verdict = classify(progressive())
  assert.equal(verdict.verdict, 'PASS', verdict.reasons.join('; '))
  assert.equal(verdict.firstRedTier, 80)
  assert.equal(verdict.stableCapacity, 40)
  assert.deepEqual(verdict.firstYieldingMetric, ['editLatency.p99'])
})

test('k: a x3 median step is progressive, a x3.2 step is a cliff (the threshold, from both sides)', () => {
  // 400 -> 1 200 is exactly x3 in the control above.
  assert.equal(classify(progressive({ lastP99: 1_200 })).conditions.i.ok, true)
  const over = classify(progressive({ lastP99: 1_280 }))
  assert.equal(over.verdict, 'FALAISE')
  assert.deepEqual(over.failedConditions, ['i'])
  // And a gentler k is honoured — the option is read, not shadowed.
  assert.equal(classify(progressive(), LATENCY_BUDGETS, { k: 2.5 }).verdict, 'FALAISE')
})

test('the load-ratio guard: a x2 load step is compared, a x2.5 one is not', () => {
  // 20 -> 50 is x2.5: a x5 latency jump there is not condition (i)'s to
  // compare — but it is a cliff the grid cannot see, so the verdict is VOID
  // pending bisection, never PASS (§(5): "localisée par la bissection").
  const tiers = [
    { load: 20, samples: [0, 1, 2].map(() => sample(50, 100)) },
    { load: 50, samples: [0, 1, 2].map(() => sample(50, 500)) },
  ]
  const skipped = classify(tiers)
  assert.equal(skipped.verdict, 'VOID')
  assert.equal(skipped.conditions.i.vacuous, true)
  assert.equal(skipped.pendingBisection.length, 1)
  assert.match(skipped.reasons.join(), /pending bisection/)
  // a x2.5 step with a flat latency is PASS, and (i) says it compared nothing
  const flat = [
    { load: 20, samples: [0, 1, 2].map(() => sample(50, 100)) },
    { load: 50, samples: [0, 1, 2].map(() => sample(50, 120)) },
  ]
  assert.equal(classify(flat).verdict, 'PASS')
  assert.equal(classify(flat).conditions.i.vacuous, true)
  tiers[1].load = 40
  assert.equal(classify(tiers).verdict, 'FALAISE')
})

test('budget: a value EQUAL to the budget is red, and one sample is enough to place the knee', () => {
  assert.equal(isRed(1_000, 1_000), true)
  assert.equal(isRed(999.99, 1_000), false)
  const tiers = progressive({ lastP99: 900, thirdP99: 400 })
  assert.equal(classify(tiers).firstRedTier, null)
  tiers[2].samples[2].metrics['editLatency.p99'] = 1_000
  const verdict = classify(tiers)
  assert.equal(verdict.firstRedTier, 40, 'one sample at the budget places the knee, the median does not have to')
  assert.equal(verdict.stableCapacity, 20)
  // The budget is read from the table, not a constant: a tighter one moves the knee.
  assert.equal(classify(progressive(), { 'editLatency.p99': { budget: 200, latency: true } }).firstRedTier, 20)
})

test('rho: 0.99 at the first red tier passes, 1.0 does not; rho elsewhere is not read', () => {
  assert.equal(classify(progressive({ rhoAtRed: 0.99 })).verdict, 'PASS')
  const saturated = classify(progressive({ rhoAtRed: 1 }))
  assert.equal(saturated.verdict, 'FALAISE')
  assert.deepEqual(saturated.failedConditions, ['iii'])
  // A saturated tier BEFORE the knee is not condition (iii)'s reading.
  const early = progressive()
  early[1].samples.forEach((s) => { s.rho = 5 })
  assert.equal(classify(early).verdict, 'PASS')
})

test('the 3 x budget ceiling at the first red tier: exactly 3x passes, above fails', () => {
  // 10 -> 25 is a x2.5 load step, so condition (i) does not compare it and
  // (ii) is the only condition the second tier can break.
  const budgets = { 'editLatency.p99': { budget: 1_000, latency: true } }
  const series = (redValue) => [
    { load: 10, samples: [0, 1, 2].map(() => sample(50, 999)) },
    { load: 25, samples: [0, 1, 2].map(() => sample(50, redValue)) },
  ]
  // k raised so (i)'s bisection rule stays out of the way of (ii).
  const atCeiling = classify(series(3_000), budgets, { k: 10 })
  assert.equal(atCeiling.firstRedTier, 25)
  assert.equal(atCeiling.verdict, 'PASS', '3 000 is AT 3 x 1 000, which (ii) allows')
  const over = classify(series(3_001), budgets, { k: 10 })
  assert.equal(over.verdict, 'FALAISE')
  assert.deepEqual(over.failedConditions, ['ii'])
  assert.equal(classify(series(3_001), budgets, { k: 10, maxBudgetMultiple: 3.5 }).verdict, 'PASS')
})

test('integrity: a lost edit or a divergence up to the tier after the knee is a cliff, beyond it is not read', () => {
  assert.deepEqual(classify(progressive({ lostAt80: 1 })).failedConditions, ['iv'])
  assert.deepEqual(classify(progressive({ divergeAt80: true })).failedConditions, ['iv'])
  // Knee at 80: the condition reads through 160, and 320 is beyond its reach.
  const tiers = progressive()
  tiers.push({ load: 160, samples: [0, 1, 2].map(() => sample(50, 2_000)) })
  tiers.push({ load: 320, samples: [0, 1, 2].map(() => sample(50, 2_000, { lostEdits: 3, divergence: true })) })
  const verdict = classify(tiers)
  assert.equal(verdict.conditions.iv.throughLoad, 160)
  assert.equal(verdict.verdict, 'PASS', verdict.reasons.join('; '))
  tiers[4].samples[1].lostEdits = 1
  assert.deepEqual(classify(tiers).failedConditions, ['iv'])
})

test('defaults are the capacity bench numbers, and the median is the lower median', () => {
  assert.deepEqual({ ...KNEE_DEFAULTS }, { k: 3, maxLoadRatio: 2, maxBudgetMultiple: 3, maxRho: 1, minSamples: 3 })
  assert.equal(medianOf([3, 1, 2]), 2)
  assert.equal(medianOf([4, 1, 3, 2]), 2)
  assert.equal(medianOf([]), null)
})

test("(ii) and (iii) read the value that made the tier red: one 44 s sample among fast ones is a cliff", () => {
  const budgets = { "editLatency.p99": { budget: 1_000, latency: true } }
  const tiers = [
    { load: 50, samples: [100, 110, 120].map((v) => sample(50, v, { rho: 0.3 })) },
    { load: 100, samples: [sample(50, 200, { rho: 0.3 }), sample(50, 210, { rho: 0.3 }), sample(50, 44_376, { rho: 1.9 })] },
  ]
  const verdict = classify(tiers, budgets)
  assert.equal(verdict.firstRedTier, 100)
  assert.equal(verdict.verdict, "FALAISE")
  assert.deepEqual(verdict.failedConditions, ["ii", "iii"])
  assert.equal(verdict.conditions.ii.checks[0].statistic, "worst sample")
  assert.equal(verdict.conditions.iii.rho, 1.9)
  // the same 44 s sample with a quiet server: (ii) ALONE must still catch it
  // (mutant: (ii) reading the median, which is 210 ms here)
  const quiet = classify([tiers[0], { load: 100, samples: [sample(50, 200, { rho: 0.3 }), sample(50, 210, { rho: 0.3 }), sample(50, 44_376, { rho: 0.4 })] }], budgets)
  assert.deepEqual(quiet.failedConditions, ["ii"])
  assert.equal(quiet.conditions.ii.checks[0].value, 44_376)
})

test("a knee at the first tier with every condition met is VOID: nothing stable brackets it", () => {
  const budgets = { "editLatency.p99": { budget: 1_000, latency: true } }
  const tiers = [
    { load: 10, samples: [0, 1, 2].map(() => sample(50, 1_200)) },
    { load: 20, samples: [0, 1, 2].map(() => sample(50, 1_300)) },
  ]
  const verdict = classify(tiers, budgets)
  assert.equal(verdict.verdict, "VOID")
  assert.match(verdict.reasons.join(), /not bracketed/)
})

test("a negative lost-edit count is not a witness", () => {
  const tiers = progressive()
  tiers[0].samples[0].lostEdits = -3
  assert.equal(classify(tiers).verdict, "VOID")
})
