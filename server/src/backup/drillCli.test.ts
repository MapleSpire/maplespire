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
 * What the one-shot drill (`scripts/backup-restore-drill.ts`) tells its caller.
 * The shipped script runs; only the drill itself is replaced.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BackupDrillOutcome } from './drillRunner.js'

const runBackupDrill = vi.hoisted(() => vi.fn())
vi.mock('dotenv/config', () => ({}))
vi.mock('./drillRunner.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./drillRunner.js')>(),
  runBackupDrill,
}))

const argv = process.argv
beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('DATABASE_URL', 'postgres://unused.invalid/none')
  vi.stubEnv('BACKUP_DIRECTORY', '/unused')
  process.argv = ['node', 'backup-restore-drill.ts']
  process.exitCode = undefined
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  process.argv = argv
  // The script sets it for real: left there, it would fail the whole test run.
  process.exitCode = undefined
})

/** The outcome `runBackupDrill` returns, as far as the script and its summary read it. */
function outcomeOf(outcome: 'passed' | 'failed', integrity: 'clean' | 'violations', failure: Error | null) {
  return {
    signed: {
      report: {
        drillId: 'drill-1', outcome, rtoMs: 1, retiredWorkspaces: [],
        source: { database: 'd', postgresVersion: '16', snapshotAt: '' },
        bundle: { directory: '/unused', written: true, dumpBytes: 1, dumpSha256: '', manifestSha256: '' },
        sourceIntegrity: { verdict: integrity, census: null, probeFailures: 0, coverage: null, detail: null },
        error: failure?.message ?? null,
      },
      reportSha256: '', signature: null, signingKeyId: null,
    },
    verification: null, coldApi: null, history: null, bundles: null,
    teardown: { restoreDatabase: null, restoreDropMs: null, teardownMs: 0, restoreDatabaseDropped: true, orphans: null, failure: null },
    failure,
  } as unknown as BackupDrillOutcome
}

async function exitCodeOf(outcome: BackupDrillOutcome) {
  runBackupDrill.mockResolvedValueOnce(outcome)
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  await import('../../scripts/backup-restore-drill.js')
  // Printed just before the code is set, in the same turn.
  await vi.waitFor(() => expect(log).toHaveBeenCalledOnce())
  expect(JSON.parse(String(log.mock.calls[0][0])).outcome).toBe(outcome.signed.report.outcome)
  return process.exitCode
}

it('REGRESSION: a drill failed by the integrity of the source exits 1, although nothing threw', async () => {
  expect(await exitCodeOf(outcomeOf('failed', 'violations', null))).toBe(1)
})

it('a drill that threw exits 1', async () => {
  expect(await exitCodeOf(outcomeOf('failed', 'clean', new Error('restore differs')))).toBe(1)
})

it('a drill that passed leaves the exit code alone', async () => {
  expect(await exitCodeOf(outcomeOf('passed', 'clean', null))).toBeUndefined()
})
