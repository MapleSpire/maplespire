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

/** One served workspace whose stored rows can be damaged, then server
 * restarts over the same database. */
import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { awaitInitialDiagramProbe, ProjectorFleet } from '../readModel/projectorService.js'
import { loadedShort } from '../readModel/incompleteDocumentGuards.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './isolatedSchema.js'

/** Its own for every test file: the workspace locks are advisory, so held for the whole database whatever the schema. A
 * fixed name let one file's confirmation refuse another's (`unblockIncompleteDocument`, 2026-12-28). */
export const key = { landscapeId: `incomplete-holes-${randomUUID().slice(0, 8)}`, versionId: 'v1' }
export type Shard = { objects: Record<string, { id: string; name: string; type: string; description?: string }> }
export type Meta = { note?: string; groups: Record<string, { id: string; name: string }>; objectShardUrls: string[]; connectionShardUrls: string[] }

async function database(name: string): Promise<IsolatedSchemaDb> {
  const db = await createIsolatedSchemaDb(process.env.TEST_DATABASE_URL!, `holes_${name}`)
  try {
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query('CREATE TABLE versions (landscape_id TEXT, id TEXT, root_url TEXT)')
    await db.pool.query(`CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    return db
  } catch (error) {
    await db.teardown()
    throw error
  }
}

/** One served workspace of two object shards and a ModelMeta, then restarts. */
export async function bench(name: string) {
  const db = await database(name)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  let stop = async () => {}
  const claims: string[] = []
  const open = () => new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 0 })
  const text = Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-')
  let repo = open()
  const a = repo.create<Shard>({ objects: { x: { id: 'x', name: 'x0', type: 'app', description: text } } })
  const b = repo.create<Shard>({ objects: { h: { id: 'h', name: 'h0', type: 'app', description: text } } })
  const meta = repo.create<Meta>({ groups: { g0: { id: 'g0', name: 'G0' } }, note: text, objectShardUrls: [a.url, b.url], connectionShardUrls: [] })
  const registry = repo.create<Record<string, unknown>>({ diagrams: {}, note: text })
  const root = repo.create<Record<string, unknown>>({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url], note: text })
  await repo.flush()
  await db.pool.query('INSERT INTO versions VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, root.url])
  for (const { documentId } of [a, b, meta, registry, root]) {
    await db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [documentId, key.landscapeId, key.versionId])
  }
  const project = () => {
    const fleet = new ProjectorFleet(repo, async () => root.url, {
      fallbackRootUrl: root.url, db: db.pool, isStaticWorkspace: async () => false, adopt: 'off',
    })
    const running = repo
    stop = async () => { fleet.stopAll(); await running.shutdown() }
    return fleet
  }
  return {
    db, a, b, meta, registry, root, text,
    /** One change, in its own stored row; returns the change's bytes. */
    async edit<T>(handle: DocHandle<T>, change: (doc: T) => void): Promise<Uint8Array> {
      handle.change(change as never)
      await repo.flush()
      return A.getLastLocalChange(handle.doc() as A.Doc<T>)!
    },
    /** A document of this workspace, in a row of its own. */
    async create<T>(initial: T): Promise<DocHandle<T>> {
      const handle = repo.create<T>(initial)
      await repo.flush()
      claims.push(handle.documentId)
      return handle
    },
    async serve() {
      for (const id of claims.splice(0)) await db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [id, key.landscapeId, key.versionId])
      expect(await project().ensure(key)).toBe(true)
      await awaitInitialDiagramProbe(key)
      await stop()
    },
    async cut(change: Uint8Array) {
      const hit = await db.pool.query(
        'UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE data = $1', [Buffer.from(change)])
      expect(hit.rowCount).toBe(1)
    },
    /** The row `cut` damaged, whole again, by another hand than the server's. */
    async putBack(change: Uint8Array) {
      const hit = await db.pool.query(
        "UPDATE automerge_storage SET data = $2, arrival_seq = nextval('automerge_arrival_seq') WHERE data = $1",
        [Buffer.from(change.subarray(0, change.length - 5)), Buffer.from(change)])
      expect(hit.rowCount).toBe(1)
    },
    /** A new server process over the same database. */
    restart() {
      loadedShort().clear()
      repo = open()
      return { repo, fleet: project(), find: <T>(handle: DocHandle<T>) => repo.find<T>(handle.url), flush: () => repo.flush() }
    },
    async stop() { await stop() },
    incidents: async () => (await db.pool.query<{ document_id: string; role: string; state: string; resolved: boolean }>(
      'SELECT document_id, role, state, resolved_at IS NOT NULL AS resolved FROM read_model_incomplete_documents ORDER BY id')).rows,
    /** Every stored row, to prove that nothing was written. */
    stored: async () => (await db.pool.query<{ row: string }>('SELECT key || md5(data) || arrival_seq AS row FROM automerge_storage ORDER BY key')).rows.map(({ row }) => row),
    async aside(handle: DocHandle<unknown>) {
      return (await db.pool.query('SELECT 1 FROM automerge_storage WHERE key LIKE $1', [`${handle.documentId}/unreadable/%`])).rowCount
    },
    rows: async (table: 'ro_objects' | 'ro_groups') =>
      (await db.pool.query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).rows.map(({ id }) => id),
    names: async () => (await db.pool.query<{ row: string }>(`SELECT id || '=' || name AS row FROM ro_objects ORDER BY id`)).rows.map(({ row }) => row),
    async end() {
      await stop()
      vi.restoreAllMocks()
      await db.teardown()
    },
  }
}

/** A document that does not open is an unhandled rejection of the Repo, which
 * the server logs and survives (`index.ts`). So does a suite between this call
 * and the call of what it returns; any other rejection still fails it. */
export function surviveFailedLoads(): () => void {
  const previous = process.listeners('unhandledRejection')
  const survive = (reason: unknown, promise: Promise<unknown>) => {
    if (/unable to parse chunk/.test(String(reason))) return
    for (const listener of previous) listener(reason, promise)
  }
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', survive)
  return () => {
    process.off('unhandledRejection', survive)
    for (const listener of previous) process.on('unhandledRejection', listener)
  }
}
