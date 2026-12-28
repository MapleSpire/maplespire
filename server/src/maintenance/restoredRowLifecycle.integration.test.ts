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
 * An object deleted while its workspace was
 * ordinary must not come back once the workspace is static again. The segment
 * rows keep the snapshots of the first static life, and a compaction purges the
 * tombstone, so nothing but the documents says the object is gone.
 *
 * Promotion, demotion and compaction are the real ones; the rotation, the
 * ordinary projector's row delete, its digests and its certificates are written
 * by hand, because that projector does not run here.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Repo, type StorageAdapterInterface } from '@automerge/automerge-repo'
import { createEmptyRoot } from '../automergeServer.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { digestOfIds } from '../readModel/contentDigest.js'
import { appendMetaUrl, readMetaUrl, writeMetaUrl } from '../modelMetaUrls.js'
import { demoteSummaryWorkspace, promoteSummaryWorkspace } from './promoteSummaryWorkspace.js'
import { StaticDeltaProjector } from '../readModel/staticDeltaProjector.js'
import { compactOverlay } from '../readModel/compaction.js'
import { openBootstrapScope } from '../bootstrapScope.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

const idOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]

interface RootDoc {
  modelUrl?: string
  modelMetaUrl?: string
  shardUrls?: string[]
  registryWriteUrl?: string
  registrySummaryOnly?: boolean
  diagramCount?: number
}

describe.skipIf(!TEST_DATABASE_URL)('an object deleted while its workspace was ordinary', () => {
  let db: import('../testing/isolatedSchema.js').IsolatedSchemaDb
  let storage: StorageAdapterInterface
  let repo: Repo

  beforeAll(async () => {
    const { createIsolatedSchemaDb } = await import('../testing/isolatedSchema.js')
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'restored_lifecycle')
    const { ensureReadModelSchema } = await import('../readModel/schema.js')
    await ensureReadModelSchema(db.pool)
    // Minimal shapes of the tables this primitive touches outside the read
    // model (no FKs — the suite owns every row it reads; the real DDL is in
    // db.ts / syncCells/ownership.ts).
    await db.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active',
      base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await db.pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query(`CREATE TABLE IF NOT EXISTS workspace_claim_coverage (
      landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      covered BOOLEAN NOT NULL, protocol INTEGER NOT NULL,
      invalidations BIGINT NOT NULL DEFAULT 0,
      covered_at TIMESTAMPTZ, invalidated_at TIMESTAMPTZ, invalidated_reason TEXT,
      PRIMARY KEY (landscape_id, version_id))`)
    storage = new PostgresStorageAdapter({ db: db.pool, trackStaticReadModel: true })
    // `network: []` — with an adapter attached and no peer connected,
    // `repo.find()` never settles for a missing document, which is exactly
    // what the preconditions have to be able to report.
    repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
  })

  afterAll(async () => {
    await repo?.shutdown().catch(() => undefined)
    await db?.teardown()
  })

  /**
   * A PROMOTABLE ordinary workspace, provisioned the way production does:
   * `createEmptyRoot` (root + legacy monolith + ModelMeta + one object shard
   * that is also its overlay head + one connection shard likewise + one
   * registry shard) plus a starter diagram, then admitted, covered, projected
   * and SEALED.
   */
  async function provision(landscapeId: string, versionId: string): Promise<{
    rootUrl: string
    diagramId: string
    diagramDocUrl: string
    registryUrl: string
  }> {
    const { rootUrl, documentIds } = await createEmptyRoot(repo, openBootstrapScope({ landscapeId: 'L-test', versionId: 'V-test' }, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })
    await db.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)`,
      [landscapeId, versionId, rootUrl],
    )
    for (const documentId of documentIds) {
      await db.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ($1, $2, $3) ON CONFLICT (document_id) DO NOTHING`,
        [documentId, landscapeId, versionId],
      )
    }
    const root = (await findReadyDocument<RootDoc>(repo, rootUrl)).doc()!
    const registryUrl = root.shardUrls![0]
    const registry = (await findReadyDocument<{ diagrams: Record<string, { docUrl: string }> }>(
      repo, registryUrl,
    )).doc()!
    const [diagramId, meta] = Object.entries(registry.diagrams)[0]

    // The read model, as the fleet projector would have left it.
    await db.pool.query(
      `INSERT INTO ro_diagrams (landscape_id, version_id, id, data)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [landscapeId, versionId, diagramId, JSON.stringify({ id: diagramId, docUrl: meta.docUrl })],
    )
    await coverWorkspace(db.pool, { landscapeId, versionId }, '0')
    // The read-model content seals, at the generation the row carries. Empty sets for the
    // three kinds this fixture has no rows for; the diagram kind is the one
    // that actually compares something.
    const sealed = {
      object: { ...digestOfIds([]), g: 1 },
      connection: { ...digestOfIds([]), g: 1 },
      group: { ...digestOfIds([]), g: 1 },
      diagram: { ...digestOfIds([diagramId]), g: 1 },
    }
    await db.pool.query(
      `INSERT INTO read_model_projection_state (
         landscape_id, version_id, observed_generation, projected_generation,
         projector_attached, projector_instance_id, last_projected_at,
         last_projection_kind, content_digest
       ) VALUES ($1, $2, 1, 1, true, 'run-under-test', now(), 'cold_build', $3::jsonb)
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET
         observed_generation = 1, projected_generation = 1,
         projector_attached = true, projector_instance_id = 'run-under-test',
         last_projected_at = now(), content_digest = EXCLUDED.content_digest,
         degraded_since = NULL`,
      [landscapeId, versionId, JSON.stringify(sealed)],
    )
    return { rootUrl, diagramId, diagramDocUrl: meta.docUrl, registryUrl }
  }

  /** Every storage write in this fixture predates the projection, so the
   * arrival-watermark witness can prove absence. Re-stamped right before a run
   * because an earlier test's writes share the storage table. */
  async function markProjectionCurrent(landscapeId: string, versionId: string): Promise<void> {
    await db.pool.query(
      `UPDATE read_model_projection_state SET last_projected_at = now()
        WHERE landscape_id = $1 AND version_id = $2`,
      [landscapeId, versionId],
    )
  }

  /** An injected clock+sleep pair, so the fence wait costs no wall time and the
   * elapsed value is OBSERVABLE rather than merely intended. */
  function fakeClock() {
    let now = 1_700_000_000_000
    return {
      clock: () => now,
      sleep: async (ms: number) => { now += ms },
      advance: (ms: number) => { now += ms },
      get now() { return now },
    }
  }

  async function promote(
    landscapeId: string,
    versionId: string,
    extra: Partial<Parameters<typeof promoteSummaryWorkspace>[0]> = {},
  ) {
    const timing = fakeClock()
    await markProjectionCurrent(landscapeId, versionId)
    const report = await promoteSummaryWorkspace({
      db: db.pool,
      repo,
      residency: null,
      storage,
      workspace: { landscapeId, versionId },
      connectedPeers: () => 0,
      expectedProjectorInstanceId: 'run-under-test',
      clock: timing.clock,
      sleep: timing.sleep,
      ...extra,
    })
    return { report, timing }
  }

  const readRoot = async (rootUrl: string) => (await findReadyDocument<RootDoc>(repo, rootUrl)).doc()!
  type M = { deletedObjectIds?: string[]; editsObjectShardUrls?: string[]; editsObjectShardUrl?: string; objectShardUrls?: string[] }
  type H = { objects: Record<string, Record<string, unknown>>; writeBatchIds?: string[] }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  for (const compacted of [true, false]) it(`stays deleted once the workspace is static again, ${compacted ? 'after a compaction' : 'without compaction'}`, async () => {
    const L = `L-life-${compacted}`; const key = [L, 'V1']
    const { rootUrl } = await provision(L, 'V1')
    const one = await promote(L, 'V1', { apply: true })
    expect(one.report.blockers).toEqual([])
    const metaUrl = (await readRoot(rootUrl)).modelMetaUrl!
    const meta = await findReadyDocument<M>(repo, metaUrl)
    const start = async () => { const p = new StaticDeltaProjector(repo, db.pool, 50, 100, (w) => w.landscapeId === L); await p.start(); return p }
    const served = async (id: string) => (await db.pool.query(`SELECT name FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id=$3`, [...key, id])).rows[0]?.name as string | undefined
    const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await ok()) return; await pause(25) } throw new Error(`not reached: ${what}`) }
    let p = await start()
    try {
      const before = readMetaUrl(meta.doc() as never, 'editsObjectShardUrl')!
      const head = await findReadyDocument<H>(repo, before)
      head.change((doc) => { doc.objects.x = { id: 'x', name: 'X', type: 'system' }; doc.objects.y = { id: 'y', name: 'Y', type: 'system' }; if (!doc.writeBatchIds) doc.writeBatchIds = []; doc.writeBatchIds.push('b-1') })
      await repo.flush()
      await until('x is served', async () => (await served('x')) === 'X')
      const next = repo.create<H>({ objects: {}, writeBatchIds: [] }); await repo.flush([next.documentId])
      await db.pool.query(`INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1,$2,$3)`, [next.documentId, ...key])
      await db.pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1,$2,$3,'object-overlay') ON CONFLICT DO NOTHING`, [...key, next.documentId])
      meta.change((doc) => { appendMetaUrl(doc as never, 'editsObjectShardUrls', next.url as never); writeMetaUrl(doc as never, 'editsObjectShardUrl', next.url as never) })
      await repo.flush(); await pause(1200)
      await p.stop()
      const demotion = await demoteSummaryWorkspace({ db: db.pool, repo, workspace: { landscapeId: L, versionId: 'V1' }, apply: true, connectedPeers: () => 0 })
      expect(demotion.blockers).toEqual([])
      // The ordinary deletion of x, then what the ordinary projector does to the row.
      meta.change((doc) => { if (!doc.deletedObjectIds) doc.deletedObjectIds = []; doc.deletedObjectIds.push('x') }); await repo.flush()
      expect(meta.doc()!.deletedObjectIds, 'control: the tombstone is written').toEqual(['x'])
      await db.pool.query(`DELETE FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 AND id='x'`, key)
      if (compacted) {
        await compactOverlay(repo, rootUrl, { mode: 'apply' } as never)
        await repo.flush()
        expect(meta.doc()!.deletedObjectIds ?? [], 'control: the tombstone went').toEqual([])
        // What the production caller of the compaction does with the documents it minted: the claims.
        const doc = meta.doc() as unknown as Record<string, unknown>
        for (const url of Object.values(doc).flatMap((v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])).map(String).filter((v) => v.startsWith('automerge:'))) {
          await db.pool.query(`INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [idOf(url), ...key])
        }
        await coverWorkspace(db.pool, { landscapeId: L, versionId: 'V1' }, (await db.pool.query(`SELECT invalidations::text AS n FROM workspace_claim_coverage WHERE landscape_id=$1 AND version_id=$2`, key)).rows[0]?.n ?? '0')
      }
      const rowIds = (await db.pool.query(`SELECT id FROM ro_objects WHERE landscape_id=$1 AND version_id=$2 ORDER BY id`, key)).rows.map((r) => r.id as string)
      const sealedNow = JSON.stringify({ object: { ...digestOfIds(rowIds), g: 1 } })
      await db.pool.query(`UPDATE read_model_projection_state SET observed_generation=1, projected_generation=1, projector_attached=true, projector_instance_id='run-under-test', last_projected_at=now(), last_projection_kind='cold_build', degraded_since=NULL,
        content_digest = (SELECT jsonb_object_agg(k, jsonb_set(v, '{g}', '1')) FROM jsonb_each(COALESCE(content_digest,'{}'::jsonb)) AS d(k, v)) || $3::jsonb WHERE landscape_id=$1 AND version_id=$2`, [...key, sealedNow])
      // Stand-in for the ordinary projector's certificates (it is not run here).
      await db.pool.query(`INSERT INTO read_model_document_watermarks (landscape_id, version_id, document_id, projected_watermark)
        SELECT c.landscape_id, c.version_id, c.document_id, max(s.arrival_seq) FROM automerge_document_workspace c JOIN automerge_storage s ON split_part(s.key,'/',1)=c.document_id
        WHERE c.landscape_id=$1 AND c.version_id=$2 GROUP BY 1,2,3
        ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET projected_watermark = EXCLUDED.projected_watermark`, key)
      const two = await promote(L, 'V1', { apply: true })
      expect(two.report.blockers).toEqual([])
      p = await start()
      const tick = p as unknown as { missingRowsCheckedAt?: Map<string, number>; liftsRetryAt?: Map<string, number>; repairRetiredDiagramRows(): Promise<void> }
      await pause(1500)
      for (let i = 0; i < 3; i += 1) { tick.missingRowsCheckedAt?.clear(); tick.liftsRetryAt?.clear(); await tick.repairRetiredDiagramRows() }
      expect(await served('x')).toBeUndefined()
      expect(await served('y')).toBe('Y')
    } finally { await p.stop() }
  }, 90_000)
})
