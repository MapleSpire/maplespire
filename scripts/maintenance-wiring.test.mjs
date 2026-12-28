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
 * A MAINTENANCE JOB THAT NOTHING SCHEDULES IS NOT A MAINTENANCE JOB.
 *
 * The failure is silent by construction: every unit and integration test
 * passes, the module is exported and imported, and the job simply never runs.
 * Deleting the one line in `index.ts` that schedules it would turn a working
 * feature off without turning anything red.
 *
 * So this asserts the wiring exists, from the outside, on the shipped source.
 *
 * WHAT IT CANNOT DO, said plainly rather than left to be assumed: it is a source
 * check, not an execution. It proves a scheduler call is present and reaches the
 * tick; it does not prove the scheduler fires, that the interval is sane, or
 * that the job does anything. `server/qa/t28f-window.mts` executes the window;
 * this stops the window from being disconnected afterwards.
 *
 * THE FSCK TICK IS DELIBERATELY NOT REQUIRED HERE. `runFsckQueueTick` exists
 * and is tested but is not yet scheduled in production; it is listed as
 * `KNOWN_UNWIRED` so this file documents the gap instead of going red on it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = join(ROOT, 'server', 'src', 'index.ts')
const source = readFileSync(INDEX, 'utf8')

/**
 * Each entry: a queue-driven job, the symbol whose presence proves the tick is
 * reached, and the scheduler call that must appear with it.
 */
const WIRED = [
  {
    job: 'compaction queue (T-28f)',
    // The tick call itself, not merely the import: an import that nothing calls
    // is exactly the state this file exists to reject.
    tick: 'compactionQueue.tick()',
    scheduler: 'setInterval',
    // The stop must be registered too, or a shutdown leaves a timer holding the
    // event loop open with a destructive job on it.
    stop: 'clearInterval(compactionQueueTimer)',
  },
  {
    // the repair of a promoted workspace's stub diagram rows. ON by
    // default, so a deployment that loses this tick silently keeps serving
    // registry stubs — and forking drafts that lose their layouts.
    job: 'promoted-workspace DiagramDoc catch-up (T-SUM-3b)',
    tick: 'staticDiagramCatchUpQueue.tick()',
    scheduler: 'setInterval',
    stop: 'clearInterval(staticDiagramCatchUpTimer)',
  },
  {
    // the static plane reaper. REPORT by default; nothing else ever
    // takes a folded static overlay segment out of the GC's static manifest.
    job: 'static plane reaper (T-SUM-7)',
    tick: 'staticPlaneReaperQueue.tick()',
    scheduler: 'setInterval',
    stop: 'clearInterval(staticPlaneReaperTimer)',
  },
  {
    // the only report of what the static baseline could take from a
    // chain that otherwise only grows.
    job: 'static baseline compaction',
    tick: 'staticBaselineCompactionQueue.tick()',
    scheduler: 'setInterval',
    stop: 'clearInterval(staticBaselineCompactionTimer)',
  },
  {
    // the asynchronous summary copy. ON by default: a deployment that
    // loses this tick leaves every requested copy "preparing" for ever.
    job: 'asynchronous summary copy (T-SUM-9)',
    tick: 'versionCopyQueue.tick()',
    scheduler: 'setInterval',
    stop: 'clearInterval(versionCopyTimer)',
  },
  {
    // Without it, an element held twice waits for a nightly fold that
    // most workspaces never get.
    job: 'elements held twice',
    tick: 'duplicateShardSweepTick()',
    scheduler: 'setInterval',
    stop: 'clearInterval(duplicateShardSweepTimer)',
  },
]

/** The trimmed lines between `start` (exactly once in index.ts) and the next `end`. */
function linesOf(start, end) {
  const at = source.indexOf(start)
  assert.ok(at >= 0 && source.indexOf(start, at + 1) < 0, `index.ts must contain \`${start}\` exactly once`)
  const stop = source.indexOf(end, at)
  assert.ok(stop > at, `\`${end}\` must follow \`${start}\``)
  return source.slice(at, stop).split('\n').map((line) => line.trim())
}

// the static diagram catch-up. EXACT LINES inside the catch-up's own construction and timer, not
// substrings anywhere in index.ts: a QA lens measured the substring form green
// with the tick never fired, the switch forced off, `apply` handed an empty
// page (the catch-up recorded complete over every stub), the readiness gone
// and a shared adapter.
test('the DiagramDoc catch-up is built with the switch, a fresh adapter, the readiness and the static projector', () => {
  const lines = linesOf('const staticDiagramCatchUpQueue = createStaticDiagramCatchUpQueue({', 'const staticDiagramCatchUpTimer')
  for (const line of [
    // ON by default, consulted as is: no extra condition may ride on it.
    'killSwitch: () => staticDiagramCatchUpEnabled(),',
    // A fresh adapter per run: its chunk ledger is never pruned on reads.
    'storage: new PostgresStorageAdapter({ db: pool }),',
    'ready: () => projector.catchUpReadiness(workspace),',
    // THIS cell's static projector writes each page, with the page it was given.
    'apply: (key, entries, progress) => projector.catchUpDiagramDocs(key, entries, progress),',
  ]) assert.ok(lines.includes(line), `the catch-up queue's construction lost the line \`${line}\``)
})

test('the DiagramDoc catch-up timer calls its tick unconditionally', () => {
  const lines = linesOf('const staticDiagramCatchUpTimer = setInterval(() => {', '}, staticDiagramCatchUpTickMs)')
  assert.equal(lines[1], 'void staticDiagramCatchUpQueue.tick().then((tick) => {',
    'the first statement of the timer must be the tick itself')
})

// the static-plane reaper. Exact lines inside the reaper's construction: the mode read on
// every claim (never a boot-time constant), the FENCED run (every page
// re-asserts the token), the fence and the static cold build cold build handed to the
// run as its witness.
test('the static plane reaper is built with its mode, a fenced run, the fence and the cold build witness', () => {
  const lines = linesOf('const staticPlaneReaperQueue = createStaticPlaneReaperQueue({', 'const staticPlaneReaperTimer')
  for (const line of [
    'mode: () => staticPlaneReaperMode(),',
    // The run applies only in the mode the queue hands it: report by default.
    'run: async (workspace, apply) => {',
    'apply,',
    'const outcome = await maintenanceCoordinator!.runFenced(',
    'STATIC_PLANE_REAPER_JOB,',
    'fence,',
    'coldBuild: () => runStaticColdBuild({ db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace }),',
  ]) assert.ok(lines.includes(line), `the reaper queue's construction lost the line \`${line}\``)
})

test('the static plane reaper timer calls its tick unconditionally', () => {
  const lines = linesOf('const staticPlaneReaperTimer = setInterval(() => {', '}, staticPlaneReaperTickMs)')
  assert.equal(lines[1], 'void staticPlaneReaperQueue.tick().then((tick) => {',
    'the first statement of the timer must be the tick itself')
})

test('the static baseline compaction is built with its mode, the coordinator and a fresh adapter, and its timer ticks unconditionally', () => {
  const lines = linesOf('const staticBaselineCompactionQueue = createStaticBaselineCompactionQueue({', 'const staticBaselineCompactionTimer')
  for (const line of [
    'queue: staticBaselineCompactionDueWorkSeam(pool, syncCellOwnershipConfig().cellId),',
    'mode: () => staticBaselineCompactionMode(),',
    'owns: (workspace) => !syncCellOwnership?.enabled || syncCellOwnership.owns(workspace),',
    'const outcome = await maintenanceCoordinator!.run(',
    'STATIC_BASELINE_COMPACTION_JOB,',
    // the apply pass first (recovery only in report mode),
    // its lifecycle lock on its own pool, a fresh adapter each time.
    'const applied = await applyStaticBaselineCompaction({',
    'db: pool, lockDb: lifecycleApplyPool, storage: new PostgresStorageAdapter({ db: pool }), repo, workspace,',
    'recoverOnly: !apply,',
    'const report = await reportStaticBaselineCompaction({ db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace })',
  ]) assert.ok(lines.includes(line), `the compaction queue's construction lost the line \`${line}\``)
  const timer = linesOf('const staticBaselineCompactionTimer = setInterval(() => {', '}, staticBaselineCompactionTickMs)')
  assert.equal(timer[1], 'void staticBaselineCompactionQueue.tick().then((tick) => {')
})

// exact lines of the copy queue's construction — the switch as is,
// the run under the coordinator keyed by the copy, a fresh adapter.
test('the summary copy queue is built with the switch, the coordinator keyed by the copy and a fresh adapter', () => {
  const lines = linesOf('const versionCopyQueue = createVersionCopyQueue({', 'const versionCopyTimer')
  for (const line of [
    'killSwitch: () => versionCopyQueueEnabled(),',
    'const outcome = await maintenanceCoordinator!.run(VERSION_COPY_JOB, () => runVersionCopy({',
    'db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace,',
    '}), { workspace })',
  ]) assert.ok(lines.includes(line), `the copy queue's construction lost the line \`${line}\``)
})

test('the summary copy timer calls its tick unconditionally', () => {
  const lines = linesOf('const versionCopyTimer = setInterval(() => {', '}, versionCopyTickMs)')
  assert.equal(lines[1], 'void versionCopyQueue.tick().then((tick) => {',
    'the first statement of the timer must be the tick itself')
})

const KNOWN_UNWIRED = [
  {
    symbol: 'runFsckQueueTick',
    owner: 'T-26 / T-27',
  },
]

// With the tick commented out, or the sweep given no static
// fence, the substring form stayed green both times.
test('the sweep of the elements held twice has the fence of each plane and the shared slot, and its timer ticks unconditionally', () => {
  const lines = linesOf('const duplicateShardSweepTick = createDuplicateShardSweepTick({', 'const duplicateShardSweepTimer')
  for (const line of [
    'residentProjectorInstanceId: epochSweepCommon.residentProjectorInstanceId,',
    'staticFence: epochSweepCommon.staticFence,',
    'owns: epochSweepCommon.owns,',
    'exclusion: poolHeavyPasses,',
  ]) assert.ok(lines.includes(line), `the sweep's construction lost the line \`${line}\``)
  assert.equal(linesOf('const duplicateShardSweepTimer = setInterval(() => {', '}, DUPLICATE_SHARD_SWEEP_INTERVAL_MS)')[1], 'void duplicateShardSweepTick()')
})

test('every wired maintenance tick is actually reached from a scheduler', () => {
  for (const entry of WIRED) {
    assert.ok(
      source.includes(entry.tick),
      `${entry.job}: index.ts no longer contains \`${entry.tick}\`. The job is exported, imported and `
      + 'tested, and nothing runs it — the state the fsck tick is still in.',
    )
    assert.ok(
      source.includes(entry.scheduler),
      `${entry.job}: no \`${entry.scheduler}\` in index.ts, so nothing repeats the tick.`,
    )
  }
})

test('every wired tick registers a way to stop it', () => {
  for (const entry of WIRED) {
    assert.ok(
      source.includes(entry.stop),
      `${entry.job}: \`${entry.stop}\` is gone, so shutdown leaves the timer running.`,
    )
    assert.ok(
      source.includes('maintenanceScheduleStops.push(() => clearInterval'),
      `${entry.job}: the stop is not registered in \`maintenanceScheduleStops\`, so shutdown never calls it.`,
    )
  }
})

test('the compaction queue is wired OFF by default, at two independent switches', () => {
  // The wiring existing is not the same as the wiring being armed, and the two
  // must not drift: an unattended destructive job must stay behind both an
  // explicit `COMPACTION_QUEUE=on` and a non-empty allow-list.
  assert.ok(
    source.includes('compactionQueueEnabled()'),
    'the queue no longer consults COMPACTION_QUEUE, so it would run on every deployment',
  )
  assert.ok(
    source.includes("admission.scope === 'allowlisted'"),
    'the queue no longer restricts itself to allow-listed workspaces',
  )
  assert.ok(
    source.includes('workspaceKeyedMaintenanceEnabled()'),
    'the queue no longer refuses to run under the job-name-keyed exclusion, which cannot tell '
    + 'two workspaces apart in `maintenance_job_status`',
  )
})

test('the compaction re-attach retry is wired through wireCompactionReattach, with the objects it is tested with, and its hooks reach the pass', () => {
  // What each object is USED for is decided and tested in
  // `readModel/compactionReattachWiring.test.ts` (the slot, the shutdown
  // flag, the ownership, the stops, the fleet's resident listener). What is
  // left to a source check is that index.ts hands over THOSE objects, and
  // spreads the hooks into the pass.
  const at = source.indexOf('wireCompactionReattach({')
  assert.ok(at > 0, 'index.ts no longer wires the compaction re-attach retry')
  const call = source.slice(at, source.indexOf('})', at))
  for (const arg of [
    'fleet: readModelFleet!', 'ownership: syncCellOwnership', 'readiness,', 'holds: unyieldingHolds,',
    'stops: maintenanceScheduleStops,', 'writeGate: () => installedPoolConcurrencyGate(storageWritePool)', 'trace: epochTrace',
  ]) {
    assert.ok(call.includes(arg), `wireCompactionReattach is no longer given \`${arg}\``)
  }
  const pass = source.slice(source.indexOf('runWorkspaceCompaction(key, {'))
  assert.ok(source.includes('runWorkspaceCompaction(key, {'), 'the compaction pass call is gone from index.ts')
  assert.ok(
    pass.slice(0, pass.indexOf('}))')).includes('...compactionReattachWiring.passHooks,'),
    'the pass no longer gets the hooks: a failed re-attach would stay DETACHED until the next pass',
  )
  assert.ok(!source.includes('new CompactionReattachSupervisor('), 'the supervisor is built outside the tested wiring')
})

test('the known-unwired jobs are still the ones the record says they are', () => {
  // A LIST THAT IS ALLOWED TO SHRINK, NEVER TO GROW SILENTLY. If somebody wires
  // the fsck tick, this test fails and the entry must be moved to `WIRED` — so
  // the exemption cannot outlive the gap it documents.
  for (const entry of KNOWN_UNWIRED) {
    assert.ok(
      !source.includes(`${entry.symbol}(`),
      `${entry.symbol} is now called from index.ts. That is good news: move it from KNOWN_UNWIRED to `
      + `WIRED in this file.`,
    )
  }
})

test('this file names a real file, and would notice if it did not', () => {
  // The check above reads a path. A renamed or moved `index.ts` would make every
  // `source.includes` fail loudly here rather than pass vacuously somewhere else
  // — but only because the read throws. Asserted so the reason is on the record.
  assert.ok(source.length > 10_000, 'server/src/index.ts is implausibly small; the path is probably wrong')
})
