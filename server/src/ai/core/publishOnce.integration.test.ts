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
 * `create_draft` and `create_version` under one `operationId`,
 * from two cells: one draft or version is published, whatever stops, stalls or
 * is deleted in between.
 *
 * Each cell has its own module instances (so its own turns, `inTurn`) and its
 * own connections. A stop cuts them: nothing the cell sends afterwards reaches
 * PostgreSQL and its open transactions are rolled back. The cells share one
 * in-memory Repo: whether the documents are stored is not the subject here.
 *
 * The stop and the stall are tried at EVERY statement a call sends, found by
 * counting, not at chosen ones. Without an `operationId`:
 * `landscapes.likeDevelop.integration.test.ts`.
 */
import { randomUUID } from 'node:crypto'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../../testing/isolatedSchema.js'
import {
  createLandscapeSchema, openLandscapeCell, summaryLandscape, type Creation, type LandscapeCell, type WorkspaceAt,
} from '../../testing/landscapeCell.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type Refusal = Error & { status?: number }

type Cell = LandscapeCell & {
  also: {
    operations: typeof import('./operations.js'); toolContext: typeof import('./toolContext.js'); docScope: typeof import('../../rbac/docScope.js')
  }
}

/** Where a call is made, and what it asks for. */
interface Place extends WorkspaceAt { tool: 'create_draft' | 'create_version'; input: Record<string, unknown> }

const idOf = (answer: Creation) => (answer.draft ?? answer.version)!.id
const settled = <T>(call: Promise<T>) => call.then((answer) => ({ answer, refusal: null }), (refusal: Refusal) => ({ answer: null, refusal }))

describe.skipIf(!TEST_DATABASE_URL)('a draft or a version is published once per operationId (live Postgres, two cells)', () => {
  let db: IsolatedSchemaDb
  let repo: Repo
  let orgId: string
  let a: Cell
  let b: Cell

  const call = (cell: Cell, { tool, landscapeId, versionId, input }: Place, over: Record<string, unknown> = {}) =>
    (tool === 'create_draft' ? cell.createDraft : cell.createVersion)({ landscapeId, versionId }, { ...input, ...over })

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'publish_once')
    orgId = await createLandscapeSchema(db)
    await (await import('./schema.js')).ensureAiOperationsSchema(db.pool)
    repo = new Repo({})
    const open = () => openLandscapeCell(db, repo, async () => ({
      operations: await import('./operations.js'), toolContext: await import('./toolContext.js'), docScope: await import('../../rbac/docScope.js'),
    }))
    a = await open()
    b = await open()
  }, 120_000)

  afterAll(async () => {
    for (const cell of [a, b]) await cell?.pool.end().catch(() => {})
    await db?.teardown()
    vi.doUnmock('../../db.js')
    vi.resetModules()
  })

  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => {
    vi.restoreAllMocks()
    for (const cell of [a, b]) { cell.before = null; cell.start() }
  })

  // ── Places ─────────────────────────────────────────────────────────────

  const named = () => ({ label: `made ${randomUUID()}`, operationId: randomUUID() })

  async function ordinary(): Promise<{ landscapeId: string; versionId: string }> {
    const landscape = await b.landscapes.createLandscape(repo, 'ordinary', orgId)
    return { landscapeId: landscape.id, versionId: landscape.defaultVersionId! }
  }

  const PLACES: Record<string, () => Promise<Place>> = {
    'a light draft': async () => ({ tool: 'create_draft', ...await summaryLandscape(db, repo, orgId), input: named() }),
    'a full draft': async () => ({ tool: 'create_draft', ...await ordinary(), input: named() }),
    'an empty version': async () => ({ tool: 'create_version', ...await ordinary(), input: named() }),
    'a forked version': async () => {
      const at = await ordinary()
      return { tool: 'create_version', ...at, input: { ...named(), forkFromVersionId: at.versionId } }
    },
  }
  const places = Object.keys(PLACES)

  // ── What must hold ─────────────────────────────────────────────────────

  const made = async ({ landscapeId, input }: Place) => (await db.pool.query<{ id: string }>(
    'SELECT id FROM versions WHERE landscape_id = $1 AND label = $2', [landscapeId, input.label])).rows.map(({ id }) => id)

  /** What PostgreSQL knows of each draft or version made is its own, and nothing older than it.
   *  `answered`: a call said it is there, so it is whole: a light draft has its list, and owns what the list names. */
  async function expectSound(place: Place, answered = true): Promise<string[]> {
    const { rows } = await db.pool.query<{
      id: string; root_url: string; light: boolean; parent: string | null; base: string | null; roots: string[]; listed: number; unowned: number; captured: number
    }>(
      `SELECT v.id, v.root_url, COALESCE(v.base_manifest->>'mode' = 'sparse-static', false) AS light, v.parent_version_id AS parent,
              (SELECT w.base_version_id FROM read_model_static_workspaces w
                WHERE w.landscape_id = v.landscape_id AND w.version_id = v.id) AS base,
              ARRAY(SELECT document_id FROM read_model_static_documents d
                     WHERE d.landscape_id = v.landscape_id AND d.version_id = v.id AND d.kind = 'root') AS roots,
              (SELECT count(*)::int FROM read_model_static_documents d
                WHERE d.landscape_id = v.landscape_id AND d.version_id = v.id) AS listed,
              (SELECT count(*)::int FROM read_model_static_documents d
                WHERE d.landscape_id = v.landscape_id AND d.version_id = v.id
                  AND NOT EXISTS (SELECT 1 FROM automerge_document_workspace o
                                   WHERE o.document_id = d.document_id AND o.landscape_id = v.landscape_id AND o.version_id = v.id)) AS unowned,
              (SELECT count(*)::int FROM draft_sparse_base_entities e
                WHERE e.landscape_id = v.landscape_id AND e.draft_version_id = v.id) AS captured
         FROM versions v WHERE v.landscape_id = $1 AND v.label = $2`, [place.landscapeId, place.input.label])
    expect(rows.length, 'made more than once').toBeLessThanOrEqual(1)
    for (const row of rows) {
      if (answered || row.listed) {
        expect(row.roots, 'the list of another draft').toEqual(row.light ? [row.root_url.replace('automerge:', '')] : [])
        expect(row.listed, 'an incomplete list').toBe(row.light ? 5 : 0)
        expect(row.base, 'its global views do not read the parent').toBe(row.light ? row.parent : null)
      }
      expect(row.unowned, 'listed documents that belong to nobody').toBe(0)
      expect(row.captured, 'the base values of another draft').toBe(0)
      // Another cell takes the workspace over, whether or not anybody repeated the call.
      const { prewarmWorkspaceFailoverDocuments } = await import('../../syncCells/repoFreshness.js')
      await expect(prewarmWorkspaceFailoverDocuments(repo, db.pool, { landscapeId: place.landscapeId, versionId: row.id })).resolves.toBeTruthy()
    }
    return rows.map(({ id }) => id)
  }

  /** Somebody edits the parent, so a base value is captured for the draft; then somebody deletes it. */
  async function captureThenDelete(place: Place): Promise<boolean> {
    const [id] = await made(place)
    if (!id) return false
    await db.pool.query(
      `INSERT INTO draft_sparse_base_entities (landscape_id, draft_version_id, entity_kind, entity_id, data, existed)
       VALUES ($1, $2, 'object', 'o1', NULL, false)`, [place.landscapeId, id])
    await db.pool.query('DELETE FROM versions WHERE id = $1', [id])
    return true
  }

  /** Act when the cell is about to send its `n`-th statement. Resolves false if the call ends before. */
  function atStatement(cell: Cell, n: number, reached: () => Promise<void> | undefined) {
    let count = 0
    cell.before = () => {
      count += 1
      return count === n ? reached() : undefined
    }
  }

  /** `attempt(1)`, `attempt(2)`… until the call has no such statement. */
  async function atEveryStatement(attempt: (n: number) => Promise<boolean>) {
    let n = 1
    while (await attempt(n)) n += 1
    expect(n, 'the call sent too few statements: this case proves nothing').toBeGreaterThan(6)
  }

  const refusedForGood = (refusal: Refusal | null) =>
    expect(refusal).toMatchObject({ status: 409, message: expect.stringMatching(/choose a new operationId/) })

  // ── Two calls ──────────────────────────────────────────────────────────

  it.each(places)('%s: two cells publish at the same instant, one is made and both name it', async (name) => {
    const place = await PLACES[name]!()
    let arrived = 0
    let go!: () => void
    const both = new Promise<void>((resolve) => { go = resolve })
    for (const cell of [a, b]) {
      cell.before = (text) => {
        if (!text.includes('INSERT INTO versions')) return undefined
        arrived += 1
        if (arrived === 2) go()
        return both
      }
    }
    const [left, right] = await Promise.all([call(a, place), call(b, place)])
    expect(arrived, 'both cells were about to publish').toBe(2)
    expect(idOf(left)).toBe(idOf(right))
    expect(await expectSound(place)).toEqual([idOf(left)])
  }, 30_000)

  const rightTo = async (landscapeId: string, versionId: string) => (await db.pool.query(
    'SELECT 1 FROM scopes WHERE landscape_id = $1 AND version_id = $2 AND deleted_at IS NULL', [landscapeId, versionId])).rowCount

  it.each(places)('%s, made without a stop: it can be opened, is covered, and the other parts of the cell are told', async (name) => {
    const place = await PLACES[name]!()
    const told: string[] = []
    const stopObserving = a.also.docScope.observeWorkspaceCreation(({ versionId }) => { told.push(versionId) })
    try {
      const id = idOf(await call(a, place))
      expect(told).toEqual([id])
      expect(await rightTo(place.landscapeId, id)).toBe(1)
      // Posed by the creation itself, so already there when it answers.
      expect((await db.pool.query(
        'SELECT 1 FROM workspace_claim_coverage WHERE landscape_id = $1 AND version_id = $2 AND covered', [place.landscapeId, id])).rowCount).toBe(1)
    } finally {
      stopObserving()
    }
  }, 30_000)

  // ── A stop ─────────────────────────────────────────────────────────────

  it.each(places)('%s: the first cell stops at any statement, the repeat on the other makes one', async (name) => {
    await atEveryStatement(async (n) => {
      const place = await PLACES[name]!()
      let stopped = false
      atStatement(a, n, () => { stopped = true; a.stop(); return undefined })
      await settled(call(a, place))
      a.before = null
      a.start()
      if (!stopped) return false
      const before = await expectSound(place, false)
      const id = idOf(await call(b, place))
      if (before.length) expect(id, `stopped at ${n}`).toBe(before[0])
      expect(await expectSound(place), `stopped at ${n}`).toEqual([id])
      expect(await call(a, place)).toMatchObject({ replayed: true })
      expect(await made(place)).toEqual([id])
      return true
    })
  }, 180_000)

  it.each(['a light draft', 'an empty version'])('%s: stopped at any statement, then deleted: never made again', async (name) => {
    let deletions = 0
    await atEveryStatement(async (n) => {
      const place = await PLACES[name]!()
      let stopped = false
      atStatement(a, n, () => { stopped = true; a.stop(); return undefined })
      await settled(call(a, place))
      a.before = null
      a.start()
      if (!stopped) return false
      const deleted = await captureThenDelete(place)
      const { answer, refusal } = await settled(call(b, place))
      const left = await expectSound(place)
      if (!deleted) {
        expect(left).toEqual([idOf(answer!)])
        return true
      }
      deletions += 1
      expect(left, `stopped at ${n}`).toEqual([])
      if (answer) expect(answer.deletedSince).toBeTruthy()
      else refusedForGood(refusal)
      const anew = await call(b, place, { operationId: randomUUID() })
      expect(await expectSound(place)).toEqual([idOf(anew)])
      return true
    })
    expect(deletions, 'no stop left anything to delete').toBeGreaterThan(0)
  }, 180_000)

  // ── A failure without a stop ───────────────────────────────────────────

  it.each(places)('%s: its claims fail and the process goes on, the repeat makes no other', async (name) => {
    const place = await PLACES[name]!()
    let failed = 0
    a.before = (text) => {
      if (!/INSERT INTO automerge_document_workspace[\s\S]*unnest/.test(text)) return undefined
      failed += 1
      return Promise.reject(new Error('no connection to spare'))
    }
    const { refusal } = await settled(call(a, place))
    a.before = null
    expect(failed).toBeGreaterThan(0)
    expect(refusal, 'answered success').toBeTruthy()
    const [id] = await expectSound(place, false)
    expect(id).toBeTruthy()
    for (const cell of [a, b]) expect(idOf(await call(cell, place))).toBe(id)
    expect(await expectSound(place)).toEqual([id])
  }, 30_000)

  it('a light draft, finished late: a document added since stays in its list', async () => {
    const place = await PLACES['a light draft']!()
    let wake!: () => void
    const asleep = new Promise<void>((resolve) => { wake = resolve })
    let held = false
    a.before = (text) => {
      if (held || !text.includes('INSERT INTO read_model_static_workspaces')) return undefined
      held = true
      return asleep
    }
    const first = call(a, place)
    try {
      await vi.waitFor(() => expect(held).toBe(true))
      const id = idOf(await call(b, place))
      await db.pool.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, 'opened-since', 'diagram')`,
        [place.landscapeId, id])
      wake()
      expect(idOf(await first)).toBe(id)
      expect((await db.pool.query(
        `SELECT 1 FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = 'opened-since'`,
        [place.landscapeId, id])).rowCount).toBe(1)
    } finally {
      wake()
    }
  }, 30_000)

  // ── A call that stalls, and wakes after the rest happened ──────────────

  describe.each(['goes on', 'stops there'] as const)('a first call stalled at any statement, which later %s', (fate) => {
    it.each(['a light draft', 'an empty version'])('%s: deleted and asked for again meanwhile', async (name) => {
      const seen = { deleted: 0, made: 0 }
      const waits: string[] = []
      await atEveryStatement(async (n) => {
        const place = await PLACES[name]!()
        let wake!: () => void
        const asleep = new Promise<void>((resolve) => { wake = resolve })
        let stalled!: () => void
        const isStalled = new Promise<'stalled'>((resolve) => { stalled = () => resolve('stalled') })
        atStatement(a, n, () => { stalled(); return asleep })
        const first = settled(call(a, place))
        try {
          if (await Promise.race([isStalled, first]) !== 'stalled') return false
          const others = captureThenDelete(place).then(async (deleted) => ({ deleted, ...await settled(call(b, place)) }))
          others.catch(() => {}) // awaited below
          // Stalled inside a transaction, it holds its locks: the others wait for it, and for nothing else.
          const waiting = await Promise.race([others.then(() => false, () => false), new Promise<true>((resolve) => { setTimeout(resolve, 2_000, true) })])
          if (waiting) {
            const { rows } = await db.pool.query<{ waits: string; behind: string }>(
              `SELECT left(regexp_replace(w.query, '\\s+', ' ', 'g'), 90) AS waits, left(regexp_replace(h.query, '\\s+', ' ', 'g'), 90) AS behind
                 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE h.application_name = 'landscapeCell' AND h.state = 'idle in transaction'`)
            expect(rows.length, `stalled at ${n}: the others wait for no lock`).toBeGreaterThan(0)
            waits.push(`${n}: ${rows[0]!.waits} <- ${rows[0]!.behind}`)
          }
          if (fate === 'stops there') a.stop()
          wake()
          const { deleted, answer, refusal } = await others
          const late = await first
          a.before = null
          a.start()

          const left = await expectSound(place)
          if (deleted) {
            seen.deleted += 1
            expect(left, `stalled at ${n}`).toEqual([])
            if (answer) expect(answer.deletedSince).toBeTruthy()
            else refusedForGood(refusal)
          } else {
            seen.made += 1
            expect(left, `stalled at ${n}`).toEqual([idOf(answer!)])
            if (fate === 'goes on') expect(idOf(late.answer!), `stalled at ${n}`).toBe(left[0])
          }
          await settled(call(b, place))
          expect(await made(place), 'made by a third call').toEqual(left)
          return true
        } finally {
          wake()
        }
      })
      // Only the deletion waits, for the transaction that writes the list and its claims.
      expect(waits.filter((wait) => !/^\d+: DELETE FROM versions /.test(wait))).toEqual([])
      expect(seen.deleted, 'never stalled after publishing').toBeGreaterThan(0)
      expect(seen.made, 'never stalled before publishing').toBeGreaterThan(0)
    }, 180_000)
  })

  // ── A summary copy, whose id is recorded just before its request ───────

  it('the copy of a summary version, stopped at any statement: the repeat finds it, makes it, or says to look and choose a new name', async () => {
    const seen = { found: 0, refused: 0 }
    await atEveryStatement(async (n) => {
      const at = await summaryLandscape(db, repo, orgId, { onStaticPlane: true })
      const place: Place = { tool: 'create_version', ...at, input: { ...named(), forkFromVersionId: at.versionId } }
      let stopped = false
      atStatement(a, n, () => { stopped = true; a.stop(); return undefined })
      await settled(call(a, place))
      a.before = null
      a.start()
      if (!stopped) return false
      const { answer, refusal } = await settled(call(b, place))
      if (answer) {
        seen.found += 1
        expect(await made(place)).toEqual([idOf(answer)])
        expect(await rightTo(place.landscapeId, idOf(answer)), 'a copy nobody can open').toBe(1)
      } else {
        seen.refused += 1
        refusedForGood(refusal)
        expect(await made(place), 'refused although it exists').toEqual([])
      }
      return true
    })
    expect(seen.found).toBeGreaterThan(0)
    expect(seen.refused, 'the documented limit was not reached').toBeGreaterThan(0)
  }, 180_000)

  it('two cells ask for the same summary copy at the same instant: one is made', async () => {
    const at = await summaryLandscape(db, repo, orgId, { onStaticPlane: true })
    const place: Place = { tool: 'create_version', ...at, input: { ...named(), forkFromVersionId: at.versionId } }
    let arrived = 0
    let go!: () => void
    const both = new Promise<void>((resolve) => { go = resolve })
    for (const cell of [a, b]) {
      cell.before = (text) => {
        if (!/UPDATE ai_operations SET made_version_id/.test(text)) return undefined
        arrived += 1
        if (arrived === 2) go()
        return both
      }
    }
    const asked = await Promise.all([settled(call(a, place)), settled(call(b, place))])
    expect(arrived, 'both cells were about to reserve it').toBe(2)
    const ids = await made(place)
    expect(ids).toHaveLength(1)
    expect(asked.some(({ answer }) => answer), 'the one that made it was refused').toBe(true)
    // The other one names it, or says to look for it: it may not be there yet.
    for (const { answer, refusal } of asked) {
      if (answer) expect(idOf(answer)).toBe(ids[0])
      else refusedForGood(refusal)
    }
  }, 30_000)

  // ── The row of an operation that runs ──────────────────────────────────

  it('a refused first call does not free the name another cell is using', async () => {
    const { landscapeId, versionId } = await ordinary()
    const ctx = (cell: Cell) => ({ repo, db: cell.pool, workspace: { landscapeId, versionId }, userId: null }) as never
    const input = { operationId: randomUUID() }
    const run = (cell: Cell, body: () => Promise<Record<string, unknown>>) =>
      cell.also.operations.runOperation(ctx(cell), 'create_domain', input, body)
    let refuse!: () => void
    const refused = new Promise<void>((resolve) => { refuse = resolve })
    let started!: () => void
    const isStarted = new Promise<void>((resolve) => { started = resolve })
    const first = settled(run(a, async () => {
      started()
      await refused
      throw new a.also.toolContext.AiToolError('no such thing', 404)
    }))
    await isStarted
    await run(b, async () => {
      refuse()
      expect((await first).refusal).toMatchObject({ status: 404 })
      return { by: 'b' }
    })
    expect(await run(a, async () => ({ by: 'a second time' }))).toEqual({ by: 'b', replayed: true })
  })

  it.each(['create_draft', 'create_version'] as const)('%s without an operationId never asks for the operations', async (tool) => {
    const place: Place = { tool, ...await ordinary(), input: { label: `plain ${randomUUID()}` } }
    a.sent.length = 0
    const ids = [idOf(await call(a, place)), idOf(await call(a, place))]
    expect(a.sent.some((text) => text.includes('INSERT INTO versions'))).toBe(true)
    expect(a.sent.filter((text) => text.includes('ai_operations'))).toEqual([])
    expect((await made(place)).sort()).toEqual(ids.sort())
  })
})
