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

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  armEnvironment,
  CAPACITY_BUDGETS,
  evaluateRunOrderDrift,
  spearman,
  CAPACITY_SCENARIOS,
  classifyWall,
  dimensionKnobs,
  evaluateHeldConstant,
  evaluateSubjectRotation,
  evaluateSweep,
  ndjsonLine,
  sampleFromFleetReport,
  SWEEP_EXIT_CODES,
  sweepBudgets,
  tierTable,
} from './capacityTiersCore.mjs'

test('the catalogue covers S1-S9 and every tier list is strictly increasing with its reference inside', () => {
  assert.deepEqual(Object.keys(CAPACITY_SCENARIOS), ['S1', 'S2', 'S3', 'S4', 'S5', 'S6c', 'S6f', 'S7', 'S8', 'S9'])
  for (const [name, scenario] of Object.entries(CAPACITY_SCENARIOS)) {
    for (let i = 1; i < scenario.tiers.length; i += 1) assert.ok(scenario.tiers[i] > scenario.tiers[i - 1], `${name} tiers increase`)
    assert.ok(scenario.tiers.includes(scenario.reference), `${name} reference ${scenario.reference} is one of its tiers`)
    if (scenario.subject === 'template') assert.equal(typeof scenario.template, 'function', `${name} names its template`)
  }
  // S5: connections = 2 x shapes, at every tier.
  for (const tier of CAPACITY_SCENARIOS.S5.tiers) {
    assert.equal(armEnvironment('S5', tier).DIAGRAM_PEER_SEED_CONNECTIONS, String(2 * tier))
  }
  // S1: connections = 1.6 x objects in the template.
  assert.equal(CAPACITY_SCENARIOS.S1.template(12_000).connections, 19_200)
})

test('the arm environment layers base, variant, rate, then the tier', () => {
  const env = armEnvironment('S8', 25, { variant: 'disjoint', rate: '5' })
  assert.equal(env.DIAGRAM_FLEET_PEERS, '26')
  assert.equal(env.DIAGRAM_PEER_CONTENTION, 'disjoint')
  assert.equal(env.DIAGRAM_PEER_RATE, '5')
  assert.equal(env.DIAGRAM_PEER_OBSERVERS, '1')
  assert.throws(() => armEnvironment('S8', 25, { variant: 'nope' }), /no variant nope/)
  assert.throws(() => armEnvironment('S99', 1), /unknown scenario/)
  assert.deepEqual(dimensionKnobs('S8'), ['DIAGRAM_FLEET_PEERS'])
  assert.deepEqual(dimensionKnobs('S1'), [])
})

test('rule 2: only the dimension moves; any other knob VOIDs, per-run identities are exempt', () => {
  const arms = [10, 25, 50].map((tier) => ({ label: `tier-${tier}`, tier, env: armEnvironment('S8', tier) }))
  const allowed = dimensionKnobs('S8')
  // green control
  assert.equal(evaluateHeldConstant(arms, { referenceTier: 10, allowed }).ok, true)
  // a run id differs: exempt
  const withIds = arms.map((arm, i) => ({ ...arm, env: { ...arm.env, DIAGRAM_PEER_RUN_ID: `r${i}` } }))
  assert.equal(evaluateHeldConstant(withIds, { referenceTier: 10, allowed }).ok, true)
  // the rate moved at one arm: VOID, named
  const moved = arms.map((arm) => (arm.tier === 50 ? { ...arm, env: { ...arm.env, DIAGRAM_PEER_RATE: '5' } } : arm))
  const verdict = evaluateHeldConstant(moved, { referenceTier: 10, allowed })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /DIAGRAM_PEER_RATE = "5" at tier-50/)
  // a knob present at one arm only also counts
  const extra = arms.map((arm) => (arm.tier === 25 ? { ...arm, env: { ...arm.env, DIAGRAM_PEER_SEED_COMMENTS: '0' } } : arm))
  assert.equal(evaluateHeldConstant(extra, { referenceTier: 10, allowed }).ok, false)
  // ... and so does a knob present at the REFERENCE arm only (QA Mu8)
  const referenceOnly = arms.map((arm) => (arm.tier === 10 ? { ...arm, env: { ...arm.env, DIAGRAM_PEER_SEED_FLOWS: '3' } } : arm))
  assert.equal(evaluateHeldConstant(referenceOnly, { referenceTier: 10, allowed }).ok, false)
  // the dimension's own knob is NOT exempt unless declared
  assert.equal(evaluateHeldConstant(arms, { referenceTier: 10, allowed: [] }).ok, false)
  assert.match(evaluateHeldConstant(arms, { referenceTier: 99, allowed }).reason, /no arm at the reference tier/)
})

test('rule 5: a subject shared by two runs VOIDs; a run with no subject is unobserved, not fresh', () => {
  const runs = [
    { label: 'tier-1', run: 1, subjectIds: ['a', 'b'] },
    { label: 'tier-5', run: 1, subjectIds: ['c'] },
  ]
  assert.equal(evaluateSubjectRotation(runs).ok, true)
  assert.equal(evaluateSubjectRotation(runs).subjects, 3)
  const shared = [...runs, { label: 'tier-5', run: 2, subjectIds: ['b'] }]
  const verdict = evaluateSubjectRotation(shared)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /b by tier-1#1 \+ tier-5#2/)
  assert.equal(evaluateSubjectRotation([...runs, { label: 'tier-9', run: 1, subjectIds: [] }]).ok, false)
  assert.equal(evaluateSubjectRotation([]).ok, false)
  // a declared reused control is exempt
  const control = [...runs, { label: 'reused', run: 1, subjectIds: ['z'] }, { label: 'reused', run: 2, subjectIds: ['z'] }]
  assert.equal(evaluateSubjectRotation(control, { reusedLabels: ['reused'] }).ok, true)
  assert.equal(evaluateSubjectRotation(control).ok, false)
})

test('rule 1: the wall is classified harness first, then machine, then server', () => {
  assert.equal(classifyWall({ workerLoopP99Ms: [20, 30], machineCpuPeak: 0.2, rho: 0.3 }).wall, 'none')
  assert.equal(classifyWall({ workerLoopP99Ms: [20, 101], machineCpuPeak: 0.9, rho: 2 }).wall, 'harness')
  assert.equal(classifyWall({ workerLoopP99Ms: [20, 100], machineCpuPeak: 0.71, rho: 2 }).wall, 'machine')
  assert.equal(classifyWall({ workerLoopP99Ms: [20], machineCpuPeak: 0.7, rho: 1 }).wall, 'server')
  assert.equal(classifyWall({ workerLoopP99Ms: [20], machineCpuPeak: 0.7, rho: 0.999 }).wall, 'none')
  // nothing measured: UNKNOWN, never 'none'
  assert.equal(classifyWall({ workerLoopP99Ms: [null, Number.NaN] }).wall, 'unknown')
  assert.equal(classifyWall({}).wall, 'unknown')
  assert.equal(classifyWall({ rho: 0.2 }).wall, 'none')
})

function fleetReport({ p50 = 10, p99 = 40, generate = 300, receive = 200, loadWindowMs = 1_000, workerLoops = [12, 15], cpu = 0.3, outcome = 'passed', missing = 0, convergence = 'converged', serverLoop = 25 } = {}) {
  return {
    outcome,
    pooledLatency: { p50, p99, count: 100 },
    serverEventLoop: {
      // the WHOLE-window delta is deliberately far larger: rho must not read it
      syncCpuDelta: { generateTotalMs: generate * 10, receiveTotalMs: receive * 10 },
      syncCpuLoadDelta: { generateTotalMs: generate, receiveTotalMs: receive },
      loadWindowMs,
      eventLoopDelayMs: { p99: serverLoop },
    },
    workerEventLoopP99Ms: workerLoops,
    machineCpu: { peakRatio: cpu },
    mix: {
      sampleLoss: { rows: [{ type: 'shape.move', missing }, { type: 'object.rename', missing: 0 }] },
      convergence: { verdict: convergence },
      opLatencyMs: { 'shape.move': { p99: 41 }, 'object.rename': { p99: 39 } },
    },
  }
}

test('a fleet report becomes one sample: rho over the LOAD window, loss, divergence, per-type metrics', () => {
  const sample = sampleFromFleetReport(fleetReport())
  assert.equal(sample.rho, 0.5)
  assert.deepEqual(sample.metrics, {
    'editLatency.p50': 10, 'editLatency.p99': 40, 'serverLoop.p99': 25, 'op.shape.move.p99': 41, 'op.object.rename.p99': 39,
  })
  assert.equal(sample.lostEdits, 0)
  assert.equal(sample.divergence, false)
  assert.equal(sample.wall, 'none')
  assert.equal(sample.missingObservations, 0)
  // rho divides by the MEASURED load window, not a nominal duration
  assert.equal(sampleFromFleetReport(fleetReport({ loadWindowMs: 2_000 })).rho, 0.25)
  // a missing OBSERVATION on a converged run is not a lost edit
  const missed = sampleFromFleetReport(fleetReport({ missing: 3 }))
  assert.equal(missed.lostEdits, 0)
  assert.equal(missed.missingObservations, 3)
  // diverged: divergence true, lost edits UNKNOWN (not 0)
  const diverged = sampleFromFleetReport(fleetReport({ convergence: 'diverged' }))
  assert.equal(diverged.divergence, true)
  assert.equal(diverged.lostEdits, null)
  // no convergence verdict at all: divergence unknown, not false (QA Mu11)
  const unjudged = fleetReport()
  delete unjudged.mix.convergence
  assert.equal(sampleFromFleetReport(unjudged).divergence, null)
  assert.equal(sampleFromFleetReport(unjudged).lostEdits, null)
  assert.equal(sampleFromFleetReport(fleetReport({ generate: 900, receive: 200 })).wall, 'server')
  assert.equal(sampleFromFleetReport(fleetReport({ workerLoops: [150] })).wall, 'harness')
  // No load-window CPU, or no window length: rho is unknown, never 0, and the
  // whole-window delta is not a fallback.
  assert.equal(sampleFromFleetReport(fleetReport({ loadWindowMs: null })).rho, null)
  const wholeOnly = fleetReport()
  delete wholeOnly.serverEventLoop.syncCpuLoadDelta
  assert.equal(sampleFromFleetReport(wholeOnly).rho, null)
  assert.equal(sampleFromFleetReport({ outcome: 'void' }).rho, null)
  assert.equal(sampleFromFleetReport({ outcome: 'void' }).lostEdits, null)
  assert.equal(sampleFromFleetReport({ outcome: 'void' }).wall, 'unknown')
})

test('the ndjson line is one line, and refuses nothing it cannot keep on one', () => {
  const line = ndjsonLine({ a: 'x\ny', b: 1 })
  assert.equal(line.endsWith('\n'), true)
  assert.equal(line.slice(0, -1).includes('\n'), false)
  assert.deepEqual(JSON.parse(line), { a: 'x\ny', b: 1 })
})

test('the tier table drops VOID and HARNESS-wall samples and counts them', () => {
  const samples = [
    { label: 'tier-1', outcome: 'passed', wall: 'none', metrics: { m: 1 }, rho: 0.1, lostEdits: 0, divergence: false },
    { label: 'tier-1', outcome: 'void', wall: 'none', metrics: {}, rho: null, lostEdits: null, divergence: null },
    { label: 'tier-1', outcome: 'passed', wall: 'harness', metrics: { m: 9 }, rho: 0.1, lostEdits: 0, divergence: false },
    { label: 'tier-2', outcome: 'failed', wall: 'server', metrics: { m: 5 }, rho: 1.2, lostEdits: 0, divergence: true },
    { label: 'tier-2', outcome: 'passed', wall: 'unknown', metrics: { m: 5 }, rho: null, lostEdits: 0, divergence: false },
  ]
  const table = tierTable(samples, { tiers: [1, 2, 3] })
  assert.deepEqual(table.map((row) => [row.load, row.samples.length, row.voided]), [[1, 1, 2], [2, 1, 1], [3, 0, 0]])
  // a FAILED sample is kept: a divergence is a finding, not a void
  assert.equal(table[1].samples[0].divergence, true)
})

function samplesFor(series) {
  const out = []
  for (const [tier, values] of Object.entries(series)) {
    for (const [p99, rho] of values) {
      out.push({ label: `tier-${tier}`, outcome: 'passed', wall: 'none', metrics: { 'editLatency.p50': p99 / 4, 'editLatency.p99': p99, 'serverLoop.p99': 20 }, rho, lostEdits: 0, divergence: false })
    }
  }
  return out
}

test('the sweep: classifier gated by rules 2, 4 and 5; each gate alone VOIDs a green sweep', () => {
  const tiers = [10, 20, 40]
  const samples = samplesFor({ 10: [[100, 0.1], [110, 0.1], [105, 0.1]], 20: [[150, 0.2], [160, 0.2], [155, 0.2]], 40: [[300, 0.4], [320, 0.4], [310, 0.4]] })
  const ok = { ok: true, reason: null }
  const green = evaluateSweep({ dimension: 'test', samples, tiers, heldConstant: ok, calibration: ok, rotation: ok })
  assert.equal(green.verdict, 'PASS')
  assert.deepEqual(green.budgets, CAPACITY_BUDGETS)
  // held-constant NOT EVALUATED is a VOID, not a pass
  assert.equal(evaluateSweep({ dimension: 'test', samples, tiers, calibration: ok, rotation: ok }).verdict, 'VOID')
  assert.equal(evaluateSweep({ dimension: 'test', samples, tiers, heldConstant: { ok: false, reason: 'VOID: held' }, calibration: ok, rotation: ok }).verdict, 'VOID')
  assert.equal(evaluateSweep({ dimension: 'test', samples, tiers, heldConstant: ok, calibration: null, rotation: ok }).verdict, 'VOID')
  assert.equal(evaluateSweep({ dimension: 'test', samples, tiers, heldConstant: ok, calibration: { ok: false, reason: 'VOID: aa' }, rotation: ok }).verdict, 'VOID')
  assert.equal(evaluateSweep({ dimension: 'test', samples, tiers, heldConstant: ok, calibration: ok, rotation: null }).verdict, 'VOID')
  // a knee past 3 x budget at the last tier: FALAISE
  const cliff = samplesFor({ 10: [[100, 0.1], [110, 0.1], [105, 0.1]], 20: [[150, 0.2], [160, 0.2], [155, 0.2]], 40: [[9_000, 1.5], [9_500, 1.5], [9_200, 1.5]] })
  const falaise = evaluateSweep({ dimension: 'test', samples: cliff, tiers, heldConstant: ok, calibration: ok, rotation: ok })
  assert.equal(falaise.verdict, 'FALAISE')
  assert.equal(SWEEP_EXIT_CODES[falaise.verdict], 1)
  // one tier left with fewer than three usable samples: VOID by the classifier
  const thin = samples.filter((sample, index) => index !== 0)
  assert.equal(evaluateSweep({ dimension: 'test', samples: thin, tiers, heldConstant: ok, calibration: ok, rotation: ok }).verdict, 'VOID')
})

test('per-type budgets: a slow type cannot hide in a fast pool, and a type absent from one sample is a missing sample', () => {
  const ok = { ok: true, reason: null }
  const tiers = [10, 20, 40]
  const withOp = (series, opOf) => samplesFor(series).map((sample) => ({ ...sample, metrics: { ...sample.metrics, 'op.flow.edit.p99': opOf(sample) } }))
  const series = { 10: [[100, 0.1], [110, 0.1], [105, 0.1]], 20: [[150, 0.2], [160, 0.2], [155, 0.2]], 40: [[300, 0.4], [320, 0.4], [310, 0.4]] }
  assert.deepEqual(Object.keys(sweepBudgets(withOp(series, () => 50))), [...Object.keys(CAPACITY_BUDGETS), 'op.flow.edit.p99'])
  // green control: the type stays under its budget
  assert.equal(evaluateSweep({ dimension: 't', samples: withOp(series, () => 50), tiers, heldConstant: ok, calibration: ok, rotation: ok }).verdict, 'PASS')
  // the pooled p99 is green everywhere, but flow.edit blows through 3 x budget at the top tier
  const slow = withOp(series, (sample) => (sample.label === 'tier-40' ? 5_000 : 50))
  const verdict = evaluateSweep({ dimension: 't', samples: slow, tiers, heldConstant: ok, calibration: ok, rotation: ok })
  assert.equal(verdict.verdict, 'FALAISE')
  assert.deepEqual(verdict.classification.firstYieldingMetric, ['op.flow.edit.p99'])
  // measured in some samples only: VOID (missing sample)
  const partial = withOp(series, () => 50).map((sample, index) => (index === 4 ? { ...sample, metrics: { ...samplesFor(series)[4].metrics } } : sample))
  assert.equal(evaluateSweep({ dimension: 't', samples: partial, tiers, heldConstant: ok, calibration: ok, rotation: ok }).verdict, 'VOID')
})

test('a tier 0 is a published baseline, never classified (a load ratio from 0 is undefined)', () => {
  const ok = { ok: true, reason: null }
  const samples = samplesFor({ 0: [[90, 0.1], [95, 0.1], [92, 0.1]], 10: [[100, 0.1], [110, 0.1], [105, 0.1]], 20: [[150, 0.2], [160, 0.2], [155, 0.2]] })
  const verdict = evaluateSweep({ dimension: 't', samples, tiers: [0, 10, 20], heldConstant: ok, calibration: ok, rotation: ok })
  assert.equal(verdict.verdict, 'PASS')
  assert.equal(verdict.baseline.load, 0)
  assert.equal(verdict.baseline.samples.length, 3)
  assert.deepEqual(verdict.table.map((row) => row.load), [10, 20])
  // without a positive tier, nothing is classified: VOID
  const onlyZero = samplesFor({ 0: [[90, 0.1], [95, 0.1], [92, 0.1]] })
  assert.equal(evaluateSweep({ dimension: 't', samples: onlyZero, tiers: [0], heldConstant: ok, calibration: ok, rotation: ok }).verdict, 'VOID')
})

test('run-order drift on the A/A arms VOIDs a sweep that would otherwise pass', () => {
  const ok = { ok: true, reason: null }
  const tiers = [10]
  // The S9/d10 smoke of 2026-12-08, in execution order: every label climbs.
  const order = [['tier-10', 103], ['aa-A', 159], ['aa-B', 185], ['aa-A', 240], ['aa-B', 311], ['tier-10', 318], ['aa-B', 354], ['tier-10', 450], ['aa-A', 459]]
  const asSamples = (rows) => rows.map(([label, p99]) => ({ label, outcome: 'passed', wall: 'none', metrics: { 'editLatency.p50': p99 / 4, 'editLatency.p99': p99, 'serverLoop.p99': 20 }, rho: 0.03, lostEdits: 0, divergence: false }))
  const drifting = asSamples(order)
  const drift = evaluateRunOrderDrift(drifting)
  assert.equal(drift.ok, false)
  assert.equal(drift.n, 6)
  assert.equal(drift.spearman, 1)
  const swept = evaluateSweep({ dimension: 't', samples: drifting, tiers, heldConstant: ok, calibration: ok, rotation: ok })
  assert.equal(swept.classification.verdict, 'PASS')
  assert.equal(swept.verdict, 'VOID')
  assert.match(swept.voids.join(' '), /drifts with run order/)
  // the boundary: one adjacent swap among six A/A samples is rho 0.943, still drift;
  // and a limit EQUAL to the measured rho is a VOID (the limit is inclusive)
  const swapped = asSamples([['aa-A', 100], ['aa-B', 120], ['aa-A', 110], ['aa-B', 130], ['aa-A', 140], ['aa-B', 150]])
  const nearly = evaluateRunOrderDrift(swapped)
  assert.equal(nearly.spearman.toFixed(4), '0.9429')
  assert.equal(nearly.ok, false)
  assert.equal(evaluateRunOrderDrift(swapped, { maxAbsSpearman: nearly.spearman }).ok, false)
  assert.equal(evaluateRunOrderDrift(swapped, { maxAbsSpearman: 0.95 }).ok, true)
  // a falling trend is drift too
  assert.equal(evaluateRunOrderDrift(asSamples(order.map(([label, p99]) => [label, 1_000 - p99]))).ok, false)
  // green control: the S3 smoke of the same day, flat and noisy
  const flat = asSamples([['tier-1', 31.3], ['aa-A', 28.7], ['aa-B', 32.7], ['aa-A', 28.1], ['aa-B', 30.0], ['tier-1', 30.6], ['aa-B', 31.3], ['tier-1', 28.1], ['aa-A', 28.1]])
  const calm = evaluateRunOrderDrift(flat)
  assert.equal(calm.ok, true)
  assert.equal(calm.judged, true)
  assert.ok(Math.abs(calm.spearman) < 0.9)
  assert.equal(evaluateSweep({ dimension: 't', samples: flat.map((x) => ({ ...x, label: x.label === 'tier-1' ? 'tier-10' : x.label })), tiers, heldConstant: ok, calibration: ok, rotation: ok }).verdict, 'PASS')
  // tier samples do not count: a real load effect is not drift
  assert.equal(evaluateRunOrderDrift(asSamples(order.map(([label, p99]) => [label.startsWith('aa-') ? label : 'tier-10', label.startsWith('aa-') ? 100 + (p99 % 7) : p99]))).spearman === 1, false)
  // fewer than six usable A/A samples: not judged, and a void A/A sample is not usable
  const five = drifting.map((x, i) => (i === 8 ? { ...x, outcome: 'void' } : x))
  assert.deepEqual([evaluateRunOrderDrift(five).ok, evaluateRunOrderDrift(five).judged, evaluateRunOrderDrift(five).n], [true, false, 5])
  // an explicit failed drift verdict is honoured, a missing one is not a pass
  assert.equal(evaluateSweep({ dimension: 't', samples: flat, tiers: [1], heldConstant: ok, calibration: ok, rotation: ok, drift: null }).verdict, 'VOID')
  // ties share their rank; a constant side has no correlation
  assert.equal(spearman([1, 2, 3, 4], [5, 5, 5, 5]), null)
  assert.equal(spearman([1, 2, 3, 4], [1, 1, 2, 2]).toFixed(4), '0.8944')
})
