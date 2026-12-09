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
 * the capacity harness (4) — the KNEE / PROGRESSIVE classifier of one capacity dimension.
 *
 * Pure: a tier table in, a verdict out. No clock, no I/O, so the rules of
 * the capacity bench §(4) and §(5) are executable against an archived series and against
 * hand-built ones that sit exactly on each threshold.
 *
 * THE INPUT. One dimension (e.g. "editors on ONE diagram"), its tiers in
 * increasing load, each tier a list of SAMPLES — one sample per fresh process
 * on a fresh subject, never one per latency observation (the run is the unit:
 * `diagramPeersCore.mjs`, "THE RUN IS THE UNIT"). A sample carries:
 *
 *   { metrics: { <name>: number, ... }, rho: number, lostEdits: number, divergence: boolean }
 *
 * THE BUDGETS. `{ <name>: { budget, latency } }`. A metric HOLDS while its value
 * is strictly below its budget — every the capacity bench budget is written `< x` — so a
 * value equal to the budget is red. `latency: true` marks the metrics whose
 * consecutive-tier ratio enters condition (i); a non-latency budget (a byte
 * count, a CPU share) still makes a knee, but a ratio of two of them says
 * nothing about a cliff in response time.
 *
 * §(4) GENOU, per metric: the first tier where the MEDIAN of the samples OR a
 * SINGLE sample reaches the budget. The dimension's first red tier is the
 * earliest of those. The STABLE capacity is the last tier where EVERY metric
 * holds in EVERY sample, and the metric that yields first is published.
 *
 * §(5) PROGRESSIF. PASS if all four hold, else FALAISE:
 *   (i)   for every pair of CONSECUTIVE tiers whose load ratio is at most
 *         `maxLoadRatio` (2), the ratio of the median latencies is at most `k`
 *         (3), up to and including the first red tier;
 *   (ii)  at the first red tier, each metric that is red there has a median at
 *         most `maxBudgetMultiple` (3) times its budget;
 *   (iii) rho < `maxRho` (1) at that tier — the median rho of its samples;
 *   (iv)  zero lost edits and zero divergence in every sample up to the tier
 *         that FOLLOWS the knee (or every tier, with no knee).
 *
 * VOID — the series is not one, and no verdict about the system exists:
 *   - an empty population (no tier, or a tier with no sample);
 *   - a tier with fewer than `minSamples` samples (the capacity bench §(2): at least 3);
 *   - a sample missing a budgeted metric, its rho where rho is read, or its
 *     loss/divergence witnesses where (iv) reads them;
 *   - loads that do not strictly increase.
 * A VOID is never a PASS and never a FALAISE: missing data cannot be a result.
 *
 * Choices the task text leaves open, made here and published in the verdict:
 *   - "la valeur" of (ii) is the tier MEDIAN, the same statistic (i) compares;
 *   - (iii) reads the median rho of the first red tier;
 *   - with no red tier, (ii) and (iii) are vacuously satisfied (there is no
 *     first red tier to read them at) and (i)/(iv) run over every tier.
 * `bisectPairs` lists the consecutive pairs whose median latency jumps by more
 * than `k`: the capacity bench bisects each of them once.
 */

export const KNEE_DEFAULTS = Object.freeze({
  k: 3,
  maxLoadRatio: 2,
  maxBudgetMultiple: 3,
  maxRho: 1,
  minSamples: 3,
})

/** Lower median, the convention `diagramPeersCore.mjs` already publishes. */
export function medianOf(values) {
  if (!values || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value)

/** A metric is red at a value equal to or above its budget (budgets are `<`). */
export function isRed(value, budget) {
  return value >= budget
}

function voidVerdict(dimension, reasons, extra = {}) {
  return {
    dimension,
    verdict: 'VOID',
    reasons,
    knees: null,
    firstRedTier: null,
    firstYieldingMetric: null,
    stableCapacity: null,
    conditions: null,
    bisectPairs: [],
    ...extra,
  }
}

/**
 * @param {object} input
 * @param {string} input.dimension
 * @param {Array<{ load: number, samples: Array<object> }>} input.tiers
 * @param {Record<string, { budget: number, latency?: boolean }>} input.budgets
 * @param {Partial<typeof KNEE_DEFAULTS>} [input.options]
 */
export function classifyDimension({ dimension = 'unnamed', tiers, budgets, options = {} } = {}) {
  const opts = { ...KNEE_DEFAULTS, ...options }
  const metricNames = Object.keys(budgets ?? {})
  const reasons = []

  // ── is this a series at all? Asserted BEFORE anything is said about it. ──
  if (metricNames.length === 0) return voidVerdict(dimension, ['VOID: no budgeted metric, so no knee can be placed'])
  for (const name of metricNames) {
    if (!finite(budgets[name]?.budget) || budgets[name].budget <= 0) {
      return voidVerdict(dimension, [`VOID: budget of ${name} is not a positive number`])
    }
  }
  if (!Array.isArray(tiers) || tiers.length === 0) {
    return voidVerdict(dimension, ['VOID: empty population — no tier was measured'])
  }
  for (let index = 0; index < tiers.length; index += 1) {
    const tier = tiers[index]
    if (!finite(tier?.load) || tier.load <= 0) return voidVerdict(dimension, [`VOID: tier #${index} has no positive load`])
    if (index > 0 && !(tier.load > tiers[index - 1].load)) {
      return voidVerdict(dimension, [`VOID: loads must strictly increase (${tiers[index - 1].load} then ${tier.load})`])
    }
    const samples = Array.isArray(tier.samples) ? tier.samples : []
    if (samples.length === 0) return voidVerdict(dimension, [`VOID: empty population at load ${tier.load}`])
    if (samples.length < opts.minSamples) {
      reasons.push(`VOID: load ${tier.load} has ${samples.length} sample(s), fewer than the ${opts.minSamples} required`)
      continue
    }
    samples.forEach((sample, sampleIndex) => {
      for (const name of metricNames) {
        if (!finite(sample?.metrics?.[name])) {
          reasons.push(`VOID: missing sample — ${name} of sample ${sampleIndex} at load ${tier.load}`)
        }
      }
    })
  }
  if (reasons.length > 0) return voidVerdict(dimension, reasons)

  // ── §(4) the knee of every metric ──
  const medians = tiers.map((tier) => Object.fromEntries(
    metricNames.map((name) => [name, medianOf(tier.samples.map((s) => s.metrics[name]))]),
  ))
  const knees = {}
  for (const name of metricNames) {
    const { budget } = budgets[name]
    const at = tiers.findIndex((tier, index) => isRed(medians[index][name], budget)
      || tier.samples.some((s) => isRed(s.metrics[name], budget)))
    knees[name] = at < 0 ? null : tiers[at].load
  }
  const redIndexes = metricNames.map((name) => (knees[name] === null ? -1 : tiers.findIndex((t) => t.load === knees[name])))
    .filter((index) => index >= 0)
  const firstRedIndex = redIndexes.length > 0 ? Math.min(...redIndexes) : -1
  const firstRedTier = firstRedIndex >= 0 ? tiers[firstRedIndex].load : null
  // The metric that yields first; ties are all published, in budget order.
  const firstYieldingMetric = firstRedIndex < 0
    ? null
    : metricNames.filter((name) => knees[name] === firstRedTier)
  const stableCapacity = firstRedIndex < 0
    ? tiers.at(-1).load
    : (firstRedIndex === 0 ? null : tiers[firstRedIndex - 1].load)

  // ── §(5) the four conditions ──
  const latencyMetrics = metricNames.filter((name) => budgets[name].latency === true)
  const lastIndexForRatios = firstRedIndex < 0 ? tiers.length - 1 : firstRedIndex
  const ratioChecks = []
  const bisectPairs = []
  for (let index = 1; index < tiers.length; index += 1) {
    const loadRatio = tiers[index].load / tiers[index - 1].load
    for (const name of latencyMetrics) {
      const before = medians[index - 1][name]
      const after = medians[index][name]
      const latencyRatio = before > 0 ? after / before : (after > 0 ? Infinity : 1)
      if (latencyRatio > opts.k) bisectPairs.push({ metric: name, from: tiers[index - 1].load, to: tiers[index].load, latencyRatio: round(latencyRatio) })
      if (index > lastIndexForRatios || loadRatio > opts.maxLoadRatio) continue
      ratioChecks.push({
        metric: name,
        from: tiers[index - 1].load,
        to: tiers[index].load,
        loadRatio: round(loadRatio),
        latencyRatio: round(latencyRatio),
        ok: latencyRatio <= opts.k,
      })
    }
  }
  const conditionI = { ok: ratioChecks.every((c) => c.ok), vacuous: ratioChecks.length === 0, checks: ratioChecks }
  // A pair (i) may not compare (load ratio above maxLoadRatio) whose latency
  // still jumps by more than k is a cliff the grid cannot see: §(5) localises it
  // by bisection, so until that pair is bisected the verdict is not PASS.
  const unresolved = bisectPairs.filter((pair) => {
    const index = tiers.findIndex((t) => t.load === pair.to)
    return index <= lastIndexForRatios && tiers[index].load / tiers[index - 1].load > opts.maxLoadRatio
  })

  let conditionII = { ok: true, vacuous: true, checks: [] }
  let conditionIII = { ok: true, vacuous: true, rho: null }
  if (firstRedIndex >= 0) {
    const tier = tiers[firstRedIndex]
    // "La valeur" of (ii) is the one that made the tier red: the median when the
    // median is red, otherwise the worst sample — §(4) lets ONE sample place
    // the knee, and reading the median there would call a 44 s sample
    // progressive because its two siblings were fast.
    let bySample = false
    const checks = firstYieldingMetric.map((name) => {
      const median = medians[firstRedIndex][name]
      const medianRed = isRed(median, budgets[name].budget)
      if (!medianRed) bySample = true
      const value = medianRed ? median : Math.max(...tier.samples.map((s) => s.metrics[name]))
      const ceiling = opts.maxBudgetMultiple * budgets[name].budget
      return { metric: name, median, value, statistic: medianRed ? 'median' : 'worst sample', ceiling, multiple: round(value / budgets[name].budget), ok: value <= ceiling }
    })
    conditionII = { ok: checks.every((c) => c.ok), vacuous: false, checks }
    const rhos = tier.samples.map((s) => s.rho)
    if (!rhos.every(finite)) {
      return voidVerdict(dimension, [`VOID: missing sample — rho at load ${tier.load}, the first red tier, where (iii) reads it`],
        { knees, firstRedTier, firstYieldingMetric, stableCapacity })
    }
    const rho = bySample ? Math.max(...rhos) : medianOf(rhos)
    conditionIII = { ok: rho < opts.maxRho, vacuous: false, rho, statistic: bySample ? 'worst sample' : 'median', load: tier.load }
  }

  // (iv) up to the tier that FOLLOWS the knee, inclusive.
  const lastIndexForIntegrity = firstRedIndex < 0 ? tiers.length - 1 : Math.min(tiers.length - 1, firstRedIndex + 1)
  const integrity = []
  for (let index = 0; index <= lastIndexForIntegrity; index += 1) {
    for (const [sampleIndex, sample] of tiers[index].samples.entries()) {
      if (!finite(sample?.lostEdits) || sample.lostEdits < 0 || typeof sample?.divergence !== 'boolean') {
        return voidVerdict(dimension, [`VOID: missing sample — loss/divergence witness of sample ${sampleIndex} at load ${tiers[index].load}`],
          { knees, firstRedTier, firstYieldingMetric, stableCapacity })
      }
      if (sample.lostEdits > 0 || sample.divergence) {
        integrity.push({ load: tiers[index].load, sample: sampleIndex, lostEdits: sample.lostEdits, divergence: sample.divergence })
      }
    }
  }
  const conditionIV = { ok: integrity.length === 0, throughLoad: tiers[lastIndexForIntegrity].load, violations: integrity }

  const conditions = { i: conditionI, ii: conditionII, iii: conditionIII, iv: conditionIV }
  const failed = Object.entries(conditions).filter(([, c]) => !c.ok).map(([key]) => key)
  if (!conditionI.ok) {
    for (const c of ratioChecks.filter((check) => !check.ok)) {
      reasons.push(`(i) ${c.metric}: ${c.from} -> ${c.to} (load x${c.loadRatio}) multiplies the median by ${c.latencyRatio}, above ${opts.k}`)
    }
  }
  if (!conditionII.ok) {
    for (const c of conditionII.checks.filter((check) => !check.ok)) {
      reasons.push(`(ii) ${c.metric} at the first red tier ${firstRedTier}: ${c.statistic} ${c.value} is ${c.multiple}x its budget, above ${opts.maxBudgetMultiple}x`)
    }
  }
  if (!conditionIII.ok) reasons.push(`(iii) rho ${conditionIII.rho} at the first red tier ${firstRedTier}, not below ${opts.maxRho}`)
  if (!conditionIV.ok) reasons.push(`(iv) ${integrity.length} sample(s) with lost edits or divergence up to load ${conditionIV.throughLoad}`)

  let verdict = failed.length === 0 ? 'PASS' : 'FALAISE'
  if (verdict === 'PASS' && firstRedIndex === 0) {
    verdict = 'VOID'
    reasons.push(`VOID: the first tier (${tiers[0].load}) is already red — the knee is not bracketed by a stable tier`)
  }
  if (verdict === 'PASS' && unresolved.length > 0) {
    verdict = 'VOID'
    for (const pair of unresolved) reasons.push(`VOID: pending bisection — ${pair.metric} ${pair.from} -> ${pair.to} jumps x${pair.latencyRatio} over a load ratio (i) does not compare`)
  }
  return {
    dimension,
    verdict,
    pendingBisection: unresolved,
    reasons,
    failedConditions: failed,
    knees,
    firstRedTier,
    firstYieldingMetric,
    stableCapacity,
    medians: tiers.map((tier, index) => ({ load: tier.load, samples: tier.samples.length, ...medians[index] })),
    conditions,
    bisectPairs,
    options: opts,
    interpretation: {
      conditionIIStatistic: 'tier median when the median is red; the worst sample when one sample alone made the tier red',
      conditionIIIStatistic: 'rho with the same rule: median, or the worst sample',
      unbracketed: 'a knee at the first tier with every condition met is VOID (no stable tier below it)',
      pendingBisection: 'a pair above maxLoadRatio whose latency jumps by more than k makes a PASS VOID until it is bisected',
      redAt: 'value >= budget (budgets are strict upper bounds)',
      noRedTier: '(ii) and (iii) vacuous; (i) and (iv) over every tier',
    },
  }
}

function round(value) {
  return Number.isFinite(value) ? Number(value.toFixed(4)) : value
}
