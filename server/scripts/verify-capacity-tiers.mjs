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
 * the capacity harness (3) — the CAPACITY ORCHESTRATOR: one scenario of the capacity bench matrix,
 * swept over its tiers under rules 1 to 5 of `verify-diagram-peer-tiers.mjs`,
 * generalised to any dimension (`qa/capacityTiersCore.mjs` spells them out),
 * and classified by `qa/capacityKnee.mjs`. HARNESS ONLY: a run of this script
 * is a measurement, never a capacity claim until the capacity bench (0) engages budgets.
 *
 *   # a scenario on minted diagrams (S5, S6c, S6f, S8, S9): a running server
 *   DIAGRAM_PEER_API=http://localhost:<port> CAPACITY_SCENARIO=S8 CAPACITY_VARIANT=shared \
 *   CAPACITY_NDJSON=/path/s8.ndjson DIAGRAM_PEER_DURATION_MS=30000 \
 *     node scripts/verify-capacity-tiers.mjs
 *
 *   # a scenario on templates (S1, S3, S4): templates built first, the server
 *   # is started by THIS script on a per-run copy
 *   CAPACITY_PG_ADMIN_URL=postgres://.../postgres CAPACITY_SERVER_PORT=<port> \
 *   CAPACITY_SCENARIO=S1 CAPACITY_NDJSON=/path/s1.ndjson ... node scripts/verify-capacity-tiers.mjs
 *
 * EVERY SAMPLE IS APPENDED to CAPACITY_NDJSON the moment it ends, after a
 * `plan` line and before the `verdict` line: a sweep killed at hour three
 * keeps every sample it took (measurement-traps.md).
 *
 * Exit code: 0 PASS, 1 FALAISE, 2 VOID (`SWEEP_EXIT_CODES`).
 */

import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus, hostname, tmpdir, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { evaluateAaCalibration, planInterleavedRuns } from '../qa/diagramPeersCore.mjs'
import {
  armEnvironment,
  CAPACITY_BUDGETS,
  CAPACITY_SCENARIOS,
  dimensionKnobs,
  evaluateHeldConstant,
  evaluateSubjectRotation,
  evaluateSweep,
  ndjsonLine,
  OP_P99_BUDGET,
  RATE_VARIANTS,
  sampleFromFleetReport,
  SWEEP_EXIT_CODES,
} from '../qa/capacityTiersCore.mjs'
import { assertNoRunCopies, evaluateDiskBudget, runDatabaseName, templateDatabaseName } from '../qa/capacitySeedCore.mjs'
import { databaseUrl, freeBytes, openAdmin, startServer } from '../qa/capacityStack.mjs'
import { envNumber } from '../src/envNumber.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = dirname(HERE)
const FLEET = join(HERE, 'verify-diagram-peer-fleet.mjs')
const RUNNER = join(HERE, 'verify-diagram-peer-load.mjs')

const SCENARIO = process.env.CAPACITY_SCENARIO ?? ''
const VARIANT = process.env.CAPACITY_VARIANT || null
const RATE_NAME = process.env.CAPACITY_RATE ?? 'steady'
const RUNS = envNumber('CAPACITY_RUNS', { fallback: 3, minimum: 1, maximum: 50, integer: true })
const NDJSON = process.env.CAPACITY_NDJSON
const REPORT_PATH = process.env.CAPACITY_REPORT || null
const CALIBRATION = process.env.CAPACITY_CALIBRATION !== 'off'
const DURATION_MS = envNumber('DIAGRAM_PEER_DURATION_MS', { fallback: 0, minimum: 1_000, maximum: 86_400_000 })
const RUN_TIMEOUT_MS = envNumber('CAPACITY_RUN_TIMEOUT_MS', { fallback: 900_000, minimum: 10_000, maximum: 86_400_000 })
const SEED_TIMEOUT_MS = envNumber('CAPACITY_SEED_TIMEOUT_MS', { fallback: 600_000, minimum: 10_000, maximum: 86_400_000 })
const LOGIN_EMAIL = process.env.DIAGRAM_PEER_LOGIN_EMAIL ?? 'capacity-bench@maplespire.local'
const ADMIN_URL = process.env.CAPACITY_PG_ADMIN_URL || null
const SERVER_PORT = envNumber('CAPACITY_SERVER_PORT', { fallback: 3418, minimum: 1_024, maximum: 65_535, integer: true })
const WORK_DIR = process.env.CAPACITY_WORK_DIR ?? join(tmpdir(), 'maplespire-capacity')
const MIN_SAMPLES = envNumber('CAPACITY_MIN_SAMPLES', { fallback: 3, minimum: 1, maximum: 50, integer: true })
// the capacity bench §(2): every sample warms up at its own rate before the measured
// window. 45 s by default; a shorter value is a declared smoke setting.
const LOAD_WARMUP_MS = envNumber('CAPACITY_LOAD_WARMUP_MS', { fallback: 45_000, minimum: 0, maximum: 3_600_000 })
// The disk bound on what a sample adds: the copies plus the templates stay
// under the budget and the host keeps its floor, asserted after each copy.
const DISK_BUDGET_BYTES = envNumber('CAPACITY_DISK_BUDGET_BYTES', { fallback: 40 * 2 ** 30, minimum: 1, maximum: 2 ** 50 })
const MIN_FREE_BYTES = envNumber('CAPACITY_MIN_FREE_BYTES', { fallback: 50 * 2 ** 30, minimum: 0, maximum: 2 ** 50 })
const FREE_PATH = process.env.CAPACITY_FREE_PATH ?? '/'

// What a signal must give back: the sample's server, its database copy and
// the fleet's process group. Without this a Ctrl-C leaves a live server on
// the bench port and a cap_run_* copy on the disk (measured 2026-12-08).
const live = { server: null, database: null, admin: null, child: null }

const commitSha = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: SERVER_DIR, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
})()

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

function selectTiers(definition) {
  const raw = process.env.CAPACITY_TIERS
  if (!raw) return definition.tiers
  const tiers = raw.split(',').map((t) => Number(t.trim()))
  for (const tier of tiers) {
    if (!definition.tiers.includes(tier)) throw new Error(`tier ${tier} is not a tier of ${SCENARIO} (${definition.tiers.join(', ')})`)
  }
  return [...new Set(tiers)].sort((a, b) => a - b)
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

async function assertDisk(admin, when) {
  const verdict = evaluateDiskBudget({ databases: await admin.sizes(), budgetBytes: DISK_BUDGET_BYTES, freeBytes: freeBytes(FREE_PATH), minFreeBytes: MIN_FREE_BYTES })
  if (!verdict.ok) throw new Error(`disk bound ${when}: ${verdict.reason}`)
  return verdict
}

function spawnJson(script, env, reportPath, timeoutMs) {
  return new Promise((resolve) => {
    // Detached: its own process GROUP, so a timeout or a signal kills the
    // fleet AND its workers, not the coordinator alone.
    const child = spawn(process.execPath, [script], { cwd: SERVER_DIR, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    live.child = child
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.stdout.resume()
    const timer = setTimeout(() => killGroup(child), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      if (live.child === child) live.child = null
      try {
        resolve({ code, report: JSON.parse(readFileSync(reportPath, 'utf8')), stderr })
      } catch (error) {
        resolve({ code, report: null, stderr: `${stderr.trim().slice(-600)} ${error.message}` })
      }
    })
  })
}

/** Rule 5 on minted diagrams: a fresh SET for this run, its ids returned. */
async function mintDiagrams(runEnv, prefix, api) {
  const count = Number(runEnv.DIAGRAM_PEER_DIAGRAMS ?? 1)
  if (!Number.isInteger(count) || count < 1) throw new Error(`DIAGRAM_PEER_DIAGRAMS must be a count for a minted subject, got ${runEnv.DIAGRAM_PEER_DIAGRAMS}`)
  const reportPath = join(WORK_DIR, `seed-${prefix}.json`)
  const { report, stderr, code } = await spawnJson(RUNNER, {
    ...runEnv,
    DIAGRAM_PEER_API: api,
    DIAGRAM_PEER_LOGIN_EMAIL: LOGIN_EMAIL,
    DIAGRAM_PEER_SEED: '1',
    DIAGRAM_PEER_SEED_NAME: prefix,
    DIAGRAM_PEER_SEED_COUNT: String(count),
    DIAGRAM_PEER_SEED_FRESH: '1',
    DIAGRAM_PEER_SEED_REPORT: reportPath,
  }, reportPath, SEED_TIMEOUT_MS)
  if (!report?.diagrams?.length) throw new Error(`could not mint ${count} diagram(s) under ${prefix} (exit ${code}): ${stderr}`)
  return { ids: report.diagrams.map((d) => d.documentId), expectedJournal: report.seedChanges ?? null, count }
}

async function readDeclaration(url) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const { rows } = await client.query('SELECT body FROM capacity_seed_declaration LIMIT 2')
    if (rows.length !== 1) throw new Error(`the copy carries ${rows.length} seed declaration(s), not one`)
    return rows[0].body
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function runSample({ definition, entry, load, runEnv, workers, admin }) {
  const runId = `cap-${SCENARIO}-${entry.label}-r${entry.run}-${tag()}`
  const reportPath = join(WORK_DIR, `${runId}.json`)
  const fleetEnv = {
    ...runEnv,
    DIAGRAM_FLEET_WORKERS: String(workers),
    DIAGRAM_FLEET_REPORT: reportPath,
    DIAGRAM_PEER_RUN_ID: runId,
    DIAGRAM_PEER_LOGIN_EMAIL: LOGIN_EMAIL,
    DIAGRAM_PEER_DURATION_MS: String(DURATION_MS),
    DIAGRAM_PEER_LOAD_WARMUP_MS: String(LOAD_WARMUP_MS),
  }
  let subject = { kind: definition.subject, ids: [] }
  let server = null
  let database = null
  try {
    if (definition.subject === 'diagrams') {
      const api = process.env.DIAGRAM_PEER_API
      if (!api) throw new Error('DIAGRAM_PEER_API is required for a scenario on minted diagrams')
      const prefix = runId.toLowerCase().replace(/[^a-z0-9-]/g, '-')
      const minted = await mintDiagrams(runEnv, prefix, api)
      subject = { kind: 'diagrams', ids: minted.ids, prefix }
      Object.assign(fleetEnv, { DIAGRAM_PEER_API: api, DIAGRAM_PEER_SEED_NAME: prefix, DIAGRAM_PEER_DIAGRAMS: String(minted.count) })
      if (Number.isFinite(minted.expectedJournal)) fleetEnv.DIAGRAM_PEER_EXPECTED_JOURNAL = String(minted.expectedJournal)
    } else if (definition.subject === 'template') {
      database = runDatabaseName(SCENARIO, load, `${entry.label}-r${entry.run}-${tag()}`)
      live.database = database
      const copyMs = await admin.create(database, { template: templateDatabaseName(SCENARIO, load) })
      await assertDisk(admin, `after copying ${database}`)
      const url = databaseUrl(ADMIN_URL, database)
      const declaration = await readDeclaration(url)
      const workspace = declaration?.declaration?.workspaces?.[0]
      if (!workspace?.landscapeId) throw new Error(`${database} declares no workspace`)
      subject = { kind: 'template', ids: [database], database, copyMs, declaration: { spec: declaration.spec, workspaces: declaration.declaration.workspaces.length } }
      const log = []
      server = await startServer({
        cwd: SERVER_DIR,
        env: { DATABASE_URL: url, ORG_SEED: 'off', AUTH: 'on', AUTH_DEV_LOGIN: 'on' },
        port: SERVER_PORT,
        log: (chunk) => { if (log.length < 400) log.push(String(chunk)) },
      })
      live.server = server
      Object.assign(fleetEnv, {
        DIAGRAM_PEER_API: `http://localhost:${SERVER_PORT}`,
        DIAGRAM_PEER_LANDSCAPE_ID: workspace.landscapeId,
        DIAGRAM_PEER_VERSION_ID: workspace.versionId,
        DIAGRAM_PEER_SEED_NAME: declaration.declaration.plan.prefix,
        CAPACITY_SUBJECT_DATABASE: database,
      })
      if (Number.isFinite(workspace.diagramChanges)) fleetEnv.DIAGRAM_PEER_EXPECTED_JOURNAL = String(workspace.diagramChanges)
    } else {
      throw new Error(`subject ${definition.subject} is not run by this orchestrator`)
    }
    const { report, stderr, code } = await spawnJson(FLEET, fleetEnv, reportPath, RUN_TIMEOUT_MS)
    const fleetReport = report ?? { outcome: 'void', voids: [`VOID: no fleet report (exit ${code}): ${stderr}`], failures: [] }
    return { runId, subject, fleetEnv, fleetReport }
  } catch (error) {
    return { runId, subject, fleetEnv, fleetReport: { outcome: 'void', voids: [`VOID: ${error.message}`], failures: [] } }
  } finally {
    if (server) await server.stop()
    live.server = null
    if (database) await admin.drop(database)
    live.database = null
  }
}

async function releaseOnSignal(signal) {
  console.error(`[capacity] ${signal}: stopping the sample's server, fleet and copy`)
  if (live.child) killGroup(live.child)
  try {
    if (live.server) await live.server.stop()
    if (live.database && live.admin) await live.admin.drop(live.database)
  } catch (error) {
    console.error(`[capacity] release failed: ${error.message}`)
  } finally {
    await live.admin?.end().catch(() => undefined)
    process.exit(SWEEP_EXIT_CODES.VOID)
  }
}

async function main() {
  const definition = CAPACITY_SCENARIOS[SCENARIO]
  if (!definition) throw new Error(`CAPACITY_SCENARIO must be one of ${Object.keys(CAPACITY_SCENARIOS).join(', ')}`)
  if (!NDJSON) throw new Error('CAPACITY_NDJSON is required: every sample is appended there as it ends')
  const rate = RATE_VARIANTS[RATE_NAME]
  if (!rate) throw new Error(`CAPACITY_RATE must be one of ${Object.keys(RATE_VARIANTS).join(', ')}`)
  mkdirSync(WORK_DIR, { recursive: true })
  mkdirSync(dirname(NDJSON), { recursive: true })
  const write = (record) => appendFileSync(NDJSON, ndjsonLine({ scenario: SCENARIO, variant: VARIANT, rate: RATE_NAME, at: new Date().toISOString(), ...record }))

  if (definition.instrument === 'unavailable' || definition.instrument === 'load-soak') {
    const reason = definition.instrument === 'load-soak'
      ? `VOID: ${SCENARIO} is delegated to the soak bench (${definition.command}, SYNC_LOAD_USERS_PER_WORKSPACE = tier / 2); this orchestrator does not drive it`
      : `VOID: ${SCENARIO} has no instrument — ${definition.limits}`
    write({ kind: 'verdict', verdict: 'VOID', voids: [reason] })
    console.log(`[capacity] ${reason}`)
    process.exitCode = SWEEP_EXIT_CODES.VOID
    return
  }
  if (!(DURATION_MS > 0)) throw new Error('DIAGRAM_PEER_DURATION_MS must be positive')
  if (definition.subject === 'template' && !ADMIN_URL) throw new Error('CAPACITY_PG_ADMIN_URL is required for a scenario on templates')

  const tiers = selectTiers(definition)
  const calibrationTier = envNumber('CAPACITY_CALIBRATION_TIER', { fallback: tiers.includes(definition.reference) ? definition.reference : tiers[0], minimum: 0, maximum: 10_000_000, integer: true })
  if (!tiers.includes(calibrationTier)) throw new Error(`the calibration tier ${calibrationTier} is not one of the swept tiers`)
  const envOf = (load) => armEnvironment(definition, load, { variant: VARIANT, rate })
  // Rule 1: the SAME worker count at every tier, sized for the largest.
  const maxPeers = Math.max(...tiers.map((load) => Number(envOf(load).DIAGRAM_FLEET_PEERS ?? 1)))
  const minPeers = Math.min(...tiers.map((load) => Number(envOf(load).DIAGRAM_FLEET_PEERS ?? 1)))
  const workers = envNumber('CAPACITY_WORKERS', { fallback: Math.min(Math.ceil(maxPeers / 10), minPeers), minimum: 1, maximum: 64, integer: true })
  if (workers > minPeers) {
    throw new Error(`${workers} worker(s) exceed the peers of the smallest tier; rule 1 holds the worker count constant, so lower CAPACITY_WORKERS`)
  }
  // planInterleavedRuns takes positive integer slots; a tier may be 0 (S6).
  const arms = [
    ...tiers.map((load, index) => ({ tier: index + 1, label: `tier-${load}`, load })),
    ...(CALIBRATION ? [{ tier: tiers.length + 1, label: 'aa-A', load: calibrationTier }, { tier: tiers.length + 2, label: 'aa-B', load: calibrationTier }] : []),
  ]
  const loadOf = new Map(arms.map((arm) => [arm.label, arm.load]))
  const plan = planInterleavedRuns(arms, RUNS)

  write({
    kind: 'plan', commitSha, title: definition.title, regime: definition.regime, subject: definition.subject,
    tiers, runs: RUNS, workers, calibrationTier: CALIBRATION ? calibrationTier : null, durationMs: DURATION_MS, loadWarmupMs: LOAD_WARMUP_MS,
    order: plan.map((entry) => entry.label), budgets: CAPACITY_BUDGETS, opBudget: OP_P99_BUDGET, limits: definition.limits ?? null,
    harnessOnly: 'harness measurement, not a capacity claim (G4-18a)',
    environment: { host: hostname(), logicalCpus: cpus().length, totalMemoryBytes: totalmem() },
  })
  console.log(`[capacity] ${SCENARIO}${VARIANT ? `/${VARIANT}` : ''} at ${RATE_NAME}: tiers ${tiers.join(', ')} x ${RUNS} run(s), ${workers} worker(s) at every tier` +
    (CALIBRATION ? `, A/A at ${calibrationTier}` : ', WITHOUT calibration'))
  console.log(`[capacity] executed order: ${plan.map((entry) => entry.label).join(' -> ')}`)

  const admin = ADMIN_URL ? openAdmin(ADMIN_URL) : null
  live.admin = admin
  process.once('SIGINT', () => { void releaseOnSignal('SIGINT') })
  process.once('SIGTERM', () => { void releaseOnSignal('SIGTERM') })
  const samples = []
  const runs = []
  const armsRun = []
  try {
    if (admin) {
      // Entry cleanup: a copy left by a killed earlier sweep is dropped, then
      // the absence is ASSERTED, then the disk bound.
      const leftovers = (await admin.list()).filter((name) => name.startsWith('cap_run_'))
      for (const name of leftovers) await admin.drop(name)
      if (leftovers.length > 0) console.log(`[capacity] entry cleanup: dropped ${leftovers.join(', ')}`)
      assertNoRunCopies(await admin.list())
      await assertDisk(admin, 'at entry')
    }
    for (const entry of plan) {
      const load = loadOf.get(entry.label)
      const runEnv = envOf(load)
      const startedAt = new Date().toISOString()
      process.stdout.write(`[capacity] #${entry.position + 1}/${plan.length} ${entry.label} run ${entry.run} … `)
      const result = await runSample({ definition, entry, load, runEnv, workers, admin })
      const sample = { label: entry.label, ...sampleFromFleetReport(result.fleetReport) }
      samples.push(sample)
      runs.push({ label: entry.label, run: entry.run, subjectIds: result.subject.ids })
      // Rule 2 is judged on what each run was STARTED with, per-run ids included.
      armsRun.push({ label: `${entry.label}#${entry.run}`, tier: load, env: result.fleetEnv })
      write({
        kind: 'sample', label: entry.label, load, run: entry.run, position: entry.position, startedAt, endedAt: new Date().toISOString(),
        runId: result.runId, subject: result.subject, sample,
        fleet: { outcome: result.fleetReport.outcome, voids: result.fleetReport.voids ?? [], failures: result.fleetReport.failures ?? [], mix: result.fleetReport.mix ?? null, pooledLatency: result.fleetReport.pooledLatency ?? null, serverEventLoop: result.fleetReport.serverEventLoop ?? null, machineCpu: result.fleetReport.machineCpu ?? null },
      })
      console.log(`${sample.outcome} — p99 ${sample.metrics['editLatency.p99'] ?? '-'} ms, rho ${sample.rho ?? '-'}, wall ${sample.wall}` +
        (result.fleetReport.outcome !== 'passed' ? ` — ${[...(result.fleetReport.voids ?? []), ...(result.fleetReport.failures ?? [])].join('; ').slice(0, 200)}` : ''))
      if (admin) assertNoRunCopies(await admin.list())
    }
  } finally {
    await admin?.end()
  }

  const referenceTier = tiers.includes(definition.reference) ? definition.reference : tiers[0]
  const heldConstant = evaluateHeldConstant(armsRun.filter((arm) => !arm.label.startsWith('aa-')), {
    referenceTier, allowed: dimensionKnobs(definition),
  })
  const calibrationValues = (label) => samples.filter((s) => s.label === label && s.outcome !== 'void' && s.wall !== 'harness' && s.wall !== 'unknown').map((s) => s.metrics['editLatency.p99'])
  const calibration = CALIBRATION ? evaluateAaCalibration({ armA: calibrationValues('aa-A'), armB: calibrationValues('aa-B') }) : null
  const rotation = evaluateSubjectRotation(runs)
  const sweep = evaluateSweep({
    dimension: `${SCENARIO}${VARIANT ? `/${VARIANT}` : ''}@${RATE_NAME}`,
    samples, tiers, heldConstant, calibration, rotation, minSamples: MIN_SAMPLES,
  })
  write({ kind: 'verdict', verdict: sweep.verdict, voids: sweep.voids, classification: sweep.classification, table: sweep.table, baseline: sweep.baseline, budgets: sweep.budgets, drift: sweep.drift, heldConstant, calibration, rotation })
  console.log(`[capacity] verdict ${sweep.verdict}${sweep.voids.length ? ` — ${sweep.voids.join('; ')}` : ''}`)
  console.log(`[capacity] classifier: ${sweep.classification.verdict} — ${(sweep.classification.reasons ?? []).join('; ').slice(0, 400)}`)
  if (REPORT_PATH) writeFileSync(REPORT_PATH, `${JSON.stringify({ scenario: SCENARIO, variant: VARIANT, rate: RATE_NAME, commitSha, plan, samples, sweep, heldConstant, calibration, rotation }, null, 2)}\n`)
  process.exitCode = SWEEP_EXIT_CODES[sweep.verdict]
}

main().catch((error) => {
  console.error(`[capacity] failed: ${error.stack ?? error.message}`)
  process.exitCode = SWEEP_EXIT_CODES.VOID
})
