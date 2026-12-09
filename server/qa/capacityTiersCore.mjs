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
 * the capacity harness (3) — the tier ORCHESTRATOR, its pure half: rules 1 to 5 of
 * `verify-diagram-peer-tiers.mjs`, generalised from "peers on one diagram" to
 * ANY dimension of the capacity bench matrix, plus the scenario catalogue S1–S9.
 *
 * The five rules, as they read once the dimension is a parameter:
 *
 * 1. THE FLEET, NOT THE RUNNER — and the WALL is classified. Every sample is
 *    driven by the multi-process fleet, and each sample's wall is named:
 *    `harness` (a worker's own loop past its budget), `machine` (aggregate CPU
 *    past 70 %), `server` (rho >= 1) or `none`. A harness wall VOIDs the sample
 *    (the capacity bench §(2): "un mur harnais rend le palier VOID").
 * 2. ONLY THE DIMENSION MOVES. The environment of every arm is resolved, and
 *    any knob other than the dimension's own that differs from the reference
 *    arm VOIDs the sweep (`evaluateHeldConstant`). Per-run identities (campaign
 *    id, report path, subject) are declared and exempt.
 * 3. INTERLEAVED, AND THE ORDER IS PUBLISHED (`planInterleavedRuns`, reused).
 * 4. AN A/A AT THE REFERENCE TIER inside the same interleaving; no floor, no
 *    curve (`evaluateAaCalibration`, reused, on the headline metric).
 * 5. A FRESH SUBJECT PER RUN: minted diagrams, or a `CREATE DATABASE …
 *    TEMPLATE` copy. Every document id or database name a run used is
 *    recorded, and one reused by two runs VOIDs the sweep
 *    (`evaluateSubjectRotation`).
 *
 * Every sample is appended to an ndjson file AS IT ENDS (`ndjsonLine`): the
 * only stop a hung run can be sent loses nothing already measured
 * (measurement-traps.md, "a sampler that writes only at the end").
 */

import { classifyDimension } from './capacityKnee.mjs'

/** the capacity bench (0): the RATIFIED and PROPOSED budgets this harness reads. The
 *  proposed ones are not pre-engaged by the capacity harness — the capacity bench (0) does that — so the
 *  table is published with every verdict rather than trusted. */
export const CAPACITY_BUDGETS = Object.freeze({
  'editLatency.p50': { budget: 250, latency: true, status: 'proposed (G4-18 (0))' },
  'editLatency.p99': { budget: 1_000, latency: true, status: 'proposed (G4-18 (0)); 3 000 ms stays the hard ceiling' },
  // the owner decision's THRESHOLD, not the owner decision's statistic: D60 reads a p99 of per-500 ms-window
  // p99s per cell; this is the p99 of the server's whole measured window. The
  // two are not interchangeable, so no parity is claimed.
  'serverLoop.p99': { budget: 100, latency: false, status: 'D60 threshold (100 ms), not D60 statistic: full-window p99, not a p99 of 500 ms-window p99s' },
})

/** Per operation type: `op.<type>.p99` under the same 1 000 ms as the pooled
 *  p99, so a slow type cannot hide inside a fast pool. Proposed, like it. */
export const OP_P99_BUDGET = Object.freeze({ budget: 1_000, latency: true, status: 'proposed (G4-18a): editLatency.p99 budget applied per operation type' })

/** The budgets of one sweep: the fixed three plus one per operation type any
 *  sample measured. A type measured in one sample and absent from another is
 *  then a MISSING SAMPLE for the classifier, which is what it is. */
export function sweepBudgets(samples, base = CAPACITY_BUDGETS) {
  const out = { ...base }
  for (const sample of samples ?? []) {
    for (const name of Object.keys(sample?.metrics ?? {})) {
      if (/^op\.[a-z.]+\.p99$/.test(name) && !(name in out)) out[name] = OP_P99_BUDGET
    }
  }
  return out
}

/** The reference value of every dimension: what the OTHER dimensions sit at
 *  while one varies. the capacity bench names only one (S3: ordinary, 12 000 objects); the
 *  rest are this harness's defaults and are published as such. */
export const REFERENCE = Object.freeze({
  objectsOrdinary: 12_000,
  diagramsPerVersion: 100,
  shapesPerDiagram: 100,
  editorsOneDiagram: 10,
  editorsSpread: 10,
  spreadDiagrams: 10,
  ratePerSecond: 1,
})

const S5_SHAPES = [10, 50, 100, 250, 500, 1_000]

/**
 * The scenario catalogue. `subject` says what a sample is run on:
 *  - `diagrams`: diagrams minted for the run by the runner's seed mode;
 *  - `template`: a `CREATE DATABASE … TEMPLATE` copy of the tier's template
 *    (built by `capacity-tier-templates.mjs`), served by a server started for
 *    the sample;
 *  - `load-soak`: the two-workspace soak bench, which owns its own subject.
 * `knobs(tier)` is the ONLY environment that varies with the tier; everything
 * else comes from `base` and is held constant (rule 2).
 */
export const CAPACITY_SCENARIOS = Object.freeze({
  S1: {
    title: 'objects per version, ordinary regime (connections = 1.6 x objects)',
    regime: 'ordinary', subject: 'template', instrument: 'fleet',
    tiers: [1_000, 3_000, 6_000, 12_000, 24_000], reference: REFERENCE.objectsOrdinary,
    template: (tier) => ({ objects: tier, connections: Math.round(tier * 1.6), diagrams: REFERENCE.spreadDiagrams, shapesPerDiagram: REFERENCE.shapesPerDiagram, versions: 1, seeder: 'ordinary' }),
    knobs: () => ({}),
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsSpread + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: String(REFERENCE.spreadDiagrams), DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1' },
  },
  S2: {
    title: 'objects per version, summary regime (connections = 1.6 x objects)',
    regime: 'summary', subject: 'template', instrument: 'unavailable',
    tiers: [12_500, 25_000, 50_000, 100_000, 200_000], reference: 12_500,
    template: (tier) => ({ objects: tier, connections: Math.round(tier * 1.6), seeder: 'performance', versions: 1 }),
    knobs: () => ({}),
    base: {},
    // Measured 2026-12-08 by reading both runners: a summary root carries no
    // registry shard the diagram fleet can resolve (`loadRegistry` and the mix
    // worker both throw on it), and load-soak excludes summary (the capacity bench
    // assumption). The SEED exists (seed-performance --objects); the
    // instrument does not, and the orchestrator says so instead of measuring
    // something else under the S2 name.
    limits: 'no instrument drives edits on a summary workspace: the diagram fleet needs a writable registry shard and load-soak excludes summary (G4-18 assumption)',
  },
  S3: {
    // The template holds `tier` resident versions; the fleet edits ONE of them.
    // The arm that edits every version at once has no instrument (published).
    title: 'resident versions of one landscape, one edited (ordinary, 12 000 objects)',
    regime: 'ordinary', subject: 'template', instrument: 'fleet',
    tiers: [1, 3, 10], reference: 1,
    template: (tier) => ({ objects: REFERENCE.objectsOrdinary, connections: Math.round(REFERENCE.objectsOrdinary * 1.6), diagrams: REFERENCE.spreadDiagrams, shapesPerDiagram: REFERENCE.shapesPerDiagram, versions: tier, seeder: 'ordinary' }),
    knobs: () => ({}),
    limits: 'only one of the resident versions is edited; the edited-on-every-version arm is not instrumented',
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsSpread + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: String(REFERENCE.spreadDiagrams), DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1' },
  },
  S4: {
    title: 'diagrams per version',
    regime: 'ordinary', subject: 'template', instrument: 'fleet',
    tiers: [100, 1_000, 3_000, 10_000, 30_000], reference: REFERENCE.diagramsPerVersion,
    template: (tier) => ({ objects: REFERENCE.objectsOrdinary, connections: Math.round(REFERENCE.objectsOrdinary * 1.6), diagrams: tier, shapesPerDiagram: 10, versions: 1, seeder: 'ordinary' }),
    knobs: () => ({}),
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsSpread + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: String(REFERENCE.spreadDiagrams), DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1' },
  },
  S5: {
    title: 'shapes per diagram (connections = 2 x shapes, to 1 000)',
    regime: 'ordinary', subject: 'diagrams', instrument: 'fleet',
    tiers: S5_SHAPES, reference: REFERENCE.shapesPerDiagram,
    knobs: (tier) => ({ DIAGRAM_PEER_SEED_SHAPES: String(tier), DIAGRAM_PEER_SEED_CONNECTIONS: String(2 * tier) }),
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsOneDiagram + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: '1', DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1' },
  },
  S6c: {
    title: 'comments per diagram',
    regime: 'ordinary', subject: 'diagrams', instrument: 'fleet',
    tiers: [0, 100, 1_000], reference: 0,
    knobs: (tier) => ({ DIAGRAM_PEER_SEED_COMMENTS: String(tier) }),
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsOneDiagram + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: '1', DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1', DIAGRAM_PEER_SEED_SHAPES: String(REFERENCE.shapesPerDiagram), DIAGRAM_PEER_SEED_CONNECTIONS: String(2 * REFERENCE.shapesPerDiagram) },
  },
  S6f: {
    title: 'flows of 20 steps per diagram',
    regime: 'ordinary', subject: 'diagrams', instrument: 'fleet',
    tiers: [0, 10, 50], reference: 0,
    knobs: (tier) => ({ DIAGRAM_PEER_SEED_FLOWS: String(tier), DIAGRAM_PEER_SEED_FLOW_STEPS: '20' }),
    base: { DIAGRAM_FLEET_PEERS: String(REFERENCE.editorsOneDiagram + 1), DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: '1', DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1', DIAGRAM_PEER_SEED_SHAPES: String(REFERENCE.shapesPerDiagram), DIAGRAM_PEER_SEED_CONNECTIONS: String(2 * REFERENCE.shapesPerDiagram) },
  },
  S7: {
    title: 'connected users, fleet profile (10 % writers, two hot workspaces)',
    regime: 'ordinary', subject: 'load-soak', instrument: 'load-soak',
    // Delegated: the soak bench owns a three-cell stack and its own verdict;
    // the orchestrator hands it the tier knob and reads its report.
    command: 'node server/scripts/verify-sync-cell-load-soak.mjs --mode=soak --profile=fleet',
    tiers: [100, 200, 400, 600, 800, 1_000], reference: 200,
    knobs: (tier) => ({ SYNC_LOAD_USERS_PER_WORKSPACE: String(tier / 2) }),
    base: { SYNC_LOAD_PROFILE: 'fleet' },
    limits: 'load-soak caps a workspace at 500 users and runs exactly two (G4-18 assumption); D49 forbids quoting a tier other than 200 connections as a G4 qualification',
  },
  S8: {
    title: 'editors in ONE diagram',
    regime: 'ordinary', subject: 'diagrams', instrument: 'fleet',
    tiers: [1, 5, 10, 25, 50, 75, 100], reference: REFERENCE.editorsOneDiagram,
    // Editors are the WRITING peers; one observer is added so latency "seen by
    // another client" exists at one editor too.
    knobs: (tier) => ({ DIAGRAM_FLEET_PEERS: String(tier + 1) }),
    variants: { shared: { DIAGRAM_PEER_CONTENTION: 'shared' }, disjoint: { DIAGRAM_PEER_CONTENTION: 'disjoint' } },
    base: { DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_DIAGRAMS: '1', DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1', DIAGRAM_PEER_SEED_SHAPES: String(REFERENCE.shapesPerDiagram), DIAGRAM_PEER_SEED_CONNECTIONS: String(2 * REFERENCE.shapesPerDiagram) },
  },
  S9: {
    title: 'editors spread over the diagrams of one version (one cell)',
    regime: 'ordinary', subject: 'diagrams', instrument: 'fleet',
    tiers: [10, 25, 50, 100, 200], reference: REFERENCE.editorsSpread,
    knobs: (tier) => ({ DIAGRAM_FLEET_PEERS: String(tier + 1) }),
    variants: { d10: { DIAGRAM_PEER_DIAGRAMS: '10' }, d50: { DIAGRAM_PEER_DIAGRAMS: '50' } },
    base: { DIAGRAM_PEER_OBSERVERS: '1', DIAGRAM_PEER_OPS: 'all', DIAGRAM_PEER_RATE: '1', DIAGRAM_PEER_SEED_SHAPES: String(REFERENCE.shapesPerDiagram), DIAGRAM_PEER_SEED_CONNECTIONS: String(2 * REFERENCE.shapesPerDiagram) },
    limits: 'the "two versions on distinct partitions" arm of S9 needs the multi-cell bench; this harness runs one cell only',
  },
})

/** the capacity bench §(1): every mixed scenario runs at 1 op/s, then in bursts at 5 op/s. */
export const RATE_VARIANTS = Object.freeze({ steady: '1', burst: '5' })

/** Knobs that MAY differ between runs of one sweep: per-run identities. */
export const PER_RUN_KNOBS = Object.freeze([
  'DIAGRAM_PEER_RUN_ID', 'DIAGRAM_FLEET_REPORT', 'DIAGRAM_PEER_SEED_NAME', 'DIAGRAM_PEER_EXPECTED_JOURNAL',
  'DIAGRAM_PEER_API', 'DIAGRAM_PEER_LANDSCAPE_ID', 'DIAGRAM_PEER_VERSION_ID', 'CAPACITY_SUBJECT_DATABASE',
])

/** The resolved environment of one arm: base, variant, rate, then the tier's knobs. */
export function armEnvironment(scenario, tier, { variant = null, rate = null } = {}) {
  const definition = typeof scenario === 'string' ? CAPACITY_SCENARIOS[scenario] : scenario
  if (!definition) throw new Error(`unknown scenario ${scenario}`)
  const variantEnv = variant ? definition.variants?.[variant] : {}
  if (variant && !variantEnv) throw new Error(`scenario has no variant ${variant}`)
  return {
    ...definition.base,
    ...variantEnv,
    ...(rate ? { DIAGRAM_PEER_RATE: rate } : {}),
    ...definition.knobs(tier),
  }
}

/** The knobs a dimension is ALLOWED to move: those its `knobs()` sets. */
export function dimensionKnobs(scenario) {
  const definition = typeof scenario === 'string' ? CAPACITY_SCENARIOS[scenario] : scenario
  const keys = new Set()
  for (const tier of definition.tiers) for (const key of Object.keys(definition.knobs(tier))) keys.add(key)
  return [...keys]
}

/**
 * Rule 2. `arms` are `{ label, tier, env }`; the reference arm is the one at
 * `referenceTier`. A knob outside `allowed` and `PER_RUN_KNOBS` that differs
 * from the reference VOIDs the sweep, named.
 */
export function evaluateHeldConstant(arms, { referenceTier, allowed = [] } = {}) {
  const reference = (arms ?? []).find((arm) => arm.tier === referenceTier)
  if (!reference) return { ok: false, differences: [], reason: `VOID: no arm at the reference tier ${referenceTier}, so nothing defines what "held constant" means` }
  const exempt = new Set([...allowed, ...PER_RUN_KNOBS])
  const differences = []
  for (const arm of arms) {
    const keys = new Set([...Object.keys(arm.env ?? {}), ...Object.keys(reference.env ?? {})])
    for (const key of keys) {
      if (exempt.has(key)) continue
      if ((arm.env ?? {})[key] !== (reference.env ?? {})[key]) differences.push({ label: arm.label, knob: key, value: arm.env?.[key] ?? null, reference: reference.env?.[key] ?? null })
    }
  }
  return differences.length === 0
    ? { ok: true, differences, reason: null }
    : { ok: false, differences, reason: `VOID: ${differences.length} knob(s) other than the dimension moved between arms (first: ${differences[0].knob} = ${JSON.stringify(differences[0].value)} at ${differences[0].label}, reference ${JSON.stringify(differences[0].reference)})` }
}

/** Rule 5: one entry per (run, subject id); an id two runs share is a VOID. */
export function evaluateSubjectRotation(runs, { reusedLabels = [] } = {}) {
  const exempt = new Set(reusedLabels)
  const owners = new Map()
  const unobserved = []
  for (const run of runs ?? []) {
    const ids = Array.isArray(run?.subjectIds) ? run.subjectIds.filter((id) => typeof id === 'string' && id.length > 0) : []
    if (ids.length === 0) { unobserved.push(`${run?.label}#${run?.run}`); continue }
    if (exempt.has(run.label)) continue
    for (const id of ids) {
      const list = owners.get(id) ?? []
      list.push(`${run.label}#${run.run}`)
      owners.set(id, list)
    }
  }
  if ((runs ?? []).length === 0) return { ok: false, subjects: 0, reused: [], reason: 'VOID: no run recorded a subject' }
  if (unobserved.length > 0) return { ok: false, subjects: owners.size, reused: [], reason: `VOID: run(s) ${unobserved.join(', ')} recorded no subject id — freshness unobserved is not fresh` }
  const reused = [...owners].filter(([, list]) => list.length > 1).map(([id, list]) => ({ id, runs: list }))
  if (reused.length > 0) return { ok: false, subjects: owners.size, reused, reason: `VOID: ${reused.length} subject(s) served more than one run (first: ${reused[0].id} by ${reused[0].runs.join(' + ')})` }
  return { ok: true, subjects: owners.size, reused: [], reason: null }
}

/**
 * Rule 1: which wall a sample hit. Harness first — a saturated worker makes
 * every other reading suspect — then machine, then server.
 */
export function classifyWall({ workerLoopP99Ms = [], machineCpuPeak = null, rho = null } = {}, { maxWorkerLoopP99Ms = 100, maxMachineCpu = 0.7, maxRho = 1 } = {}) {
  const loops = (workerLoopP99Ms ?? []).filter(Number.isFinite)
  // Nothing measured is not "no wall": it is unknown, and an unknown wall
  // keeps the sample out of its tier like a harness wall does.
  if (loops.length === 0 && !Number.isFinite(machineCpuPeak) && !Number.isFinite(rho)) return { wall: 'unknown', reason: 'no wall instrument measured anything' }
  const worst = Math.max(Number.NEGATIVE_INFINITY, ...loops)
  if (worst > maxWorkerLoopP99Ms) return { wall: 'harness', reason: `worker loop p99 ${worst} ms > ${maxWorkerLoopP99Ms} ms` }
  if (Number.isFinite(machineCpuPeak) && machineCpuPeak > maxMachineCpu) return { wall: 'machine', reason: `machine CPU ${machineCpuPeak} > ${maxMachineCpu}` }
  if (Number.isFinite(rho) && rho >= maxRho) return { wall: 'server', reason: `rho ${rho} >= ${maxRho}` }
  return { wall: 'none', reason: null }
}

/**
 * One fleet report -> one SAMPLE for the classifier. The headline latency is
 * the fleet's pooled latency over every operation type (or the single-diagram
 * pool); rho is the server's sync CPU over the LOAD window (never the
 * telemetry window: §5undecies, the 193 % / 212 % correction).
 */
export function sampleFromFleetReport(report) {
  const pooled = report?.pooledLatency ?? null
  // Sync CPU over the LOAD window (open -> load end, before the settle),
  // divided by that window's measured length. Either missing -> rho unknown.
  const cpu = report?.serverEventLoop?.syncCpuLoadDelta
  const windowMs = report?.serverEventLoop?.loadWindowMs
  const rho = cpu && Number.isFinite(windowMs) && windowMs > 0
    ? Number(((cpu.generateTotalMs + cpu.receiveTotalMs) / windowMs).toFixed(4))
    : null
  // A missing OBSERVATION (a receiver that did not sample a change) is not a
  // lost EDIT: the edit is lost only if the heads did not converge. So
  // lostEdits is 0 on a converged run and unknown otherwise, and the
  // observation shortfall is published on its own.
  const loss = report?.mix?.sampleLoss?.rows
  const missingObservations = Array.isArray(loss) ? loss.reduce((sum, row) => sum + (row.missing ?? 0), 0) : null
  const verdict = report?.mix?.convergence?.verdict ?? report?.globalHeadConvergence?.verdict ?? null
  const metrics = {}
  if (Number.isFinite(pooled?.p50)) metrics['editLatency.p50'] = pooled.p50
  if (Number.isFinite(pooled?.p99)) metrics['editLatency.p99'] = pooled.p99
  const serverLoop = report?.serverEventLoop?.eventLoopDelayMs?.p99
  if (Number.isFinite(serverLoop)) metrics['serverLoop.p99'] = serverLoop
  for (const [type, summary] of Object.entries(report?.mix?.opLatencyMs ?? {})) {
    if (Number.isFinite(summary?.p99)) metrics[`op.${type}.p99`] = summary.p99
  }
  const wall = classifyWall({
    workerLoopP99Ms: report?.workerEventLoopP99Ms ?? [],
    machineCpuPeak: report?.machineCpu?.peakRatio ?? null,
    rho,
  })
  return {
    outcome: report?.outcome ?? 'void',
    metrics,
    rho,
    lostEdits: verdict === 'converged' ? 0 : null,
    missingObservations,
    divergence: verdict === null ? null : verdict === 'diverged',
    wall: wall.wall,
    wallReason: wall.reason,
  }
}

/** The ndjson line of one sample: one object, one line, no embedded newline. */
export function ndjsonLine(record) {
  const line = JSON.stringify(record)
  if (line.includes('\n')) throw new Error('an ndjson record must not contain a newline')
  return `${line}\n`
}

/**
 * The tier table the classifier reads, from the samples. A VOID sample, or one
 * that hit the HARNESS wall, does not enter its tier (the capacity bench §(2)); the tier's
 * void count is published and the classifier's minimum-sample rule then says
 * whether what is left is a tier.
 */
export function tierTable(samples, { tiers, labelOf = (tier) => `tier-${tier}` } = {}) {
  return (tiers ?? []).map((tier) => {
    const mine = (samples ?? []).filter((sample) => sample.label === labelOf(tier))
    const usable = mine.filter((sample) => sample.outcome !== 'void' && sample.wall !== 'harness' && sample.wall !== 'unknown')
    return {
      load: tier,
      samples: usable.map((sample) => ({ metrics: sample.metrics, rho: sample.rho, lostEdits: sample.lostEdits, divergence: sample.divergence })),
      voided: mine.length - usable.length,
      walls: mine.map((sample) => sample.wall),
    }
  })
}

/** Average ranks, ties sharing their mean rank. */
function ranks(values) {
  const order = values.map((value, index) => ({ value, index })).sort((x, y) => x.value - y.value)
  const out = new Array(values.length)
  for (let i = 0; i < order.length;) {
    let j = i
    while (j + 1 < order.length && order[j + 1].value === order[i].value) j += 1
    for (let k = i; k <= j; k += 1) out[order[k].index] = (i + j) / 2 + 1
    i = j + 1
  }
  return out
}

/** Spearman rank correlation; null when either side is constant. */
export function spearman(xs, ys) {
  const rx = ranks(xs)
  const ry = ranks(ys)
  const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length
  const mx = mean(rx)
  const my = mean(ry)
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < rx.length; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my)
    dx += (rx[i] - mx) ** 2
    dy += (ry[i] - my) ** 2
  }
  return dx === 0 || dy === 0 ? null : num / Math.sqrt(dx * dy)
}

/**
 * Run-order drift, judged on the A/A arms ONLY: they run the reference
 * configuration, so their metric carries no load effect, and a trend against
 * execution order is state the runs leave behind (diagrams minted on a live
 * server, a warming cache) rather than load. Interleaving the arms cannot see
 * it — both drift together, so their ratio stays small. Measured 2026-12-08,
 * S9/d10 smoke: A/A editLatency p99 rose 159 → 459 ms over six runs in strict
 * order (Spearman 1.0), and the sweep said PASS.
 *
 * `samples` must be in EXECUTION order. Fewer than `minSamples` usable A/A
 * samples is not judged (ok, judged: false): the A/A calibration owns the
 * count requirement.
 */
export function evaluateRunOrderDrift(samples, { metric = 'editLatency.p99', minSamples = 6, maxAbsSpearman = 0.9 } = {}) {
  const series = []
  ;(samples ?? []).forEach((sample, position) => {
    if (sample.label !== 'aa-A' && sample.label !== 'aa-B') return
    if (sample.outcome === 'void' || sample.wall === 'harness' || sample.wall === 'unknown') return
    const value = sample.metrics?.[metric]
    if (Number.isFinite(value)) series.push({ position, value })
  })
  if (series.length < minSamples) return { ok: true, judged: false, n: series.length, spearman: null }
  const rho = spearman(series.map((entry) => entry.position), series.map((entry) => entry.value))
  if (rho !== null && Math.abs(rho) >= maxAbsSpearman) {
    return {
      ok: false, judged: true, n: series.length, spearman: rho,
      reason: `VOID: the A/A ${metric} drifts with run order (Spearman ${rho.toFixed(3)} over ${series.length} samples, limit ${maxAbsSpearman}) — the runs leave state behind, so tiers are confounded with time`,
    }
  }
  return { ok: true, judged: true, n: series.length, spearman: rho }
}

/** The whole sweep's verdict: the classifier, gated by rules 2, 4 and 5, and by run-order drift. */
export function evaluateSweep({ dimension, samples, tiers, budgets = sweepBudgets(samples), heldConstant, calibration, rotation, drift = evaluateRunOrderDrift(samples), minSamples = 3 }) {
  const voids = []
  if (!heldConstant) voids.push('VOID: held-constant was not evaluated (rule 2)')
  else if (!heldConstant.ok) voids.push(heldConstant.reason)
  if (!calibration) voids.push('VOID: no A/A calibration ran, so the sweep has no noise floor (rule 4)')
  else if (!calibration.ok) voids.push(calibration.reason)
  if (!rotation?.ok) voids.push(rotation?.reason ?? 'VOID: subject rotation was not evaluated (rule 5)')
  if (!drift?.ok) voids.push(drift?.reason ?? 'VOID: run-order drift was not evaluated')
  // A tier 0 (no comments, no flows) is a BASELINE: published, never
  // classified — a load ratio from 0 is undefined.
  const fullTable = tierTable(samples, { tiers })
  const baseline = fullTable.find((row) => row.load === 0) ?? null
  const table = fullTable.filter((row) => row.load > 0)
  const budgetTable = Object.fromEntries(Object.entries(budgets).map(([name, entry]) => [name, { budget: entry.budget, latency: entry.latency }]))
  const classification = classifyDimension({ dimension, tiers: table, budgets: budgetTable, options: { minSamples } })
  const verdict = voids.length > 0 ? 'VOID' : classification.verdict
  return { verdict, voids, classification, table, baseline, budgets, drift }
}

export const SWEEP_EXIT_CODES = Object.freeze({ PASS: 0, FALAISE: 1, VOID: 2 })
