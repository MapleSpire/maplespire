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
 * the born-summary promotion on REAL PostgreSQL: the born-summary queue's statements — the
 * request atomic with its creation, one claim per row across cells, the lease
 * and its fencing, the boot release, and the audit line written EXACTLY ONCE
 * whoever finishes — and the runner across a "kill" and a lease handover to
 * another cell. The promotion steps are stand-ins that write what the real
 * primitive writes in the order it writes it (static row committed, then the
 * root flipped); the real primitive under the real runner is driven by
 * `e2e/sync-cell-born-summary.spec.ts` on a multi-cell stack.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { SummaryFlagRepairReport, SummaryPromotionReport } from './promoteSummaryWorkspace.js'
import { summaryBirthAuditEvent } from './summaryBirth.js'
import {
  createSummaryBirthQueue,
  enqueueSummaryBirth,
  ensureSummaryBirthSchema,
  summaryBirthPending,
  summaryBirthPgStore,
  summaryBirthStatuses,
  type SummaryBirthClaim,
} from './summaryBirthQueue.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL)('the born-summary queue on PostgreSQL (T-SUM-12b)', () => {
  let db: IsolatedSchemaDb
  let n = 0
  const nextKey = (): WorkspaceKey => { n += 1; return { landscapeId: `L${n}`, versionId: `V${n}` } }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'summary_birth_queue')
    await db.pool.query(`CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL)`)
    await db.pool.query(`CREATE TABLE versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'active')`)
    await db.pool.query(`CREATE TABLE audit_log (
      id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), org_id TEXT, actor_user_id TEXT NOT NULL,
      impersonator_user_id TEXT, action TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, detail JSONB)`)
    await db.pool.query(`CREATE TABLE read_model_static_workspaces (
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (landscape_id, version_id))`)
    // The stand-in root: what the real repair door reads from Automerge.
    await db.pool.query(`CREATE TABLE test_roots (version_id TEXT PRIMARY KEY, summary_only BOOLEAN NOT NULL DEFAULT false)`)
    await ensureSummaryBirthSchema(db.pool)
    // Idempotent, as the boot runs it on every start.
    await ensureSummaryBirthSchema(db.pool)
  })
  afterAll(async () => { await db?.teardown() })

  /** The creation: landscape, version and the owed promotion in ONE transaction. */
  async function create(key: WorkspaceKey, opts: { failAfterEnqueue?: boolean } = {}): Promise<void> {
    const client = await db.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('INSERT INTO landscapes (id, name) VALUES ($1, $2)', [key.landscapeId, 'Entreprise'])
      await client.query('INSERT INTO versions (id, landscape_id) VALUES ($1, $2)', [key.versionId, key.landscapeId])
      await client.query('INSERT INTO test_roots (version_id) VALUES ($1)', [key.versionId])
      await enqueueSummaryBirth(client, { workspace: key, name: 'Entreprise', orgId: 'org-1', requestedBy: 'user-paul' })
      if (opts.failAfterEnqueue) throw new Error('the creation failed after the enqueue')
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  const auditLines = async (key: WorkspaceKey) => (await db.pool.query<{ actor_user_id: string; detail: Record<string, unknown> }>(
    `SELECT actor_user_id, detail FROM audit_log WHERE action = 'platform.create-summary-workspace' AND target_id = $1 ORDER BY id`,
    [`${key.landscapeId}/${key.versionId}`],
  )).rows
  const row = async (key: WorkspaceKey) => (await db.pool.query<{
    state: string; claimed_by: string | null; generation: string; runs: number; attempts: number; completed_by: string | null
  }>('SELECT state, claimed_by, generation::text AS generation, runs, attempts, completed_by FROM summary_birth_requests WHERE version_id = $1', [key.versionId])).rows[0]

  const finishOf = (claim: SummaryBirthClaim, cellId: string) => ({
    state: 'applied' as const,
    outcome: { via: 'promote' },
    audit: summaryBirthAuditEvent({
      actorUserId: claim.requestedBy, orgId: claim.orgId, workspace: claim.workspace, name: claim.name,
      final: { state: 'applied', via: 'promote', runs: claim.runs, elapsedMs: 1, cellId },
    }),
  })

  beforeEach(async () => {
    // Each test sees only its own rows: a runner takes every candidate it owns.
    await db.pool.query('DELETE FROM audit_log')
    await db.pool.query('DELETE FROM summary_birth_requests')
    await db.pool.query('DELETE FROM read_model_static_workspaces')
  })

  it('the owed promotion exists exactly when the creation committed — and dies with its version', async () => {
    const rolledBack = nextKey()
    await expect(create(rolledBack, { failAfterEnqueue: true })).rejects.toThrow('after the enqueue')
    expect(await row(rolledBack)).toBeUndefined()
    const key = nextKey()
    await create(key)
    expect(await row(key)).toMatchObject({ state: 'pending', claimed_by: null, runs: 0 })
    expect(await summaryBirthPending(db.pool, key)).toBe(true)
    expect((await summaryBirthStatuses(db.pool, [key.versionId, 'nope'])).get(key.versionId)).toMatchObject({ state: 'pending' })
    // A second birth of the same version is refused by the key.
    await expect(enqueueSummaryBirth(db.pool, { workspace: key, name: 'x', orgId: null, requestedBy: 'u' })).rejects.toThrow()
    await db.pool.query('DELETE FROM versions WHERE id = $1', [key.versionId])
    expect(await row(key)).toBeUndefined()
  })

  it('two cells claiming the same row at once: exactly one gets it', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    const b = summaryBirthPgStore(db.pool, 'cell-b')
    const claims = await Promise.all([a.claim(key), b.claim(key), a.claim(key), b.claim(key)])
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(await a.candidates(10)).not.toContainEqual(key)
  })

  it('a lapsed lease hands the row to another cell, and fences every write of the old run — the audit line exists ONCE', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a', 300)
    const b = summaryBirthPgStore(db.pool, 'cell-b', 60_000)
    const old = (await a.claim(key))!
    expect(old.generation).toBe('1')
    expect(await b.claim(key)).toBeNull()
    await sleep(450)
    expect(await b.candidates(10)).toContainEqual(key)
    const taken = (await b.claim(key))!
    expect(taken.generation).toBe('2')
    expect(taken.runs).toBe(2)
    // The old run lost everything it could write.
    expect(await a.renew(old)).toBe(false)
    await a.release(old, { reason: 'late', retryAfterMs: 0, counted: true })
    expect(await row(key)).toMatchObject({ claimed_by: 'cell-b', attempts: 0 })
    expect(await a.finish(old, finishOf(old, 'cell-a'))).toBe(false)
    expect(await auditLines(key)).toHaveLength(0)
    // The new one finishes, once; a second finish of the same claim records nothing.
    expect(await b.finish(taken, finishOf(taken, 'cell-b'))).toBe(true)
    expect(await b.finish(taken, finishOf(taken, 'cell-b'))).toBe(false)
    expect(await row(key)).toMatchObject({ state: 'applied', claimed_by: null, completed_by: 'cell-b' })
    const lines = await auditLines(key)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ actor_user_id: 'user-paul', detail: { outcome: 'applied', cellId: 'cell-b' } })
    const org = await db.pool.query<{ org_id: string }>(
      `SELECT org_id FROM audit_log WHERE action = 'platform.create-summary-workspace' AND target_id = $1`, [`${key.landscapeId}/${key.versionId}`])
    expect(org.rows[0].org_id).toBe('org-1')
    // Finished: no longer owed — the root gate and the listing must say so.
    expect(await summaryBirthPending(db.pool, key)).toBe(false)
    expect((await summaryBirthStatuses(db.pool, [key.versionId])).get(key.versionId)).toMatchObject({ state: 'applied', reason: null })
  })

  it('a refused birth is no longer owed, and its reason reaches the listing', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    const claim = (await a.claim(key))!
    expect(await a.finish(claim, { ...finishOf(claim, 'cell-a'), state: 'refused', outcome: { via: 'promote', reason: 'refused: fsck-not-clean' } })).toBe(true)
    expect(await summaryBirthPending(db.pool, key)).toBe(false)
    expect((await summaryBirthStatuses(db.pool, [key.versionId])).get(key.versionId)).toEqual({
      versionId: key.versionId, state: 'refused', reason: 'refused: fsck-not-clean',
    })
  })

  it('finished rows never crowd a pending one out of the window', async () => {
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    for (let i = 0; i < 5; i += 1) {
      const done = nextKey()
      await create(done)
      const claim = (await a.claim(done))!
      await a.finish(claim, finishOf(claim, 'cell-a'))
    }
    const owed = nextKey()
    await create(owed)
    expect(await a.candidates(2)).toEqual([owed])
  })

  it('the claim reports its ages by the DATABASE clock: from the request, and from the FIRST claim', async () => {
    const key = nextKey()
    await create(key)
    await db.pool.query(`UPDATE summary_birth_requests SET requested_at = now() - interval '1 hour' WHERE version_id = $1`, [key.versionId])
    const a = summaryBirthPgStore(db.pool, 'cell-a', 200)
    const first = (await a.claim(key))!
    expect(first.requestAgeMs).toBeGreaterThanOrEqual(3_600_000)
    expect(first.requestAgeMs).toBeLessThan(3_660_000)
    expect(first.firstClaimAgeMs).toBeLessThan(1_000)
    await sleep(350)
    const second = (await a.claim(key))!
    expect(second.firstClaimAgeMs).toBeGreaterThanOrEqual(300)
    expect(second.firstClaimAgeMs).toBeLessThan(5_000)
  })

  it('two finishes racing on one claim: one moves the row, one audit line', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    const claim = (await a.claim(key))!
    const results = await Promise.all([1, 2, 3].map(() => a.finish(claim, finishOf(claim, 'cell-a'))))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await auditLines(key)).toHaveLength(1)
  })

  it('a finish whose audit insert fails rolls the row back to pending — never finished without its line', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    const claim = (await a.claim(key))!
    const broken = finishOf(claim, 'cell-a')
    // actor_user_id is NOT NULL: the insert fails inside the transaction.
    broken.audit = { ...broken.audit, actorUserId: null as unknown as string }
    await expect(a.finish(claim, broken)).rejects.toThrow()
    expect(await row(key)).toMatchObject({ state: 'pending', claimed_by: 'cell-a' })
    expect(await auditLines(key)).toHaveLength(0)
    // The pool is healthy afterwards (the client was not returned mid-transaction).
    expect(await a.finish(claim, finishOf(claim, 'cell-a'))).toBe(true)
  })

  it('renew extends only the holder\'s lease; release hands back with a not-before and counts only when asked', async () => {
    const key = nextKey()
    await create(key)
    const a = summaryBirthPgStore(db.pool, 'cell-a', 300)
    const claim = (await a.claim(key))!
    await sleep(200)
    expect(await a.renew(claim)).toBe(true)
    await sleep(200)
    // Renewed: still held 400 ms after a 300 ms claim.
    expect(await summaryBirthPgStore(db.pool, 'cell-b').claim(key)).toBeNull()
    await a.release(claim, { reason: 'transient', retryAfterMs: 400, counted: false })
    expect(await row(key)).toMatchObject({ claimed_by: null, attempts: 0 })
    expect(await a.candidates(10)).not.toContainEqual(key)
    await sleep(450)
    const again = (await a.claim(key))!
    await a.release(again, { reason: 'boom', retryAfterMs: 0, counted: true })
    expect(await row(key)).toMatchObject({ attempts: 1, runs: 2 })
  })

  it('the boot release hands back THIS cell id\'s claims only', async () => {
    const mine = nextKey()
    const theirs = nextKey()
    await create(mine)
    await create(theirs)
    const a = summaryBirthPgStore(db.pool, 'cell-a')
    const b = summaryBirthPgStore(db.pool, 'cell-b')
    await a.claim(mine)
    await b.claim(theirs)
    const restartedA = summaryBirthPgStore(db.pool, 'cell-a')
    expect(await restartedA.releaseOwnClaims()).toBe(1)
    expect(await row(mine)).toMatchObject({ claimed_by: null, state: 'pending' })
    expect(await row(theirs)).toMatchObject({ claimed_by: 'cell-b' })
    expect(await restartedA.candidates(10)).toContainEqual(mine)
  })

  /**
   * The stand-in promotion writes what the primitive writes, in its order:
   * the static row COMMITTED, then (after its fence wait) the root flipped.
   * `hang` stops it between the two — a kill -9 in the fence wait.
   */
  function steps(opts: { hang?: Promise<void> } = {}) {
    const seen = { promote: 0, repair: 0 }
    return {
      seen,
      prepare: async () => undefined,
      confirmDurable: async () => undefined,
      promote: async (key: WorkspaceKey): Promise<SummaryPromotionReport> => {
        seen.promote += 1
        const existing = await db.pool.query('SELECT 1 FROM read_model_static_workspaces WHERE version_id = $1', [key.versionId])
        if (existing.rows.length) return report(key, ['already-summary'])
        await db.pool.query(
          `INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'promoted')`,
          [key.landscapeId, key.versionId])
        if (opts.hang) await opts.hang
        await db.pool.query('UPDATE test_roots SET summary_only = true WHERE version_id = $1', [key.versionId])
        return report(key, [], true)
      },
      repair: async (key: WorkspaceKey): Promise<SummaryFlagRepairReport> => {
        seen.repair += 1
        const { rows } = await db.pool.query<{ summary_only: boolean }>('SELECT summary_only FROM test_roots WHERE version_id = $1', [key.versionId])
        if (rows[0]?.summary_only) return repairReport(key, ['not-hybrid'])
        await db.pool.query('UPDATE test_roots SET summary_only = true WHERE version_id = $1', [key.versionId])
        return repairReport(key, [], true)
      },
    }
  }

  it('KILLED in the fence wait on cell A, resumed by cell B after the lease: finished by the repair door, promoted ONCE, one audit line', async () => {
    const key = nextKey()
    await create(key)
    let unhang!: () => void
    const hang = new Promise<void>((resolve) => { unhang = resolve })
    const onA = steps({ hang })
    const quiet = { log: () => undefined, warn: () => undefined }
    const cellA = createSummaryBirthQueue({
      store: summaryBirthPgStore(db.pool, 'cell-a', 300), owns: () => true, killSwitch: () => true, cellId: 'cell-a',
      // A dead process renews nothing.
      renewMs: 3_600_000, ...onA, ...quiet,
    })
    const zombie = cellA.tick()
    // A is "dead" in its fence wait: static row committed, root not flipped.
    for (let i = 0; i < 50 && !(await db.pool.query('SELECT 1 FROM read_model_static_workspaces WHERE version_id = $1', [key.versionId])).rows.length; i += 1) await sleep(20)
    const onB = steps()
    const cellB = createSummaryBirthQueue({
      store: summaryBirthPgStore(db.pool, 'cell-b', 60_000), owns: () => true, killSwitch: () => true, cellId: 'cell-b',
      ...onB, ...quiet,
    })
    // Before the lease lapses B does nothing.
    expect((await cellB.tick()).units).toEqual([])
    await sleep(400)
    const handover = await cellB.tick()
    expect(handover.units).toEqual([expect.objectContaining({ result: 'finished', state: 'applied', via: 'repair', recorded: true })])
    expect(onB.seen).toEqual({ promote: 0, repair: 1 })
    // The zombie wakes up and finishes its promotion: its finish is fenced off.
    unhang()
    const late = await zombie
    expect(late.units).toEqual([expect.objectContaining({ result: 'finished', recorded: false })])
    expect(await row(key)).toMatchObject({ state: 'applied', completed_by: 'cell-b', runs: 2 })
    const lines = await auditLines(key)
    expect(lines).toHaveLength(1)
    expect(lines[0].detail).toMatchObject({ outcome: 'applied', via: 'repair', cellId: 'cell-b', runs: 2 })
    expect((await db.pool.query('SELECT count(*)::int AS n FROM read_model_static_workspaces WHERE version_id = $1', [key.versionId])).rows[0].n).toBe(1)
  })

  it('RESTARTED after applying but before recording (same cell id): resumed at boot, recorded once as already complete', async () => {
    const key = nextKey()
    await create(key)
    const first = summaryBirthPgStore(db.pool, 'cell-a', 60_000)
    const claim = (await first.claim(key))!
    expect(claim).not.toBeNull()
    // The promotion completed; the process died before `finish`.
    await db.pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'promoted')`, [key.landscapeId, key.versionId])
    await db.pool.query('UPDATE test_roots SET summary_only = true WHERE version_id = $1', [key.versionId])
    const onRestart = steps()
    const restarted = createSummaryBirthQueue({
      store: summaryBirthPgStore(db.pool, 'cell-a', 60_000), owns: () => true, killSwitch: () => true, cellId: 'cell-a',
      ...onRestart, log: () => undefined, warn: () => undefined,
    })
    // Without the boot release the 60 s lease would hold it.
    expect((await restarted.tick()).units).toEqual([])
    expect(await restarted.resume()).toBe(1)
    expect((await restarted.tick()).units).toEqual([expect.objectContaining({ state: 'applied', via: 'already-complete' })])
    expect(onRestart.seen.promote).toBe(0)
    expect(await auditLines(key)).toHaveLength(1)
  })
})

function report(key: WorkspaceKey, blockers: string[], applied = false): SummaryPromotionReport {
  return {
    workspace: key, rootUrl: 'automerge:root', mode: 'apply',
    blockers: blockers.map((code) => ({ code, detail: code })) as SummaryPromotionReport['blockers'],
    overridden: [], witnesses: {} as SummaryPromotionReport['witnesses'], plan: null,
    applied: applied ? { writeHeadUrl: 'automerge:head', allowListSize: 3, staticSource: 'promoted', fenceWaitMs: 15_000, diagramCount: 0 } : null,
  }
}

function repairReport(key: WorkspaceKey, blockers: string[], applied = false): SummaryFlagRepairReport {
  return {
    workspace: key, rootUrl: 'automerge:root', mode: 'apply',
    blockers: blockers.map((code) => ({ code, detail: code })) as SummaryFlagRepairReport['blockers'],
    witnesses: {
      staticSource: 'promoted', registrySummaryOnly: blockers.includes('not-hybrid'), rootWriteHeadUrl: 'automerge:head',
      allowListSize: 3, admittedDocuments: 3, writeHeadKind: 'registry-shard', diagramCount: 0,
    },
    plan: null,
    applied: applied ? { writeHeadUrl: 'automerge:head', adoptedFromAllowList: true, diagramCount: 0 } : null,
  }
}
