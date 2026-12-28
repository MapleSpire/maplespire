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
 * the summary version copy (coordinator, round 3): a summary copy's DiagramDoc not opened yet
 * must be readable by EVERY reader, not only the `diagram-meta` route —
 * whatever finds it through the server's repo forks it, as it was at the
 * copy's request:
 *
 *  - a server `repo.find` (what every server-side reader does);
 *  - the AI model operations (`ai/core/modelOps.ts`, `findDiagram`), which
 *    resolve a diagram through the copy's registry;
 *  - a PEER asking the server for it over the sync protocol — what the
 *    client export (`src/lib/export/gather.ts`, `findDiagramHandle`) and the
 *    registry duplicate (`src/lib/diagrams/duplicateSource.ts`) do: they
 *    `repo.find` the registry's `docUrl` on a client repo with no storage of
 *    its own, which the server answers from its storage;
 *  - two readers at once fork it once;
 *  - the static cold build (a WITNESS) never forks.
 *
 * Real PostgreSQL storage (the live adapter's options as the sync server
 * builds them), a performance-seeded summary source, a published copy.
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { NetworkAdapter, Repo, type AutomergeUrl, type PeerId } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { syncServerStorageAdapterOptions } from '../automergeStorageWiring.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE, type PerformanceTagSnapshot } from '../performanceSeed/types.js'
import type { PerformanceWorkspaceResult } from '../performanceSeed/workspace.js'
import { createSeededWorkspaceRoot } from '../testing/seededWorkspace.js'
import { materializePerformanceReadModel, performanceWorkspaceTransportDocuments } from '../performanceSeed/readModel.js'
import { ensureReadModelSchema } from './schema.js'
import { runStaticColdBuild } from './staticColdBuild.js'
import type { WorkspaceKey } from './projector.js'
import { ensureMaintenanceSchema } from '../maintenance/schema.js'
import { ensureVersionCopyStorageTrigger } from './versionCopySchema.js'
import { ensureVersionCopyDiagram, requestVersionCopy, runVersionCopy, VersionCopyDefectError } from './versionCopy.js'
import { forkLazyCopyDocument } from './versionCopyFork.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'
import type { Queryable } from './types.js'
import { findDiagram } from '../ai/core/modelOps.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const ORG = 'org-version-copy-readers'
const LANDSCAPE = 'ls-version-copy-readers'
type Json = Record<string, unknown>

const tags = (): PerformanceTagSnapshot[] => Array.from({ length: 6 }, (_, index) => ({
  tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
  groupId: `group-${index % 2}`, groupName: `Group ${index % 2}`, catalogRevision: 1,
}))

type SentMessage = Parameters<NetworkAdapter['send']>[0]
type PeerMeta = Parameters<NetworkAdapter['connect']>[1]

/** One end of an in-process link between two repos, as a socket would be. */
class LinkedAdapter extends NetworkAdapter {
  other: LinkedAdapter | null = null
  connected = false
  closed = false
  isReady(): boolean { return this.connected }
  whenReady(): Promise<void> { return Promise.resolve() }
  connect(peerId: PeerId, peerMetadata?: PeerMeta): void {
    this.peerId = peerId
    this.peerMetadata = peerMetadata
    this.connected = true
    const other = this.other
    if (other?.connected && other.peerId) {
      this.emit('peer-candidate', { peerId: other.peerId, peerMetadata: other.peerMetadata ?? {} })
      other.emit('peer-candidate', { peerId, peerMetadata: peerMetadata ?? {} })
    }
  }
  send(message: SentMessage): void {
    const other = this.other
    if (this.closed || !other || other.closed) return
    setTimeout(() => { if (!this.closed && !other.closed) other.emit('message', message) }, 0)
  }
  disconnect(): void {
    this.closed = true
  }
}

describe.skipIf(!CONNECTION)('every reader of a copy\'s unopened DiagramDoc forks it (Postgres)', () => {
  let database: IsolatedSchemaDb
  let seedStorage: PostgresStorageAdapter
  let plan: PerformanceSeedPlan
  let seeded: PerformanceWorkspaceResult
  let run = 0
  let source: WorkspaceKey
  let copy: WorkspaceKey
  let copyRootUrl: string

  /** The adapter the sync server builds (`automergeServer.ts`): READ_MODEL on. */
  const liveStorage = () => new PostgresStorageAdapter({
    ...syncServerStorageAdapterOptions({
      writeDb: database.pool, ownership: undefined, fencedTransactionIdleTimeoutMs: 1_000, trackStaticReadModel: true,
    }),
    db: database.pool,
  })

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'versionCopyReaders:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'version_copy_readers')
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'v', root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await database.pool.query(`CREATE INDEX IF NOT EXISTS idx_automerge_storage_doc_updated
      ON automerge_storage ((split_part(key, '/', 1)), updated_at)`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL,
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS scopes (kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`)
    await ensureReadModelSchema(database.pool)
    await ensureVersionCopyStorageTrigger(database.pool)
    await ensureMaintenanceSchema(database.pool)
    seedStorage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
    plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE, tags: tags(),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`), seed: 11,
    })
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    source = { landscapeId: LANDSCAPE, versionId: `source-${run}` }
    seeded = await createSeededWorkspaceRoot(seedStorage, plan, { modelShardSize: 200, registryShardSize: 4 })
    await database.pool.query(`INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)`,
      [source.versionId, source.landscapeId, seeded.rootUrl])
    await materializePerformanceReadModel({
      db: database.pool, key: source, orgId: ORG, plan,
      diagramDocumentUrls: seeded.diagramDocumentUrls,
      staticDocumentUrls: performanceWorkspaceTransportDocuments(seeded),
    })
    const requested = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Copy', mode: 'version',
    })
    copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    copyRootUrl = requested!.rootUrl
    expect((await runVersionCopy({ db: database.pool, storage: seedStorage, workspace: copy })).outcome).toBe('published')
    // The SOURCE moves on after the copy: renames every DiagramDoc's name, so
    // a reader that read the source instead of the request instant shows it.
    const writer = new Repo({ storage: seedStorage, network: [], saveDebounceRate: 0 })
    try {
      for (const url of seeded.diagramDocumentUrls) {
        const handle = await writer.find<Json>(url as AutomergeUrl)
        await handle.whenReady()
        handle.change((doc) => { doc.name = 'SOURCE EDITED AFTER THE COPY' })
      }
      await writer.flush()
    } finally {
      await writer.shutdown().catch(() => undefined)
    }
  }, 240_000)

  const copyDiagram = async (index: number) => {
    const diagram = plan.diagramAt(index)
    const { rows } = await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [copy.landscapeId, copy.versionId, diagram.id])
    return { id: diagram.id, name: diagram.name, url: rows[0]!.url, documentId: rows[0]!.url.replace('automerge:', '') }
  }
  const stateOf = async (documentId: string) => (await database.pool.query<{ state: string }>(
    `SELECT state FROM read_model_version_copy_documents WHERE copy_document_id = $1`, [documentId])).rows[0]?.state
  const storedRows = async (documentId: string) => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [documentId])).rows[0]?.n)

  it('a server repo.find of an unopened copy DiagramDoc forks it, as it was at the request; its revision is queued for the copy', async () => {
    const target = await copyDiagram(1)
    expect(await stateOf(target.documentId)).toBe('lazy')
    expect(await storedRows(target.documentId)).toBe(0)
    const repo = new Repo({ storage: liveStorage(), network: [], saveDebounceRate: 0 })
    try {
      const handle = await repo.find<Json>(target.url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe(target.name)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    expect(await stateOf(target.documentId)).toBe('materialized')
    expect(await storedRows(target.documentId)).toBeGreaterThan(0)
    // Its arrival is owed to the copy's static projector, as any save is.
    const { rows } = await database.pool.query<{ revision: string; projected: string }>(
      `SELECT revision::text, projected_revision::text AS projected FROM read_model_static_document_queue
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [copy.landscapeId, copy.versionId, target.documentId])
    expect(Number(rows[0]?.revision)).toBeGreaterThan(Number(rows[0]?.projected ?? 0))
    // Its pins are released.
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_pins pin
         JOIN read_model_version_copy_documents document
           ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
          AND document.source_document_id = pin.source_document_id
        WHERE document.copy_document_id = $1`, [target.documentId])).rows[0]?.n)).toBe(0)
  }, 120_000)

  it('the document of a copy has the routes its source had at the request, in the same fields', async () => {
    const routes = {
      'route:line': { fromAnchor: 4, waypoints: [{ x: 1, y: 2 }] }, 'route3d:line': { fromAnchor3d: 5 }, lowerRouting: { 'A→B': { fromAnchor: 3 } },
    }
    const writer = new Repo({ storage: seedStorage, network: [], saveDebounceRate: 0 })
    const routed = await writer.find<Json>(seeded.diagramDocumentUrls[1] as AutomergeUrl)
    try {
      await routed.whenReady()
      routed.change((doc) => { Object.assign(doc, routes) })
      await writer.flush()
      const requested = await requestVersionCopy(database.pool, {
        landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Routed copy', mode: 'version',
      })
      copy = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
      expect((await runVersionCopy({ db: database.pool, storage: seedStorage, workspace: copy })).outcome).toBe('published')
      // Re-routed in the source since: the copy keeps what it was made from.
      routed.change((doc) => { doc['route:line'] = { fromAnchor: 9 } })
      await writer.flush()
    } finally {
      await writer.shutdown().catch(() => undefined)
    }
    const target = await copyDiagram(1)
    expect(await stateOf(target.documentId)).toBe('lazy')
    const repo = new Repo({ storage: liveStorage(), network: [], saveDebounceRate: 0 })
    try {
      const handle = await repo.find<Json>(target.url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()).toMatchObject(routes)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 120_000)

  it('the AI model operations resolve a copy\'s unopened diagram through its registry (findDiagram)', async () => {
    const target = await copyDiagram(2)
    const repo = new Repo({ storage: liveStorage(), network: [], saveDebounceRate: 0 })
    try {
      const found = await findDiagram(repo as never, copyRootUrl, target.id)
      expect(found, 'findDiagram found nothing').not.toBeNull()
      expect(found!.doc.doc()!.name).toBe(target.name)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    expect(await stateOf(target.documentId)).toBe('materialized')
  }, 120_000)

  it('a PEER asking the server for it over sync (client export, registry duplicate) receives it', async () => {
    const target = await copyDiagram(3)
    const server = new LinkedAdapter()
    const client = new LinkedAdapter()
    server.other = client
    client.other = server
    const serverRepo = new Repo({ storage: liveStorage(), network: [server], saveDebounceRate: 0, peerId: 'server' as PeerId, sharePolicy: async () => true })
    const clientRepo = new Repo({ network: [client], peerId: 'client' as PeerId, sharePolicy: async () => true })
    try {
      // The client asks once the link is up, as a browser does after its
      // socket opened.
      for (let wait = 0; wait < 100 && !clientRepo.peers.length; wait += 1) await new Promise((resolve) => setTimeout(resolve, 20))
      expect(clientRepo.peers.length).toBe(1)
      // Control: the link serves a document the server HAS.
      const control = await clientRepo.find<Json>(copyRootUrl as AutomergeUrl)
      await control.whenReady()
      expect(control.doc()!.registrySummaryOnly).toBe(true)
      const handle = await clientRepo.find<Json>(target.url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe(target.name)
    } finally {
      await clientRepo.shutdown().catch(() => undefined)
      await serverRepo.shutdown().catch(() => undefined)
    }
    expect(await stateOf(target.documentId)).toBe('materialized')
  }, 120_000)

  it('two readers at once fork it ONCE: one set of rows, the same content for both', async () => {
    const target = await copyDiagram(4)
    const first = new Repo({ storage: liveStorage(), network: [], saveDebounceRate: 0 })
    const second = new Repo({ storage: liveStorage(), network: [], saveDebounceRate: 0 })
    try {
      const [a, b] = await Promise.all([first, second].map(async (repo) => {
        const handle = await repo.find<Json>(target.url as AutomergeUrl)
        await handle.whenReady()
        return handle.doc()!.name
      }))
      expect([a, b]).toEqual([target.name, target.name])
    } finally {
      await first.shutdown().catch(() => undefined)
      await second.shutdown().catch(() => undefined)
    }
    // As many rows as the source document had chunks at the request (one, in
    // the seed), not two copies.
    expect(await storedRows(target.documentId)).toBe(1)
  }, 120_000)

  it('the static cold build (a witness) does NOT fork: it reads the pins and writes nothing', async () => {
    const before = Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_documents WHERE version_id = $1 AND state = 'lazy'`,
      [copy.versionId])).rows[0]?.n)
    const report = await runStaticColdBuild({ db: database.pool, storage: new PostgresStorageAdapter({ db: database.pool }), workspace: copy })
    expect(report.outcome).toBe('equal')
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_documents WHERE version_id = $1 AND state = 'lazy'`,
      [copy.versionId])).rows[0]?.n)).toBe(before)
  }, 240_000)

  it('a plain adapter (no live wiring) never forks either: forking is the sync server\'s', async () => {
    const target = await copyDiagram(5)
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
    try {
      const handle = repo.find<Json>(target.url as AutomergeUrl)
      await expect(Promise.race([
        handle.then(async (h) => { await h.whenReady(); return 'ready' }),
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 3_000)),
      ])).resolves.not.toBe('ready')
    } catch {
      // unavailable: the expected answer of an adapter that does not fork
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
    expect(await stateOf(target.documentId)).toBe('lazy')
  }, 120_000)

  // ── Review round 3: the fork inside the storage adapter ──────────────────

  const pinsOf = async (documentId: string) => (await database.pool.query<{ key: string }>(
    `SELECT pin.key FROM read_model_version_copy_pins pin
       JOIN read_model_version_copy_documents document
         ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
        AND document.source_document_id = pin.source_document_id
      WHERE document.copy_document_id = $1 ORDER BY pin.key`, [documentId])).rows.map((row) => row.key)
  const keptOf = async (keys: string[]) => Number((await database.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM read_model_version_copy_chunks WHERE version_id = $1 AND key = ANY($2::text[])`,
    [copy.versionId, keys])).rows[0]?.n)
  const queueRevision = async (documentId: string) => Number((await database.pool.query<{ revision: string }>(
    `SELECT revision::text FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [copy.landscapeId, copy.versionId, documentId])).rows[0]?.revision ?? 0)
  const nameIn = async (storage: PostgresStorageAdapter, url: string) => {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const handle = await repo.find<Json>(url as AutomergeUrl)
      await handle.whenReady()
      return handle.doc()!.name
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }
  /** Every `console.error` line during `body` (the adapter's only operator signal for a failed fork). */
  const capturingErrors = async <T>(body: () => Promise<T>): Promise<{ value: T; lines: string[] }> => {
    const lines: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
    try {
      return { value: await body(), lines }
    } finally {
      console.error = original
    }
  }
  /** Whether a backend WAITS on a lock in a statement containing `fragment` (polled up to ~10 s). */
  const lockWaiterSeen = async (fragment: string) => {
    for (let wait = 0; wait < 200; wait += 1) {
      const { rows } = await database.pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE $1`, [`%${fragment}%`])
      if (Number(rows[0]?.n) > 0) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return false
  }
  /** A SECOND copy of the source, taken after its post-copy edits: its DiagramDocs pin a snapshot AND incrementals. */
  const secondCopyDiagram = async (index: number) => {
    const requested = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Copy 2', mode: 'version',
    })
    const second = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await runVersionCopy({ db: database.pool, storage: seedStorage, workspace: second })).outcome).toBe('published')
    const { rows } = await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [second.landscapeId, second.versionId, plan.diagramAt(index).id])
    const url = rows[0]!.url
    return { second, url, documentId: url.replace('automerge:', '') }
  }
  /** A pool every use of which is COUNTED, and fails: the write pool a load must not touch. */
  const countedDeadPool = () => {
    const dead = guardIdleClientErrors(new pg.Pool({
      connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none', max: 1, connectionTimeoutMillis: 500,
    }), 'versionCopyReaders:dead')
    const uses = { connect: 0, query: 0 }
    const counted = new Proxy(dead, {
      get(target, property, receiver) {
        if (property === 'connect') return (...args: unknown[]) => { uses.connect += 1; return (target.connect as (...a: unknown[]) => unknown)(...args) }
        if (property === 'query') return (...args: unknown[]) => { uses.query += 1; return (target.query as (...a: unknown[]) => unknown)(...args) }
        return Reflect.get(target, property, receiver)
      },
    })
    return { pool: counted as pg.Pool, uses, end: () => dead.end().catch(() => undefined) }
  }

  it('a load that read EMPTY while another reader forked re-reads: the probe answers materialized, not "not lazy"', async () => {
    const target = await copyDiagram(6)
    const adapter = liveStorage()
    const internals = adapter as unknown as { loadRangeOnce(prefix: string[]): Promise<unknown[]> }
    const original = internals.loadRangeOnce.bind(adapter)
    let raced = false
    internals.loadRangeOnce = async (prefix: string[]) => {
      const read = await original(prefix)
      if (!raced) {
        raced = true
        // The empty read is taken; ANOTHER reader's fork commits before this
        // one probes the ledger.
        expect(read).toEqual([])
        expect(await forkLazyCopyDocument(database.pool, target.documentId)).toBe('forked')
      }
      return read
    }
    const chunks = await adapter.loadRange([target.documentId])
    expect(raced).toBe(true)
    expect(chunks.length, 'the loser of the race answered its empty read').toBeGreaterThan(0)
  }, 120_000)

  it('an ORDINARY document\'s loads never touch the write pool; a lazy one forks through it', async () => {
    const ordinary = seeded.diagramDocumentUrls[0]!.replace('automerge:', '')
    const target = await copyDiagram(7)
    const write = countedDeadPool()
    try {
      const adapter = new PostgresStorageAdapter({
        ...syncServerStorageAdapterOptions({
          writeDb: write.pool, ownership: undefined, fencedTransactionIdleTimeoutMs: 1_000, trackStaticReadModel: true,
        }),
        db: database.pool,
      })
      // Every kind of an ordinary document, present or empty, and an id with
      // no row at all: none probes or forks on the write pool.
      for (const prefix of [[ordinary], [ordinary, 'snapshot'], [ordinary, 'incremental'], [ordinary, 'sync-state'],
        ['3vZ7n1Q6bFwVQ1Jm3Wb9f3xYp4ZK', 'snapshot']]) {
        await adapter.loadRange(prefix)
      }
      expect(write.uses).toEqual({ connect: 0, query: 0 })
      // Control: the counter counts — a LAZY document's snapshot load forks
      // through the write pool (dead here: the load reads empty, see below).
      await adapter.loadRange([target.documentId, 'snapshot'])
      expect(write.uses.connect).toBeGreaterThan(0)
    } finally {
      await write.end()
    }
  }, 120_000)

  it('a fork that FAILS reads empty and never rejects the load (no unhandled rejection); the next reader forks', async () => {
    const target = await copyDiagram(8)
    const write = countedDeadPool()
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => { rejections.push(reason) }
    process.on('unhandledRejection', onRejection)
    try {
      const adapter = new PostgresStorageAdapter({
        ...syncServerStorageAdapterOptions({
          writeDb: write.pool, ownership: undefined, fencedTransactionIdleTimeoutMs: 1_000, trackStaticReadModel: true,
        }),
        db: database.pool,
      })
      const { lines } = await capturingErrors(async () => {
        await expect(adapter.loadRange([target.documentId, 'snapshot'])).resolves.toEqual([])
        await expect(adapter.loadRange([target.documentId])).resolves.toEqual([])
      })
      expect(write.uses.connect).toBeGreaterThan(0)
      // Said, not swallowed: the operator's only signal.
      expect(lines.filter((line) => line.includes('automerge.storage.lazy_copy_fork_failed') && line.includes(target.documentId))).toHaveLength(2)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
      await write.end()
    }
    expect(await stateOf(target.documentId)).toBe('lazy')
    expect(await nameIn(liveStorage(), target.url)).toBe(target.name)
    expect(await stateOf(target.documentId)).toBe('materialized')
  }, 120_000)

  it('only a snapshot (or whole-document) load forks: an incremental or sync-state load of a lazy document does not', async () => {
    const target = await copyDiagram(1)
    const adapter = liveStorage()
    await expect(adapter.loadRange([target.documentId, 'sync-state'])).resolves.toEqual([])
    await expect(adapter.loadRange([target.documentId, 'incremental'])).resolves.toEqual([])
    expect(await stateOf(target.documentId)).toBe('lazy')
    expect(await storedRows(target.documentId)).toBe(0)
  }, 120_000)

  it('a LOST pin is never forked into a partial document: the load reads empty, diagram-meta\'s ensure throws a defect', async () => {
    const target = await copyDiagram(2)
    const pins = await pinsOf(target.documentId)
    expect(pins.length).toBeGreaterThan(0)
    await database.pool.query(`DELETE FROM automerge_storage WHERE key = ANY($1::text[])`, [pins])
    await database.pool.query(`DELETE FROM read_model_version_copy_chunks WHERE key = ANY($1::text[])`, [pins])
    const { value, lines } = await capturingErrors(() => liveStorage().loadRange([target.documentId]))
    expect(value).toEqual([])
    expect(lines.filter((line) => line.includes('automerge.storage.lazy_copy_fork_lost') && line.includes(target.documentId))).toHaveLength(1)
    expect(await stateOf(target.documentId)).toBe('lazy')
    expect(await storedRows(target.documentId)).toBe(0)
    await expect(ensureVersionCopyDiagram(null, database.pool, copy, target.url)).rejects.toBeInstanceOf(VersionCopyDefectError)
  }, 120_000)

  it('the source compacted AFTER the copy: the fork reads the kept bytes, then releases them and the pins', async () => {
    const target = await copyDiagram(3)
    const pins = await pinsOf(target.documentId)
    await database.pool.query(`DELETE FROM automerge_storage WHERE key = ANY($1::text[])`, [pins])
    expect(await keptOf(pins)).toBe(pins.length)
    expect(await nameIn(liveStorage(), target.url)).toBe(target.name)
    expect(await keptOf(pins)).toBe(0)
    expect(await pinsOf(target.documentId)).toEqual([])
  }, 120_000)

  it('a source delete IN FLIGHT when the fork starts leaves no orphan kept chunk (the fork waits on the pinned rows)', async () => {
    const target = await copyDiagram(4)
    const pins = await pinsOf(target.documentId)
    const deleter = await database.pool.connect()
    let forked: Promise<string> | undefined
    try {
      await deleter.query('BEGIN')
      // The delete's trigger keeps the bytes (it sees the pins), uncommitted.
      await deleter.query(`DELETE FROM automerge_storage WHERE key = ANY($1::text[])`, [pins])
      forked = forkLazyCopyDocument(database.pool, target.documentId)
      // The race HAPPENS: the fork waits on the deleted rows before the commit.
      expect(await lockWaiterSeen('FOR KEY SHARE OF stored'), 'the fork never waited on the pinned rows').toBe(true)
      await deleter.query('COMMIT')
    } catch (error) {
      await deleter.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      deleter.release()
    }
    expect(await forked).toBe('forked')
    expect(await keptOf(pins), 'a kept chunk no pin names any more').toBe(0)
    expect(await pinsOf(target.documentId)).toEqual([])
    expect(await nameIn(liveStorage(), target.url)).toBe(target.name)
  }, 120_000)

  it('two forks at once commit ONE: the copy\'s projector is owed one revision, not two', async () => {
    const target = await copyDiagram(5)
    const before = await queueRevision(target.documentId)
    const outcomes = await Promise.all([
      forkLazyCopyDocument(database.pool, target.documentId),
      forkLazyCopyDocument(database.pool, target.documentId),
      forkLazyCopyDocument(database.pool, target.documentId),
    ])
    expect(outcomes).toEqual(['forked', 'forked', 'forked'])
    expect(await queueRevision(target.documentId) - before).toBe(1)
  }, 120_000)

  it('a copy of a source with a snapshot AND incrementals forks every chunk under its own kind', async () => {
    // The source now carries the post-copy rename as incrementals: a SECOND
    // copy pins more than one chunk per DiagramDoc.
    const requested = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Copy 2', mode: 'version',
    })
    const second = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    expect((await runVersionCopy({ db: database.pool, storage: seedStorage, workspace: second })).outcome).toBe('published')
    const diagram = plan.diagramAt(1)
    const { rows } = await database.pool.query<{ url: string }>(
      `SELECT data->>'docUrl' AS url FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
      [second.landscapeId, second.versionId, diagram.id])
    const url = rows[0]!.url
    const documentId = url.replace('automerge:', '')
    const pins = await pinsOf(documentId)
    expect(pins.length, 'the source had one chunk only').toBeGreaterThan(1)
    const pinnedKinds = pins.map((key) => `${key.split('/')[1]}/${key.split('/')[2]}`).sort()
    expect(await nameIn(liveStorage(), url)).toBe('SOURCE EDITED AFTER THE COPY')
    const stored = (await database.pool.query<{ key: string }>(
      `SELECT key FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [documentId])).rows
      .map((row) => `${row.key.split('/')[1]}/${row.key.split('/')[2]}`).sort()
    expect(stored).toEqual(pinnedKinds)
  }, 240_000)

  it('diagram-meta HEALS a repo whose load found the document unavailable before the fork', async () => {
    const target = await copyDiagram(9)
    // A repo over a storage that does not fork: its find of the lazy id ends
    // unavailable, and the query is cached so.
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
    try {
      await expect(repo.find<Json>(target.url as AutomergeUrl).then((handle) => handle.whenReady())).rejects.toBeDefined()
      expect(repo.synchronizer.docSynchronizers[target.documentId as never]?.query.peek()?.state).toBe('unavailable')
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, target.url)).toBe(true)
      const handle = await repo.find<Json>(target.url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe(target.name)
      // Materialized already: no fork now, and a READY query is left alone.
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, target.url)).toBe(false)
      expect(repo.synchronizer.docSynchronizers[target.documentId as never]?.query.peek()?.state).toBe('ready')
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 120_000)

  it('a source delete IN FLIGHT across the PUBLICATION leaves no orphan kept chunk (the release waits on the pinned rows)', async () => {
    const requested = await requestVersionCopy(database.pool, {
      landscapeId: LANDSCAPE, sourceVersionId: source.versionId, label: 'Copy in flight', mode: 'version',
    })
    const pending = { landscapeId: LANDSCAPE, versionId: requested!.versionId }
    // A MUTABLE (non-diagram) document's pinned chunk: the publication
    // releases its pin.
    const { rows } = await database.pool.query<{ key: string }>(
      `SELECT pin.key FROM read_model_version_copy_pins pin
         JOIN read_model_version_copy_documents document
           ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
          AND document.source_document_id = pin.source_document_id
        WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND document.kind <> 'diagram'
          AND EXISTS (SELECT 1 FROM automerge_storage stored WHERE stored.key = pin.key)
        ORDER BY pin.key LIMIT 1`, [pending.landscapeId, pending.versionId])
    const victim = rows[0]!.key
    const orphans = async () => Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_chunks kept
        WHERE kept.landscape_id = $1 AND kept.version_id = $2
          AND NOT EXISTS (SELECT 1 FROM read_model_version_copy_pins pin
                           WHERE pin.landscape_id = kept.landscape_id AND pin.version_id = kept.version_id AND pin.key = kept.key)`,
      [pending.landscapeId, pending.versionId])).rows[0]?.n)
    const deleter = await database.pool.connect()
    let settled = false
    let published: Promise<string> | undefined
    try {
      await deleter.query('BEGIN')
      await deleter.query(`DELETE FROM automerge_storage WHERE key = $1`, [victim])
      published = runVersionCopy({ db: database.pool, storage: seedStorage, workspace: pending })
        .then((report) => report.outcome).finally(() => { settled = true })
      // Commit once the publication WAITS on the deleted row (or the run is
      // over: then it never waited — the defect).
      for (let wait = 0; wait < 600 && !settled; wait += 1) {
        const { rows: waiting } = await database.pool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR KEY SHARE OF stored%'`)
        if (Number(waiting[0]?.n) > 0) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      await deleter.query('COMMIT')
    } catch (error) {
      await deleter.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      deleter.release()
    }
    expect(await published).toBe('published')
    expect(await orphans(), 'a kept chunk no pin names any more').toBe(0)
  }, 240_000)

  for (const window of ['ledger', 'pins'] as const) {
    it(`the cold build's view reads a document forked DURING its read (before the ${window} read), never empty`, async () => {
      const target = await copyDiagram(window === 'ledger' ? 6 : 7)
      let forked = false
      // A fork committing right before the view's ${window} query.
      const marker = window === 'ledger' ? 'FROM read_model_version_copy_documents' : 'FROM read_model_version_copy_pins pin'
      const racing: Queryable = {
        query: async (text, params) => {
          if (!forked && text.includes(marker)) {
            forked = true
            expect(await forkLazyCopyDocument(database.pool, target.documentId)).toBe('forked')
          }
          return database.pool.query(text, params) as never
        },
      }
      const view = versionCopyAwareStorage(racing, new PostgresStorageAdapter({ db: database.pool }))
      const chunks = await view.loadRange([target.documentId])
      expect(forked).toBe(true)
      expect(chunks.length, 'the view answered its empty read').toBeGreaterThan(0)
    }, 120_000)
  }

  it('a DEADLOCK with a source delete in non-key order is retried: the fork reads the kept bytes, nothing orphaned', async () => {
    const target = await secondCopyDiagram(2)
    const pins = await pinsOf(target.documentId)
    const stored = (await database.pool.query<{ key: string }>(
      `SELECT key FROM automerge_storage WHERE key = ANY($1::text[]) ORDER BY key`, [pins])).rows.map((row) => row.key)
    expect(stored.length, 'a deadlock needs two pinned rows').toBeGreaterThan(1)
    // WHICH SIDE POSTGRES ABORTS: each
    // waiting backend runs the deadlock detector ONCE, `deadlock_timeout`
    // after it starts waiting, and the one that finds the cycle aborts itself.
    // The fork waits first; with the default 1 s, a deleter slow to close the
    // cycle under load (more than 1 s after the fork began waiting) let the
    // fork's only check find nothing, and the DELETER became the victim
    // (2 of 4 full CI runs on 2026-12-14). So the fork's sessions check late
    // (5 s, long after the cycle closes) and the deleter's later still (30 s):
    // the fork always finds the cycle first, and its retry is what is tested.
    // `deadlock_timeout` is superuser-only: the CI role (POSTGRES_USER) is one;
    // anywhere it is not, the SET throws and the test fails loudly.
    const forkPool = guardIdleClientErrors(new pg.Pool({
      connectionString: CONNECTION, max: 4,
      options: `-c search_path=${database.schema} -c deadlock_timeout=5000`,
    }), 'versionCopyReaders:fork')
    const forkStorage = new PostgresStorageAdapter({
      ...syncServerStorageAdapterOptions({
        writeDb: forkPool, ownership: undefined, fencedTransactionIdleTimeoutMs: 1_000, trackStaticReadModel: true,
      }),
      db: forkPool,
    })
    const deleter = await database.pool.connect()
    let deleterError: unknown = null
    let loading: Promise<unknown[]> | undefined
    try {
      await deleter.query('BEGIN')
      await deleter.query(`SET LOCAL deadlock_timeout = '30s'`)
      expect((await forkPool.query<{ deadlock_timeout: string }>('SHOW deadlock_timeout')).rows[0]?.deadlock_timeout,
        'control: the fork\'s sessions check late').toBe('5s')
      // HIGH key first (compaction deletes in its array's order) …
      await deleter.query(`DELETE FROM automerge_storage WHERE key = $1`, [stored[stored.length - 1]])
      loading = forkStorage.loadRange([target.documentId, 'snapshot'])
      // … the fork holds the LOW key and waits on the high one …
      expect(await lockWaiterSeen('FOR KEY SHARE OF stored'), 'the fork never waited').toBe(true)
      // … and the low key's delete closes the cycle.
      await deleter.query(`DELETE FROM automerge_storage WHERE key = $1`, [stored[0]])
      await deleter.query('COMMIT')
    } catch (error) {
      deleterError = error
      await deleter.query('ROLLBACK').catch(() => undefined)
    } finally {
      deleter.release()
    }
    let loaded: unknown[]
    try {
      expect(deleterError, 'Postgres aborted the DELETER, not the fork: no deadlock retry exercised').toBeNull()
      loaded = await loading!
    } finally {
      await loading?.catch(() => undefined)
      await forkPool.end().catch(() => undefined)
    }
    expect(loaded.length, 'the fork lost the deadlock and was not retried').toBeGreaterThan(0)
    expect(await stateOf(target.documentId)).toBe('materialized')
    // (The FIRST copy pins some of the same source chunks and keeps them —
    // legitimately: its DiagramDoc is still lazy. Only this copy's count.)
    expect(Number((await database.pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM read_model_version_copy_chunks WHERE version_id = $1 AND key = ANY($2::text[])`,
      [target.second.versionId, pins])).rows[0]?.n)).toBe(0)
    expect(await nameIn(liveStorage(), target.url)).toBe('SOURCE EDITED AFTER THE COPY')
  }, 240_000)

  it('diagram-meta HEALS a repo whose query is unavailable even when ANOTHER reader forked the document', async () => {
    const target = await copyDiagram(0)
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: database.pool }), network: [], saveDebounceRate: 0 })
    try {
      await expect(repo.find<Json>(target.url as AutomergeUrl).then((handle) => handle.whenReady())).rejects.toBeDefined()
      expect(repo.synchronizer.docSynchronizers[target.documentId as never]?.query.peek()?.state).toBe('unavailable')
      // Another reader (another cell, a sync load) forks it first.
      expect(await forkLazyCopyDocument(database.pool, target.documentId)).toBe('forked')
      // No fork now — but the stuck query is evicted all the same.
      expect(await ensureVersionCopyDiagram(repo, database.pool, copy, target.url)).toBe(false)
      const handle = await repo.find<Json>(target.url as AutomergeUrl)
      await handle.whenReady()
      expect(handle.doc()!.name).toBe(target.name)
    } finally {
      await repo.shutdown().catch(() => undefined)
    }
  }, 120_000)

  it('the fork goes through the adapter\'s BOUNDED write path: a transient borrow failure is retried, not answered empty', async () => {
    const target = await copyDiagram(9)
    let connects = 0
    const flaky = new Proxy(database.pool, {
      get(pool, property, receiver) {
        if (property === 'connect') {
          return (...args: unknown[]) => {
            connects += 1
            if (connects === 1) return Promise.reject(Object.assign(new Error('connect ECONNREFUSED (injected)'), { code: 'ECONNREFUSED' }))
            return (pool.connect as (...a: unknown[]) => unknown).apply(pool, args)
          }
        }
        return Reflect.get(pool, property, receiver)
      },
    }) as pg.Pool
    const adapter = new PostgresStorageAdapter({
      ...syncServerStorageAdapterOptions({
        writeDb: flaky, ownership: undefined, fencedTransactionIdleTimeoutMs: 1_000, trackStaticReadModel: true,
      }),
      db: database.pool,
    })
    const chunks = await adapter.loadRange([target.documentId])
    expect(connects, 'the write pool was not the fork\'s').toBe(2)
    expect(chunks.length, 'a transient borrow failure answered the load empty').toBeGreaterThan(0)
    expect(await stateOf(target.documentId)).toBe('materialized')
  }, 120_000)
})
