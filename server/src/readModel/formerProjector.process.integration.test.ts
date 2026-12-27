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
 * A real server is killed and leaves content its projector never saw.
 *
 * What the alert must show, in order: `stale` while nobody owns the workspace;
 * `idle` once another server owns it, WITHOUT opening it; and the content in
 * the lists once it is opened. The last step is what makes `idle` honest: the
 * content the dead server left is not lost, its next attach projects it.
 *
 * The unprojected content is written into storage while no server runs: a
 * change that a killed server had saved and not yet projected leaves exactly
 * this, and racing a SIGKILL against the projector would not be repeatable.
 */
import * as A from '@automerge/automerge'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRealCells, type RealCells } from '../testing/realCells.js'
import { getFleetReadModelStatusCounts, getWorkspaceProjectionFreshness } from './health.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL

/** One workspace, one reader: small pools, because the suites that boot real
 * servers share PostgreSQL's 100 connections. */
const SMALL_POOLS = {
  DB_POOL_MAX: '5', DB_READ_MODEL_POOL_MAX: '2', SYNC_CELL_DB_POOL_MAX: '2', AM_STORAGE_WRITE_DB_POOL_MAX: '2',
}

interface ObjectsDoc { objects?: Record<string, { id: string; name: string }> }

describe.skipIf(!CONNECTION || !REDIS)('the workspace of a killed server', () => {
  let cells: RealCells
  beforeAll(async () => {
    cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name: 'rc41_former' })
  }, 60_000)
  afterAll(() => cells?.cleanup(), 90_000)

  it('stale while nobody owns it, idle under its new owner, and its content is read when it is opened', async () => {
    const first = await cells.boot('rc41-first', SMALL_POOLS)
    const landscape = (await cells.ok(first, 'POST', '/api/landscapes', { name: 'killed' })).landscape as { id: string; defaultVersionId: string }
    const key = { landscapeId: landscape.id, versionId: landscape.defaultVersionId }
    const scope = [key.landscapeId, key.versionId]
    const estimate = `/api/model/cache/estimate?${new URLSearchParams(key)}`
    const names = async () => (await cells.db.query<{ name: string }>(
      'SELECT name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY name', scope)).rows.map((row) => row.name)
    const state = async () => (await cells.db.query<{ projector_attached: boolean; projector_instance_id: string | null }>(
      'SELECT projector_attached, projector_instance_id FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2', scope)).rows[0]
    const status = async () => (await getWorkspaceProjectionFreshness(cells.db, key)).status

    await cells.ok(first, 'POST', '/api/ai/tools/create_model_object', { ...key, input: { type: 'system', name: 'Projected' } })
    await vi.waitFor(async () => {
      await cells.ok(first, 'GET', estimate)
      expect(await names()).toEqual(['Projected'])
      expect(await status()).toBe('healthy')
    }, { timeout: 60_000, interval: 250 })
    // Past the debounced save, or the content below would be written over a document storage does not hold yet.
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const killed = (await state())!.projector_instance_id
    expect(killed).not.toBeNull()
    await cells.stop(first, 'SIGKILL')

    const { rows: chunks } = await cells.db.query<{ id: string; data: Buffer }>(
      `SELECT split_part(s.key, '/', 1) AS id, s.data FROM automerge_storage s
         JOIN automerge_document_workspace dw ON dw.document_id = split_part(s.key, '/', 1)
        WHERE dw.landscape_id = $1 AND dw.version_id = $2 AND split_part(s.key, '/', 2) IN ('snapshot', 'incremental')
        ORDER BY split_part(s.key, '/', 2) DESC`, scope)
    const documents = new Map<string, A.Doc<ObjectsDoc>>()
    for (const { id, data } of chunks) documents.set(id, A.loadIncremental(documents.get(id) ?? A.init<ObjectsDoc>(), new Uint8Array(data)))
    const holding = [...documents].filter(([, doc]) => Object.values(doc.objects ?? {}).some((object) => object.name === 'Projected'))
    expect(holding, 'the premise: one document holds the object').toHaveLength(1)
    const [documentId, before] = holding[0]!
    const after = A.change(before, (doc) => {
      const copy = JSON.parse(JSON.stringify(Object.values(doc.objects!)[0])) as { id: string; name: string }
      doc.objects!['rc41-late'] = { ...copy, id: 'rc41-late', name: 'Never projected' }
    })
    // The past, in order: what was projected, the projection, what was not. All of it beyond the grace.
    await cells.db.query(`UPDATE automerge_storage SET updated_at = now() - interval '4 minutes' WHERE split_part(key, '/', 1) IN
      (SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2)`, scope)
    await cells.db.query(`UPDATE read_model_projection_state SET last_projected_at = now() - interval '3 minutes'
      WHERE landscape_id = $1 AND version_id = $2`, scope)
    await cells.db.query(`INSERT INTO automerge_storage (key, data, updated_at) VALUES ($1, $2, now() - interval '2 minutes')`,
      [`${documentId}/incremental/rc41`, Buffer.from(A.saveSince(after, A.getHeads(before)))])

    expect(await status(), 'nobody owns it: the alert rings').toBe('stale')
    expect((await getFleetReadModelStatusCounts(cells.db)).stale).toBeGreaterThanOrEqual(1)

    const second = await cells.boot('rc41-second', SMALL_POOLS)
    await vi.waitFor(async () => {
      const { rows } = await cells.db.query('SELECT cell_id FROM sync_workspace_ownership WHERE landscape_id = $1 AND version_id = $2 AND released_at IS NULL', scope)
      expect(rows).toEqual([{ cell_id: 'rc41-second' }])
      expect(await status()).toBe('idle')
    }, { timeout: 45_000, interval: 250 })
    expect((await getFleetReadModelStatusCounts(cells.db)).stale).toBe(0)
    expect(await state()).toEqual({ projector_attached: false, projector_instance_id: null })
    expect(await names(), 'nobody opened it').toEqual(['Projected'])
    expect(second.output().split('\n').filter((line) =>
      line.includes('sync.cell.former_projector_detached') && line.includes(key.versionId))).toHaveLength(1)

    await vi.waitFor(async () => {
      await cells.ok(second, 'GET', estimate)
      expect(await names()).toEqual(['Never projected', 'Projected'])
      expect(await status()).toBe('healthy')
    }, { timeout: 60_000, interval: 250 })
    const reopened = await state()
    expect(reopened!.projector_attached).toBe(true)
    expect(reopened!.projector_instance_id).not.toBe(killed)
  }, 300_000)
})
