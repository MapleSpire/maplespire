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
 * the static-plane ageing work exit (2), correctness lens B1 — regression test: an offline edit
 * made INSIDE an overlay entry that the ORDINARY compaction cleared, reaching
 * the server only once the workspace has been PROMOTED to the static plane.
 * Both promoted cases were RED before `staticClearRepair.ts` (the edit was
 * never served, and nothing said so).
 *
 * On the ordinary plane the clear's victim is repaired by the next pass
 * (`overlayClearRematerialize.ts`, the clear-scan rule), reading `read_model_overlay_clear_scans`.
 * After the promotion the ordinary pass steps aside (`workspaceCompaction.ts`,
 * `summary_workspace`) and the static plane forwards the retired head with
 * `forwardRetiredHead`, whose plan is an `A.diff`: a write inside a deleted
 * map produces no patch, so the plan is empty and `forwarded_heads` advances.
 *
 * Cases:
 *  1. control — the clear erased the entry, the late edit lands in a deleted
 *     map (the document view lacks it), and WITHOUT a promotion the ordinary
 *     pass writes it back (so the fixture exercises the repair path);
 *  2. promoted — the edit arrives after the promotion, the static projector
 *     runs: is it served?
 *  3. promoted under grace — the ordinary pass has SEEN the edit but holds it
 *     under the 24 h grace when the promotion happens.
 *
 * The compaction pass is `compactOverlay` with the options the production
 * caller passes that matter here (`clearScans` on PostgreSQL, the grace, the
 * settle callback); the retirement rows its settle writes are recorded with
 * the fixture writer (`protocolFixtureDb`). The promotion and the static
 * projector are the real ones. Isolated schema; skips without TEST_DATABASE_URL.
 *
 * LIMITS of this fixture: the ordinary
 * pass is `compactOverlay`, not the whole `runWorkspaceCompaction`
 * (`lateWritesPending`, `declinedEdits`, `stillSafeToWrite` are not passed);
 * the retirement rows the clear's settle writes go through a test stand-in
 * (`protocolFixtureDb` + `recordOrdinaryHeadRetirement`), not the fenced
 * `settleCompactedOrdinarySegments`; the variant-2 forward is
 * `forwardRetiredHead` called directly, as the ordinary projector does.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle, type DocumentId } from '@automerge/automerge-repo'

import { createEmptyRoot } from '../automergeServer.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { openBootstrapScope } from '../bootstrapScope.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { readMetaUrl, readMetaUrls } from '../modelMetaUrls.js'
import { OVERLAY_SEGMENT_SIZE } from '../overlaySegments.js'
import { coverWorkspace } from '../rbac/claimCoverage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { protocolFixtureDb, withProtocolFixture } from '../testing/protocolFixture.js'
import { promoteSummaryWorkspace } from '../maintenance/promoteSummaryWorkspace.js'
import { digestOfIds } from './contentDigest.js'
import { ensureReadModelSchema } from './schema.js'
import { compactOverlay, OVERLAY_COMPACTION_CLEAR_MESSAGE } from './compaction.js'
import { DEFAULT_REMATERIALIZE_GRACE_MS, d75DecisionReads, declinedOverrideWrites, overlayClearScanStore } from './overlayClearRematerialize.js'
import { forwardRetiredHead, readOrdinaryHeadRetirement, recordOrdinaryHeadRetirement } from './ordinaryHeadForwarding.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'
import { repairClearedEntriesOfRetiredHead } from './staticClearRepair.js'
import { DUPLICATE_JOURNAL, insertOverrides, overrideActorsOfUser, owePassToParkedClearEdits, pruneOverridesOfRetiredSources, resolveOverrides } from './modelEpochOverrides.js'
import { runStaticPlaneReaper } from './staticPlaneReaper.js'
import { randomUUID } from 'node:crypto'
import { runWorkspaceCompaction, settleCompactedOrdinarySegments, type WorkspaceCompactionDeps } from './workspaceCompaction.js'
import type { WorkspaceKey } from './projector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const INSTANCE = 'run-under-test'

type Obj = { id: string; type: string; name: string; description?: string; tags?: string[]; pos?: { x: number; y: number } }
type ObjShard = { objects: Record<string, Obj>; writeBatchIds?: string[] }
type Json = Record<string, unknown>

const sorted = (heads: readonly string[]) => [...heads].sort()
const REGIMES = ['never rotated', 'rotated before'] as const
type Regime = (typeof REGIMES)[number]
const slug = (text: string) => text.replace(/ /g, '-')
const idOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]!

describe.skipIf(!CONNECTION)('an edit inside a cleared overlay entry, across a summary promotion (Automerge + PostgreSQL)', () => {
  let database: IsolatedSchemaDb
  let storage: PostgresStorageAdapter

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'promotedClear:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'promoted_clear_rematerialize')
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
      `scopes (kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)`,
    ]) await database.pool.query(`CREATE TABLE IF NOT EXISTS ${ddl}`)
    storage = new PostgresStorageAdapter({ db: database.pool, trackStaticReadModel: true })
  }, 120_000)
  afterAll(async () => {
    for (const client of browserRepos.splice(0)) await client.shutdown().catch(() => undefined)
    await database?.teardown()
  })

  const find = async <T>(repo: Repo, url: string) => findReadyDocument<T>(repo, url) as Promise<DocHandle<T>>

  const claim = async (key: WorkspaceKey, documentIds: Iterable<string>) => {
    for (const documentId of documentIds) {
      await database.pool.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)
         ON CONFLICT (document_id) DO NOTHING`,
        [documentId, key.landscapeId, key.versionId])
    }
  }

  /** Every document ModelMeta names: what a claim-at-write would have registered. */
  const metaDocumentIds = (meta: unknown): string[] => {
    const urls: string[] = []
    for (const field of ['objectShardUrls', 'connectionShardUrls', 'editsObjectShardUrls', 'editsConnectionShardUrls'] as const) {
      urls.push(...(readMetaUrls(meta, field) ?? []))
    }
    for (const field of ['editsObjectShardUrl', 'editsConnectionShardUrl'] as const) {
      const url = readMetaUrl(meta, field)
      if (url) urls.push(url)
    }
    return [...new Set(urls.map(idOf))]
  }

  /** The effective value of `id` on the ordinary plane: the last listed object shard holding it. */
  const effective = async (repo: Repo, meta: DocHandle<unknown>, id: string): Promise<Obj | undefined> => {
    let found: Obj | undefined
    for (const url of readMetaUrls(meta.doc(), 'objectShardUrls') ?? []) {
      const o = (await find<ObjShard>(repo, url)).doc()?.objects?.[id]
      if (o) found = JSON.parse(JSON.stringify(o)) as Obj
    }
    return found
  }

  const served = async (key: WorkspaceKey, id: string) => (await database.pool.query<{ data: Obj }>(
    'SELECT data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
    [key.landscapeId, key.versionId, id])).rows[0]?.data

  /**
   * A promotable ordinary workspace (`promoteSummaryWorkspace.integration.test.ts`,
   * `provision`), with `o1` in its overlay write head, projected and sealed.
   * Marie's browser copies the head, then goes offline.
   */
  async function provision(key: WorkspaceKey, regime: Regime) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const { rootUrl, documentIds } = await createEmptyRoot(repo,
      openBootstrapScope({ landscapeId: 'L-test', versionId: 'V-test' }, { kind: 'unfenced', reason: 'no-forker' }),
      { starterDiagram: true })
    await database.pool.query('INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, rootUrl])
    await claim(key, documentIds)
    const root = (await find<{ modelMetaUrl: string; shardUrls: string[] }>(repo, rootUrl)).doc()!
    const meta = await find<Json>(repo, root.modelMetaUrl)
    const seg = await find<ObjShard>(repo, readMetaUrl(meta.doc(), 'editsObjectShardUrl')!)
    const o1: Obj = { id: 'o1', type: 'system', name: 'v1', description: 'd' }
    seg.change((d) => {
      d.objects.o1 = { ...o1 }
      if (!d.writeBatchIds) d.writeBatchIds = []
      d.writeBatchIds.push('b-o1')
    })
    await repo.flush()
    const registry = (await find<{ diagrams: Record<string, { docUrl: string }> }>(repo, root.shardUrls[0]!)).doc()!
    const [diagramId, diagram] = Object.entries(registry.diagrams)[0]!
    await database.pool.query('INSERT INTO ro_diagrams (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
      [key.landscapeId, key.versionId, diagramId, JSON.stringify({ id: diagramId, docUrl: diagram.docUrl })])
    await database.pool.query('INSERT INTO ro_objects (landscape_id, version_id, id, data) VALUES ($1, $2, $3, $4::jsonb)',
      [key.landscapeId, key.versionId, 'o1', JSON.stringify(o1)])
    await coverWorkspace(database.pool, key, '0')
    await database.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, observed_generation, projected_generation,
         projector_attached, projector_instance_id, write_fence, last_projected_at, last_projection_kind, content_digest)
       VALUES ($1, $2, 1, 1, true, $3, $3, now(), 'cold_build', $4::jsonb)`,
      [key.landscapeId, key.versionId, INSTANCE, JSON.stringify({
        object: { ...digestOfIds(['o1']), g: 1 }, connection: { ...digestOfIds([]), g: 1 },
        group: { ...digestOfIds([]), g: 1 }, diagram: { ...digestOfIds([diagramId]), g: 1 },
      })])
    const marie = A.clone(seg.doc() as A.Doc<ObjShard>)
    return { repo, rootUrl, meta, seg, marie, regime }
  }

  /** The ordinary compaction pass, as `workspaceCompaction.ts` calls it for
   * what matters here, and what its settle records, per regime:
   *  - `never rotated`: the REAL fenced settle (`settleCompactedOrdinarySegments`,
   *    its own transaction, the write fence held by the instance the projection
   *    state names). A workspace with no retirement row gets none: the cleared
   *    segment reaches the static plane with no row (its snapshot path);
   *  - `rotated before`: the rows that settle writes on a workspace that HAS
   *    retirement rows (the replaced head and any rowless segment `retired` at
   *    its post-clear heads), recorded through a TEST STAND-IN
   *    (`protocolFixtureDb`): the cleared segment takes the retired-head route.
   *    Driving the real settle there would need a real earlier rotation. */
  async function ordinaryPass(
    key: WorkspaceKey, w: { repo: Repo; rootUrl: string; meta: DocHandle<Json>; regime: Regime }, graceMs: number,
    // Run once, right before the pass's scan save (not a first sighting's).
    beforeScanSave?: () => Promise<void>,
    // Run once, right after the pass's first read of her decisions.
    afterDeclinedRead?: () => Promise<void>,
  ) {
    let readHook = afterDeclinedRead
    const decisionsDb = afterDeclinedReadPool(database.pool, () => { const hook = readHook; readHook = undefined; return hook })
    const store = overlayClearScanStore(database.pool, key)
    let hook = beforeScanSave
    const result = await compactOverlay(w.repo, w.rootUrl, {
      mode: 'apply',
      clearScans: {
        ...store,
        save: async (collection, scans, options) => {
          if (hook && !options?.onlyNew) { const run = hook; hook = undefined; await run() }
          return store.save(collection, scans, options)
        },
      },
      rematerializeGraceMs: graceMs,
      // The production wiring's own factory (workspaceCompaction.ts).
      ...d75DecisionReads(decisionsDb, key),
      settleRewrittenSegments: async (collection, segments) => {
        if (w.regime === 'never rotated') {
          const client = await database.pool.connect()
          try {
            await settleCompactedOrdinarySegments(client, key, collection, segments, INSTANCE)
          } finally {
            client.release()
          }
          return
        }
        for (const segment of segments) {
          if (!segment.current && await readOrdinaryHeadRetirement(database.pool, key, collection, segment.documentId)) continue
          await recordOrdinaryHeadRetirement(protocolFixtureDb(database.pool), key, {
            collection, documentId: segment.documentId, retirementHeads: [...segment.heads], status: 'retired',
          })
        }
      },
    })
    await w.repo.flush()
    await claim(key, metaDocumentIds(w.meta.doc()))
    return result
  }

  /** A write as the client makes it: its change also appends its batch id
   * (`src/lib/automerge/bridge.ts`, `writeBatchIds`). The static plane's
   * snapshot path carries a segment's late write only under a batch id it has
   * not settled yet; a write without one is a write no client makes. */
  const asClient = (batchId: string, edit: (d: ObjShard) => void) => (d: ObjShard) => {
    edit(d)
    if (!d.writeBatchIds) d.writeBatchIds = []
    d.writeBatchIds.push(batchId)
  }

  /** Marie's offline edit of a field of `o1`, merged into the segment. */
  const marieEdits = (marie: A.Doc<ObjShard>) => A.change(A.clone(marie), asClient('b-marie', (d) => { d.objects.o1!.name = 'hers' }))

  /**
   * A BROWSER, as the client makes it: ONE page,
   * ONE automerge-repo handle per document, and so one fresh actor per
   * handle (src/lib/automerge/actorPerSession.test.ts:40-58). Marie writes a
   * dismissed value through her handle on an epoch SOURCE — what the
   * forwarder reads, its `late_actors` (modelEpochForwarder.ts:789-790) — and
   * through her handle on the overlay segment, which the clear repair reads:
   * two actors, linked only by her user, which her tabs record by asking
   * with every actor the profile wrote with (`overrideActorsOfUser`).
   */
  const browserRepos: Repo[] = []
  function browserOf(stale: A.Doc<ObjShard>) {
    const client = new Repo({ network: [] })
    browserRepos.push(client)
    const seg = client.import<ObjShard>(A.save(stale))
    const source = client.import<ObjShard>(A.save(stale))
    const sourceFrom = A.getHeads(source.doc()! as A.Doc<unknown>)
    const actorOf = (handle: DocHandle<ObjShard>) => A.getActorId(handle.doc()! as A.Doc<unknown>)
    return {
      segActor: () => actorOf(seg),
      sourceActor: () => actorOf(source),
      /** Her write on the epoch source, and its late actors as the forwarder computes them. */
      writeSource: (change: (d: ObjShard) => void): string[] => {
        source.change(change)
        return [...new Set(A.getChangesMetaSince(source.doc()! as A.Doc<unknown>, sourceFrom).map((meta) => meta.actor))]
      },
      /** Her offline write through her overlay-segment handle: the whole copy, to merge. */
      edit: (change: (d: ObjShard) => void, batch: string): A.Doc<ObjShard> => {
        seg.change(asClient(batch, change))
        return seg.doc()!
      },
    }
  }
  type Browser = ReturnType<typeof browserOf>
  // Marie's browser in a scene (one per workspace), her actors recorded as hers.
  const herBrowsers = new Map<string, Browser>()
  const herBrowserOf = async (key: WorkspaceKey, w: { marie: A.Doc<ObjShard> }) => {
    let her = herBrowsers.get(key.landscapeId)
    if (!her) {
      her = browserOf(w.marie)
      herBrowsers.set(key.landscapeId, her)
      await overrideActorsOfUser(database.pool, key, 'marie', [her.sourceActor(), her.segActor()])
    }
    return her
  }
  /** The late actors of her write on the epoch source, for an override row. */
  const herSource = async (key: WorkspaceKey, w: { marie: A.Doc<ObjShard> }) =>
    (await herBrowserOf(key, w)).writeSource((d) => { d.objects.o1!.name = 'hers' })
  /** Her edit through her overlay handle. A case with no override row makes
   * her browser here, with no actor recorded (nothing to decline). */
  const marieWrites = (key: WorkspaceKey, w: { marie: A.Doc<ObjShard> }, batch: string, change: (d: ObjShard) => void) => {
    let her = herBrowsers.get(key.landscapeId)
    if (!her) { her = browserOf(w.marie); herBrowsers.set(key.landscapeId, her) }
    return her.edit(change, batch)
  }

  async function promote(key: WorkspaceKey, repo: Repo) {
    // Every storage write so far predates the projection (the arrival witness).
    await database.pool.query(
      'UPDATE read_model_projection_state SET last_projected_at = now() WHERE landscape_id = $1 AND version_id = $2',
      [key.landscapeId, key.versionId])
    let now = 1_700_000_000_000
    return promoteSummaryWorkspace({
      db: database.pool, repo, storage, workspace: key, apply: true, residency: null, connectedPeers: () => 0,
      expectedProjectorInstanceId: INSTANCE, clock: () => now, sleep: async (ms) => { now += ms },
    })
  }

  /** The static projector, driven from its queue (`staticBaselineCompactionApply.integration.test.ts`, `live`). */
  /** A pool whose `query` runs `take()`'s hook right after the first statement
   * that reads her decisions (`declinedOverrideWrites`: the override rows or
   * the record), before handing back its result. */
  function afterDeclinedReadPool(target: pg.Pool, take: () => (() => Promise<void>) | undefined): pg.Pool {
    const readsDecisions = (sql: string) => /FROM read_model_model_epoch_(overrides|dismissals)\b/.test(sql) && !/FOR SHARE/.test(sql)
    return new Proxy(target, {
      get(object, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            const result = await (object.query as (...a: unknown[]) => Promise<unknown>)(...args)
            const sql = typeof args[0] === 'string' ? args[0] : ''
            if (readsDecisions(sql)) { const hook = take(); if (hook) await hook() }
            return result
          }
        }
        const value = (object as unknown as Record<PropertyKey, unknown>)[property]
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(object) : value
      },
    })
  }

  const dismissalsOf = async (key: WorkspaceKey) => (await database.pool.query<{ entity_id: string; path: unknown; late_value: unknown; late_actors: string[] }>(
    `SELECT entity_id, path, late_value, late_actors FROM read_model_model_epoch_dismissals
      WHERE landscape_id = $1 AND version_id = $2 ORDER BY late_value::text`, [key.landscapeId, key.versionId])).rows

  async function staticPlane(key: WorkspaceKey, rootUrl: string) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    // Run once, right after the repair's first read of her decisions (the owner decision's
    // read race): the projector reads them on its pool.
    let afterDeclinedRead: (() => Promise<void>) | undefined
    const pool = afterDeclinedReadPool(database.pool, () => {
      const hook = afterDeclinedRead
      afterDeclinedRead = undefined
      return hook
    })
    const projector = new StaticDeltaProjector(
      repo, pool, 250, 10_000, () => true, undefined, undefined, undefined, undefined, 60_000, 60_000,
    )
    const internal = projector as unknown as {
      reloadDescriptors(): Promise<void>
      project(descriptor: Json, handle: DocHandle<unknown>): Promise<void>
      transactionOnly(descriptor: unknown, action: (tx: pg.ClientBase) => Promise<void>): Promise<boolean>
    }
    // A TRANSIENT, non-fence failure of the clear repair's scan save (QA lens
    // Q19): its own statement times out on a lock (55P03, the projection
    // mutex's code), the write fence still held. `transactionOnly` answers
    // that with a quiet `false` (a mutex yield), not a throw.
    let scanSaveFailures = 0
    let failNextScanSave = false
    // Run once, on the clear repair's save transaction, before its first
    // statement about her decisions or the scan row.
    let beforeScanSave: (() => Promise<void>) | undefined
    const transactionOnly = internal.transactionOnly.bind(projector)
    internal.transactionOnly = (descriptor, action) => transactionOnly(descriptor, (tx) => action(new Proxy(tx, {
      get(target, property) {
        if (property === 'query') {
          return (...args: unknown[]) => {
            const sql = typeof args[0] === 'string' ? args[0] : ''
            if (beforeScanSave && (/INSERT INTO read_model_overlay_clear_scans/.test(sql) || /FROM read_model_model_epoch_overrides[\s\S]*FOR SHARE/.test(sql))) {
              const hook = beforeScanSave
              beforeScanSave = undefined
              return hook().then(() => (target.query as (...a: unknown[]) => unknown)(...args))
            }
            if (failNextScanSave && /INSERT INTO read_model_overlay_clear_scans/.test(sql)) {
              failNextScanSave = false
              scanSaveFailures += 1
              return Promise.reject(Object.assign(new Error('injected lock timeout on the scan save'), { code: '55P03' }))
            }
            return (target.query as (...a: unknown[]) => unknown)(...args)
          }
        }
        const value = (target as unknown as Record<PropertyKey, unknown>)[property]
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      },
    })))
    await internal.reloadDescriptors()
    const root = await find<Json>(repo, rootUrl)
    const metaId = String((await find<Json>(repo, String(root.doc()!.modelMetaUrl))).documentId)
    const settle = async () => {
      for (let quiet = 0, round = 0; quiet < 2; round += 1) {
        if (round > 30) throw new Error('the static projector did not settle')
        await repo.flush()
        await new Promise((resolve) => setTimeout(resolve, 25))
        await internal.reloadDescriptors()
        const rows = (await database.pool.query<{ document_id: string; kind: string; entity_id: string | null }>(
          `SELECT queue.document_id, document.kind, document.entity_id
             FROM read_model_static_document_queue queue
             JOIN read_model_static_documents document USING (landscape_id, version_id, document_id)
            WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
            ORDER BY document.kind <> 'model-meta', document.kind <> 'object-overlay'`,
          [key.landscapeId, key.versionId])).rows
        if (!rows.length) { quiet += 1; continue }
        quiet = 0
        if (!rows.some((row) => row.kind === 'model-meta')) rows.unshift({ document_id: metaId, kind: 'model-meta', entity_id: null })
        for (const row of rows) {
          await internal.project({ ...key, documentId: row.document_id, kind: row.kind, entityId: row.entity_id, orgId: null },
            await find<unknown>(repo, `automerge:${row.document_id}`))
        }
      }
    }
    return {
      internal: internal as unknown, repo, settle,
      failNextScanSave: () => { failNextScanSave = true },
      beforeScanSave: (hook: () => Promise<void>) => { beforeScanSave = hook },
      afterDeclinedRead: (hook: () => Promise<void>) => { afterDeclinedRead = hook },
      scanSaveFailures: () => scanSaveFailures,
      stop: async () => { await projector.stop(); await repo.shutdown().catch(() => undefined) },
    }
  }

  /** The production ordinary pass's entry, which a promoted workspace must refuse. */
  const ordinaryEntry = (key: WorkspaceKey) => runWorkspaceCompaction(key, {
    db: database.pool, log: () => undefined, warn: () => undefined,
  } as unknown as WorkspaceCompactionDeps)

  it('control: the clear erases the entry, the late edit lands in a deleted map, and the ordinary pass (no promotion) writes it back', async () => {
    const key = { landscapeId: 'L-pcr-control', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    try {
      const first = await ordinaryPass(key, w, 0)
      expect(first.objectsFolded).toBe(1)
      // (1) The clear really erased the entry, with its own message; o1 lives in a base shard now.
      expect(w.seg.doc()!.objects.o1).toBeUndefined()
      expect(A.getAllChanges(w.seg.doc() as A.Doc<ObjShard>).map((raw) => A.decodeChange(raw).message))
        .toContain(OVERLAY_COMPACTION_CLEAR_MESSAGE)
      expect(await effective(w.repo, w.meta, 'o1')).toMatchObject({ name: 'v1' })
      // The late edit lands: the segment's history has it, its view does not.
      const edited = marieEdits(w.marie)
      const before = sorted(A.getHeads(w.seg.doc() as A.Doc<ObjShard>))
      w.seg.update((doc) => A.merge(doc, edited))
      expect(sorted(A.getHeads(w.seg.doc() as A.Doc<ObjShard>))).not.toEqual(before)
      expect(w.seg.doc()!.objects.o1, 'a write inside a deleted map: the document view lacks it').toBeUndefined()
      expect(await effective(w.repo, w.meta, 'o1')).toMatchObject({ name: 'v1' })
      // (2) Without a promotion, the next ordinary pass repairs it.
      const second = await ordinaryPass(key, w, 0)
      expect(second.objectsRematerialized).toBe(1)
      expect(await effective(w.repo, w.meta, 'o1')).toMatchObject({ name: 'hers', description: 'd' })
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  it.each(REGIMES)('promoted (%s): the late edit reaches the server after the promotion, and the static projector runs — it is served', async (regime) => {
    const key = { landscapeId: `L-pcr-promoted-${slug(regime)}`, versionId: 'V1' }
    const w = await provision(key, regime)
    const segId = String(w.seg.documentId)
    const segUrl = w.seg.url
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      const first = await ordinaryPass(key, w, 0)
      expect(first.objectsFolded).toBe(1)
      expect(w.seg.doc()!.objects.o1).toBeUndefined()
      if (regime === 'rotated before') expect(await readOrdinaryHeadRetirement(database.pool, key, 'object', segId)).toMatchObject({ status: 'retired' })
      else expect(await readOrdinaryHeadRetirement(database.pool, key, 'object', segId), 'the real settle wrote no row').toBeUndefined()
      // Positive control for the static forwarder: Paul copied the segment
      // AFTER the clear, and offline adds an entity there (a write the view shows).
      const paul = A.clone(w.seg.doc() as A.Doc<ObjShard>)
      const report = await promote(key, w.repo)
      expect(report.blockers).toEqual([])
      expect(report.applied).toBeTruthy()
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)

      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      expect(await served(key, 'o1'), 'anti-void: the static plane serves o1').toMatchObject({ name: 'v1' })

      // Marie reconnects: her change is merged into the cleared segment.
      const live = await find<ObjShard>(plane.repo, segUrl)
      live.update((doc) => A.merge(doc, marieEdits(w.marie)))
      live.update((doc) => A.merge(doc, A.change(paul, asClient('b-paul', (d) => { d.objects.p1 = { id: 'p1', type: 'system', name: 'paul' } }))))
      expect(live.doc()!.objects.o1).toBeUndefined()
      await plane.settle()
      expect(await served(key, 'p1'), 'control: the static forwarder carries a visible late write of the same head').toMatchObject({ name: 'paul' })

      // The static plane's forwarder consumed the segment's change (its row
      // moved past it: its diff cannot see a write inside a deleted map), and
      // the ordinary repair is gone; the head's scan row is what is left.
      if (regime === 'rotated before') {
        const row = await readOrdinaryHeadRetirement(database.pool, key, 'object', segId)
        expect(sorted(row?.forwardedHeads ?? []), 'the forward advanced past her change').toEqual(sorted(A.getHeads(live.doc() as A.Doc<ObjShard>)))
      }
      const ordinary = await ordinaryEntry(key)
      expect(ordinary.result.skippedReason).toBe('summary_workspace')
      expect((await overlayClearScanStore(database.pool, key).load('object')).has(segId), 'the head keeps a scan row').toBe(true)
      // THE CLAIM: her edit is served.
      expect(await served(key, 'o1'), 'Marie\'s offline edit inside the cleared entry is served after the promotion')
        .toMatchObject({ name: 'hers' })
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // the dismissal rule and the clear-scan rule on the repair itself (`staticClearRepair.ts`). Marie edits TWO
  // fields of the cleared entry offline; what reaches the served row says
  // which of them the static repair wrote back.
  it.each(([
    // she declined the rename (an override row `dismissed`, that path,
    // that value): the rename stays out, her other field is still repaired.
    ['dismissed', { name: 'v1', description: 'hers too' }],
    // pass 10: her decision is still owed: nothing of the edit is
    // written, and the head's row does not move past it.
    ['pending', { name: 'v1', description: 'd' }],
    // The same, and the decision never comes: the window closes (her
    // source epoch is retired and its override rows are pruned, §3.8).
    ['pruned', { name: 'v1', description: 'd' }],
    // a head with no scan row had no starting point recorded — nothing
    // was promised for it, nothing is repaired.
    ['no scan row', { name: 'v1', description: 'd' }],
    // Deleted on the static plane after the promotion (a ModelMeta tombstone):
    // her edit inside the cleared entry does not bring it back (F7).
    ['deleted', undefined],
  ] as const).flatMap(([variant, expected]) => REGIMES.map((regime) => [variant, regime, expected] as const)))(
    'promoted, %s (%s): the static repair writes back only what the dismissal rule and the clear-scan rule allow', async (variant, regime, expected) => {
    const key = { landscapeId: `L-pcr-${slug(variant)}-${slug(regime)}`, versionId: 'V1' }
    const w = await provision(key, regime)
    const segId = String(w.seg.documentId)
    const segUrl = w.seg.url
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      expect(w.seg.doc()!.objects.o1).toBeUndefined()
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      if (variant === 'no scan row') {
        await database.pool.query('DELETE FROM read_model_overlay_clear_scans WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
          [key.landscapeId, key.versionId, segId])
      } else {
        await insertOverrides(database.pool, key, [{
          journalId: `journal-${variant}`, sourceDoc: segId, targetDoc: segId,
          override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
          currentHeadsAtForward: [], lateActors: await herSource(key, w),
        }])
        if (variant === 'dismissed') {
          await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
            WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
        }
      }
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      expect(await served(key, 'o1'), 'anti-void').toMatchObject({ name: 'v1', description: 'd' })
      if (variant === 'deleted') {
        const meta = await find<{ deletedObjectIds?: string[] }>(plane.repo, w.meta.url)
        meta.change((doc) => { if (!doc.deletedObjectIds) doc.deletedObjectIds = []; doc.deletedObjectIds.push('o1') })
        await plane.settle()
        expect(await served(key, 'o1'), 'control: the tombstone is served').toBeUndefined()
      }
      const rowBefore = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)

      const live = await find<ObjShard>(plane.repo, segUrl)
      live.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })))
      expect(live.doc()!.objects.o1, 'control: a write inside the deleted map').toBeUndefined()
      await plane.settle()
      if (expected === undefined) {
        expect(await served(key, 'o1'), 'a deleted entity stays deleted').toBeUndefined()
        const metaNow = (await find<Json>(plane.repo, w.meta.url)).doc()
        const head = await find<ObjShard>(plane.repo, readMetaUrl(metaNow, 'editsObjectShardUrl')!)
        expect(head.doc()!.objects?.o1, 'nothing was written for it into the static write head').toBeUndefined()
      } else {
        expect(await served(key, 'o1')).toMatchObject(expected)
      }
      const rowAfter = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
      if (variant === 'pending' || variant === 'pruned') {
        expect(rowAfter?.heads, 'the row stays before her held edit').toEqual(rowBefore?.heads)
        expect(Object.keys(rowAfter?.lateSeen ?? {}), 'the row records the parked edit').not.toHaveLength(0)
        await sheDecidesLater()
      } else if (variant === 'dismissed' || variant === 'deleted') {
        expect(sorted(rowAfter?.heads ?? []), 'the row moved past what was dealt with').toEqual(sorted(A.getHeads(live.doc() as A.Doc<ObjShard>)))
      } else {
        expect(rowAfter, 'no row is invented').toBeUndefined()
      }
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }

    /** The parked edit is not left for ever (
     * coordinator's option 1): while her decision is owed the reaper keeps
     * the segment; a resolve that ROLLS BACK owes nothing; the one that
     * commits owes the static pass, which writes what she did not decline
     * and empties `late_seen`, which ends the keep. */
    async function sheDecidesLater() {
      // The reaper, report only: only the parked repair keeps the segment
      // (its retention is moved to the past, and no floor).
      await database.pool.query(`UPDATE read_model_overlay_segments SET retain_until = now() - interval '1 day'
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`, [key.landscapeId, key.versionId, segId])
      const reap = () => runStaticPlaneReaper({ db: database.pool, storage, workspace: key, apply: false, record: false, floor: 0 })
      expect((await reap()).kept['clear-repair-held'], 'the reaper keeps the parked segment').toBe(1)
      const queue = async () => (await database.pool.query<{ revision: string; projected_revision: string }>(
        'SELECT revision, projected_revision FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3',
        [key.landscapeId, key.versionId, segId])).rows[0]
      const queueBefore = await queue()
      expect(queueBefore, 'the pass that parked it was acknowledged').toBeDefined()
      expect(queueBefore!.revision).toBe(queueBefore!.projected_revision)
      const overrideId = (await database.pool.query<{ id: string }>(
        'SELECT id FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2', [key.landscapeId, key.versionId])).rows[0]!.id
      const decide = async (outcome: 'COMMIT' | 'ROLLBACK') => {
        const client = await database.pool.connect()
        try {
          await client.query('BEGIN')
          expect(await resolveOverrides(client, key, { batchId: randomUUID(), reapplied: [], dismissed: [overrideId] }, 'marie'))
            .toMatchObject({ dismissed: 1 })
          await client.query(outcome)
        } finally {
          client.release()
        }
      }
      if (variant === 'pruned') {
        // The prune owes the pass too: with no override row left, nothing of
        // her edit is declined any more, and the whole of it is written.
        await database.pool.query(`INSERT INTO read_model_model_epoch_docs
          (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
          VALUES ($1, $2, $3, 0, 'base', 1, 'retired')`, [segId, key.landscapeId, key.versionId])
        expect(await pruneOverridesOfRetiredSources(database.pool, key)).toBe(1)
        await plane!.settle()
        const pruned = await queue()
        expect(Number(pruned!.revision), 'the prune owed a pass').toBeGreaterThan(Number(queueBefore!.revision))
        expect(await served(key, 'o1')).toMatchObject({ name: 'hers', description: 'hers too' })
        expect((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}).toEqual({})
        expect((await reap()).kept['clear-repair-held']).toBeUndefined()
        return
      }
      // Rolled back: nothing is owed, and her row is still pending.
      await decide('ROLLBACK')
      expect(await queue(), 'a rolled-back resolve owes nothing').toEqual(queueBefore)
      expect((await database.pool.query('SELECT state FROM read_model_model_epoch_overrides WHERE id = $1', [overrideId])).rows[0])
        .toMatchObject({ state: 'pending' })
      // Committed: the pass is owed by the resolve itself (no new change to
      // the segment), runs, and writes the field she did not decline.
      await decide('COMMIT')
      await plane!.settle()
      const after = await queue()
      expect(Number(after!.revision), 'the resolve owed a pass').toBeGreaterThan(Number(queueBefore!.revision))
      expect(after!.projected_revision, 'and it ran').toBe(after!.revision)
      expect(await served(key, 'o1'), 'her other field, now that she decided').toMatchObject({ name: 'v1', description: 'hers too' })
      const row = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
      expect(row?.lateSeen ?? {}, 'late_seen emptied').toEqual({})
      expect((await reap()).kept['clear-repair-held'], 'the keep ends with it').toBeUndefined()
    }
  }, 90_000)

  it.each(REGIMES)('promoted under grace (%s): the ordinary pass saw the edit and held it for the grace when the promotion happened — it is served', async (regime) => {
    const key = { landscapeId: `L-pcr-grace-${slug(regime)}`, versionId: 'V1' }
    const w = await provision(key, regime)
    const segId = String(w.seg.documentId)
    const segUrl = w.seg.url
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      await ordinaryPass(key, w, DEFAULT_REMATERIALIZE_GRACE_MS)
      expect(w.seg.doc()!.objects.o1).toBeUndefined()
      w.seg.update((doc) => A.merge(doc, marieEdits(w.marie)))
      await w.repo.flush()
      // The pass sees it, and holds it: first sighting now, the grace is a day.
      const held = await ordinaryPass(key, w, DEFAULT_REMATERIALIZE_GRACE_MS)
      expect(held.objectsRematerialized).toBeUndefined()
      expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}))
        .not.toHaveLength(0)
      expect(await effective(w.repo, w.meta, 'o1')).toMatchObject({ name: 'v1' })

      if (regime === 'rotated before') await forwardLikeTheOrdinaryProjector()
      const accepted = await promote(key, w.repo)
      expect(accepted.blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)

      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      const live = await find<ObjShard>(plane.repo, segUrl)
      expect(live.doc()!.objects.o1).toBeUndefined()
      // The grace elapses; the ordinary pass is the only repairer, and it steps aside.
      const ordinary = await ordinaryEntry(key)
      expect(ordinary.result.skippedReason).toBe('summary_workspace')
      expect(await served(key, 'o1'), 'anti-void: the static plane serves o1').toBeDefined()
      // THE CLAIM: her edit is served.
      expect(await served(key, 'o1'), 'Marie\'s held edit inside the cleared entry is served after the promotion')
        .toMatchObject({ name: 'hers' })
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }

    /** With a retirement row: unforwarded, the head's row refuses the
     * promotion (`pending`); the ordinary projector's forwarder then runs on
     * the head's change, as it does in production — the plan is empty (no
     * patch inside a deleted map), nothing is written, and the row advances
     * past her change, which lets the promotion through. */
    async function forwardLikeTheOrdinaryProjector() {
      const refused = await promote(key, w.repo)
      expect(refused.blockers.map((blocker) => blocker.code)).toEqual(['ordinary-head-retirements'])
      const metaNow = w.meta.doc()
      const headUrl = readMetaUrl(metaNow, 'editsObjectShardUrl')!
      expect(idOf(headUrl)).not.toBe(segId)
      const outcome = await forwardRetiredHead({
        db: database.pool, key, collection: 'object',
        retired: { documentId: w.seg.documentId, doc: () => w.seg.doc() },
        current: async () => {
          const target = await find<Json>(w.repo, headUrl)
          return { documentId: target.documentId, doc: () => target.doc(), change: (callback) => { target.change((doc) => callback(doc)) } }
        },
        servedElsewhere: async () => new Map(),
        tombstones: () => new Set(),
        mayWrite: () => true,
        assertAuthority: async () => undefined,
        flush: (ids: DocumentId[]) => w.repo.flush(ids),
        commit: async (write) => { await withProtocolFixture(database.pool, (client) => write(client)) },
        log: () => undefined,
      })
      expect(outcome).toBe('forwarded')
      expect((await find<ObjShard>(w.repo, headUrl)).doc()!.objects?.o1, 'the forward wrote nothing').toBeUndefined()
    }
  }, 90_000)

  // OWNERSHIP LOST between the pass's start and the write (coordinator, B1
  // mutant F8). Nothing else fences this write: the storage adapter's
  // fencing token fences the CHUNK SAVE (`automergeStorage.ts`), not the
  // in-memory change a synced peer can receive, and it knows nothing of the
  // pass epoch (`passMayWrite`) or of a head that stopped being current. So
  // the module's own check, read right before the change, is the fence: a
  // stub ownership flips while the repair resolves the write head (its last
  // await before the change). Then, as the control, the same call with
  // ownership kept writes her edit.
  it('ownership lost between the start and the write: the repair writes nothing and does not move the row — and with ownership kept it writes', async () => {
    const key = { landscapeId: 'L-pcr-ownership', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      const servedBefore = await effective(w.repo, w.meta, 'o1')
      expect(servedBefore, 'anti-void').toMatchObject({ name: 'v1' })
      w.seg.update((doc) => A.merge(doc, marieEdits(w.marie)))
      expect(w.seg.doc()!.objects.o1, 'control: a write inside the deleted map').toBeUndefined()
      const head = await find<ObjShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsObjectShardUrl')!)
      expect(String(head.documentId)).not.toBe(segId)
      const rowBefore = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
      expect(rowBefore, 'the clear recorded the starting point').toBeDefined()

      let owned = true
      const repair = (loseOwnership: boolean) => repairClearedEntriesOfRetiredHead({
        db: database.pool, key, collection: 'object',
        retired: { documentId: segId, doc: () => w.seg.doc() },
        current: async () => {
          if (loseOwnership) owned = false
          return {
            documentId: String(head.documentId),
            doc: () => head.doc(),
            change: (callback, message) => { head.change((doc) => callback(doc as unknown as Record<string, unknown>), { message }) },
          }
        },
        servedValue: async (ids) => new Map(ids.filter((id) => id === 'o1').map((id) => [id, { ...servedBefore! } as Record<string, unknown>])),
        tombstones: () => new Set(),
        mayWrite: () => owned,
        flush: (ids) => w.repo.flush(ids as DocumentId[]),
        saveScan: async (scan) => { await overlayClearScanStore(database.pool, key).save('object', [scan]); return true },
      })

      const headsBefore = sorted(A.getHeads(head.doc() as A.Doc<ObjShard>))
      expect(await repair(true)).toEqual({ kind: 'not-owner' })
      expect(sorted(A.getHeads(head.doc() as A.Doc<ObjShard>)), 'nothing was written into the write head').toEqual(headsBefore)
      expect(head.doc()!.objects?.o1).toBeUndefined()
      expect((await overlayClearScanStore(database.pool, key).load('object')).get(segId), 'the row did not move: still owed')
        .toEqual(rowBefore)

      owned = true
      expect(await repair(false)).toMatchObject({ kind: 'scanned', written: 1 })
      expect(head.doc()!.objects?.o1, 'control: with ownership kept, her edit is written').toMatchObject({ name: 'hers' })
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  // A BROWSER WRITE ON THE WRITE HEAD DURING THE REPAIR'S AWAITS (correctness
  // and architect lenses, B1 fix review): the repair reads what the head holds,
  // awaits what is served elsewhere, then writes. Paul writes the whole entity
  // into the write head during that await, as a browser does. What is written
  // must be computed from the head as it is AT the change: her field over his
  // entity, never the served value folded back over his.
  it('a browser write that lands on the write head during the repair is kept: the repair writes her field over it, not over a stale copy', async () => {
    const key = { landscapeId: 'L-pcr-race', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      const servedBefore = await effective(w.repo, w.meta, 'o1')
      expect(servedBefore, 'anti-void').toMatchObject({ name: 'v1', description: 'd' })
      w.seg.update((doc) => A.merge(doc, marieEdits(w.marie)))
      const head = await find<ObjShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsObjectShardUrl')!)
      expect(head.doc()!.objects?.o1, 'control: the head does not hold o1, so the repair awaits what is served').toBeUndefined()

      const outcome = await repairClearedEntriesOfRetiredHead({
        db: database.pool, key, collection: 'object',
        retired: { documentId: segId, doc: () => w.seg.doc() },
        current: async () => ({
          documentId: String(head.documentId),
          doc: () => head.doc(),
          change: (callback, message) => { head.change((doc) => callback(doc as unknown as Record<string, unknown>), { message }) },
        }),
        servedValue: async (ids) => {
          // Paul, during the await: the whole entity, his description.
          head.change((doc) => {
            if (!doc.objects) doc.objects = {}
            doc.objects.o1 = { ...(servedBefore as Obj), description: 'paul' }
          })
          return new Map(ids.filter((id) => id === 'o1').map((id) => [id, { ...servedBefore! } as Record<string, unknown>]))
        },
        tombstones: () => new Set(),
        mayWrite: () => true,
        flush: (ids) => w.repo.flush(ids as DocumentId[]),
        saveScan: async (scan) => { await overlayClearScanStore(database.pool, key).save('object', [scan]); return true },
      })
      expect(outcome).toMatchObject({ kind: 'scanned', written: 1 })
      expect(head.doc()!.objects?.o1, 'her name, and his description kept').toMatchObject({ name: 'hers', description: 'paul' })
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)


  // A SAVE THAT FAILS FOR A NON-FENCE REASON (coordinator; QA lens Q19). The
  // repair parks her edit (a pending decision) and its scan save yields on a
  // lock timeout, the fence still held. The pass must NOT be acknowledged: an
  // acknowledgement there would drop the record of the parked edit
  // (`late_seen`), which is what the reaper keeps the segment for and what
  // the resolve queues a pass for — a silent loss. Owed, the pass reruns and
  // records it.
  it('promoted, a parked edit whose scan save yields on a lock timeout: the pass is not acknowledged, and the rerun records the parked edit', async () => {
    const key = { landscapeId: 'L-pcr-save-yield', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-save-yield', sourceDoc: segId, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      const live = await find<ObjShard>(plane.repo, w.seg.url)
      plane.failNextScanSave()
      live.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => { d.objects.o1!.name = 'hers' })))
      await plane.settle()
      expect(plane.scanSaveFailures(), 'control: the injected failure fired').toBe(1)
      const row = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
      expect(Object.keys(row?.lateSeen ?? {}), 'the rerun recorded the parked edit').not.toHaveLength(0)
      expect(await served(key, 'o1'), 'nothing of it written while her decision is owed').toMatchObject({ name: 'v1' })
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // HER DECISION LANDS DURING THE PASS THAT PARKS HER EDIT (correctness lens,
  // extended fix, B2). The repair reads her decision pending; she resolves
  // before its save: the resolve finds no parked edit yet (`late_seen`
  // empty), so it owes nothing. The parked save must see the decision and owe
  // the pass itself, or the edit stays parked with nothing to wake it.
  it('promoted, her decision commits between the repair\'s read and its parked save: the pass is owed anyway, and her other field is served', async () => {
    const key = { landscapeId: 'L-pcr-decide-mid-pass', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-mid-pass', sourceDoc: segId, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      const overrideId = (await database.pool.query<{ id: string }>(
        'SELECT id FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2', [key.landscapeId, key.versionId])).rows[0]!.id
      // The offer of an element held twice holds no late write back.
      await insertOverrides(database.pool, key, [{
        journalId: `${DUPLICATE_JOURNAL}mid-pass`, sourceDoc: segId, targetDoc: segId,
        override: { target: ['objects', 'o1', 'type'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: [],
      }])
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      let decided = 0
      plane.beforeScanSave(async () => {
        const client = await database.pool.connect()
        try {
          await client.query('BEGIN')
          await resolveOverrides(client, key, { batchId: randomUUID(), reapplied: [], dismissed: [overrideId] }, 'marie')
          await client.query('COMMIT')
          decided += 1
        } finally {
          client.release()
        }
      })
      const live = await find<ObjShard>(plane.repo, w.seg.url)
      live.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })))
      await plane.settle()
      expect(decided, 'control: her decision committed during the pass').toBe(1)
      expect(await served(key, 'o1'), 'the name she dismissed stays out; her description is served')
        .toMatchObject({ name: 'v1', description: 'hers too' })
      expect((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}, 'nothing left parked').toEqual({})
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // A RESOLVE THAT ONLY RE-APPLIES OWES THE PARKED EDIT ITS PASS (QA lens on
  // 1', M20; the gap left open by earlier rounds). Her edit is parked on a
  // pending row; the pass ends. She later RE-APPLIES that row (no dismissal):
  // nothing else changes on the static plane, so only the owed pass lets
  // the repair run again — and her parked edit is written.
  it('promoted, an edit parked on a pending row she later RE-APPLIES: the resolve owes the pass, and her edit is served', async () => {
    const key = { landscapeId: 'L-pcr-reapply-owes', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-reapply', sourceDoc: segId, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      const overrideId = (await database.pool.query<{ id: string }>(
        'SELECT id FROM read_model_model_epoch_overrides WHERE landscape_id = $1 AND version_id = $2', [key.landscapeId, key.versionId])).rows[0]!.id
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      const live = await find<ObjShard>(plane.repo, w.seg.url)
      live.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })))
      await plane.settle()
      expect(await served(key, 'o1'), 'control: parked, nothing of it').toMatchObject({ name: 'v1', description: 'd' })
      expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}), 'control: parked').not.toHaveLength(0)
      const client = await database.pool.connect()
      try {
        await client.query('BEGIN')
        await resolveOverrides(client, key, { batchId: randomUUID(), reapplied: [overrideId], dismissed: [] }, 'marie')
        await client.query('COMMIT')
      } finally {
        client.release()
      }
      await plane.settle()
      expect(await served(key, 'o1'), 'her edit, no longer held, is served').toMatchObject({ name: 'hers', description: 'hers too' })
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // THE PRUNE INSIDE THE GRACE (coordinator's reachability question on
  // "an edit first seen after its source was pruned"). The ordinary pass
  // holds a late edit for its grace WITHOUT reading her decisions
  // (`compaction.ts`, the grace branch: only an edit past its grace reaches
  // `declinedEdits`). Her write was dismissed; the source retires and its
  // rows are pruned while the edit is still in its grace; once the grace
  // ends, the pass reads no declined write. REPRODUCTION, red before a fix.
  it('the dismissal rule, the prune inside the ordinary grace (ordinary plane): a dismissed write held only by the grace stays out', async () => {
    const key = { landscapeId: 'L-pcr-d75-grace-prune', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const source = `old-epoch-source-${key.landscapeId}`
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-d75g-name', sourceDoc: source, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      w.seg.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })))
      await w.repo.flush()
      // Seen, and held for the grace (a day, as in production).
      await ordinaryPass(key, w, DEFAULT_REMATERIALIZE_GRACE_MS)
      expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}), 'control: held by the grace').not.toHaveLength(0)
      expect(await effective(w.repo, w.meta, 'o1'), 'nothing of it yet').toMatchObject({ name: 'v1', description: 'd' })
      // Inside the grace: the source retires, its rows are pruned.
      await database.pool.query(`INSERT INTO read_model_model_epoch_docs
        (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
        VALUES ($3, $1, $2, 0, 'base', 1, 'retired')`, [key.landscapeId, key.versionId, source])
      expect(await pruneOverridesOfRetiredSources(database.pool, key)).toBe(1)
      // The grace ends (the pass's grace set to 0 stands for the day gone by).
      await ordinaryPass(key, w, 0)
      expect(await effective(w.repo, w.meta, 'o1'), 'the dismissed name stays out; her description is written')
        .toMatchObject({ name: 'v1', description: 'hers too' })
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // A DISMISSED EDIT THAT WAS NOT PARKED, THEN THE PRUNE, THEN A LATER
  // CLEAR (coordinator, shape 4). Her name is dismissed and nothing is
  // pending: the pass writes her description and moves the row past her
  // change. The override rows are pruned. Then the entity, now living in the
  // write head, is folded and cleared AGAIN, and the repair runs over that
  // clear. Nothing may re-read her old change and write the dismissed name.
  it('the dismissal rule after the prune, an edit dismissed but not parked, then a later clear of the entity: the dismissed name stays out', async () => {
    const key = { landscapeId: 'L-pcr-d75-later-clear', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const source = `old-epoch-source-${key.landscapeId}`
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      await insertOverrides(database.pool, key, [{
        journalId: 'journal-d75lc-name', sourceDoc: source, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      w.seg.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })))
      await w.repo.flush()
      expect((await ordinaryPass(key, w, 0)).objectsRematerialized, 'control: her description written').toBe(1)
      expect(await effective(w.repo, w.meta, 'o1'), 'written but the dismissed name').toMatchObject({ name: 'v1', description: 'hers too' })
      expect((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}, 'not parked').toEqual({})
      await database.pool.query(`INSERT INTO read_model_model_epoch_docs
        (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
        VALUES ($3, $1, $2, 0, 'base', 1, 'retired')`, [key.landscapeId, key.versionId, source])
      expect(await pruneOverridesOfRetiredSources(database.pool, key)).toBe(1)
      // The later clear: the repair wrote o1 back where it lives (a base
      // shard), so it is cleared again only once a later edit copies it into
      // the write head — a colleague's — and a pass folds that (control).
      const head = await find<ObjShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsObjectShardUrl')!)
      head.change((d) => { if (!d.objects) d.objects = {}; d.objects.o1 = { id: 'o1', type: 'system', name: 'v1', description: 'paul later' } })
      await w.repo.flush()
      expect((await ordinaryPass(key, w, 0)).objectsFolded, 'control: the entity folded and cleared again').toBeGreaterThanOrEqual(1)
      expect(head.doc()!.objects?.o1, 'control: cleared from the head').toBeUndefined()
      // The repair passes after it, over both cleared segments.
      await ordinaryPass(key, w, 0)
      await ordinaryPass(key, w, 0)
      expect(await effective(w.repo, w.meta, 'o1'), 'the dismissed name never comes back').toMatchObject({ name: 'v1', description: 'paul later' })
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // the dismissal rule ACROSS THE PRUNE (coordinator, on the architect's point): a field she
  // DISMISSED, in an edit held by another field's pending decision; then the
  // override rows are pruned (her source epoch retired, §3.8); then the repair
  // pass runs. The dismissed value must stay out, and a colleague's value on
  // that field must stay too — on BOTH planes.
  it.each([
    ['ordinary', 'alone'], ['ordinary', 'with a colleague'],
    ['static', 'alone'], ['static', 'with a colleague'],
  ] as const)('the dismissal rule across the prune (%s plane, %s): a dismissed field of a held edit stays out after its override rows are pruned', async (plane, colleague) => {
    const key = { landscapeId: `L-pcr-d75prune-${plane}-${slug(colleague)}`, versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    let staticSide: Awaited<ReturnType<typeof staticPlane>> | undefined
    const expectedName = colleague === 'alone' ? 'v1' : 'paul'
    // The epoch document ids are global (their primary key): one per case.
    const source = `old-epoch-source-${key.landscapeId}`
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      // Her name was declined in an earlier epoch batch (dismissed, that
      // value); her description's decision is still owed (pending).
      await insertOverrides(database.pool, key, [
        { journalId: 'journal-d75p-name', sourceDoc: source, targetDoc: segId,
          override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
          currentHeadsAtForward: [], lateActors: await herSource(key, w) },
        { journalId: 'journal-d75p-description', sourceDoc: source, targetDoc: segId,
          override: { target: ['objects', 'o1', 'description'], late: 'hers too', current: 'd', reason: 'leaf' },
          currentHeadsAtForward: [], lateActors: await herSource(key, w) },
      ])
      await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2 AND journal_id = 'journal-d75p-name'`, [key.landscapeId, key.versionId])
      const herEdit = marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })
      const prune = async () => {
        await database.pool.query(`INSERT INTO read_model_model_epoch_docs
          (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
          VALUES ($3, $1, $2, 0, 'base', 1, 'retired')`, [key.landscapeId, key.versionId, source])
        expect(await pruneOverridesOfRetiredSources(database.pool, key), 'both rows pruned').toBe(2)
      }

      if (plane === 'ordinary') {
        if (colleague !== 'alone') {
          const head = await find<ObjShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsObjectShardUrl')!)
          head.change((d) => { if (!d.objects) d.objects = {}; d.objects.o1 = { id: 'o1', type: 'system', name: 'paul', description: 'd' } })
        }
        w.seg.update((doc) => A.merge(doc, herEdit))
        await w.repo.flush()
        await ordinaryPass(key, w, 0)
        expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}), 'held').not.toHaveLength(0)
        expect(await effective(w.repo, w.meta, 'o1'), 'nothing of it yet').toMatchObject({ name: expectedName, description: 'd' })
        await prune()
        await ordinaryPass(key, w, 0)
        expect(await effective(w.repo, w.meta, 'o1'), 'the dismissed name stays out; her description is written')
          .toMatchObject({ name: expectedName, description: 'hers too' })
      } else {
        expect((await promote(key, w.repo)).blockers).toEqual([])
        await w.repo.flush()
        await w.repo.shutdown().catch(() => undefined)
        staticSide = await staticPlane(key, w.rootUrl)
        await staticSide.settle()
        if (colleague !== 'alone') {
          const metaNow = (await find<Json>(staticSide.repo, w.meta.url)).doc()
          const head = await find<ObjShard>(staticSide.repo, readMetaUrl(metaNow, 'editsObjectShardUrl')!)
          head.change((d) => { if (!d.objects) d.objects = {}; d.objects.o1 = { id: 'o1', type: 'system', name: 'paul', description: 'd' } })
          await staticSide.settle()
        }
        const live = await find<ObjShard>(staticSide.repo, w.seg.url)
        live.update((doc) => A.merge(doc, herEdit))
        await staticSide.settle()
        expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}), 'held').not.toHaveLength(0)
        expect(await served(key, 'o1'), 'nothing of it yet').toMatchObject({ name: expectedName, description: 'd' })
        await prune()
        await staticSide.settle()
        expect(await served(key, 'o1'), 'the dismissed name stays out; her description is written')
          .toMatchObject({ name: expectedName, description: 'hers too' })
      }
    } finally {
      await staticSide?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // A SCAN ROW FOR A SEGMENT THE STATIC PLANE DOES NOT LIST (correctness
  // lens, extended fix, B1). The ordinary pass keeps a scan row for a segment
  // a fold took out of ModelMeta; the promotion's allow-list drops a segment
  // past its retention. Neither the promotion nor a resolve may queue such a
  // document: the projector never consumes it, and `awaitStaticProjection`
  // would wait on it for good. The listed segment is still queued (control).
  it('a scan row for a segment the static plane does not list is never queued, by the promotion or by a resolve; the listed segment is', async () => {
    const key = { landscapeId: 'L-pcr-unlisted', versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const unlisted = `unlisted-${randomUUID()}`
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      await database.pool.query(
        `INSERT INTO read_model_overlay_clear_scans (landscape_id, version_id, collection, document_id, scanned_heads, late_seen, done_changes, updated_at)
         VALUES ($1, $2, 'object', $3, '{}', '{"h": 1}'::jsonb, '{}', now())`,
        [key.landscapeId, key.versionId, unlisted])
      expect((await promote(key, w.repo)).blockers).toEqual([])
      const queued = async () => (await database.pool.query<{ document_id: string }>(
        `SELECT document_id FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])).rows.map((row) => row.document_id)
      expect(await queued(), 'control: the listed segment is enrolled').toContain(segId)
      expect(await queued(), 'the promotion did not queue the unlisted one').not.toContain(unlisted)
      expect(await owePassToParkedClearEdits(database.pool, key), 'a resolve owes it nothing').toBe(0)
      expect(await queued()).not.toContain(unlisted)
      // Control for the resolve: the same row on the LISTED segment is owed.
      await database.pool.query(
        `UPDATE read_model_overlay_clear_scans SET late_seen = '{"h": 1}'::jsonb
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
        [key.landscapeId, key.versionId, segId])
      expect(await owePassToParkedClearEdits(database.pool, key), 'control: the listed parked segment is owed').toBe(1)
    } finally {
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // THE PRUNE BETWEEN THE OVERRIDE READ AND THE PARKED SAVE (coordinator,
  // option 2). The pass reads her decisions — name dismissed, description
  // pending — and parks the edit; before its save, her source retires and the
  // prune deletes both rows (no parked row exists yet for anything to see).
  // The dismissal the pass read is recorded with the parking, so the next
  // pass, finding no override row at all, still keeps the dismissed name out.
  it.each(['ordinary', 'static'] as const)('the dismissal rule, the prune commits between the override read and the parked save (%s plane): the dismissed value stays out', async (plane) => {
    const key = { landscapeId: `L-pcr-d75race-${plane}`, versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const source = `old-epoch-source-${key.landscapeId}`
    let staticSide: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      await insertOverrides(database.pool, key, [
        { journalId: 'journal-d75r-name', sourceDoc: source, targetDoc: segId,
          override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
          currentHeadsAtForward: [], lateActors: await herSource(key, w) },
        { journalId: 'journal-d75r-description', sourceDoc: source, targetDoc: segId,
          override: { target: ['objects', 'o1', 'description'], late: 'hers too', current: 'd', reason: 'leaf' },
          currentHeadsAtForward: [], lateActors: await herSource(key, w) },
      ])
      await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2 AND journal_id = 'journal-d75r-name'`, [key.landscapeId, key.versionId])
      const herEdit = marieWrites(key, w, 'b-marie', (d) => {
        d.objects.o1!.name = 'hers'
        d.objects.o1!.description = 'hers too'
      })
      let pruned = 0
      const prune = async () => {
        await database.pool.query(`INSERT INTO read_model_model_epoch_docs
          (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
          VALUES ($3, $1, $2, 0, 'base', 1, 'retired')`, [key.landscapeId, key.versionId, source])
        pruned = await pruneOverridesOfRetiredSources(database.pool, key)
      }
      if (plane === 'ordinary') {
        w.seg.update((doc) => A.merge(doc, herEdit))
        await w.repo.flush()
        await ordinaryPass(key, w, 0, prune)
        expect(pruned, 'control: the prune ran inside the parking pass, both rows').toBe(2)
        const row = (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
        expect(Object.keys(row?.lateSeen ?? {}), 'parked').not.toHaveLength(0)
        expect(await dismissalsOf(key), 'the prune moved her dismissal to the record').toMatchObject([{ entity_id: 'o1', path: ['objects', 'o1', 'name'], late_value: 'hers' }])
        await ordinaryPass(key, w, 0)
        expect(await effective(w.repo, w.meta, 'o1'), 'the dismissed name stays out; her description is written')
          .toMatchObject({ name: 'v1', description: 'hers too' })
      } else {
        expect((await promote(key, w.repo)).blockers).toEqual([])
        await w.repo.flush()
        await w.repo.shutdown().catch(() => undefined)
        staticSide = await staticPlane(key, w.rootUrl)
        await staticSide.settle()
        staticSide.beforeScanSave(prune)
        const live = await find<ObjShard>(staticSide.repo, w.seg.url)
        live.update((doc) => A.merge(doc, herEdit))
        await staticSide.settle()
        expect(pruned, 'control: the prune ran inside the parking pass, both rows').toBe(2)
        expect(await served(key, 'o1'), 'the dismissed name stays out; her description is served')
          .toMatchObject({ name: 'v1', description: 'hers too' })
        expect((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}, 'nothing left parked').toEqual({})
      }
    } finally {
      await staticSide?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // THE DISMISSAL RULE'S PERMANENT RECORD (coordinator, 2026-12-14, option 1, then 1'). The
  // prune MOVES a dismissed row into `read_model_model_epoch_dismissals` in
  // one statement, and `declinedOverrideWrites` reads both in one statement.
  // One scenario on either plane: o1 cleared, her name 'hers' dismissed (and,
  // where asked, her description pending), her offline edit of both — written
  // through her REAL handles (`browserOf`): the source's actor in the override
  // rows, the overlay's in her edit, both recorded as hers unless the case
  // says otherwise (`map`).
  async function d75Scene(plane: 'ordinary' | 'static', name: string,
    opts: { pending?: boolean; graceHold?: boolean; map?: { source?: string | null; seg?: string | null } } = {}) {
    const key = { landscapeId: `L-pcr-rec-${plane}-${name}`, versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const source = `old-epoch-source-${key.landscapeId}`
    expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
    const her = browserOf(w.marie)
    const lateActors = her.writeSource((d) => {
      d.objects.o1!.name = 'hers'
      if (opts.pending) d.objects.o1!.description = 'hers too'
    })
    // Her tabs ask for their rows with every actor the profile wrote with.
    const sourceUser = opts.map?.source === undefined ? 'marie' : opts.map.source
    const segUser = opts.map?.seg === undefined ? 'marie' : opts.map.seg
    if (sourceUser) await overrideActorsOfUser(database.pool, key, sourceUser, [her.sourceActor()])
    if (segUser) await overrideActorsOfUser(database.pool, key, segUser, [her.segActor()])
    await insertOverrides(database.pool, key, [
      { journalId: `journal-${name}-name`, sourceDoc: source, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors },
      ...(opts.pending ? [{ journalId: `journal-${name}-description`, sourceDoc: source, targetDoc: segId,
        override: { target: ['objects', 'o1', 'description'], late: 'hers too', current: 'd', reason: 'leaf' as const },
        currentHeadsAtForward: [], lateActors }] : []),
    ])
    const decide = async (journal: string) => database.pool.query(`UPDATE read_model_model_epoch_overrides
      SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
      WHERE landscape_id = $1 AND version_id = $2 AND journal_id = $3`, [key.landscapeId, key.versionId, journal])
    await decide(`journal-${name}-name`)
    const herEdit = her.edit((d) => { d.objects.o1!.name = 'hers'; d.objects.o1!.description = 'hers too' }, 'b-marie')
    let pruned = 0
    const retire = async () => {
      await database.pool.query(`INSERT INTO read_model_model_epoch_docs
        (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
        VALUES ($3, $1, $2, 0, 'base', 1, 'retired') ON CONFLICT DO NOTHING`, [key.landscapeId, key.versionId, source])
      pruned += await pruneOverridesOfRetiredSources(database.pool, key)
    }
    let staticSide: Awaited<ReturnType<typeof staticPlane>> | undefined
    // The grace hold: delivered BEFORE any promotion, and held by the ordinary grace.
    if (opts.graceHold) {
      w.seg.update((doc) => A.merge(doc, herEdit))
      await w.repo.flush()
      await ordinaryPass(key, w, DEFAULT_REMATERIALIZE_GRACE_MS)
      expect(Object.keys((await overlayClearScanStore(database.pool, key).load('object')).get(segId)?.lateSeen ?? {}), 'control: held by the grace').not.toHaveLength(0)
      // The prune inside the grace, BEFORE any pass reads her decisions — on
      // the static plane, before the promotion's first static pass.
      await retire()
    }
    if (plane === 'static') {
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      staticSide = await staticPlane(key, w.rootUrl)
      await staticSide.settle()
    }
    const repo = staticSide?.repo ?? w.repo
    const deliver = async (change: A.Doc<ObjShard>) => {
      const live = await find<ObjShard>(repo, w.seg.url)
      live.update((doc) => A.merge(doc, change))
      await repo.flush()
    }
    const pass = async (afterDeclinedRead?: () => Promise<void>) => {
      if (staticSide) {
        if (afterDeclinedRead) staticSide.afterDeclinedRead(afterDeclinedRead)
        await staticSide.settle()
      } else {
        await ordinaryPass(key, w, 0, undefined, afterDeclinedRead)
      }
    }
    const value = async () => staticSide ? served(key, 'o1') : effective(w.repo, w.meta, 'o1')
    const colleague = async (doc: Obj) => {
      const metaNow = (await find<Json>(repo, w.meta.url)).doc()
      const head = await find<ObjShard>(repo, readMetaUrl(metaNow, 'editsObjectShardUrl')!)
      head.change((d) => { if (!d.objects) d.objects = {}; d.objects.o1 = doc })
      await repo.flush()
      if (staticSide) await staticSide.settle()
    }
    /** Another browser on the same stale copy (another tab of hers, or a
     * colleague's), its overlay actor recorded under `user` (none: unmapped). */
    const browser = async (user: string | null, stale: A.Doc<ObjShard> = w.marie) => {
      const other = browserOf(stale)
      if (user) await overrideActorsOfUser(database.pool, key, user, [other.segActor()])
      return other
    }
    return {
      key, w, segId, her, lateActors, herEdit, deliver, pass, value, retire, decide, colleague, browser, pruned: () => pruned,
      stop: async () => { await staticSide?.stop(); await w.repo.shutdown().catch(() => undefined) },
    }
  }

  const PLANES = ['ordinary', 'static'] as const

  // THE FIXTURE GUARD (coordinator, 1' condition 1): her source handle and
  // her overlay handle are two handles of one page, so two actors. A fixture
  // giving both one actor would let an actor match pass for a user match.
  it('the dismissal rule fixture guard: her source handle and her overlay handle have different actors, linked only by her user', async () => {
    const t = await d75Scene('ordinary', 'guard')
    try {
      expect(t.her.sourceActor(), 'two handles, two actors').not.toBe(t.her.segActor())
      expect(t.lateActors, 'the override row names the SOURCE handle only').toEqual([t.her.sourceActor()])
      expect(t.lateActors).not.toContain(t.her.segActor())
      const herChange = A.getChanges(t.w.marie as A.Doc<unknown>, t.herEdit as A.Doc<unknown>).map((raw) => A.decodeChange(raw).actor)
      expect(herChange, 'her edit was made by the OVERLAY handle').toEqual([t.her.segActor()])
      const declined = await declinedOverrideWrites(database.pool, t.key, 'object', ['o1'])
      expect(declined.get('o1'), 'the dismissal is known by her USER').toEqual([{ path: ['name'], value: 'hers', users: ['marie'] }])
    } finally { await t.stop() }
  }, 90_000)

  // The three delays between her edit's arrival and the first pass that reads
  // her decisions, a prune inside each (coordinator, item 6).
  it.each(PLANES)('the dismissal record (%s plane), a pass delayed past the prune (the daily pass not yet run; a static backlog): the dismissed name stays out', async (plane) => {
    const t = await d75Scene(plane, 'delayed')
    try {
      await t.deliver(t.herEdit)
      await t.retire()
      expect(t.pruned(), 'control: pruned before any pass read her decisions').toBe(1)
      expect(await dismissalsOf(t.key)).toEqual([{ entity_id: 'o1', path: ['objects', 'o1', 'name'], late_value: 'hers', late_actors: t.lateActors }])
      await t.pass()
      expect(await t.value(), 'the dismissed name stays out; her description is written').toMatchObject({ name: 'v1', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  it.each(PLANES)('the dismissal record (%s plane), the prune inside the ordinary grace hold: the dismissed name stays out', async (plane) => {
    const t = await d75Scene(plane, 'grace', { graceHold: true })
    try {
      await t.retire()
      expect(t.pruned()).toBe(1)
      await t.pass()
      expect(await t.value(), 'the dismissed name stays out; her description is written').toMatchObject({ name: 'v1', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  // The read race (item 3): the prune commits right after the repair's first
  // read of her decisions. Read in ONE statement, the dismissal is in it.
  it.each(PLANES)('the dismissal record (%s plane), the prune commits during the read of her decisions: the dismissed name stays out', async (plane) => {
    const t = await d75Scene(plane, 'read-race')
    try {
      await t.deliver(t.herEdit)
      await t.pass(t.retire)
      expect(t.pruned(), 'control: the prune ran inside that pass, after its read').toBe(1)
      expect(await t.value()).toMatchObject({ name: 'v1', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  // The architect lens's order: parked on a pending field, THEN she dismisses
  // it, THEN the prune, before the next pass reads anything.
  it.each(PLANES)('the dismissal record (%s plane), parked on a pending field, then dismissed, then pruned before the next pass: both dismissals stay out', async (plane) => {
    const t = await d75Scene(plane, 'pending-then-dismissed', { pending: true })
    try {
      await t.deliver(t.herEdit)
      await t.pass()
      expect(await t.value(), 'parked: nothing of it').toMatchObject({ name: 'v1', description: 'd' })
      await t.decide(`journal-pending-then-dismissed-description`)
      await t.retire()
      expect(t.pruned()).toBe(2)
      await t.pass()
      expect(await t.value(), 'neither dismissed field comes back').toMatchObject({ name: 'v1', description: 'd' })
    } finally { await t.stop() }
  }, 90_000)

  // THE CORE OF 1' (condition 2): her two handles' actors are declined
  // TOGETHER through the user her tabs recorded them under. Control: the
  // same overlay actor recorded under another user is a new write.
  it.each(PLANES.flatMap((plane) => (['marie', 'someone else'] as const).map((segUser) => [plane, segUser] as const)))(
    'the dismissal rule by user (%s plane), her overlay handle recorded as %s: declined only when it is hers', async (plane, segUser) => {
    const t = await d75Scene(plane, `user-${slug(segUser)}`, { map: { seg: segUser } })
    try {
      await t.deliver(t.herEdit)
      await t.retire()
      await t.pass()
      expect(await t.value()).toMatchObject({ name: segUser === 'marie' ? 'v1' : 'hers', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  // the owner decision's scope (condition 6): a COLLEAGUE's same value is a new write; her
  // own same value, from any tab, stays declined (the recorded residual).
  it.each(PLANES)('the dismissal rule by user (%s plane), after the prune: Paul\'s offline edit to the SAME value is written', async (plane) => {
    const t = await d75Scene(plane, 'paul-same')
    try {
      await t.retire()
      const paul = await t.browser('paul')
      await t.deliver(paul.edit((d) => { d.objects.o1!.name = 'hers' }, 'b-paul'))
      await t.pass()
      expect(await t.value(), 'his write, though its value is the one she dismissed').toMatchObject({ name: 'hers' })
    } finally { await t.stop() }
  }, 90_000)

  it.each(PLANES)('the dismissal rule by user (%s plane), RESIDUAL: her same value again from ANOTHER tab of hers stays declined', async (plane) => {
    const t = await d75Scene(plane, 'her-other-tab')
    try {
      await t.retire()
      const tab = await t.browser('marie')
      expect(tab.segActor(), 'control: another handle, another actor').not.toBe(t.her.segActor())
      await t.deliver(tab.edit((d) => { d.objects.o1!.name = 'hers' }, 'b-marie-tab'))
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'v1' })
    } finally { await t.stop() }
  }, 90_000)

  // The SAFE fallback (condition 3): unmapped on either side declines.
  it.each(PLANES.flatMap((plane) => (['writer', 'dismissal'] as const).map((side) => [plane, side] as const)))(
    'the dismissal rule by user (%s plane), the %s side unmapped: the same value falls back to value only, declined', async (plane, side) => {
    const t = await d75Scene(plane, `unmapped-${side}`, side === 'dismissal' ? { map: { source: null } } : {})
    try {
      await t.retire()
      const paul = await t.browser(side === 'writer' ? null : 'paul')
      await t.deliver(paul.edit((d) => { d.objects.o1!.name = 'hers' }, 'b-paul'))
      await t.pass()
      expect(await t.value(), 'never written back while who wrote it is unknown').toMatchObject({ name: 'v1' })
    } finally { await t.stop() }
  }, 90_000)

  // THE FIELD'S WRITER (condition 4): the batch the repair reads also carries
  // her dismissed change; who wrote the field is read from the winning op.
  it.each(PLANES)('the dismissal rule by user (%s plane), her dismissed change and another tab\'s later change to another field in one batch: the name stays out', async (plane) => {
    const t = await d75Scene(plane, 'batch-other-field')
    try {
      const tab = await t.browser('marie', t.herEdit)
      await t.deliver(tab.edit((d) => { d.objects.o1!.description = 'hers, later' }, 'b-marie-tab'))
      await t.retire()
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'v1', description: 'hers, later' })
    } finally { await t.stop() }
  }, 90_000)

  it.each(PLANES)('the dismissal rule by user (%s plane), her dismissed change and Paul\'s later same value on that field in one batch: his write is written', async (plane) => {
    const t = await d75Scene(plane, 'batch-paul-over')
    try {
      const paul = await t.browser('paul', t.herEdit)
      await t.deliver(paul.edit((d) => { d.objects.o1!.name = 'hers' }, 'b-paul'))
      await t.retire()
      await t.pass()
      expect(await t.value(), 'the field\'s writer is Paul, whose write it is').toMatchObject({ name: 'hers', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  // THE WRITER OF A CONTAINER (correctness lens on 1', B1): a list or a map is
  // edited IN PLACE, so its own id names only its creator. Bob, offline on
  // the stale copy, makes a container in o1; Marie's copy has it (synced
  // between their tabs), and she edits INSIDE it and dismisses that value.
  // The container's writers are everyone who wrote inside it — hers
  // included: the field holding her dismissed value stays out (declined as a
  // whole, Bob's part with it — the dismissal rule is by path and value).
  //  - `list`: she pushes an element (a new text object: her op makes it);
  //  - `map`: she sets a NUMBER inside his map (no object of hers — a
  //    waypoint dragged: only the op inside it names her).
  const CONTAINER_SHAPES = {
    list: {
      make: (d: ObjShard) => { d.objects.o1!.tags = ['a', 'b'] },
      mine: (d: ObjShard) => { d.objects.o1!.tags!.push('marie') },
      target: 'tags', late: ['a', 'b', 'marie'], current: ['a', 'b'], reason: 'sequence-replaced' as const,
      stayedOut: (value: Obj | undefined) => !(value?.tags ?? []).includes('marie'),
    },
    map: {
      make: (d: ObjShard) => { d.objects.o1!.pos = { x: 1, y: 1 } },
      mine: (d: ObjShard) => { d.objects.o1!.pos!.x = 5 },
      target: 'pos', late: { x: 5, y: 1 }, current: { x: 1, y: 1 }, reason: 'leaf' as const,
      stayedOut: (value: Obj | undefined) => value?.pos?.x !== 5,
    },
  }
  it.each(PLANES.flatMap((plane) => (['list', 'map'] as const).map((shape) => [plane, shape] as const)))(
    'the dismissal rule by user (%s plane), her in-place edit inside a %s a colleague made, dismissed: it stays out', async (plane, shape) => {
    const s = CONTAINER_SHAPES[shape]
    const key = { landscapeId: `L-pcr-${shape}-${plane}`, versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    const segId = String(w.seg.documentId)
    const source = `old-epoch-source-${key.landscapeId}`
    let staticSide: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      const bob = browserOf(w.marie)
      const bobDoc = bob.edit(s.make, 'b-bob')
      await overrideActorsOfUser(database.pool, key, 'bob', [bob.segActor()])
      const her = browserOf(A.merge(A.clone(w.marie), bobDoc))
      const lateActors = her.writeSource(s.mine)
      await overrideActorsOfUser(database.pool, key, 'marie', [her.sourceActor(), her.segActor()])
      await insertOverrides(database.pool, key, [{ journalId: `journal-${shape}-${plane}`, sourceDoc: source, targetDoc: segId,
        override: { target: ['objects', 'o1', s.target], late: s.late, current: s.current, reason: s.reason },
        currentHeadsAtForward: [], lateActors }])
      await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now(), resolved_by = 'marie'
        WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
      const herEdit = her.edit((d) => { s.mine(d); d.objects.o1!.description = 'hers too' }, 'b-marie')
      if (plane === 'static') {
        expect((await promote(key, w.repo)).blockers).toEqual([])
        await w.repo.flush()
        await w.repo.shutdown().catch(() => undefined)
        staticSide = await staticPlane(key, w.rootUrl)
        await staticSide.settle()
      }
      const repo = staticSide?.repo ?? w.repo
      const live = await find<ObjShard>(repo, w.seg.url)
      live.update((doc) => A.merge(doc, herEdit))
      await repo.flush()
      if (staticSide) await staticSide.settle()
      else await ordinaryPass(key, w, 0)
      const value = staticSide ? await served(key, 'o1') : await effective(w.repo, w.meta, 'o1')
      expect(value, 'control: her other field is written').toMatchObject({ description: 'hers too' })
      expect(s.stayedOut(value), `her dismissed ${shape} edit never comes back: ${JSON.stringify(value)}`).toBe(true)
    } finally {
      await staticSide?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // the owner decision's scope: a NEW value is repaired like any other; a colleague's value stays.
  it.each(PLANES)('the dismissal record (%s plane), after the prune: her later edit of the same field to a NEW value is written', async (plane) => {
    const t = await d75Scene(plane, 'new-value')
    try {
      await t.deliver(t.herEdit)
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'v1', description: 'hers too' })
      await t.retire()
      // She edits the name again, offline, in the same tab.
      await t.deliver(t.her.edit((d) => { d.objects.o1!.name = 'hers, again' }, 'b-marie-2'))
      await t.pass()
      expect(await t.value(), 'the new value is not the one she dismissed').toMatchObject({ name: 'hers, again' })
    } finally { await t.stop() }
  }, 90_000)

  it.each(PLANES)('the dismissal record (%s plane), after the prune: a colleague\'s later value on that field stays', async (plane) => {
    const t = await d75Scene(plane, 'colleague')
    try {
      await t.colleague({ id: 'o1', type: 'system', name: 'paul', description: 'd' })
      await t.retire()
      await t.deliver(t.herEdit)
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'paul', description: 'hers too' })
    } finally { await t.stop() }
  }, 90_000)

  // The correctness lens's row that moves on (final-fix review, B3): handled,
  // the row past her change, then the prune, then a LATER change of hers to
  // another field — whose view still carries the dismissed name.
  it('the dismissal record (ordinary plane), handled, the row moved on, pruned, then a later change of hers to another field: the dismissed name stays out', async () => {
    const t = await d75Scene('ordinary', 'moved-on')
    try {
      await t.deliver(t.herEdit)
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'v1', description: 'hers too' })
      await t.retire()
      await t.deliver(t.her.edit((d) => { d.objects.o1!.description = 'hers, later' }, 'b-marie-2'))
      await t.pass()
      expect(await t.value()).toMatchObject({ name: 'v1', description: 'hers, later' })
    } finally { await t.stop() }
  }, 90_000)

  // The record's key keeps the VALUE: two dismissed values at one path are
  // two records, each with the actors of its write.
  it('the dismissal record: two dismissed values at the same path are both recorded by the prune', async () => {
    const key = { landscapeId: 'L-pcr-rec-two-values', versionId: 'V1' }
    const source = `old-epoch-source-${key.landscapeId}`
    const stale = A.from<ObjShard>({ objects: { o1: { id: 'o1', type: 'system', name: 'v1' } } })
    const one = browserOf(stale)
    const two = browserOf(stale)
    await insertOverrides(database.pool, key, [
      { late: 'hers', actors: one.writeSource((d) => { d.objects.o1!.name = 'hers' }) },
      { late: 'hers2', actors: two.writeSource((d) => { d.objects.o1!.name = 'hers2' }) },
    ].map(({ late, actors }) => ({
      journalId: `journal-two-${late}`, sourceDoc: source, targetDoc: 'seg-two',
      override: { target: ['objects', 'o1', 'name'], late, current: 'v1', reason: 'leaf' as const },
      currentHeadsAtForward: [], lateActors: actors,
    })))
    await overrideActorsOfUser(database.pool, key, 'marie', [one.sourceActor(), two.sourceActor()])
    await database.pool.query(`UPDATE read_model_model_epoch_overrides SET state = 'dismissed', resolved_at = now()
      WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
    await database.pool.query(`INSERT INTO read_model_model_epoch_docs
      (document_id, landscape_id, version_id, created_epoch, role, superseded_epoch, state)
      VALUES ($3, $1, $2, 0, 'base', 1, 'retired')`, [key.landscapeId, key.versionId, source])
    expect(await pruneOverridesOfRetiredSources(database.pool, key)).toBe(2)
    expect((await dismissalsOf(key)).map((row) => [row.late_value, row.late_actors])).toEqual([
      ['hers', [one.sourceActor()]], ['hers2', [two.sourceActor()]]])
    const declined = await declinedOverrideWrites(database.pool, key, 'object', ['o1'])
    expect([...(declined.get('o1') ?? [])].sort((x, y) => String(x.value).localeCompare(String(y.value))), 'both read back, as dismissed, as hers')
      .toEqual([{ path: ['name'], value: 'hers', users: ['marie'] }, { path: ['name'], value: 'hers2', users: ['marie'] }])
  })

  // CONNECTIONS (Q8/Q9 survived every object case).
  /**
   * The same defect for the repair's write: her edit was PARKED on a
   * pending decision while its own batch settled, so once decided, the repair
   * alone carries it into the write head. That head retired before its own
   * pass declared settled batches only: the edit was served by nobody, held by
   * no later head, with no conflict, and nothing was owed.
   *
   * The ORDER is forced (only the segment's pass runs before the rotation, its
   * debounce cut); the repair, the rotation and the passes are the shipped ones.
   */
  it.each([
    ['the head rotated', { declares: true, rotates: true, edited: false }],
    ['the head rotated, the next one already editing another field', { declares: true, rotates: true, edited: true }],
    ['control: not rotated', { declares: true, rotates: false, edited: false }],
    ['a head that declares no batch, rotated', { declares: false, rotates: true, edited: false }],
    ['after a refusal to record the bases', { declares: true, rotates: true, edited: false, fault: 'refused' }],
    ['after the authority was lost once the bases were recorded', { declares: true, rotates: true, edited: false, fault: 'lost after' }],
  ] as [string, { declares: boolean; rotates: boolean; edited: boolean; fault?: 'refused' | 'lost after' }][])('a parked edit, decided, written by the repair: served and carried on (%s)', async (name, { declares, rotates, edited, fault }) => {
    const key = { landscapeId: `L-repair-${slug(name).replace(/[^a-z-]/g, '').slice(0, 40)}`, versionId: 'V1' }
    const w = await provision(key, 'rotated before')
    const segId = String(w.seg.documentId)
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(1)
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      const live = plane
      const headUrl = async () => readMetaUrl((await find<Json>(live.repo, w.meta.url)).doc(), 'editsObjectShardUrl')!
      const head = await find<ObjShard & { forwardedBatchIds?: string[] }>(live.repo, await headUrl())
      expect(String(head.documentId), 'control: the head is not her segment').not.toBe(segId)
      // A client fills the head: a rotation is owed, its batch is settled.
      head.change((d) => {
        if (!d.objects) d.objects = {}
        for (let n = 0; n < OVERLAY_SEGMENT_SIZE; n += 1) d.objects[`f${n}`] = { id: `f${n}`, type: 'system', name: `F ${n}` }
        if (declares) { if (!d.writeBatchIds) d.writeBatchIds = []; d.writeBatchIds.push('b-fill') }
      })
      await live.settle()
      expect(await served(key, 'f0'), 'control: the head is projected').toMatchObject({ name: 'F 0' })
      // Her edit is parked on a pending decision; its batch settles meanwhile.
      const seg = await find<ObjShard>(live.repo, w.seg.url)
      await insertOverrides(database.pool, key, [{
        journalId: `journal-${key.landscapeId}`, sourceDoc: segId, targetDoc: segId,
        override: { target: ['objects', 'o1', 'name'], late: 'hers', current: 'v1', reason: 'leaf' },
        currentHeadsAtForward: [], lateActors: await herSource(key, w),
      }])
      seg.update((doc) => A.merge(doc, marieWrites(key, w, 'b-marie', (d) => { d.objects.o1!.name = 'hers'; d.objects.o1!.description = 'hers too' })))
      await live.settle()
      expect(await served(key, 'o1'), 'control: parked').toMatchObject({ name: 'v1', description: 'd' })
      const client = await database.pool.connect()
      try {
        const { rows: [override] } = await client.query('SELECT id FROM read_model_model_epoch_overrides WHERE landscape_id = $1', [key.landscapeId])
        await client.query('BEGIN')
        await resolveOverrides(client, key, { batchId: randomUUID(), reapplied: [], dismissed: [override.id] }, 'marie')
        await client.query('COMMIT')
      } finally { client.release() }
      await live.repo.flush()

      const internal = live.internal as {
        project(descriptor: Json, handle: DocHandle<unknown>): Promise<void>
        overlayRotationQuietMs: number; overlayRotationMaxDelayMs: number
        recoverCurrentOverlayRotationObligations(): Promise<void>
        transactionOnly(...args: unknown[]): Promise<boolean>
        stopped: boolean
      }
      const repair = () => internal.project({ ...key, documentId: segId, kind: 'object-overlay', entityId: null, orgId: null }, seg as DocHandle<unknown>)
      if (fault) {
        const { transactionOnly } = internal
        let asked = 0
        internal.transactionOnly = async function (...args) {
          asked += 1
          if (fault === 'refused') return false
          const recorded = await transactionOnly.apply(this, args)
          internal.stopped = true
          return recorded
        }
        await repair()
        internal.transactionOnly = transactionOnly
        internal.stopped = false
        expect(asked, 'control: the bases were asked').toBeGreaterThan(0)
        expect(head.doc()!.objects.o1, 'nothing is written').toBeUndefined()
      }
      await repair()
      expect(head.doc()!.objects.o1, 'control: the repair wrote the head').toMatchObject({ name: 'v1', description: 'hers too' })
      expect(await served(key, 'o1'), 'control: not served yet').toMatchObject({ description: 'd' })
      const given = [...(head.doc()!.forwardedBatchIds ?? [])]
      const ids = given.length
      // One per write: a second repair must not find the first one's settled.
      for (const id of given) expect(id).toMatch(new RegExp(`^clear-repair-${segId}-[0-9a-f-]{36}$`))

      let next = await headUrl()
      if (rotates) {
        internal.overlayRotationQuietMs = 0
        internal.overlayRotationMaxDelayMs = 0
        await internal.recoverCurrentOverlayRotationObligations()
        for (let n = 0; n < 200 && next === head.url; n += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          next = await headUrl()
        }
        expect(next, 'control: the head was rotated').not.toBe(head.url)
      }
      if (edited) {
        // A colleague, on what is served: another field of the same object.
        const nextHead = await find<ObjShard>(live.repo, next)
        nextHead.change(asClient('b-paul', (d) => { d.objects.o1 = { id: 'o1', type: 'system', name: 'Paul', description: 'd' } }))
      }
      const state = async (of: { repo: Repo }) => {
        const { rows } = await database.pool.query(
          'SELECT 1 FROM read_model_static_document_queue WHERE landscape_id = $1 AND revision > projected_revision', [key.landscapeId])
        const { rows: conflicts } = await database.pool.query(
          'SELECT entity_id, conflict_paths FROM read_model_overlay_conflicts WHERE landscape_id = $1', [key.landscapeId])
        const pick = (o?: Obj) => o && { name: o.name, description: o.description }
        return {
          served: pick(await served(key, 'o1')), head: pick((await find<ObjShard>(of.repo, next)).doc()!.objects?.o1),
          owed: rows.length, conflicts,
        }
      }
      await live.settle()
      const first = await state(live)
      await live.stop()
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      const both = { name: edited ? 'Paul' : 'v1', description: 'hers too' }
      const expected = { served: both, head: both, owed: 0, conflicts: [] }
      expect({ first, afterRestart: await state(plane) }).toEqual({ first: expected, afterRestart: expected })
      // A protocol-v1 head keeps taking one id per revision: none is added.
      expect(ids).toBe(declares ? 1 : 0)
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  it.each(REGIMES)('promoted (%s): a CONNECTION edited inside a cleared entry is served', async (regime) => {
    const key = { landscapeId: `L-pcr-qaconn-${slug(regime)}`, versionId: 'V1' }
    const w = await provision(key, regime)
    type Conn = { id: string; fromId: string; toId: string; label: string; description?: string }
    type ConnShard = { connections: Record<string, Conn>; writeBatchIds?: string[] }
    const cseg = await find<ConnShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsConnectionShardUrl')!)
    const c1: Conn = { id: 'c1', fromId: 'o1', toId: 'o1', label: 'v1', description: 'd' }
    cseg.change((d) => {
      if (!d.connections) d.connections = {}
      d.connections.c1 = { ...c1 }
      if (!d.writeBatchIds) d.writeBatchIds = []
      d.writeBatchIds.push('b-c1')
    })
    await w.repo.flush()
    await database.pool.query('INSERT INTO ro_connections (landscape_id, version_id, id, from_id, to_id, label, data) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
      [key.landscapeId, key.versionId, 'c1', 'o1', 'o1', 'v1', JSON.stringify(c1)])
    await database.pool.query(
      `UPDATE read_model_projection_state SET content_digest = jsonb_set(content_digest, '{connection}', $3::jsonb)
        WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId, JSON.stringify({ ...digestOfIds(['c1']), g: 1 })])
    const marie = A.clone(cseg.doc() as A.Doc<ConnShard>)
    const servedC = async () => (await database.pool.query<{ data: Conn }>(
      'SELECT data FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
      [key.landscapeId, key.versionId, 'c1'])).rows[0]?.data
    let plane: Awaited<ReturnType<typeof staticPlane>> | undefined
    try {
      const first = await ordinaryPass(key, w, 0)
      expect(first.connectionsFolded, 'the clear folded c1').toBe(1)
      expect(cseg.doc()!.connections.c1).toBeUndefined()
      expect((await promote(key, w.repo)).blockers).toEqual([])
      await w.repo.flush()
      await w.repo.shutdown().catch(() => undefined)
      plane = await staticPlane(key, w.rootUrl)
      await plane.settle()
      expect(await servedC(), 'anti-void').toMatchObject({ label: 'v1' })
      const live = await find<ConnShard>(plane.repo, cseg.url)
      live.update((doc) => A.merge(doc, A.change(A.clone(marie), (d) => {
        d.connections.c1!.label = 'hers'
        if (!d.writeBatchIds) d.writeBatchIds = []
        d.writeBatchIds.push('b-marie-c')
      })))
      expect(live.doc()!.connections.c1, 'control: a write inside the deleted map').toBeUndefined()
      await plane.settle()
      expect((await overlayClearScanStore(database.pool, key).load('connection')).has(String(cseg.documentId)), 'scan row').toBe(true)
      expect(await servedC(), 'her connection edit is served').toMatchObject({ label: 'hers' })
    } finally {
      await plane?.stop()
      await w.repo.shutdown().catch(() => undefined)
    }
  }, 90_000)

  // THE REPAIR MODULE, called directly: what the
  // promoted cases cannot reach. A cleared segment holding o1 AND o2, Marie's
  // offline edit of both; the write head, what is served and the dismissal rule are stubs.
  async function clearedTwo(name: string) {
    const key = { landscapeId: `L-pcr-mod-${name}`, versionId: 'V1' }
    const w = await provision(key, 'never rotated')
    w.seg.change((d) => { d.objects.o2 = { id: 'o2', type: 'system', name: 'v2', description: 'd2' } })
    await w.repo.flush()
    const marie = A.clone(w.seg.doc() as A.Doc<ObjShard>)
    expect((await ordinaryPass(key, w, 0)).objectsFolded).toBe(2)
    w.seg.update((doc) => A.merge(doc, A.change(A.clone(marie), asClient('b-marie', (d) => {
      d.objects.o1!.name = 'hers'
      d.objects.o2!.name = 'hers2'
    }))))
    expect(w.seg.doc()!.objects.o1, 'control: writes inside deleted maps').toBeUndefined()
    const head = await find<ObjShard>(w.repo, readMetaUrl(w.meta.doc(), 'editsObjectShardUrl')!)
    const segId = String(w.seg.documentId)
    const calls: string[] = []
    const served = new Map<string, Record<string, unknown>>([
      ['o1', { id: 'o1', type: 'system', name: 'v1', description: 'd' }],
      ['o2', { id: 'o2', type: 'system', name: 'v2', description: 'd2' }],
    ])
    const repair = (over: Partial<Parameters<typeof repairClearedEntriesOfRetiredHead>[0]> = {}) => repairClearedEntriesOfRetiredHead({
      db: database.pool, key, collection: 'object',
      retired: { documentId: segId, doc: () => w.seg.doc() },
      current: async () => ({
        documentId: String(head.documentId),
        doc: () => head.doc(),
        change: (callback, message) => { head.change((doc) => callback(doc as unknown as Record<string, unknown>), { message }) },
      }),
      servedValue: async (ids) => new Map(ids.filter((id) => served.has(id)).map((id) => [id, { ...served.get(id)! }])),
      tombstones: () => new Set(),
      mayWrite: () => true,
      flush: async (ids) => { calls.push(`flush:${[...ids].sort().join(',')}`); await w.repo.flush(ids as DocumentId[]) },
      saveScan: async (scan) => { calls.push('save'); await overlayClearScanStore(database.pool, key).save('object', [scan]); return true },
      declinedEdits: async () => new Map(),
      ...over,
    })
    const rematerializeChanges = () => A.getAllChanges(head.doc() as A.Doc<ObjShard>)
      .map((change) => A.decodeChange(change).message).filter((message) => message === 'maplespire:overlay-clear-rematerialize').length
    const scanRow = async () => (await overlayClearScanStore(database.pool, key).load('object')).get(segId)
    return { key, w, head, segId, calls, repair, rematerializeChanges, scanRow }
  }

  it('the repair module: two entities, a colleague\'s copy already in the write head, durable before the row moves, and a second pass writes nothing', async () => {
    const t = await clearedTwo('two')
    try {
      // Paul's later description is in the write head already (Q6/Q7: the
      // head's copy, not the served one, is what her field goes over).
      t.head.change((d) => {
        if (!d.objects) d.objects = {}
        d.objects.o1 = { id: 'o1', type: 'system', name: 'v1', description: 'paul' }
      })
      expect(await t.repair()).toMatchObject({ kind: 'scanned', written: 2 })
      expect(t.head.doc()!.objects?.o1, 'her name over his description').toMatchObject({ name: 'hers', description: 'paul' })
      expect(t.head.doc()!.objects?.o2, 'the second entity too (Q10)').toMatchObject({ name: 'hers2', description: 'd2' })
      // Durable BEFORE the row moves (Q1/Q2): the write head AND the segment.
      expect(t.calls).toEqual([`flush:${[String(t.head.documentId), t.segId].sort().join(',')}`, 'save'])
      expect(sorted((await t.scanRow())?.heads ?? []), 'the row moved past them').toEqual(sorted(A.getHeads(t.w.seg.doc() as A.Doc<ObjShard>)))
      // A second pass: nothing owed, nothing written.
      expect(await t.repair()).toMatchObject({ kind: 'scanned', written: 0 })
      expect(t.rematerializeChanges(), 'one write-back in all').toBe(1)
    } finally {
      await t.w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  it('the repair module: one edit parked by a pending decision, the other written; what was written is remembered (done) and not written again', async () => {
    const t = await clearedTwo('parked')
    try {
      const pendingOnO2 = async () => new Map([['o2', [{ path: ['name'], value: 'hers2', pending: true as const }]]])
      expect(await t.repair({ declinedEdits: pendingOnO2 as never })).toMatchObject({ kind: 'scanned', written: 1, held: 1 })
      expect(t.head.doc()!.objects?.o1).toMatchObject({ name: 'hers' })
      expect(t.head.doc()!.objects?.o2, 'parked: nothing of it').toBeUndefined()
      const row = await t.scanRow()
      expect(Object.keys(row?.lateSeen ?? {}), 'the parked edit is recorded').not.toHaveLength(0)
      expect((row?.done ?? []).some((key) => key.startsWith('o1/')), 'what was written is remembered (Q11/Q12)').toBe(true)
      expect((row?.done ?? []).some((key) => key.startsWith('o2/')), 'what was parked is not').toBe(false)
      // Still pending: the next pass writes nothing more.
      expect(await t.repair({ declinedEdits: pendingOnO2 as never })).toMatchObject({ written: 0, held: 1 })
      expect(t.rematerializeChanges()).toBe(1)
    } finally {
      await t.w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  // A PENDING DECISION ONLY THE LIVE VALUE REACHES (correctness lens,
  // extended fix, N2). Before the await, a colleague's name is on o2 in the
  // write head, so her name is not owed and her pending decision is not
  // consulted; by the write, the head holds the value the clear saw again, so
  // her name IS owed and her decision holds the whole edit. Nothing of o2 is
  // written, and it is parked, not marked done.
  it('the repair module: a pending decision the live head newly reaches holds the edit (parked, not done)', async () => {
    const t = await clearedTwo('live-pending')
    try {
      let reads = 0
      const writes: string[] = []
      const outcome = await t.repair({
        current: async () => ({
          documentId: String(t.head.documentId),
          doc: () => ({ objects: { o2: { id: 'o2', type: 'system', name: reads++ === 0 ? 'paul' : 'v2', description: 'd2' } } }),
          change: (callback) => {
            const s: Record<string, unknown> = { objects: {} }
            callback(s)
            writes.push(...Object.keys(s.objects as Record<string, unknown>))
          },
        }),
        flush: async () => undefined,
        declinedEdits: (async () => new Map([['o2', [{ path: ['name'], value: 'hers2', pending: true as const }]]])) as never,
      })
      expect(reads, 'control: the head was read before the await and again at the write').toBeGreaterThanOrEqual(2)
      expect(outcome).toMatchObject({ kind: 'scanned', held: 1 })
      expect(writes, 'o1 written, nothing of o2').toEqual(['o1'])
      const row = await t.scanRow()
      expect(Object.keys(row?.lateSeen ?? {}), 'o2 parked').not.toHaveLength(0)
      expect((row?.done ?? []).some((key) => key.startsWith('o2/')), 'o2 not done').toBe(false)
    } finally {
      await t.w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  it('the repair module: a save that does not commit is reported not-owner, after the write was made durable', async () => {
    const t = await clearedTwo('savefail')
    try {
      const outcome = await t.repair({ saveScan: async () => { t.calls.push('save'); return false } })
      expect(outcome, 'owed again: the caller leaves its queue row unacknowledged').toEqual({ kind: 'not-owner' })
      expect(t.calls[t.calls.length - 1]).toBe('save')
      expect(t.calls.slice(0, -1).every((call) => call.startsWith('flush:'))).toBe(true)
      expect((await t.scanRow())?.lateSeen ?? {}, 'the row did not move').toEqual({})
      // Owed again, the rerun writes nothing twice (the field rule).
      expect(await t.repair()).toMatchObject({ kind: 'scanned', written: 0 })
      expect(t.rematerializeChanges()).toBe(1)
    } finally {
      await t.w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)

  it.each([
    // Q16: a dismissed row is HER value at that path; a different value
    // dismissed there does not decline hers.
    ['dismissed, another value', [{ path: ['name'], value: 'someone else' }], 'hers'],
    ['dismissed, her value', [{ path: ['name'], value: 'hers' }], 'v1'],
    // Q17: a dismissed row on the whole entity declines its fields. Paths are
    // relative to the entity, as `declinedOverrideWrites` returns them.
    ['dismissed, the whole entity', [{ path: [], value: { id: 'o1', type: 'system', name: 'hers', description: 'd' } }], 'v1'],
  ] as const)('the repair module, the dismissal rule (%s)', async (name, declined, expectedName) => {
    const t = await clearedTwo(slug(name).replace(/,/g, ''))
    try {
      await t.repair({ declinedEdits: (async () => new Map([['o1', declined]])) as never })
      expect(t.head.doc()!.objects?.o1?.name ?? 'v1').toBe(expectedName)
      expect(t.head.doc()!.objects?.o2, 'the other entity is not concerned').toMatchObject({ name: 'hers2' })
    } finally {
      await t.w.repo.shutdown().catch(() => undefined)
    }
  }, 60_000)
})
