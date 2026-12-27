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
 * Draft placement on the ROUTER's side: the product's directory and placement
 * refresh on a real PostgreSQL send a draft to its parent's slot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { installPlacementGroupSchema } from '../testing/placementGroupSchema.js'
import { syncCellPartitionConfig, workspacePartition } from './assignment.js'
import { ensureSyncCellOwnershipSchema } from './ownership.js'
import { PlacementGroupUnknownError } from './placementGroup.js'
import { RouterPlacementRefresh } from './routerPlacement.js'
import { WorkspaceDirectory } from './workspaceDirectory.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const L = 'router-drafts'
const slot = (versionId: string, count = 2) => workspacePartition({ landscapeId: L, versionId }, count)
const elsewhere = (prefix: string) => Array.from({ length: 60 }, (_, index) => `${prefix}-${index}`)
  .find((id) => slot(id) !== slot('main'))!

describe.skipIf(!CONNECTION)('the router places a draft with its parent (live Postgres)', () => {
  let db: IsolatedSchemaDb
  const stops: Array<() => Promise<unknown>> = []

  beforeEach(async () => {
    db = await createIsolatedSchemaDb(CONNECTION!, 'router_drafts')
    await db.pool.query(`
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT);
      CREATE TABLE versions (
        id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
        status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB
      );
      INSERT INTO landscapes VALUES ('${L}', '${L}', 'main')`)
    await ensureSyncCellOwnershipSchema(db.pool)
    await add('main', 'version', null)
  })
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop()
    await db.teardown()
  })

  const add = (id: string, kind: string, parent: string | null) => db.pool.query(
    `INSERT INTO versions (id, landscape_id, label, root_url, parent_version_id, kind)
     VALUES ($1, $2, $1, 'automerge:' || $1, $3, $4)`, [id, L, parent, kind])

  async function router(mode: 'shadow' | 'placed', count = 2) {
    const partition = syncCellPartitionConfig({
      SYNC_CELL_PARTITION_COUNT: String(count), SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: mode,
    })
    const errors: unknown[] = []
    const refresh = new RouterPlacementRefresh({
      db: db.pool, partition, onPublished: async () => {}, onError: (error) => errors.push(error),
    })
    const directory = new WorkspaceDirectory({ db: db.pool, onError: (error) => errors.push(error) })
    stops.push(() => refresh.stop(), () => directory.stop())
    await Promise.all([refresh.start(), directory.start()])
    return {
      errors, directory, partition,
      place: async (versionId: string) => {
        const workspace = await directory.resolve({ landscapeId: L, versionId })
        return workspace && refresh.resolver.partitionOf(workspace, count)
      },
    }
  }

  it('shadow: drafts known at boot, created afterwards, of a draft, and after their parent is gone', async () => {
    await installPlacementGroupSchema(db.pool)
    const [first, later, nested] = ['first', 'later', 'nested'].map(elsewhere) as [string, string, string]
    await add(first, 'draft', 'main')
    const { place, errors } = await router('shadow')
    expect(await place(first)).toBe(slot('main'))
    await add(later, 'draft', 'main')
    await add(nested, 'draft', later)
    // Asked at once: the notification may still be on its way.
    expect(await place(later)).toBe(slot('main'))
    expect(await place(nested)).toBe(slot('main'))
    await db.pool.query("DELETE FROM versions WHERE id = 'main'")
    await vi.waitFor(async () => expect(await place('main')).toBeNull())
    expect([await place(first), await place(later), await place(nested)]).toEqual([slot('main'), slot('main'), slot('main')])
    expect(errors).toEqual([])
  })

  it('a draft whose creation notified nobody is still placed with its parent', async () => {
    await installPlacementGroupSchema(db.pool)
    const { place, errors } = await router('shadow')
    const { rows } = await db.pool.query<{ name: string }>(`SELECT t.tgname AS name FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'versions'::regclass AND NOT t.tgisinternal AND p.prosrc LIKE '%pg_notify%'`)
    expect(rows.length).toBeGreaterThan(0)
    for (const { name } of rows) await db.pool.query(`DROP TRIGGER ${name} ON versions`)
    const [draft, nested] = [elsewhere('silent'), elsewhere('silent-nested')]
    await add(draft, 'draft', 'main')
    await add(nested, 'draft', draft)
    expect([await place(nested), await place(draft)]).toEqual([slot('main'), slot('main')])
    expect(errors).toEqual([])
  })

  it('placed: the parent’s row decides, even against the hash', async () => {
    await installPlacementGroupSchema(db.pool)
    const draft = elsewhere('placed')
    await add(draft, 'draft', 'main')
    const moved = 1 - slot('main')
    const { topologyGeneration } = syncCellPartitionConfig({
      SYNC_CELL_PARTITION_COUNT: '2', SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: 'placed',
    })
    await db.pool.query('INSERT INTO workspace_placement (landscape_id, version_id, partition, topology_generation) VALUES ($1, $2, $3, $4)',
      [L, 'main', moved, topologyGeneration])
    const { place } = await router('placed')
    expect([await place('main'), await place(draft)]).toEqual([moved, moved])
  })

  it('a draft without a group is refused alone; its healthy neighbour is placed', async () => {
    await installPlacementGroupSchema(db.pool)
    const [healthy, broken] = [elsewhere('healthy'), elsewhere('broken')]
    await add(healthy, 'draft', 'main')
    await add(broken, 'draft', 'main')
    await db.pool.query('UPDATE versions SET placement_group_version_id = NULL WHERE id = $1', [broken])
    const { place } = await router('shadow')
    expect(await place(healthy)).toBe(slot('main'))
    await expect(place(broken)).rejects.toBeInstanceOf(PlacementGroupUnknownError)
  })

  it('one partition: the directory works on a database without the column', async () => {
    const draft = elsewhere('single')
    await add(draft, 'draft', 'main')
    const { place, errors } = await router('shadow', 1)
    expect([await place('main'), await place(draft)]).toEqual([0, 0])
    expect(errors).toEqual([])
  })
})
