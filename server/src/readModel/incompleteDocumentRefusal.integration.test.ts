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

// A stored document whose change is missing a dependency REFUSES its whole
// workspace: the projector keeps the rows it had rather than
// rebuild them from older values, and the read routes answer 503 until the
// change comes back. This suite pins the refusal and the way out of it; the
// operator's side is covered by the other incomplete-document suites.
import { afterAll, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { durableHeadsDecoder } from './durableHeadsDecoder.js'
import { awaitInitialDiagramProbe, ProjectorFleet } from './projectorService.js'
import { readRouteServes } from './fleetServing.js'

const connection = process.env.TEST_DATABASE_URL
const key = { landscapeId: 'incomplete-document', versionId: 'v1' }
type Shard = { objects: Record<string, { id: string; name: string; type: string; description?: string }> }

async function database(name: string): Promise<IsolatedSchemaDb> {
  const db = await createIsolatedSchemaDb(connection!, `incomplete_${name}`)
  try {
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    return db
  } catch (error) {
    await db.teardown()
    throw error
  }
}


afterAll(async () => { await durableHeadsDecoder.close() })

describe.skipIf(!connection)('a stored change is missing the one it depends on', () => {
  // `damaged`: the row in the middle is cut, and the next save sets it aside.
  // `missing`: the row is gone, which refused before that patch as well.
  it.each(['damaged', 'missing'])('%s: refused with the served rows kept, then rebuilt when the change returns', async (how) => {
    const db = await database(how)
    const open = () => new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })
    const served = async () => (await db.pool.query<{ row: string }>(`SELECT id || '=' || name AS row FROM ro_objects ORDER BY id`)).rows.map(({ row }) => row)
    const attached = async () => (await db.pool.query<{ projector_attached: boolean }>(`SELECT projector_attached FROM read_model_projection_state`)).rows[0]?.projector_attached
    const fleetOf = (repo: Repo, rootUrl: string) => new ProjectorFleet(repo, async () => rootUrl, {
      fallbackRootUrl: rootUrl, db: db.pool, isStaticWorkspace: async () => false, adopt: 'off',
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const running: Array<() => Promise<void>> = []
    const start = (repo: Repo, rootUrl: string) => {
      const fleet = fleetOf(repo, rootUrl)
      running.push(async () => { fleet.stopAll(); await repo.shutdown() })
      return fleet
    }
    try {
      const before = open()
      const text = Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-')
      const shard = before.create<Shard>({ objects: { x: { id: 'x', name: 'x0', type: 'app', description: text } } })
      const other = before.create<Shard>({ objects: { h: { id: 'h', name: 'h0', type: 'app' } } })
      const meta = before.create({ groups: {}, objectShardUrls: [shard.url, other.url], connectionShardUrls: [] })
      const root = before.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [], diagrams: {} })
      await before.flush()
      const edit = async (change: (doc: Shard) => void) => {
        shard.change(change)
        await before.flush()
        return A.getLastLocalChange(shard.doc() as A.Doc<Shard>)!
      }
      await edit((d) => { d.objects.x!.name = 'x1' })
      const lost = await edit((d) => { d.objects.x!.name = 'x2' })
      await edit((d) => { d.objects.y = { id: 'y', name: 'y3', type: 'app' } })
      const first = start(before, root.url)
      expect(await first.ensure(key)).toBe(true)
      await awaitInitialDiagramProbe(key)
      expect(await served()).toEqual(['h=h0', 'x=x2', 'y=y3'])
      await running.pop()!()

      const hit = how === 'missing'
        ? await db.pool.query('DELETE FROM automerge_storage WHERE data = $1', [Buffer.from(lost)])
        : await db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [Buffer.from(lost)])
      expect(hit.rowCount).toBe(1)

      // A restart; the document is edited, so a damaged row is set aside.
      const after = open()
      const fleet = start(after, root.url)
      const reopened = await after.find<Shard>(shard.url)
      reopened.change((d) => { d.objects.z = { id: 'z', name: 'z0', type: 'app', description: text + text } })
      await after.flush()
      reopened.change((d) => { d.objects.z!.name = 'z1' })
      await after.flush()
      const aside = await db.pool.query(`SELECT 1 FROM automerge_storage WHERE key LIKE $1`, [`${shard.documentId}/unreadable/%`])
      expect(aside.rowCount).toBe(how === 'damaged' ? 1 : 0)

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(fleet.ensure(key)).rejects.toThrow(`incomplete durable document dependencies: ${shard.documentId}`)
      }
      expect(readRouteServes(fleet, key)).toBe(false)
      expect(await attached()).toBe(false)
      // Not one value older than what was served, and no object gone.
      expect(await served()).toEqual(['h=h0', 'x=x2', 'y=y3'])
      // The storage names the document the operator has to look at.
      expect(errors.mock.calls.flat().map(String).some((line) => line.startsWith(`${shard.documentId} loaded from storage without 1 change(s)`))).toBe(true)

      // A peer that still has the change sends it: same process, no restart.
      reopened.update((d) => A.applyChanges(d, [lost])[0])
      await after.flush()
      expect(await fleet.ensure(key)).toBe(true)
      expect(readRouteServes(fleet, key)).toBe(true)
      expect(await attached()).toBe(true)
      expect(await served()).toEqual(['h=h0', 'x=x2', 'y=y3', 'z=z1'])
    } finally {
      for (const stop of running) await stop()
      vi.restoreAllMocks()
      await db.teardown()
    }
  }, 60_000)
})
