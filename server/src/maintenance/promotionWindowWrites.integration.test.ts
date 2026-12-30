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
 * a classic tab keeps writing in the base documents while a promotion
 * waits for the baseline fence. Those writes are acknowledged: the rows served
 * after the promotion must hold them (`readModel/staticBaselineRows.ts`).
 * Skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { generateAutomergeUrl, Repo } from '@automerge/automerge-repo'

import { createEmptyRoot } from '../automergeServer.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { appendMetaUrl } from '../modelMetaUrls.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { digestOfIds } from '../readModel/contentDigest.js'
import { withReadModelProjectionTransaction } from '../readModel/projectionTransaction.js'
import { upsertConnections, upsertObjects } from '../readModel/projector.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { repairRowsFromStaticBaseline } from '../readModel/staticBaselineRows.js'
import { registerStaticReadModelDocuments } from '../readModel/staticWorkspace.js'
import type { ConnectionInput, ObjectInput } from '../readModel/types.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { addWhatIsStored, promoteSummaryWorkspace, repairSummaryFlag } from './promoteSummaryWorkspace.js'

const CONNECTION = process.env.TEST_DATABASE_URL

type Objects = { objects: Record<string, ObjectInput> }
type Connections = { connections: Record<string, ConnectionInput> }
type Meta = { deletedObjectIds?: string[]; deletedDiagramIds?: string[]; editsObjectShardUrl?: string }
type Registry = { diagrams: Record<string, { id?: string; name?: string; docUrl: string }> }

const object = (id: string, name: string): ObjectInput => ({ id, type: 'system', name }) as ObjectInput
const connection = (id: string, label: string): ConnectionInput => ({ id, fromId: 'kept', toId: 'renamed', label }) as ConnectionInput

describe.skipIf(!CONNECTION)('what a classic tab writes while the promotion waits for the fence', () => {
  let database: IsolatedSchemaDb
  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'promotionWindow:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'promotion_window')
    await ensureReadModelSchema(database.pool)
    await database.pool.query('CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq')
    for (const ddl of [
      `versions (landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
         kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active', base_manifest JSONB, PRIMARY KEY (landscape_id, id))`,
      `automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`,
      `automerge_document_workspace (document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
         registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      `workspace_claim_coverage (landscape_id TEXT NOT NULL, version_id TEXT NOT NULL, covered BOOLEAN NOT NULL,
         protocol INTEGER NOT NULL, invalidations BIGINT NOT NULL DEFAULT 0, covered_at TIMESTAMPTZ,
         invalidated_at TIMESTAMPTZ, invalidated_reason TEXT, PRIMARY KEY (landscape_id, version_id))`,
    ]) await database.pool.query(`CREATE TABLE IF NOT EXISTS ${ddl}`)
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  /** A classic workspace: six base objects, three base connections, and an
   * overlay head that holds `edited`. */
  async function provision(landscapeId: string, tracked = true) {
    const { pool } = database
    const key = { landscapeId, versionId: 'V' }
    const where = [key.landscapeId, key.versionId]
    const storage = new PostgresStorageAdapter({ db: pool, trackStaticReadModel: tracked })
    const base = ['kept', 'renamed', 'deleted', 'edited', 'edited-gone', 'tombstoned'].map((id) => object(id, id))
    const links = ['c-kept', 'c-relabelled', 'c-deleted'].map((id) => connection(id, id))
    const overlay = [object('edited', 'edited in the overlay'), object('edited-gone', 'also in the overlay')]
    const writer = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const created = await createEmptyRoot(
        writer, openBootstrapScope(key, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })
      const root = (await findReadyDocument<{ modelMetaUrl?: string; shardUrls?: string[] }>(writer, created.rootUrl)).doc()!
      const meta = await findReadyDocument<Record<string, unknown>>(writer, root.modelMetaUrl!)
      const objects = writer.create<Objects>({ objects: Object.fromEntries(base.map((value) => [value.id, value])) })
      const connections = writer.create<Connections>({ connections: Object.fromEntries(links.map((value) => [value.id, value])) })
      const headUrl = (meta.doc() as Meta).editsObjectShardUrl!
      const head = await findReadyDocument<Objects>(writer, headUrl)
      head.change((doc) => { for (const value of overlay) doc.objects[value.id] = value })
      meta.change((doc) => {
        appendMetaUrl(doc, 'objectShardUrls', objects.url)
        appendMetaUrl(doc, 'connectionShardUrls', connections.url)
      })
      await writer.flush()
      await pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [...where, created.rootUrl])
      await pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) SELECT id, $1, $2 FROM unnest($3::text[]) id`,
        [...where, [...created.documentIds, objects.documentId, connections.documentId]])
      const registry = (await findReadyDocument<{ diagrams: Record<string, { docUrl: string }> }>(writer, root.shardUrls![0]!)).doc()!
      const [diagramId, diagram] = Object.entries(registry.diagrams)[0]!
      await pool.query('INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
        [...where, diagramId, JSON.stringify({ id: diagramId, docUrl: diagram.docUrl })])
      const served = [...base.filter(({ id }) => !id.startsWith('edited')), ...overlay]
      await upsertObjects(pool, key, null, served)
      await upsertConnections(pool, key, null, links)
      await coverWorkspace(pool, key, '0')
      await pool.query(
        `INSERT INTO read_model_projection_state (landscape_id, version_id, observed_generation, projected_generation,
           projector_attached, projector_instance_id, last_projected_at, last_projection_kind, content_digest)
         VALUES ($1, $2, 1, 1, true, 'qa', now(), 'cold_build', $3::jsonb)
         ON CONFLICT (landscape_id, version_id) DO UPDATE SET observed_generation = 1, projected_generation = 1,
           projector_attached = true, projector_instance_id = 'qa', last_projected_at = now(),
           last_projection_kind = 'cold_build', content_digest = EXCLUDED.content_digest`,
        [...where, JSON.stringify({
          object: { ...digestOfIds(served.map(({ id }) => id)), g: 1 }, connection: { ...digestOfIds(links.map(({ id }) => id)), g: 1 },
          group: { ...digestOfIds([]), g: 1 }, diagram: { ...digestOfIds([diagramId]), g: 1 },
        })])
      return { key, where, storage, diagramId, rootUrl: created.rootUrl, registryUrl: root.shardUrls![0]!, objectsUrl: objects.url, connectionsUrl: connections.url, headUrl, metaUrl: root.modelMetaUrl! }
    } finally {
      await writer.shutdown()
    }
  }
  type Bench = Awaited<ReturnType<typeof provision>>

  async function promote(bench: Bench, during: (repo: Repo) => Promise<void>, atEachWait?: (repo: Repo) => Promise<void>, saveDebounceRate = 0) {
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate })
    let now = 1_700_000_000_000
    try {
      const report = await promoteSummaryWorkspace({
        db: database.pool, repo, storage: bench.storage, workspace: bench.key, apply: true, residency: null, connectedPeers: () => 0,
        expectedProjectorInstanceId: 'qa', clock: () => now, sleep: async (ms) => { now += ms; await atEachWait?.(repo) },
        hooks: { onStep: async (step) => { if (step === 'static-committed') await during(repo) } },
      })
      expect(report.blockers).toEqual([])
      expect(report.applied!.baselineSeed).toMatchObject({ outcome: 'seeded' })
      return report.applied!
    } finally {
      await repo.shutdown()
    }
  }

  const served = async (bench: Bench) => {
    const read = async (table: string, field: string) => Object.fromEntries((await database.pool.query<{ id: string; value: string }>(
      `SELECT id, data->>'${field}' AS value FROM ${table} WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`, bench.where,
    )).rows.map((row) => [row.id, row.value]))
    return { objects: await read('ro_objects', 'name'), connections: await read('ro_connections', 'label') }
  }
  const events = async (bench: Bench) => (await database.pool.query<{ change_kind: string; payload: unknown }>(
    `SELECT change_kind, payload FROM read_model_change_events WHERE landscape_id = $1 AND version_id = $2 ORDER BY generation`, bench.where,
  )).rows

  const before = {
    objects: {
      kept: 'kept', renamed: 'renamed', deleted: 'deleted', tombstoned: 'tombstoned',
      edited: 'edited in the overlay', 'edited-gone': 'also in the overlay',
    },
    connections: { 'c-kept': 'c-kept', 'c-relabelled': 'c-relabelled', 'c-deleted': 'c-deleted' },
  }

  it('is in the rows once promoted: names, deletions and creations; the overlay keeps its own', async () => {
    const bench = await provision('window')
    const applied = await promote(bench, async (repo) => {
      const objects = await findReadyDocument<Objects>(repo, bench.objectsUrl)
      objects.change((doc) => {
        doc.objects.renamed!.name = 'Renamed'
        delete doc.objects.deleted
        doc.objects.created = object('created', 'Created')
        // Both are served from the overlay: the base says nothing of them.
        doc.objects.edited!.name = 'lost to the overlay'
        delete doc.objects['edited-gone']
      })
      const connections = await findReadyDocument<Connections>(repo, bench.connectionsUrl)
      connections.change((doc) => {
        doc.connections['c-relabelled']!.label = 'Relabelled'
        delete doc.connections['c-deleted']
      })
    })
    expect(await served(bench)).toEqual({
      objects: {
        kept: 'kept', renamed: 'Renamed', created: 'Created', tombstoned: 'tombstoned',
        edited: 'edited in the overlay', 'edited-gone': 'also in the overlay',
      },
      connections: { 'c-kept': 'c-kept', 'c-relabelled': 'Relabelled' },
    })
    expect(applied.baselineRows).toMatchObject({
      outcome: 'repaired', objects: { written: 2, removed: 1 }, connections: { written: 1, removed: 1 },
    })
    expect(await events(bench)).toEqual([{ change_kind: 'reset', payload: { scope: 'all' } }])
    const { rows } = await database.pool.query<{ observed: string; projected: string; object: { g: number }; connection: { g: number } }>(
      `SELECT observed_generation::text AS observed, projected_generation::text AS projected,
              content_digest->'object' AS object, content_digest->'connection' AS connection
         FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`, bench.where)
    expect(rows[0]!.projected).toBe(rows[0]!.observed)
    const g = Number(rows[0]!.projected)
    expect(rows[0]!.object).toEqual({ ...digestOfIds(['kept', 'renamed', 'created', 'tombstoned', 'edited', 'edited-gone']), g })
    expect(rows[0]!.connection).toEqual({ ...digestOfIds(['c-kept', 'c-relabelled']), g })
  }, 60_000)

  it('writes no row and no event when nothing was written meanwhile', async () => {
    const bench = await provision('quiet')
    const applied = await promote(bench, async () => undefined)
    expect(applied.baselineRows).toMatchObject({ outcome: 'unchanged' })
    expect(await served(bench)).toEqual(before)
    expect(await events(bench)).toEqual([])
  }, 60_000)

  it('does not bring back a row that ModelMeta names deleted', async () => {
    const bench = await provision('tombstone')
    const applied = await promote(bench, async (repo) => {
      const meta = await findReadyDocument<Meta>(repo, bench.metaUrl)
      meta.change((doc) => { doc.deletedObjectIds = ['tombstoned'] })
      await database.pool.query(
        `DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'tombstoned'`, bench.where)
    })
    expect(applied.baselineRows).toMatchObject({ outcome: 'unchanged' })
    expect((await served(bench)).objects).not.toHaveProperty('tombstoned')
  }, 60_000)

  it('starts again when ModelMeta names a deletion between the read and the write', async () => {
    const bench = await provision('moved')
    await promote(bench, async () => undefined)
    await database.pool.query(
      `DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY('{kept,tombstoned}')`, bench.where)
    let reads = 0
    const result = await repairRowsFromStaticBaseline({
      db: database.pool, storage: bench.storage, workspace: bench.key,
      onPhase: async () => {
        reads += 1
        if (reads > 1) return
        const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
        try {
          const meta = await findReadyDocument<Meta>(repo, bench.metaUrl)
          meta.change((doc) => { doc.deletedObjectIds = ['tombstoned'] })
          await repo.flush()
        } finally {
          await repo.shutdown()
        }
      },
    })
    expect(reads).toBe(2)
    expect(result).toMatchObject({ outcome: 'repaired', objects: { written: 1, removed: 0 } })
    const { objects } = await served(bench)
    expect(objects).toHaveProperty('kept')
    expect(objects).not.toHaveProperty('tombstoned')
  }, 60_000)

  it('a snapshot recorded before this promotion hides nothing; one recorded since does', async () => {
    const recorded = async (bench: Bench, name: string) => {
      await database.pool.query(
        `INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url, is_current,
           last_projected_revision, last_projected_snapshot)
         VALUES ($1, $2, 'object', $3, $4, true, 1, $5::jsonb)
         ON CONFLICT (landscape_id, version_id, collection, document_id)
           DO UPDATE SET last_projected_revision = 2, last_projected_snapshot = EXCLUDED.last_projected_snapshot`,
        [...bench.where, bench.headUrl.slice('automerge:'.length), bench.headUrl, JSON.stringify({ renamed: object('renamed', name) })])
    }
    const rename = (bench: Bench) => async (repo: Repo) => {
      const objects = await findReadyDocument<Objects>(repo, bench.objectsUrl)
      objects.change((doc) => { doc.objects.renamed!.name = 'Renamed' })
    }
    const old = await provision('old-snapshot')
    await recorded(old, 'from an earlier promotion')
    await promote(old, async (repo) => {
      await rename(old)(repo)
      // What a ModelMeta pass does to every listed segment.
      await database.pool.query(
        `UPDATE read_model_overlay_segments SET is_current = is_current WHERE landscape_id = $1 AND version_id = $2`, old.where)
    })
    expect((await served(old)).objects.renamed).toBe('Renamed')

    // Interrupted during the wait: the repair knows the versions at the mark.
    const cut = await provision('cut-snapshot')
    await recorded(cut, 'from an earlier promotion')
    await expect(promote(cut, async (repo) => {
      await rename(cut)(repo)
      await repo.flush()
      throw new Error('crash')
    })).rejects.toThrow('crash')
    expect((await served(cut)).objects.renamed, 'void-run guard').toBe('renamed')
    const repo = new Repo({ storage: cut.storage, network: [], saveDebounceRate: 0 })
    try {
      const report = await repairSummaryFlag({ db: database.pool, repo, workspace: cut.key, apply: true, sleep: async () => undefined })
      expect(report.blockers).toEqual([])
      expect(report.settled?.baselineRows).toMatchObject({ outcome: 'repaired', left: 0 })
    } finally {
      await repo.shutdown()
    }
    expect((await served(cut)).objects.renamed).toBe('Renamed')

    const fresh = await provision('fresh-snapshot')
    await promote(fresh, async (repo) => {
      await rename(fresh)(repo)
      await recorded(fresh, 'projected since')
    })
    expect((await served(fresh)).objects.renamed).toBe('renamed')

    // The operator's door says what it left.
    const again = await repairRowsFromStaticBaseline({ db: database.pool, storage: fresh.storage, workspace: fresh.key })
    expect(again).toMatchObject({ outcome: 'unchanged', left: 1 })
  }, 90_000)

  /** What a classic tab does to the diagrams: one more, and the first one gone. */
  const editDiagrams = (bench: Bench) => async (repo: Repo) => {
    const doc = repo.create({ name: 'New', objectIds: [] })
    const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
    registry.change((shard) => {
      shard.diagrams['d-new'] = { id: 'd-new', name: 'New', docUrl: doc.url }
      delete shard.diagrams[bench.diagramId]
    })
    return doc.url
  }
  const durable = async (bench: Bench, writeHeadUrl: string) => {
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const head = (await findReadyDocument<Registry>(repo, writeHeadUrl)).doc()!
      const meta = (await findReadyDocument<Meta>(repo, bench.metaUrl)).doc()!
      const root = (await findReadyDocument<{ registrySummaryOnly?: boolean; diagramCount?: number }>(repo, bench.rootUrl)).doc()!
      return structuredClone({
        head: Object.fromEntries(Object.entries(head.diagrams).map(([id, { docUrl }]) => [id, docUrl])),
        deleted: [...meta.deletedDiagramIds ?? []], summary: root.registrySummaryOnly, count: root.diagramCount,
      })
    } finally {
      await repo.shutdown()
    }
  }

  it.each([['the sync server', true], ['an operator script', false]] as const)('a diagram created goes in the write head, one deleted in the tombstones (%s)', async (_door, tracked) => {
    const bench = await provision(`diagrams-${tracked}`, tracked)
    let docUrl = ''
    const applied = await promote(bench, async (repo) => { docUrl = await editDiagrams(bench)(repo) })
    expect(applied.baselineDiagrams).toEqual({ outcome: 'settled', reason: null, created: 1, deleted: 1, total: 1 })
    expect(await durable(bench, applied.writeHeadUrl)).toEqual({ head: { 'd-new': docUrl }, deleted: [bench.diagramId], summary: true, count: 1 })
    // Owed to the static plane: its registry pass writes the row and lists the document.
    const { rows } = await database.pool.query<{ kind: string }>(
      `SELECT document.kind FROM read_model_static_document_queue queue JOIN read_model_static_documents document
         USING (landscape_id, version_id, document_id)
        WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > 0 ORDER BY 1`, bench.where)
    expect(rows.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['model-meta', 'registry-shard']))
    // Listed before the head names it: a document no list names is not served.
    const listed = await database.pool.query<{ kind: string }>(
      'SELECT kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
      [...bench.where, docUrl.slice('automerge:'.length)])
    expect(listed.rows).toEqual([{ kind: 'diagram' }])
  }, 60_000)

  it('does not flip the root when a registry cannot be read, and the repair finishes', async () => {
    const bench = await provision('unreadable-registry')
    const lost = generateAutomergeUrl().slice('automerge:'.length)
    await expect(promote(bench, async (repo) => {
      await editDiagrams(bench)(repo)
      await database.pool.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry')`,
        [...bench.where, lost])
    })).rejects.toThrow('run repair-summary-flag')
    await database.pool.query('DELETE FROM read_model_static_documents WHERE document_id = $1', [lost])
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const root = await findReadyDocument<{ registrySummaryOnly?: boolean }>(repo, bench.rootUrl)
      expect(root.doc()!.registrySummaryOnly ?? false).toBe(false)
      const report = await repairSummaryFlag({ db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined })
      expect(report.blockers).toEqual([])
      expect(report.settled?.baselineDiagrams).toMatchObject({ outcome: 'settled', created: 1, deleted: 1 })
    } finally {
      await repo.shutdown()
    }
  }, 90_000)

  it('interrupted between the diagrams and the flip, the repair counts what is there', async () => {
    const bench = await provision('cut-before-flip')
    const lost = generateAutomergeUrl().slice('automerge:'.length)
    // Stopped by a registry it cannot read: nothing moved, the root not flipped.
    await expect(promote(bench, async (repo) => {
      const doc = repo.create({ name: 'New', objectIds: [] })
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { shard.diagrams['d-new'] = { id: 'd-new', name: 'New', docUrl: doc.url } })
      await database.pool.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry')`,
        [...bench.where, lost])
    })).rejects.toThrow('run repair-summary-flag')
    await database.pool.query('DELETE FROM read_model_static_documents WHERE document_id = $1', [lost])
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    const repair = (onStep?: (step: string) => Promise<void>) => repairSummaryFlag({
      db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined,
      hooks: onStep ? { onStep } as never : undefined })
    try {
      await expect(repair(async (step) => {
        if (step !== 'root-flipped') return
        // As if the process had died just before the flip was stored.
        const root = await findReadyDocument<{ registrySummaryOnly?: boolean; diagramCount?: number }>(repo, bench.rootUrl)
        root.change((doc) => { doc.registrySummaryOnly = false; doc.diagramCount = 1 })
        throw new Error('crash')
      })).rejects.toThrow('crash')
      const report = await repair()
      expect(report.blockers).toEqual([])
      expect(report.settled?.baselineDiagrams).toMatchObject({ created: 0, deleted: 0, total: 2 })
      expect(await durable(bench, report.applied!.writeHeadUrl)).toMatchObject({ summary: true, count: 2, deleted: [] })
    } finally {
      await repo.shutdown()
    }
  }, 90_000)

  it('a registry made meanwhile counts, a diagram deleted since does not, and one id can be an object and a connection', async () => {
    const bench = await provision('mixed')
    const applied = await promote(bench, async (repo) => {
      const doc = repo.create({ name: 'Shard', objectIds: [] })
      const shard = repo.create<Registry>({ diagrams: { 'd-shard': { id: 'd-shard', docUrl: doc.url } } })
      const root = await findReadyDocument<{ shardUrls: string[] }>(repo, bench.rootUrl)
      root.change((value) => { value.shardUrls.push(shard.url) })
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((value) => { value.diagrams['d-dead'] = { id: 'd-dead', docUrl: doc.url } })
      const meta = await findReadyDocument<Meta>(repo, bench.metaUrl)
      meta.change((value) => { value.deletedDiagramIds = ['d-dead'] })
      const objects = await findReadyDocument<Objects>(repo, bench.objectsUrl)
      objects.change((value) => { delete value.objects.renamed; value.objects['c-deleted'] = object('c-deleted', 'an object') })
      const connections = await findReadyDocument<Connections>(repo, bench.connectionsUrl)
      connections.change((value) => { delete value.connections['c-deleted']; value.connections.renamed = connection('renamed', 'a connection') })
    })
    expect(applied.baselineDiagrams).toMatchObject({ outcome: 'settled', created: 1, deleted: 0, total: 2 })
    const now = await served(bench)
    expect(now.objects).toHaveProperty('c-deleted')
    expect(now.objects).not.toHaveProperty('renamed')
    expect(now.connections).toHaveProperty('renamed')
    expect(now.connections).not.toHaveProperty('c-deleted')
  }, 60_000)

  /** A full shard: the classic tab opens another one, and names it in ModelMeta. */
  const openShard = (bench: Bench) => async (repo: Repo) => {
    const shard = repo.create<Objects>({ objects: { 'in-new-shard': object('in-new-shard', 'In a new shard') } })
    // The server claims what a classic tab creates.
    await database.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
      [shard.documentId, ...bench.where])
    const meta = await findReadyDocument<Record<string, unknown>>(repo, bench.metaUrl)
    meta.change((doc) => { appendMetaUrl(doc, 'objectShardUrls', shard.url) })
    return shard.documentId
  }
  const kindOf = async (bench: Bench, documentId: string) => (await database.pool.query<{ kind: string }>(
    'SELECT kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
    [...bench.where, documentId])).rows[0]?.kind

  it('an object in a shard opened meanwhile is in the rows, and its shard is frozen like the others', async () => {
    const bench = await provision('new-shard')
    let shard = ''
    const applied = await promote(bench, async (repo) => { shard = await openShard(bench)(repo) })
    expect((await served(bench)).objects['in-new-shard']).toBe('In a new shard')
    expect(await kindOf(bench, shard)).toBe('object-base')
    expect(applied).toMatchObject({ baselineRows: { outcome: 'repaired', objects: { written: 1, removed: 0 } }, diagramCount: 1 })
  }, 60_000)

  it('a tab that opens a shard at every wait stops the flip; the repair finishes', async () => {
    const bench = await provision('new-shard-each')
    const shards: string[] = []
    await expect(promote(bench, async () => undefined, async (repo) => { shards.push(await openShard(bench)(repo)) }))
      .rejects.toThrow('1 baseline document(s) opened since the last wait')
    expect(shards).toHaveLength(3)
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const report = await repairSummaryFlag({ db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined })
      expect(report.blockers).toEqual([])
      expect(report.applied).not.toBeNull()
    } finally {
      await repo.shutdown()
    }
    for (const shard of shards) expect(await kindOf(bench, shard)).toBe('object-base')
    expect((await served(bench)).objects['in-new-shard']).toBe('In a new shard')
  }, 90_000)

  const claim = async (bench: Bench, ...ids: string[]) => {
    await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) SELECT id, $1, $2 FROM unnest($3::text[]) id`,
      [...bench.where, ids])
  }
  const repairOnce = async (bench: Bench, onStep?: (step: string) => Promise<void> | void) => {
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      return await repairSummaryFlag({
        db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined, ...(onStep ? { hooks: { onStep } } : {}) })
    } finally {
      await repo.shutdown()
    }
  }

  it('a diagram deleted then put back meanwhile opens the document it has now', async () => {
    const bench = await provision('put-back')
    let docUrl = ''
    const applied = await promote(bench, async (repo) => {
      // The bridge forgets the document of a diagram it deletes: an undo makes another.
      const doc = repo.create({ name: 'Put back', objectIds: [] })
      docUrl = doc.url
      await claim(bench, doc.documentId)
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { delete shard.diagrams[bench.diagramId] })
      registry.change((shard) => { shard.diagrams[bench.diagramId] = { id: bench.diagramId, name: 'Put back', docUrl } })
    })
    expect(applied.baselineDiagrams).toMatchObject({ outcome: 'settled', created: 1, deleted: 0, total: 1 })
    expect(await durable(bench, applied.writeHeadUrl)).toEqual({ head: { [bench.diagramId]: docUrl }, deleted: [], summary: true, count: 1 })
    expect(await kindOf(bench, docUrl.slice('automerge:'.length)), 'a document no list names is not served').toBe('diagram')
  }, 60_000)

  it.each(['created', 'deleted', 'put back'])('the passes owed to a diagram %s are owed again when queueing them failed', async (change) => {
    const bench = await provision(`queue-refused-${change.replace(' ', '-')}`, false)
    await database.pool.query('ALTER TABLE read_model_static_document_queue ADD CONSTRAINT refuse_queue CHECK (false) NOT VALID')
    try {
      await expect(promote(bench, async (repo) => {
        const doc = repo.create({ name: 'New', objectIds: [] })
        await claim(bench, doc.documentId)
        const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
        const id = change === 'created' ? 'd-new' : bench.diagramId
        if (change !== 'created') registry.change((shard) => { delete shard.diagrams[id] })
        if (change !== 'deleted') registry.change((shard) => { shard.diagrams[id] = { id, name: 'New', docUrl: doc.url } })
      })).rejects.toThrow('refuse_queue')
    } finally {
      await database.pool.query('ALTER TABLE read_model_static_document_queue DROP CONSTRAINT refuse_queue')
    }
    const report = await repairOnce(bench)
    expect(report.blockers).toEqual([])
    expect(report.settled?.baselineDiagrams, 'void-run guard: moved by the first run').toMatchObject({ created: 0, deleted: 0 })
    const { rows } = await database.pool.query<{ kind: string }>(
      `SELECT d.kind FROM read_model_static_document_queue q JOIN read_model_static_documents d USING (landscape_id, version_id, document_id)
        WHERE q.landscape_id = $1 AND q.version_id = $2 AND q.revision > q.projected_revision ORDER BY d.kind`, bench.where)
    expect(rows.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['model-meta', 'registry-shard']))
  }, 60_000)

  it('a diagram deleted, then put back once the promotion has stopped, is shown', async () => {
    const bench = await provision('put-back-after')
    let docUrl: string
    // It stops on a shard opened at every wait, with a deletion already read.
    await expect(promote(bench, async (repo) => {
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { delete shard.diagrams[bench.diagramId] })
    }, async (repo) => { await openShard(bench)(repo) })).rejects.toThrow('opened since the last wait')
    const tab = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const doc = tab.create({ name: 'Put back', objectIds: [] })
      docUrl = doc.url
      const shard = tab.create<Registry>({ diagrams: { [bench.diagramId]: { id: bench.diagramId, name: 'Put back', docUrl } } })
      await claim(bench, doc.documentId, shard.documentId)
      const root = await findReadyDocument<{ shardUrls: string[] }>(tab, bench.rootUrl)
      root.change((value) => { value.shardUrls.push(shard.url) })
      await tab.flush()
    } finally {
      await tab.shutdown()
    }
    const report = await repairOnce(bench)
    expect(report.blockers).toEqual([])
    expect(await durable(bench, report.applied!.writeHeadUrl)).toEqual({ head: { [bench.diagramId]: docUrl }, deleted: [], summary: true, count: 1 })
  }, 60_000)

  it.each(['promotion', 'repair'])('an operator script sees what a tab opens through the server meanwhile (%s)', async (door) => {
    const bench = await provision(`script-${door}`)
    const shards: string[] = []
    // The server's Repo: the script's own never hears of it.
    const throughTheServer = async () => {
      const server = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
      try {
        shards.push(await openShard(bench)(server))
        const registry = server.create<Registry>({ diagrams: {} })
        await claim(bench, registry.documentId)
        const root = await findReadyDocument<{ shardUrls: string[] }>(server, bench.rootUrl)
        root.change((value) => { value.shardUrls.push(registry.url) })
        await server.flush()
        shards.push(registry.documentId)
      } finally {
        await server.shutdown()
      }
    }
    if (door === 'promotion') {
      let waits = 0
      await promote(bench, async () => undefined, async () => { waits += 1; if (waits === 1) await throughTheServer() })
    } else {
      await expect(promote(bench, async () => { throw new Error('crash') })).rejects.toThrow('crash')
      const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
      let waits = 0
      try {
        const report = await repairSummaryFlag({ db: database.pool, repo, workspace: bench.key, apply: true,
          sleep: async () => { waits += 1; if (waits === 1) await throughTheServer() } })
        expect(report.blockers).toEqual([])
      } finally {
        await repo.shutdown()
      }
    }
    expect(await kindOf(bench, shards[0]!)).toBe('object-base')
    expect(await kindOf(bench, shards[1]!)).toBe('registry')
    expect((await served(bench)).objects['in-new-shard']).toBe('In a new shard')
    const after = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const root = (await findReadyDocument<{ shardUrls: string[] }>(after, bench.rootUrl)).doc()!
      expect(root.shardUrls, 'the flipped root still names it').toContain(`automerge:${shards[1]}`)
    } finally {
      await after.shutdown()
    }
  }, 60_000)

  it('nothing is copied from a registry that is not frozen yet: a diagram deleted there does not come back', async () => {
    const bench = await provision('late-registry')
    const shards: string[] = []
    await expect(promote(bench, async () => undefined, async (repo) => {
      const id = `d-late-${shards.length}`
      const doc = repo.create({ name: id, objectIds: [] })
      const shard = repo.create<Registry>({ diagrams: { [id]: { id, name: id, docUrl: doc.url } } })
      await claim(bench, doc.documentId, shard.documentId)
      const root = await findReadyDocument<{ shardUrls: string[] }>(repo, bench.rootUrl)
      root.change((value) => { value.shardUrls.push(shard.url) })
      await repo.flush()
      shards.push(shard.url)
    })).rejects.toThrow('1 baseline document(s) opened since the last wait')
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const last = await findReadyDocument<Registry>(repo, shards[2]!)
      last.change((doc) => { delete doc.diagrams['d-late-2'] })
      await repo.flush()
    } finally {
      await repo.shutdown()
    }
    const report = await repairOnce(bench)
    expect(report.blockers).toEqual([])
    expect(report.settled?.baselineDiagrams).toMatchObject({ outcome: 'settled', total: 3 })
    expect(Object.keys((await durable(bench, report.applied!.writeHeadUrl)).head).sort()).toEqual(['d-late-0', 'd-late-1'])
  }, 90_000)

  it.each(['meta-flagged', 'root-flipped'])('a repair that dies at %s leaves a flipped workspace or one it can finish', async (at) => {
    const bench = await provision(`repair-${at}`)
    await expect(promote(bench, async () => { throw new Error('crash') })).rejects.toThrow('crash')
    await expect(repairOnce(bench, (step) => { if (step === at) throw new Error('again') })).rejects.toThrow('again')
    if (at === 'meta-flagged') expect((await repairOnce(bench)).blockers).toEqual([])
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      expect((await findReadyDocument<{ registrySummaryOnly?: boolean }>(repo, bench.rootUrl)).doc()!.registrySummaryOnly).toBe(true)
      expect((await findReadyDocument<{ staticBaseline?: boolean }>(repo, bench.metaUrl)).doc()!.staticBaseline).toBe(true)
    } finally {
      await repo.shutdown()
    }
  }, 60_000)

  it('the repair finishes when a shard was opened, and a diagram created then deleted, before the interruption', async () => {
    const bench = await provision('new-shard-cut')
    let shard = ''
    await expect(promote(bench, async (repo) => {
      shard = await openShard(bench)(repo)
      const gone = repo.create({ name: 'Gone', objectIds: [] })
      await database.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
        [gone.documentId, ...bench.where])
      await repo.flush()
      throw new Error('crash')
    })).rejects.toThrow('crash')
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const waits: number[] = []
      const report = await repairSummaryFlag({ db: database.pool, repo, workspace: bench.key, apply: true, sleep: async (ms) => { waits.push(ms) } })
      expect(report.blockers).toEqual([])
      expect(waits, 'the fence, then the fence for the new shard').toHaveLength(2)
      expect(report.applied).toMatchObject({ diagramCount: 1 })
    } finally {
      await repo.shutdown()
    }
    expect((await served(bench)).objects['in-new-shard']).toBe('In a new shard')
    expect(await kindOf(bench, shard)).toBe('object-base')
  }, 90_000)

  it('a document admitted between the list and the mark stops the promotion before the mark', async () => {
    const bench = await provision('admitted-before-mark')
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const claimed = repo.create<Objects>({ objects: {} })
      let now = 1_700_000_000_000
      const run = (onStep: (step: string) => Promise<void>) => promoteSummaryWorkspace({
        db: database.pool, repo, storage: bench.storage, workspace: bench.key, apply: true, residency: null, connectedPeers: () => 0,
        expectedProjectorInstanceId: 'qa', clock: () => { now += 20_000; return now }, sleep: async () => undefined, hooks: { onStep },
      })
      // The ordinary compaction claims its new overlay head, then ModelMeta names it.
      const refused = await run(async (step) => { if (step === 'allow-list-built') await claim(bench, claimed.documentId) })
      expect(refused.blockers.map(({ code }) => code)).toEqual(['witness-moved'])
      expect(refused.applied).toBeNull()
      const { rowCount } = await database.pool.query(
        'SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', bench.where)
      expect(rowCount, 'nothing marked').toBe(0)
      await database.pool.query('DELETE FROM automerge_document_workspace WHERE document_id = $1', [claimed.documentId])
      expect((await run(async () => undefined)).blockers).toEqual([])
    } finally {
      await repo.shutdown()
    }
  }, 60_000)

  it('one admitted meanwhile, whose content is not stored yet, stops the repair until it is', async () => {
    const bench = await provision('on-its-way')
    let id = ''
    await expect(promote(bench, async (repo) => {
      const late = repo.create({ name: 'Late', objectIds: [] })
      id = late.documentId
      await database.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)', [id, ...bench.where])
      await repo.flush()
      throw new Error('crash')
    })).rejects.toThrow('crash')
    const content = await bench.storage.loadRange([id])
    expect(content.length, 'void-run guard').toBeGreaterThan(0)
    for (const { key } of content) await bench.storage.remove(key)
    await bench.storage.save([id, 'sync-state', 'a-tab'], new Uint8Array([1]))
    const refused = await repairOnce(bench)
    expect(refused.blockers.map(({ code }) => code)).toEqual(['allow-list-incomplete'])
    for (const { key, data } of content) await bench.storage.save(key, data!)
    expect((await repairOnce(bench)).blockers).toEqual([])
  }, 60_000)

  it('ModelMeta is owed a pass by an operator script that moved no diagram; the write head is not', async () => {
    const bench = await provision('meta-owed', false)
    await promote(bench, async () => undefined)
    const { rows } = await database.pool.query<{ kind: string }>(
      `SELECT d.kind FROM read_model_static_document_queue q JOIN read_model_static_documents d USING (landscape_id, version_id, document_id)
        WHERE q.landscape_id = $1 AND q.version_id = $2 AND q.revision > q.projected_revision AND d.kind IN ('model-meta', 'registry-shard')`, bench.where)
    expect(rows.map(({ kind }) => kind)).toEqual(['model-meta'])
  }, 60_000)

  it('a document admitted before the mark that no list names still stops the repair', async () => {
    const bench = await provision('stranded')
    await expect(promote(bench, async () => { throw new Error('crash') })).rejects.toThrow('crash')
    const stranded = generateAutomergeUrl().slice('automerge:'.length)
    await database.pool.query(
      `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id, registered_at) VALUES ($1, $2, $3, now() - interval '1 day')`,
      [stranded, ...bench.where])
    // Its content is stored: only its date stops the repair.
    await bench.storage.save([stranded, 'snapshot', 'one'], new Uint8Array([1]))
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const report = await repairSummaryFlag({ db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined })
      expect(report.blockers.map(({ code }) => code)).toEqual(['allow-list-incomplete'])
      expect(report.applied).toBeNull()
    } finally {
      await repo.shutdown()
    }
  }, 60_000)

  it('one admitted since, that ModelMeta names and nothing here would list, stops it too', async () => {
    const bench = await provision('named-since')
    await expect(promote(bench, async (repo) => {
      const inbox = repo.create<Registry>({ diagrams: {} })
      await claim(bench, inbox.documentId)
      const meta = await findReadyDocument<Record<string, unknown>>(repo, bench.metaUrl)
      meta.change((doc) => { appendMetaUrl(doc, 'registryInboxUrls', inbox.url) })
      await repo.flush()
      throw new Error('crash')
    })).rejects.toThrow('crash')
    expect((await repairOnce(bench)).blockers.map(({ code }) => code)).toEqual(['allow-list-incomplete'])
  }, 60_000)

  it('a shard opened while the registries are read stops the flip before anything is written', async () => {
    const bench = await provision('late-between')
    let armed = false; let opened = false
    const registryId = bench.registryUrl.slice('automerge:'.length)
    const real = bench.storage
    bench.storage = new Proxy(real, { get(target, name) {
      const value = Reflect.get(target, name) as unknown
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        if (armed && !opened && name === 'loadRange' && (args[0] as string[])[0] === registryId) {
          opened = true
          const tab = new Repo({ storage: real, network: [], saveDebounceRate: 0 })
          try { await openShard(bench)(tab); await tab.flush() } finally { await tab.shutdown() }
        }
        return (value as (...rest: unknown[]) => unknown).apply(target, args)
      }
    } })
    await expect(promote(bench, async (repo) => {
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { delete shard.diagrams[bench.diagramId] })
      await repo.flush()
    }, async () => { armed = true })).rejects.toThrow('opened since the last wait')
    expect(opened, 'void-run guard').toBe(true)
    bench.storage = real
    const repo = new Repo({ storage: real, network: [], saveDebounceRate: 0 })
    try {
      expect((await findReadyDocument<Meta>(repo, bench.metaUrl)).doc()!.deletedDiagramIds ?? []).toEqual([])
    } finally {
      await repo.shutdown()
    }
  }, 60_000)

  const setBase = async (bench: Bench, repo: Repo, id: string, name: string) => {
    const objects = await findReadyDocument<Objects>(repo, bench.objectsUrl)
    objects.change((doc) => { doc.objects[id]!.name = name })
  }
  const compare = (bench: Bench, onPhase?: () => Promise<void> | void) => repairRowsFromStaticBaseline({
    db: database.pool, storage: bench.storage, workspace: bench.key, onPhase })

  it('a stored read that ends past its bound is merged, and closing the Repo erases nothing', async () => {
    const bench = await provision('slow-read')
    let slow = false
    const storage = new Proxy(bench.storage, { get(target, name) {
      const value = Reflect.get(target, name) as unknown
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        if (slow && name === 'loadRange') await new Promise((resolve) => { setTimeout(resolve, 300) })
        return (value as (...rest: unknown[]) => unknown).apply(target, args)
      }
    } })
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const root = await findReadyDocument<Record<string, unknown>>(repo, bench.rootUrl)
    const tab = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      (await findReadyDocument<Record<string, unknown>>(tab, bench.rootUrl)).change((doc) => { doc.fromTheTab = 'there' })
      await tab.flush()
    } finally {
      await tab.shutdown()
    }
    slow = true
    await expect(addWhatIsStored(repo, [root], 50)).rejects.toThrow('not read within 50 ms')
    await expect.poll(() => root.doc().fromTheTab, { timeout: 10_000 }).toBe('there')
    root.change((doc) => { doc.fromTheScript = 'too' })
    await repo.shutdown()
    const cold = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      expect((await findReadyDocument<Record<string, unknown>>(cold, bench.rootUrl)).doc()).toMatchObject({ fromTheTab: 'there', fromTheScript: 'too' })
    } finally {
      await cold.shutdown()
    }
  }, 60_000)

  /** `size` more objects in the base, with rows of another name (or the same). */
  const addMany = async (bench: Bench, size: number, name: string) => {
    const value = (called: string) => `jsonb_build_object('id', 'many-' || n, 'type', 'system', 'name', '${called}')`
    await database.pool.query(
      `INSERT INTO ro_objects (landscape_id, version_id, id, data)
       SELECT $1, $2, 'many-' || n, ${value(name)} FROM generate_series(1, ${size}) n`, bench.where)
    await database.pool.query(
      `INSERT INTO read_model_static_baseline_entities
       SELECT (jsonb_populate_record(NULL::read_model_static_baseline_entities,
                 to_jsonb(baseline) || jsonb_build_object('entity_id', 'many-' || n, 'data', ${value('many')}))).*
         FROM generate_series(1, ${size}) n,
              (SELECT * FROM read_model_static_baseline_entities
                WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' LIMIT 1) baseline`, bench.where)
  }

  // Before the next one, whose 8,000 rows leave good statistics behind.
  it('compares the rows all the same when the statistics cannot be refreshed', async () => {
    const bench = await provision('no-statistics')
    await promote(bench, async () => undefined)
    await database.pool.query(
      `UPDATE ro_objects SET data = jsonb_set(data, '{name}', '"stale"') WHERE landscape_id = $1 AND version_id = $2 AND id = 'kept'`, bench.where)
    let cancelled = 0
    const db = new Proxy(database.pool, { get(target, name) {
      const value = Reflect.get(target, name) as unknown
      if (name !== 'connect') return typeof value === 'function' ? value.bind(target) : value
      return async () => {
        const client = await target.connect()
        if (cancelled) return client
        const query = client.query.bind(client) as (...args: unknown[]) => unknown
        client.query = ((...args: unknown[]) => {
          if (typeof args[0] !== 'string' || !args[0].startsWith('ANALYZE')) return query(...args)
          cancelled += 1
          return Promise.reject(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }))
        }) as typeof client.query
        return client
      }
    } })
    await addMany(bench, 8_000, 'many')
    // Looked at on release: the next BEGIN and COMMIT on the session would hide it.
    const givenBack: unknown[] = []
    const onRelease = (error: Error | undefined, client: pg.PoolClient) => {
      if (!error && cancelled) givenBack.push((client as unknown as { _txStatus?: string })._txStatus)
    }
    database.pool.on('release', onRelease)
    let read = 0
    const result = await repairRowsFromStaticBaseline({ db, storage: bench.storage, workspace: bench.key, onPhase: () => { read = performance.now() } })
    expect(performance.now() - read).toBeLessThan(1_500)
    database.pool.off('release', onRelease)
    expect(givenBack.filter((status) => status !== 'I'), 'no session given back inside a transaction').toEqual([])
    expect(cancelled, 'void-run guard').toBe(1)
    expect(result).toMatchObject({ outcome: 'repaired', objects: { written: 1 } })
  }, 60_000)

  // Other projections time out if this operation holds the mutex for too long.
  it('holds the projection mutex briefly on a table the seed has just filled', async () => {
    const bench = await provision('many')
    await promote(bench, async () => undefined)
    await addMany(bench, 8_000, 'stale')
    let read = 0
    const result = await compare(bench, () => { read = performance.now() })
    const held = performance.now() - read
    expect(result).toMatchObject({ outcome: 'repaired', objects: { written: 8_000 } })
    expect(held).toBeLessThan(4_000)
  }, 90_000)

  it('an overlay entry filed under another key still holds its inner id', async () => {
    const bench = await provision('k-s1')
    await promote(bench, async (repo) => {
      const head = await findReadyDocument<Objects>(repo, bench.headUrl)
      head.change((doc) => { doc.objects['another-key'] = object('kept', 'from the overlay') })
      await upsertObjects(database.pool, bench.key, null, [object('kept', 'from the overlay')])
      await repo.flush()
    })
    expect((await served(bench)).objects.kept).toBe('from the overlay')
  }, 60_000)

  it('an overlay ModelMeta no longer lists does not hide a base value', async () => {
    const bench = await provision('k-s3')
    await promote(bench, async (repo) => {
      const old = repo.create<Objects>({ objects: { renamed: object('renamed', 'folded long ago') } })
      await repo.flush()
      await registerStaticReadModelDocuments(database.pool, bench.key, [{ documentId: old.documentId, kind: 'object-overlay' }])
      await setBase(bench, repo, 'renamed', 'Renamed')
    })
    expect((await served(bench)).objects.renamed).toBe('Renamed')
  }, 60_000)

  it('a sparse draft keeps the base value it was opened on', async () => {
    const bench = await provision('k-s4')
    await promote(bench, async () => undefined)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url, parent_version_id, kind, status, base_manifest)
       VALUES ($1, 'draft', 'automerge:none', $2, 'draft', 'active', '{"mode":"sparse-static"}')`, bench.where)
    await database.pool.query(
      `UPDATE ro_objects SET data = jsonb_set(data, '{name}', '"seen by the draft"') WHERE landscape_id = $1 AND version_id = $2 AND id = 'kept'`, bench.where)
    expect((await compare(bench)).outcome).toBe('repaired')
    const { rows } = await database.pool.query<{ name: string }>(
      `SELECT data->>'name' AS name FROM draft_sparse_base_entities WHERE landscape_id = $1 AND draft_version_id = 'draft' AND entity_id = 'kept'`,
      [bench.key.landscapeId])
    expect(rows).toEqual([{ name: 'seen by the draft' }])
  }, 60_000)

  it('the render of a diagram that shows a corrected object is made again', async () => {
    const bench = await provision('k-s5')
    await database.pool.query('INSERT INTO ro_diagram_objects (landscape_id, version_id, diagram_id, object_id) VALUES ($1, $2, $3, $4)',
      [...bench.where, bench.diagramId, 'renamed'])
    await promote(bench, (repo) => setBase(bench, repo, 'renamed', 'Renamed'))
    const { rows } = await database.pool.query('SELECT diagram_id FROM read_model_diagram_render_generations WHERE landscape_id = $1 AND version_id = $2', bench.where)
    expect(rows).toEqual([{ diagram_id: bench.diagramId }])
  }, 60_000)

  it('a projection mutex held past its ceiling is waited for again', async () => {
    const bench = await provision('k-s8')
    await promote(bench, async () => undefined)
    await database.pool.query(
      `UPDATE ro_objects SET data = jsonb_set(data, '{name}', '"stale"') WHERE landscape_id = $1 AND version_id = $2 AND id = 'kept'`, bench.where)
    let held: Promise<unknown> | undefined
    const result = await compare(bench, async () => {
      if (held) return
      await new Promise<void>((taken) => {
        held = withReadModelProjectionTransaction(database.pool, bench.key, 'static', async () => {
          taken()
          await new Promise((resolve) => { setTimeout(resolve, 6_500) })
        })
      })
    })
    await held
    expect(result).toMatchObject({ outcome: 'repaired', objects: { written: 1 } })
  }, 60_000)

  it('a registry the Repo has not saved yet is read as it is', async () => {
    const bench = await provision('k-p1')
    const applied = await promote(bench, async (repo) => {
      const doc = repo.create({ name: 'New', objectIds: [] })
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { shard.diagrams['d-new'] = { id: 'd-new', name: 'one', docUrl: doc.url } })
      registry.change((shard) => { delete shard.diagrams[bench.diagramId] })
    }, undefined, 60_000)
    expect(applied.baselineDiagrams).toMatchObject({ created: 1, deleted: 1, total: 1 })
  }, 60_000)

  it('an overlay edit the Repo has not saved yet still beats the base', async () => {
    const bench = await provision('k-p8')
    await promote(bench, async (repo) => {
      await setBase(bench, repo, 'renamed', 'from the base')
      const head = await findReadyDocument<Objects>(repo, bench.headUrl)
      head.change((doc) => { doc.objects.renamed = object('renamed', 'one') })
      head.change((doc) => { doc.objects.renamed!.name = 'from the overlay' })
      await upsertObjects(database.pool, bench.key, null, [object('renamed', 'from the overlay')])
    }, undefined, 60_000)
    expect((await served(bench)).objects.renamed).toBe('from the overlay')
  }, 60_000)

  it('a diagram a retired head holds is not copied from the frozen registry', async () => {
    const bench = await provision('k-p3')
    const applied = await promote(bench, async (repo) => {
      const doc = repo.create({ name: 'Both', objectIds: [] })
      const entry = { id: 'd-both', name: 'Both', docUrl: doc.url as string }
      const retired = repo.create<Registry>({ diagrams: { 'd-both': entry } })
      await repo.flush()
      await registerStaticReadModelDocuments(database.pool, bench.key, [{ documentId: retired.documentId, kind: 'registry-shard' }])
      const registry = await findReadyDocument<Registry>(repo, bench.registryUrl)
      registry.change((shard) => { shard.diagrams['d-both'] = entry })
    })
    expect(applied.baselineDiagrams).toMatchObject({ created: 0, deleted: 0, total: 2 })
  }, 60_000)

  it('a diagram deleted meanwhile is deleted, even if the inbox of an earlier summary life still holds it', async () => {
    const bench = await provision('inbox')
    const applied = await promote(bench, async (repo) => {
      const inbox = repo.create<Registry>({ diagrams: { [bench.diagramId]: { id: bench.diagramId, docUrl: 'automerge:none' } } })
      await database.pool.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-inbox')`,
        [...bench.where, inbox.documentId])
      await editDiagrams(bench)(repo)
    })
    expect(applied.baselineDiagrams).toMatchObject({ outcome: 'settled', created: 1, deleted: 1, total: 1 })
    expect((await durable(bench, applied.writeHeadUrl)).deleted).toEqual([bench.diagramId])
  }, 60_000)

  it('a row it cannot judge is left as it is', async () => {
    const bench = await provision('left-alone')
    await promote(bench, async () => undefined)
    const sql = (text: string, ...more: unknown[]) => database.pool.query(text, [...bench.where, ...more])
    const repair = (onPhase?: () => Promise<void>) =>
      repairRowsFromStaticBaseline({ db: database.pool, storage: bench.storage, workspace: bench.key, onPhase })

    // A baseline value filed under another id.
    await sql(`UPDATE read_model_static_baseline_entities SET data = jsonb_set(data, '{id}', '"other"')
                WHERE landscape_id = $1 AND version_id = $2 AND entity_id = 'kept'`)
    await sql(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'kept'`)
    expect(await repair()).toMatchObject({ outcome: 'unchanged', left: 0 })

    // Rows no baseline has: ModelMeta names the first deleted (its own pass
    // does it), an overlay document that ModelMeta no longer lists holds the second.
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    let overlayId: string
    try {
      const overlay = repo.create<Objects>({ objects: { unlisted: object('unlisted', 'unlisted') } })
      overlayId = overlay.documentId
      const meta = await findReadyDocument<Meta>(repo, bench.metaUrl)
      meta.change((doc) => { doc.deletedObjectIds = ['named'] })
      await repo.flush()
    } finally {
      await repo.shutdown()
    }
    await sql(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'object-overlay')`, overlayId)
    await upsertObjects(database.pool, bench.key, null, [object('named', 'named'), object('unlisted', 'unlisted'), object('orphan', 'orphan')])
    expect(await repair()).toMatchObject({ outcome: 'repaired', objects: { written: 0, removed: 1 } })
    expect(Object.keys((await served(bench)).objects)).toEqual(expect.arrayContaining(['named', 'unlisted']))
    expect((await served(bench)).objects).not.toHaveProperty('orphan')

    // A missing row, once an older ModelMeta may name it deleted; and one that
    // starts to be so between the read and the write.
    await sql(`DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'renamed'`)
    let reads = 0
    const older = await repair(async () => {
      reads += 1
      if (reads === 1) await sql(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, 'older-meta', 'model-epoch-source')`)
    })
    expect(reads).toBe(2)
    expect(older).toMatchObject({ outcome: 'unchanged', left: 1 })

    // No sealed baseline for the current mark.
    await sql(`UPDATE read_model_static_workspaces SET created_at = now() + interval '1 hour' WHERE landscape_id = $1 AND version_id = $2`)
    expect(await repair()).toMatchObject({ outcome: 'not-applicable' })
  }, 90_000)

  it('a promotion that died while waiting is finished with what was written meanwhile', async () => {
    const bench = await provision('crashed')
    let docUrl = ''
    await expect(promote(bench, async (repo) => {
      docUrl = await editDiagrams(bench)(repo)
      const objects = await findReadyDocument<Objects>(repo, bench.objectsUrl)
      objects.change((doc) => { doc.objects.renamed!.name = 'Renamed'; delete doc.objects.deleted })
      await repo.flush()
      // The server claims what a classic tab creates; no list names it yet.
      await database.pool.query(
        'INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)',
        [docUrl.slice('automerge:'.length), ...bench.where])
      throw new Error('crash')
    })).rejects.toThrow('crash')
    expect((await served(bench)).objects, 'void-run guard').toMatchObject({ renamed: 'renamed', deleted: 'deleted' })

    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    const waits: number[] = []
    try {
      const report = await repairSummaryFlag({
        db: database.pool, repo, workspace: bench.key, apply: true, sleep: async (ms) => { waits.push(ms) } })
      expect(report.blockers).toEqual([])
      expect(report.settled).toMatchObject({
        baselineSeed: { outcome: 'seeded' }, baselineRows: { outcome: 'repaired', left: 0 },
        baselineDiagrams: { outcome: 'settled', created: 1, deleted: 1 },
      })
      expect(waits, 'the rest of the fence bound').toHaveLength(1)
      expect(waits[0]).toBeGreaterThan(0)
      expect(await durable(bench, report.applied!.writeHeadUrl)).toEqual({
        head: { 'd-new': docUrl }, deleted: [bench.diagramId], summary: true, count: 1 })
    } finally {
      await repo.shutdown()
    }
    const { objects } = await served(bench)
    expect(objects.renamed).toBe('Renamed')
    expect(objects).not.toHaveProperty('deleted')
  }, 60_000)

  it.each([['listed', true], ['unreadable', false]] as const)('a diagram in a head the server retired is not taken for deleted (%s)', async (label, readable) => {
    const bench = await provision(`retired-${label}`)
    await expect(promote(bench, async () => { throw new Error('crash') })).rejects.toThrow('crash')
    const repo = new Repo({ storage: bench.storage, network: [], saveDebounceRate: 0 })
    try {
      const retired = repo.create<Registry>({ diagrams: {
        'd-retired': { id: 'd-retired', docUrl: 'automerge:none' },
        // In a head clients still write, without a row yet: its own pass does it.
        'd-waiting': { id: 'd-waiting', docUrl: 'automerge:none' } } })
      if (readable) await repo.flush([retired.documentId])
      await database.pool.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, $2, $3, 'registry-shard')`,
        [...bench.where, readable ? retired.documentId : generateAutomergeUrl().slice('automerge:'.length)])
      await database.pool.query(
        `INSERT INTO automerge_document_workspace (landscape_id, version_id, document_id)
         SELECT landscape_id, version_id, document_id FROM read_model_static_documents
          WHERE landscape_id = $1 AND version_id = $2 ON CONFLICT DO NOTHING`, bench.where)
      await database.pool.query('INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
        [...bench.where, 'd-retired', JSON.stringify({ id: 'd-retired' })])
      // The root names its current head, as after a rotation.
      const { rows } = await database.pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'registry-shard'`, bench.where)
      const head = rows.map((row) => row.document_id).find((id) => id !== retired.documentId && !id.startsWith('none'))!
      const root = await findReadyDocument<{ registryWriteUrl?: string }>(repo, bench.rootUrl)
      const heads = await Promise.all(rows.map(async ({ document_id }) => (
        await findReadyDocument(repo, `automerge:${document_id}`, 1_000).then(() => document_id, () => null))))
      root.change((doc) => { doc.registryWriteUrl = `automerge:${readable ? head : heads.find((id) => id !== null)}` })
      const report = await repairSummaryFlag({
        db: database.pool, repo, workspace: bench.key, apply: true, sleep: async () => undefined, resolveTimeoutMs: 1_000 })
      const meta = (await findReadyDocument<Meta>(repo, bench.metaUrl)).doc()!
      expect(meta.deletedDiagramIds ?? []).toEqual([])
      expect(report.blockers.map(({ code }) => code)).toEqual(readable ? [] : ['diagrams-unsettled'])
      expect(report.applied === null).toBe(!readable)
      if (readable) expect(report.settled?.baselineDiagrams).toMatchObject({ created: 0, deleted: 0 })
    } finally {
      await repo.shutdown()
    }
  }, 60_000)

  it('touches no row when an overlay document cannot be read', async () => {
    const bench = await provision('unreadable')
    await promote(bench, async () => undefined)
    await database.pool.query(
      `DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'kept'`, bench.where)
    const headId = bench.headUrl.slice('automerge:'.length)
    await database.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1`, [headId])
    const result = await repairRowsFromStaticBaseline({
      db: database.pool, storage: bench.storage, workspace: bench.key, resolveTimeoutMs: 1_000 })
    expect(result).toMatchObject({ outcome: 'incomplete', reason: expect.stringContaining(headId) })
    expect((await served(bench)).objects).not.toHaveProperty('kept')
  }, 60_000)
})
