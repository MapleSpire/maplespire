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
 * The life of an installation around migration 0011, on real
 * server processes: one slot without the column, then a total stop and two
 * slots over drafts that already exist.
 *
 * One slot must not notice anything: the column, its trigger and its function
 * are DROPPED under the running cell, which must still create, edit, compare
 * and merge a draft. That is also the state of a deferred migration.
 */
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { GROUPED_MAPPING_FINGERPRINT, MAPPING_FINGERPRINT, workspacePartition } from '../syncCells/assignment.js'
import { createRealCells, type RealCell, type RealCells } from '../testing/realCells.js'
import { guardIdleClientErrors } from './poolErrorGuard.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL

describe.skipIf(!CONNECTION || !REDIS)('from one slot to two over existing drafts', () => {
  let cells: RealCells
  let landscapeId = ''
  let parentId = ''

  const boot = (id: string, slots: number) => cells.boot(id, {
    SYNC_CELL_PARTITION_COUNT: String(slots), SYNC_CELL_MULTI_PARTITION: slots > 1 ? 'on' : 'off',
    // A new partition count is a new fleet: its topology key is not the old one.
    REDIS_KEY_PREFIX: `${cells.stamp}_${slots}`,
  })
  const ok: RealCells['ok'] = (...args) => cells.ok(...args)
  const drafts = () => `/api/landscapes/${landscapeId}/drafts`
  const hashOf = (versionId: string) => workspacePartition({ landscapeId, versionId }, 2)
  async function newDraft(cell: RealCell, label: string): Promise<string> {
    const made = await ok(cell, 'POST', drafts(), { label })
    return ((made.draft ?? made.version) as { id: string }).id
  }
  async function newDraftHashedElsewhere(cell: RealCell, label: string): Promise<string> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const id = await newDraft(cell, `${label} ${attempt}`)
      if (hashOf(id) !== hashOf(parentId)) return id
    }
    throw new Error('no draft hashed to the other slot in 40 attempts')
  }
  const addObject = (cell: RealCell, versionId: string, name: string) => ok(cell, 'POST', '/api/ai/tools/create_model_object',
    { landscapeId, versionId, input: { type: 'system', name } })
  const objects = async (cell: RealCell) => JSON.stringify(await ok(cell, 'POST', '/api/ai/tools/list_model_objects',
    { landscapeId, versionId: parentId, input: {} }))
  // By the tool, which a cell relays to the holder: with no router here, the
  // GET of a cell that does not hold the draft is served from its own copy.
  const labels = async (cell: RealCell, draftId: string) => ((await ok(cell, 'POST', '/api/ai/tools/get_draft_changes',
    { landscapeId, versionId: parentId, input: { draftId } })).result as { changes: Array<{ label: string }> })
    .changes.map(({ label }) => label)
  const columns = async () => (await cells.db.query<{ attname: string }>(`SELECT attname FROM pg_attribute
    WHERE attrelid = 'versions'::regclass AND attname = 'placement_group_version_id' AND NOT attisdropped`)).rowCount
  const contract = async () => (await cells.db.query<{ value: string }>('SELECT value FROM sync_topology_contract')).rows[0]?.value

  beforeAll(async () => {
    cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name: 'rc26_upgrade' })
  }, 60_000)
  afterAll(() => cells?.cleanup(), 90_000)

  it('one slot serves drafts without the column; two slots then place the old drafts with their parent', async () => {
    const one = await boot('one', 1)
    expect(await contract(), 'the contract of the shipped install').toBe(`v1.${MAPPING_FINGERPRINT}|1`)
    expect(await columns()).toBe(1)
    await cells.db.query('DROP TRIGGER trg_versions_placement_group ON versions')
    await cells.db.query('DROP FUNCTION set_versions_placement_group()')
    await cells.db.query('ALTER TABLE versions DROP COLUMN placement_group_version_id')

    const landscape = (await ok(one, 'POST', '/api/landscapes', { name: 'rc-26 upgrade' })).landscape as { id: string; defaultVersionId: string }
    landscapeId = landscape.id
    parentId = landscape.defaultVersionId
    const merged = await newDraft(one, 'merged at one slot')
    await addObject(one, merged, 'Merged at one slot')
    expect(await labels(one, merged)).toEqual(['Merged at one slot'])
    await ok(one, 'POST', `${drafts()}/${merged}/merge`, {})
    expect(await objects(one)).toContain('Merged at one slot')
    const old = await newDraftHashedElsewhere(one, 'old')
    await addObject(one, old, 'Drawn at one slot')
    // Two drafts, each the parent of the other: no code writes this, a row can hold it.
    for (const [id, parent] of [['cycle-a', 'cycle-b'], ['cycle-b', 'cycle-a']]) {
      await cells.db.query(`INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id, kind)
        VALUES ($1, $2, $1, 'automerge:' || $1, $3, 'draft')`, [id, landscapeId, parent])
    }
    expect(await columns(), 'nothing at one slot brought the column back').toBe(0)
    expect(one.output()).not.toMatch(/placement_group|placement group/)
    await cells.stop(one)

    // Total stop, then the reset of the topology contract that a new count needs.
    await cells.db.query('DELETE FROM sync_topology_contract')
    const two = await Promise.all([boot('two-a', 2), boot('two-b', 2)])
    expect(await contract()).toBe(`v1.${GROUPED_MAPPING_FINGERPRINT}|2`)
    const groups = await cells.db.query<{ id: string; found: string }>(
      "SELECT id, placement_group_version_id AS found FROM versions WHERE kind = 'draft' ORDER BY id")
    expect(Object.fromEntries(groups.rows.map(({ id, found }) => [id, found])))
      .toMatchObject({ [old]: parentId, [merged]: parentId, 'cycle-a': 'cycle-a', 'cycle-b': 'cycle-b' })
    expect(two.map((cell) => cell.output()).join('')).toMatch(/cycle-a \(parent cycle\)/)

    // The old draft keeps its edit, takes another, and merges at once.
    await addObject(two[0]!, old, 'Drawn at two slots')
    expect((await labels(two[1]!, old)).sort()).toEqual(['Drawn at one slot', 'Drawn at two slots'])
    await ok(two[1]!, 'POST', `${drafts()}/${old}/merge`, {})
    const after = await objects(two[0]!)
    for (const name of ['Merged at one slot', 'Drawn at one slot', 'Drawn at two slots']) expect(after).toContain(name)
    const holders = await cells.db.query('SELECT DISTINCT cell_id FROM sync_workspace_ownership WHERE version_id = ANY($1)', [[parentId, old]])
    expect(holders.rowCount).toBe(1)
  }, 240_000)
})

/**
 * Readers of `versions` that together never let go of it when a migration asks
 * for it with a bound (`LOCK TABLE versions`, 0011), and let every other
 * statement of the boot through: the baseline alters that table too, and waits
 * without a bound.
 *
 * Two sessions hand the lock over. To let a statement through, the next reader
 * is first QUEUED behind it, then the present one lets go: the statement runs,
 * and PostgreSQL gives the lock to the next reader when it commits, before any
 * later request. With one session that locks again afterwards, 0011 could ask
 * in between and be served. `versions` must exist: it is held on return.
 *
 * What waits is judged again once the next reader is queued: a 0011 that came
 * before it is waited out, one that comes after waits for it. And the lock is
 * read BEFORE the statement. Read the other way round, 0011 showed as waiting
 * beside the statement it ran just before (SAVEPOINT), was taken for the
 * baseline and given the lock.
 */
async function holdVersionsAgainstBoundedLocks(connectionString: string) {
  const pool = guardIdleClientErrors(new pg.Pool({ connectionString, max: 3 }), 'rc26:lock-holder')
  const reader = async () => {
    const client = await pool.connect()
    const { pid } = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
    const lock = async () => {
      await client.query('BEGIN')
      await client.query('LOCK TABLE versions IN ACCESS SHARE MODE')
    }
    return { client, pid, lock }
  }
  let present = await reader()
  let next = await reader()
  // LATERAL on the pid of the lock: PostgreSQL cannot read the activity first.
  const waiting = async () => (await pool.query<{ query: string }>(`SELECT activity.query FROM pg_locks lock
    CROSS JOIN LATERAL pg_stat_get_activity(lock.pid) activity
    WHERE NOT lock.granted AND lock.relation = 'versions'::regclass AND lock.pid <> ALL($1)
      AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())`, [[present.pid, next.pid]])).rows
  const bounded = async () => (await waiting()).some(({ query }) => query.startsWith('LOCK TABLE versions'))
  const asked = async (pid: number) => (await pool.query(
    "SELECT 1 FROM pg_locks WHERE pid = $1 AND relation = 'versions'::regclass", [pid])).rows.length > 0
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5))
  await present.lock()
  let released = false
  const running = (async () => {
    try {
      while (!released) {
        if ((await waiting()).length > 0) {
          const taken = next.lock()
          while (!released && !await asked(next.pid)) await pause()
          while (!released && await bounded()) await pause()
          await present.client.query('ROLLBACK')
          await taken
          ;[present, next] = [next, present]
        }
        await pause()
      }
    } finally {
      // Closed, not returned: whatever they hold or wait for goes with them.
      present.client.release(true)
      next.client.release(true)
    }
  })()
  let ended: Promise<void> | undefined
  return {
    release: () => ended ??= (async () => { released = true; try { await running } finally { await pool.end() } })(),
  }
}

describe.skipIf(!CONNECTION || !REDIS)('migration 0011 that cannot run, and one cut in the middle', () => {
  const opened: RealCells[] = []
  const install = async (name: string) => {
    const cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name })
    opened.push(cells)
    return cells
  }
  const env = (cells: RealCells, slots: number) => ({
    SYNC_CELL_PARTITION_COUNT: String(slots), SYNC_CELL_MULTI_PARTITION: slots > 1 ? 'on' : 'off',
    REDIS_KEY_PREFIX: `${cells.stamp}_${slots}`,
  })
  const connection = (cells: RealCells) => cells.db.options.connectionString!
  /** Column, trigger, function: all or nothing. */
  const parts = async (cells: RealCells) => (await cells.db.query<{ n: number }>(`SELECT
    (SELECT count(*) FROM pg_attribute WHERE attrelid = to_regclass('versions') AND attname = 'placement_group_version_id' AND NOT attisdropped)::int
    + (SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_versions_placement_group')::int
    + (SELECT count(*) FROM pg_proc WHERE proname = 'set_versions_placement_group')::int AS n`)).rows[0]!.n
  const ready = (cell: RealCell) => fetch(`http://127.0.0.1:${cell.port}/api/ready`).then((response) => response.ok).catch(() => false)

  afterAll(async () => { for (const cells of opened) await cells.cleanup() }, 90_000)

  it('the lock is never granted: one slot starts and works without the column and says so; two slots are not ready', async () => {
    const cells = await install('rc26_deferred')
    // The database of the binary before placement groups: every migration but 0011.
    await cells.stop(await cells.boot('before', env(cells, 1)))
    await cells.db.query('DROP TRIGGER trg_versions_placement_group ON versions')
    await cells.db.query('DROP FUNCTION set_versions_placement_group()')
    await cells.db.query('ALTER TABLE versions DROP COLUMN placement_group_version_id')
    await cells.db.query("DELETE FROM schema_migrations WHERE id LIKE '0011%'")
    const holder = await holdVersionsAgainstBoundedLocks(connection(cells))
    try {
      const one = await cells.boot('one', env(cells, 1))
      expect(one.output()).toMatch(/placement_group_version_id deferred to the next boot: the lock on versions was not granted within 500ms/)
      expect(await parts(cells)).toBe(0)
      const landscape = (await cells.ok(one, 'POST', '/api/landscapes', { name: 'deferred' })).landscape as { id: string; defaultVersionId: string }
      const drafts = `/api/landscapes/${landscape.id}/drafts`
      // Before the merge: right after one made at a script's pace, a version is
      // refused, with the binary before placement groups too.
      await cells.ok(one, 'POST', `/api/landscapes/${landscape.id}/versions`, { label: 'v2' })
      const draft = (await cells.ok(one, 'POST', drafts, { label: 'no column' })).draft as { id: string }
      await cells.ok(one, 'POST', '/api/ai/tools/create_model_object',
        { landscapeId: landscape.id, versionId: draft.id, input: { type: 'system', name: 'Without the column' } })
      await cells.ok(one, 'GET', `${drafts}/${draft.id}/changes`)
      await cells.ok(one, 'POST', `${drafts}/${draft.id}/merge`, {})
      expect(JSON.stringify(await cells.ok(one, 'POST', '/api/ai/tools/list_model_objects',
        { landscapeId: landscape.id, versionId: landscape.defaultVersionId, input: {} }))).toContain('Without the column')
      expect(await parts(cells)).toBe(0)
      await cells.stop(one)

      await cells.db.query('DELETE FROM sync_topology_contract')
      const two = await cells.start('two', env(cells, 2))
      await vi.waitFor(() => expect(two.output()).toMatch(/attempt 2\/20.*placement_group_version_id could not be added/), { timeout: 60_000, interval: 100 })
      expect(await ready(two)).toBe(false)
      expect(await parts(cells)).toBe(0)
      await holder.release()
      await vi.waitFor(async () => expect(await ready(two)).toBe(true), { timeout: 60_000, interval: 200 })
      expect(await parts(cells)).toBe(3)
      const { rows } = await cells.db.query('SELECT placement_group_version_id AS found FROM versions WHERE id = $1', [draft.id])
      expect(rows).toEqual([{ found: landscape.defaultVersionId }])
    } finally {
      await holder.release()
    }
  }, 240_000)

  it('a new install, two servers started together and killed inside 0011: nothing half applied, and the next start is whole', async () => {
    const cells = await install('rc26_fresh')
    // 0011 adds the column, then creates its function. The same function, not
    // committed by somebody else, stops it exactly between the two.
    const pool = guardIdleClientErrors(new pg.Pool({ connectionString: connection(cells), max: 1 }), 'rc26:function-holder')
    // Kept out of the pool, which closes an idle session after 10 s, and its transaction with it.
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(`CREATE FUNCTION set_versions_placement_group() RETURNS trigger AS 'BEGIN RETURN NEW; END' LANGUAGE plpgsql`)
      const first = await Promise.all([cells.start('api', env(cells, 1)), cells.start('api-b', env(cells, 1))])
      await vi.waitFor(async () => {
        const { rows } = await cells.db.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
          AND wait_event_type = 'Lock' AND query LIKE '%CREATE OR REPLACE FUNCTION set_versions_placement_group()%'`)
        expect(rows, 'a server stopped inside 0011').toHaveLength(1)
      }, { timeout: 60_000, interval: 5 })
      await Promise.all(first.map((cell) => cells.stop(cell, 'SIGKILL')))
      const { rows } = await cells.db.query("SELECT id FROM schema_migrations WHERE id LIKE '0010%' OR id LIKE '0011%' ORDER BY id")
      expect(rows.map((row) => row.id), 'the premise: cut after 0010 and before the end of 0011').toEqual(['0010-versions-root-url-unique'])
      expect(await parts(cells)).toBe(0)
    } finally {
      holder.release(true)
      await pool.end()
    }
    const again = await Promise.all([cells.start('api', env(cells, 1)), cells.start('api-b', env(cells, 1))])
    await vi.waitFor(async () => expect((await Promise.all(again.map(ready))).some(Boolean)).toBe(true), { timeout: 90_000, interval: 200 })
    expect(await parts(cells)).toBe(3)
    const ledger = await cells.db.query("SELECT count(*)::int AS n FROM schema_migrations WHERE id LIKE '0011%'")
    expect(ledger.rows).toEqual([{ n: 1 }])
    expect(again.map((cell) => cell.child.exitCode)).toEqual([null, null])
  }, 240_000)
})
