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

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo } from '@automerge/automerge-repo'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import type { WorkspaceKey } from './projector.js'

const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const WS: WorkspaceKey = { landscapeId: 'ls-shard-precedence', versionId: 'v1' }
let db: IsolatedSchemaDb

type Row = { id: string; [field: string]: unknown }
type ObjectShard = { objects: Record<string, Row> }
type ConnectionShard = { connections: Record<string, Row> }

async function until<T>(fn: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (ok(value) || Date.now() - start > ms) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const served = async (table: 'ro_objects' | 'ro_connections', id: string) => (await db.pool.query<{ data: Row }>(
  `SELECT data FROM ${table} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
  [WS.landscapeId, WS.versionId, id])).rows[0]?.data

async function workspace() {
  const repo = new Repo({})
  const base = repo.create<ObjectShard>({ objects: {
    b: { id: 'b', name: 'Base B', type: 'system' }, c: { id: 'c', name: 'Base C', type: 'system' },
  } })
  const head = repo.create<ObjectShard & { writeBatchIds: string[] }>({ objects: {}, writeBatchIds: [] })
  const connBase = repo.create<ConnectionShard>({ connections: {
    k: { id: 'k', fromId: 'b', toId: 'c', label: 'Base K' }, l: { id: 'l', fromId: 'c', toId: 'b', label: 'Base L' },
  } })
  const connHead = repo.create<ConnectionShard & { writeBatchIds: string[] }>({ connections: {}, writeBatchIds: [] })
  const meta = repo.create<Record<string, unknown>>({
    objectShardUrls: [base.url, head.url], connectionShardUrls: [connBase.url, connHead.url],
    editsObjectShardUrl: head.url, editsConnectionShardUrl: connHead.url, groups: {},
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  await Promise.all([base, head, connBase, connHead, meta, registry, root].map((h) => h.whenReady()))
  return { repo, root, base, head, connBase, connHead, meta }
}

suite('ordinary plane: a shard delta leaves what a shard ranked above serves', () => {
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'ordinary_shard_precedence')
    await ensureReadModelSchema(db.pool)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => {
    await db.pool.query('TRUNCATE ro_objects, ro_connections, ro_groups, read_model_projection_state, read_model_change_events')
  })

  it('a base-shard write to ANOTHER object leaves the write head\'s object served', async () => {
    const ws = await workspace()
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.head.change((d) => { d.objects.b = { id: 'b', name: 'Base B', type: 'container' } })
      expect(await until(() => served('ro_objects', 'b'), (row) => row?.type === 'container')).toMatchObject({ type: 'container' })
      ws.base.change((d) => { d.objects.c!.name = 'C2' })
      expect(await until(() => served('ro_objects', 'c'), (row) => row?.name === 'C2')).toMatchObject({ name: 'C2' })
      expect(await served('ro_objects', 'b')).toMatchObject({ type: 'container' })
    } finally { stop() }
  })

  it('the same for a connection', async () => {
    const ws = await workspace()
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.connHead.change((d) => { d.connections.k = { id: 'k', fromId: 'b', toId: 'c', label: 'Head K' } })
      expect(await until(() => served('ro_connections', 'k'), (row) => row?.label === 'Head K')).toMatchObject({ label: 'Head K' })
      ws.connBase.change((d) => { d.connections.l!.label = 'L2' })
      expect(await until(() => served('ro_connections', 'l'), (row) => row?.label === 'L2')).toMatchObject({ label: 'L2' })
      expect(await served('ro_connections', 'k')).toMatchObject({ label: 'Head K' })
    } finally { stop() }
  })

  it('an entity that leaves the base shard keeps the write head\'s row; the head dropping it then deletes it', async () => {
    const ws = await workspace()
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.head.change((d) => { d.objects.b = { id: 'b', name: 'Head B', type: 'container' } })
      ws.connHead.change((d) => { d.connections.k = { id: 'k', fromId: 'b', toId: 'c', label: 'Head K' } })
      expect(await until(() => served('ro_objects', 'b'), (row) => row?.name === 'Head B')).toMatchObject({ name: 'Head B' })
      expect(await until(() => served('ro_connections', 'k'), (row) => row?.label === 'Head K')).toMatchObject({ label: 'Head K' })
      // As a client that loads the model shards writes: an id goes to its last
      // holder, so its base copy leaves with the next base write.
      ws.base.change((d) => { delete d.objects.b; d.objects.c!.name = 'C2' })
      ws.connBase.change((d) => { delete d.connections.k; d.connections.l!.label = 'L2' })
      expect(await until(() => served('ro_objects', 'c'), (row) => row?.name === 'C2')).toMatchObject({ name: 'C2' })
      expect(await until(() => served('ro_connections', 'l'), (row) => row?.label === 'L2')).toMatchObject({ label: 'L2' })
      expect(await served('ro_objects', 'b')).toMatchObject({ name: 'Head B' })
      expect(await served('ro_connections', 'k')).toMatchObject({ label: 'Head K' })
      ws.head.change((d) => { delete d.objects.b })
      ws.connHead.change((d) => { delete d.connections.k })
      expect(await until(() => served('ro_objects', 'b'), (row) => row === undefined)).toBeUndefined()
      expect(await until(() => served('ro_connections', 'k'), (row) => row === undefined)).toBeUndefined()
    } finally { stop() }
  })

  it('a base shard listed AFTER the write head (a rollover) does not go over it, and the head still rewrites its own', async () => {
    const ws = await workspace()
    const late = ws.repo.create<ObjectShard>({ objects: {
      n: { id: 'n', name: 'Late N' }, m: { id: 'm', name: 'Late M' },
    } })
    await late.whenReady()
    ws.meta.change((d) => { (d.objectShardUrls as string[]).push(late.url) })
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.head.change((d) => { d.objects.n = { id: 'n', name: 'Head N' } })
      expect(await until(() => served('ro_objects', 'n'), (row) => row?.name === 'Head N')).toMatchObject({ name: 'Head N' })
      late.change((d) => { d.objects.m!.name = 'M2' })
      expect(await until(() => served('ro_objects', 'm'), (row) => row?.name === 'M2')).toMatchObject({ name: 'M2' })
      expect(await served('ro_objects', 'n')).toMatchObject({ name: 'Head N' })
      // Nor does its own change of that object.
      late.change((d) => { d.objects.n!.name = 'N2'; d.objects.m!.name = 'M3' })
      expect(await until(() => served('ro_objects', 'm'), (row) => row?.name === 'M3')).toMatchObject({ name: 'M3' })
      expect(await served('ro_objects', 'n')).toMatchObject({ name: 'Head N' })
    } finally { stop() }
  })

  // It was published, and gone at the next restart, where a client showed the head's all along.
  it('what a base shard changes is published unless a shard ranked above holds it, before a restart as after', async () => {
    const ws = await workspace()
    let stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.head.change((d) => { d.objects.b = { id: 'b', name: 'Head B', type: 'container' } })
      expect(await until(() => served('ro_objects', 'b'), (row) => row?.name === 'Head B')).toMatchObject({ name: 'Head B' })
      ws.base.change((d) => { d.objects.b!.name = 'Late B'; d.objects.c!.name = 'C2' })
      expect(await until(() => served('ro_objects', 'c'), (row) => row?.name === 'C2')).toMatchObject({ name: 'C2' })
      expect(await served('ro_objects', 'b')).toMatchObject({ name: 'Head B' })
      stop()
      stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      expect(await served('ro_objects', 'b')).toMatchObject({ name: 'Head B' })
    } finally { stop() }
  })

  it('a base shard that arrives after the head with an older copy: the same rows live and after a cold build', async () => {
    const ws = await workspace()
    ws.head.change((d) => { d.objects.b = { id: 'b', name: 'Head B', type: 'container' } })
    ws.connHead.change((d) => { d.connections.k = { id: 'k', fromId: 'b', toId: 'c', label: 'Head K' } })
    let stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    const rows = async () => (await db.pool.query(`SELECT id, data FROM ro_objects UNION ALL SELECT id, data FROM ro_connections ORDER BY 1`)).rows
    try {
      const late = ws.repo.create<ObjectShard>({ objects: {
        b: { id: 'b', name: 'Old B', type: 'system' }, n: { id: 'n', name: 'New N', type: 'system' },
      } })
      const connLate = ws.repo.create<ConnectionShard>({ connections: {
        k: { id: 'k', fromId: 'b', toId: 'c', label: 'Old K' }, o: { id: 'o', fromId: 'c', toId: 'n', label: 'New O' },
      } })
      ws.meta.change((d) => { (d.objectShardUrls as string[]).push(late.url); (d.connectionShardUrls as string[]).push(connLate.url) })
      expect(await until(() => served('ro_objects', 'n'), (row) => row !== undefined)).toMatchObject({ name: 'New N' })
      expect(await until(() => served('ro_connections', 'o'), (row) => row !== undefined)).toMatchObject({ label: 'New O' })
      expect(await served('ro_objects', 'b')).toMatchObject({ name: 'Head B' })
      expect(await served('ro_connections', 'k')).toMatchObject({ label: 'Head K' })
      const live = await rows()
      stop()
      stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      expect(await rows()).toEqual(live)
      expect(live.map(({ id }) => id)).toEqual(['b', 'c', 'k', 'l', 'n', 'o'])
    } finally { stop() }
  })

  it('an id the head drops is the base shard\'s to serve again', async () => {
    const ws = await workspace()
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      ws.head.change((d) => { d.objects.b = { id: 'b', name: 'Head B', type: 'container' } })
      await until(() => served('ro_objects', 'b'), (row) => row?.name === 'Head B')
      ws.head.change((d) => { delete d.objects.b })
      expect(await until(() => served('ro_objects', 'b'), (row) => row === undefined)).toBeUndefined()
      ws.base.change((d) => { d.objects.c!.name = 'C2' })
      expect(await until(() => served('ro_objects', 'b'), (row) => row !== undefined)).toMatchObject({ name: 'Base B' })
    } finally { stop() }
  })
})
