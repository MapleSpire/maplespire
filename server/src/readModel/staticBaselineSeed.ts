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
 * the static-plane ageing work, step 2 — SEED the complete static baseline of a
 * summary workspace: every object and connection its frozen base documents
 * hold, into `read_model_static_baseline_entities`, keyed by inner id.
 *
 * WHY. The static projector never opens a base document. Before this, an
 * entity of the frozen baseline that lost its last listed overlay holder
 * without a tombstone had "no winner" and its `ro_*` row was DELETED — its
 * base value was never looked for (reproduced by
 * `staticBaselineSeed.integration.test.ts`). The table, complete, is where the
 * projector finds that value (`withStaticBaselineFallback`).
 *
 * WHAT IT READS. Durable storage only, through a read-only view
 * (`readOnlyStorage`), a few documents at a time (`readStoredDocuments`), as
 * the static cold build does — and with ITS composition rule for the base
 * half (`staticColdBuild.ts`): the ModelMeta's base list in order, then the
 * allow-listed base documents it does not name, by document id; overlays
 * excluded (`orderedBaseDocumentIds`); last occurrence wins by inner id
 * within a document (`lastOccurrenceById`) and across documents (an upsert).
 * Tombstones are NOT applied: the table is the base documents' content, and
 * every reader filters by the ModelMeta tombstones it holds. The base
 * documents are frozen once the static row exists (the baseline write fence,
 * `rbac/docScope.ts`; a fenced classic write is forwarded into the overlay
 * head, never into the base document, `fencedForward.ts`), so what is read
 * after the mark is the baseline of that mark.
 *
 * WHEN IT COUNTS. The workspace is SEEDED (a `read_model_static_baseline_seeds`
 * row naming its current mark) only when every base document was read and the mark is
 * the one the seed started on (`created_at`, reset by every mark). Otherwise:
 *  - `incomplete` — a document unreadable, the root or ModelMeta missing: the
 *    rows written stay (they are base values; after an interrupted `reseed`,
 *    beside the old table's), the workspace stays unseeded,
 *    and the projector keeps rows rather than delete them;
 *  - `superseded` — a re-mark landed meanwhile: this run's rows (its
 *    `compaction_id`) are removed, the new mark is unseeded.
 *
 * ONE SEED PER WORKSPACE at a time: a SESSION advisory lock on a dedicated
 * connection; a second caller gets `busy`. The connection is destroyed, not
 * returned, if anything between the lock and its release throws, so a lock
 * cannot outlive the run in a pooled session.
 *
 * NOT APPLICABLE to an ordinary workspace, to a sparse draft (its reads are
 * its base version's rows), and to a copy still being prepared.
 */

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { readEntityMap, duplicateIdDefects, type ModelDefect, type ModelDefectSource } from './modelDefects.js'
import { lastOccurrenceById, type WorkspaceKey } from './projector.js'
import { metaDocumentIdOf } from './projectorService.js'
import { orderedBaseDocumentIds, orderedOverlayDocumentIds, SHARD_BATCH } from './staticColdBuild.js'
import { writeStaticBaselineEntities } from './staticBaselineStore.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'
import type { OverlayCollection } from './overlayHistoryProtocol.js'
import type { Queryable } from './types.js'

export type StaticBaselineSeedOutcome = 'seeded' | 'already-seeded' | 'not-applicable' | 'incomplete' | 'superseded' | 'busy'

export interface StaticBaselineSeedReport {
  workspace: WorkspaceKey
  outcome: StaticBaselineSeedOutcome
  reason: string | null
  /** Rows in the table at the seal (`seeded` only; 0 otherwise). */
  entities: { object: number; connection: number }
  documents: { read: number; unreadable: number }
  defects: ModelDefect[]
  durationMs: number
}

export interface StaticBaselineSeedOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  resolveTimeoutMs?: number
  /** Rebuild a workspace that is already sealed (the operator's answer to a
   * `differs`, `maintenance/staticBaselineRefill.ts`). Once the root and the
   * ModelMeta are read, it is UNSEEDED until the new seal: the projector keeps
   * rows meanwhile, and an interrupted reseed leaves the old table's rows,
   * wrong ones included, until a seed completes. */
  reseed?: boolean
  /** Test seam: after every document is written, before the seal. */
  onPhase?: (phase: 'documents-written') => Promise<void> | void
  /** Test seam: before each base document's batch is written. */
  onBatch?: () => Promise<void> | void
  log?: (line: string) => void
}

/** `composeBase`'s answer when a guarded batch wrote nothing: the mark moved. */
const COMPOSITION_SUPERSEDED = 'superseded: the mark moved during the composition'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const urlOf = (documentId: string): string => `automerge:${documentId}`

/** SQL: the seed id that proves the table complete for the CURRENT mark of
 * the static row aliased `alias`, or NULL (unseeded). A seed row naming an
 * older mark proves nothing (`schema.ts`, `read_model_static_baseline_seeds`). */
export const currentStaticBaselineSeedSql = (alias: string): string =>
  `(SELECT seeds.seed_id FROM read_model_static_baseline_seeds seeds
     WHERE seeds.landscape_id = ${alias}.landscape_id AND seeds.version_id = ${alias}.version_id
       AND seeds.mark = ${alias}.created_at)`

// JSON, not a separator byte: PostgreSQL text refuses NUL, and ids may hold '/'.
// Exported for the compaction pass that applies, which takes it too (design
// §4 ter, contract item 1).
export const seedLockKey = (key: WorkspaceKey): string => `static-baseline-seed:${JSON.stringify([key.landscapeId, key.versionId])}`

interface SeedFacts {
  mark: string
  rootUrl: string | null
  allowList: Map<string, string[]>
  notApplicable: string | null
  seeded: boolean
}

async function seedFacts(db: PoolClient, key: WorkspaceKey): Promise<SeedFacts | null> {
  const { rows } = await db.query<{
    mark: string; base_version_id: string | null; seeded: boolean; copy_state: string | null; root_url: string | null
  }>(
    `SELECT workspace.created_at::text AS mark, workspace.base_version_id,
            ${currentStaticBaselineSeedSql('workspace')} IS NOT NULL AS seeded,
            (SELECT copy.state FROM read_model_version_copies copy
              WHERE copy.landscape_id = $1 AND copy.version_id = $2 AND copy.state <> 'published') AS copy_state,
            (SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2) AS root_url
       FROM read_model_static_workspaces workspace
      WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  if (!row) return null
  const { rows: documents } = await db.query<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('object-base', 'connection-base')`,
    [key.landscapeId, key.versionId],
  )
  const allowList = new Map<string, string[]>()
  for (const document of documents) {
    allowList.set(document.kind, [...(allowList.get(document.kind) ?? []), document.document_id])
  }
  return {
    mark: row.mark,
    rootUrl: row.root_url,
    allowList,
    seeded: row.seeded,
    notApplicable: row.base_version_id
      ? `a sparse draft: its rows are its base version ${row.base_version_id}'s`
      : row.copy_state
        ? `a summary copy that is ${row.copy_state}, not yet published`
        : !row.root_url ? 'the workspace has no versions row (deleted)' : null,
  }
}

/** What a door that MARKS a workspace (promotion, version copy, performance
 * seed) records of the seed it runs right after: never a throw. */
export interface SeedAfterMarkResult {
  outcome: StaticBaselineSeedOutcome | 'failed'
  reason: string | null
  entities: { object: number; connection: number }
  durationMs: number
}

/**
 * The seed as the marking doors call it: a failure is REPORTED (outcome
 * `failed`, a structured warning), never thrown — the mark is committed, an
 * unseeded workspace keeps rows rather than delete them, and a later seed
 * completes it. Every outcome but `seeded` is logged as
 * `read_model.static_baseline_seed_unfinished`. `prepare` runs first, under
 * the same rule: when it throws, nothing is seeded.
 */
export async function seedAfterMark(
  db: Pool,
  storage: StorageAdapterInterface,
  workspace: WorkspaceKey,
  door: string,
  options: { resolveTimeoutMs?: number; reseed?: boolean; prepare?: () => Promise<void> } = {},
): Promise<SeedAfterMarkResult> {
  const started = performance.now()
  let result: SeedAfterMarkResult
  try {
    await options.prepare?.()
    const seed = await seedStaticBaseline({ db, storage, workspace, resolveTimeoutMs: options.resolveTimeoutMs, reseed: options.reseed })
    result = { outcome: seed.outcome, reason: seed.reason, entities: seed.entities, durationMs: seed.durationMs }
  } catch (error) {
    result = {
      outcome: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      entities: { object: 0, connection: 0 },
      durationMs: performance.now() - started,
    }
  }
  if (result.outcome !== 'seeded') {
    console.warn(JSON.stringify({
      event: 'read_model.static_baseline_seed_unfinished',
      door,
      workspace: `${workspace.landscapeId}/${workspace.versionId}`,
      outcome: result.outcome,
      reason: result.reason,
    }))
  }
  return result
}

/** Seed the workspace's static baseline (see the module header). Throws on a
 * failure of its own (a query); an unreadable document is `incomplete`. */
export async function seedStaticBaseline(options: StaticBaselineSeedOptions): Promise<StaticBaselineSeedReport> {
  const { db, workspace: key } = options
  const log = options.log ?? (() => undefined)
  const started = performance.now()
  const defects: ModelDefect[] = []
  const documents = { read: 0, unreadable: 0 }
  const report = (outcome: StaticBaselineSeedOutcome, reason: string | null,
    entities = { object: 0, connection: 0 }): StaticBaselineSeedReport => ({
    workspace: key, outcome, reason, entities, documents, defects, durationMs: performance.now() - started,
  })

  const client = await db.connect()
  // Destroyed unless the run reaches the end of its lock's life cleanly: a
  // pooled session still holding the advisory lock would refuse every later
  // seed of this workspace with `busy` until that session died.
  let destroyWith: Error | undefined = new Error('static baseline seed: session ended mid-run')
  try {
    const { rows: locked } = await client.query<{ held: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [seedLockKey(key)])
    if (!locked[0]?.held) {
      destroyWith = undefined
      return report('busy', 'another seed of this workspace is running')
    }
    const result = await seedUnderLock(client, options, key, defects, documents, report, log)
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [seedLockKey(key)])
    destroyWith = undefined
    return result
  } finally {
    client.release(destroyWith)
  }
}

async function seedUnderLock(
  client: PoolClient,
  options: StaticBaselineSeedOptions,
  key: WorkspaceKey,
  defects: ModelDefect[],
  documents: { read: number; unreadable: number },
  report: (outcome: StaticBaselineSeedOutcome, reason: string | null, entities?: { object: number; connection: number }) => StaticBaselineSeedReport,
  log: (line: string) => void,
): Promise<StaticBaselineSeedReport> {
  const facts = await seedFacts(client, key)
  if (!facts) return report('not-applicable', 'not a static (summary) workspace')
  if (facts.notApplicable) return report('not-applicable', facts.notApplicable)
  if (facts.seeded && !options.reseed) return report('already-seeded', null)
  // A reseed unseals before its first batch: a batch writes only while the mark
  // is unseeded.
  const unseal = async () => {
    await client.query(
      `DELETE FROM read_model_static_baseline_seeds seeds USING read_model_static_workspaces workspace
        WHERE seeds.landscape_id = $1 AND seeds.version_id = $2
          AND workspace.landscape_id = $1 AND workspace.version_id = $2
          AND workspace.created_at::text = $3 AND seeds.mark = workspace.created_at`,
      [key.landscapeId, key.versionId, facts.mark],
    )
  }
  const seedId = `seed:${randomUUID()}`

  const incomplete = await composeBase({
    client, storage: options.storage, key, rootUrl: facts.rootUrl, allowList: facts.allowList,
    timeoutMs: options.resolveTimeoutMs ?? 15_000, tag: seedId, onlyOnMark: facts.mark, defects, documents, ledger: options.db,
    onBatch: options.onBatch, beforeWrites: facts.seeded ? unseal : undefined,
  })
  await options.onPhase?.('documents-written')
  const superseded = async () => {
    await client.query(
      `DELETE FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND compaction_id = $3`,
      [key.landscapeId, key.versionId, seedId],
    )
    return report('superseded', 'the workspace was re-marked (or demoted) during the seed')
  }
  if (incomplete === COMPOSITION_SUPERSEDED) return superseded()
  if (incomplete) return report('incomplete', incomplete)

  // THE SEAL, one transaction: marked only on the mark this run started on.
  // A throw after BEGIN reaches `seedStaticBaseline`, which destroys the
  // session: the transaction and the advisory lock end with it.
  await client.query('BEGIN')
  {
    // The static row is SHARE-locked, never written: a re-mark waits for this
    // commit, and the row's xmin stays the publish's (`schema.ts`).
    const { rowCount } = await client.query(
      `INSERT INTO read_model_static_baseline_seeds (landscape_id, version_id, mark, seed_id)
       SELECT workspace.landscape_id, workspace.version_id, workspace.created_at, $4
         FROM read_model_static_workspaces workspace
        WHERE workspace.landscape_id = $1 AND workspace.version_id = $2
          AND workspace.created_at::text = $3
          FOR SHARE OF workspace
       ON CONFLICT (landscape_id, version_id) DO UPDATE
          SET mark = EXCLUDED.mark, seed_id = EXCLUDED.seed_id, seeded_at = now()
        WHERE read_model_static_baseline_seeds.mark <> EXCLUDED.mark`,
      [key.landscapeId, key.versionId, facts.mark, seedId],
    )
    if (!rowCount) {
      // Nothing sealed: either the mark moved (superseded: this run's rows
      // go), or THIS mark is already sealed — by construction unreachable
      // (advisory lock, `seedFacts`), and then the rows are the sealed
      // table's: deleting them would empty a seeded baseline (review of the
      // seeds table, 2026-12-10). Told apart, never assumed.
      const { rows: sealed } = await client.query<{ sealed: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM read_model_static_workspaces workspace
                         WHERE workspace.landscape_id = $1 AND workspace.version_id = $2
                           AND workspace.created_at::text = $3
                           AND ${currentStaticBaselineSeedSql('workspace')} IS NOT NULL) AS sealed`,
        [key.landscapeId, key.versionId, facts.mark],
      )
      await client.query('ROLLBACK')
      if (sealed[0]?.sealed === true) return report('already-seeded', null)
      return superseded()
    }
    // What another run left (a failed seed of this mark, or the table a reseed
    // replaces) and this one did not rewrite. In the seal's transaction, not
    // before the composition: a late forward reads this table as its merge
    // base, and an emptied one turns its edit into a conflict it loses.
    await client.query(
      `DELETE FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 AND compaction_id <> $3`,
      [key.landscapeId, key.versionId, seedId],
    )
    const { rows: counts } = await client.query<{ collection: OverlayCollection; n: string }>(
      `SELECT collection, count(*)::text AS n FROM read_model_static_baseline_entities
        WHERE landscape_id = $1 AND version_id = $2 GROUP BY collection`,
      [key.landscapeId, key.versionId],
    )
    await client.query('COMMIT')
    const entities = { object: 0, connection: 0 }
    for (const row of counts) entities[row.collection] = Number(row.n)
    log(`[static-baseline-seed] ${key.landscapeId}/${key.versionId}: seeded ${entities.object} objects, `
      + `${entities.connection} connections from ${documents.read} documents`)
    return report('seeded', null, entities)
  }
}

/**
 * THE COMPOSITION, written by `writeStaticBaselineEntities` into whatever
 * `read_model_static_baseline_entities` resolves to on `client`: the live
 * table (the seed) or this session's temporary shadow (the witness). Returns
 * null when every base document was read, else why the result is partial.
 */
async function composeBase(input: {
  client: PoolClient
  storage: StorageAdapterInterface
  key: WorkspaceKey
  rootUrl: string | null
  allowList: ReadonlyMap<string, string[]>
  timeoutMs: number
  tag: string
  /** The seed's mark: each batch writes only while the workspace is still
   * unseeded on it (`writeStaticBaselineEntities`). The witness writes its
   * shadow unguarded and re-checks the identity before comparing. */
  onlyOnMark?: string
  onBatch?: () => Promise<void> | void
  /** Once the root, the ModelMeta and the list of base documents are known. */
  beforeWrites?: () => Promise<void>
  defects: ModelDefect[]
  documents: { read: number; unreadable: number }
  /** The lazy-copy ledger reads go to the POOL, never the dedicated client:
   * a read abandoned at its timeout can still query after the client is
   * released or destroyed (correctness lens N3). */
  ledger: Queryable
}): Promise<string | null> {
  const { client, key, allowList, timeoutMs, defects, documents } = input
  const refusals = { count: 0 }
  const storage = readOnlyStorage(versionCopyAwareStorage(input.ledger, input.storage), refusals)
  const readOne = async (documentId: string | null): Promise<Record<string, unknown> | null> => {
    if (!documentId) return null
    for await (const entry of readStoredDocuments(storage, [documentId], 1, timeoutMs)) {
      if (entry.doc) documents.read += 1
      else documents.unreadable += 1
      return entry.doc
    }
    return null
  }
  const root = await readOne(metaDocumentIdOf(input.rootUrl))
  if (!root) {
    defects.push({ kind: 'document-unreadable', source: 'root', url: input.rootUrl })
    return 'the root is unreadable'
  }
  const metaId = metaDocumentIdOf(root.modelMetaUrl)
  const rawMeta = await readOne(metaId)
  if (!rawMeta) {
    defects.push({ kind: metaId ? 'document-unreadable' : 'root-no-model-reference', source: 'model-meta', url: metaId ? urlOf(metaId) : null })
    return 'the ModelMeta is unreadable'
  }
  // the URL fields as their ruling values (`withMetaUrlView`), as the
  // cold build reads them.
  const meta = withMetaUrlView(rawMeta) as Record<string, unknown>
  const plan: Array<{ collection: OverlayCollection; field: 'objects' | 'connections'; source: ModelDefectSource; ids: string[] }> = [
    {
      collection: 'object', field: 'objects', source: 'object-shard',
      ids: orderedBaseDocumentIds((meta.objectShardUrls as unknown[] | undefined) ?? [],
        new Set(orderedOverlayDocumentIds(meta.editsObjectShardUrls as unknown[] | undefined, meta.editsObjectShardUrl)),
        allowList.get('object-base') ?? []),
    },
    {
      collection: 'connection', field: 'connections', source: 'connection-shard',
      ids: orderedBaseDocumentIds((meta.connectionShardUrls as unknown[] | undefined) ?? [],
        new Set(orderedOverlayDocumentIds(meta.editsConnectionShardUrls as unknown[] | undefined, meta.editsConnectionShardUrl)),
        allowList.get('connection-base') ?? []),
    },
  ]
  // A COMPLETE empty baseline is a claim too: sealed over a workspace whose
  // rows exist but whose base documents are listed nowhere (an allow-list
  // built without them, e.g. `scripts/repair-performance-read-model.ts`), it
  // would make every "no winner" a delete again. Refused, not sealed.
  if (!plan.some((entry) => entry.ids.length)) {
    const { rows: held } = await client.query<{ held: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2)
           OR EXISTS (SELECT 1 FROM ro_connections WHERE landscape_id = $1 AND version_id = $2) AS held`,
      [key.landscapeId, key.versionId],
    )
    if (held[0]?.held) {
      return 'no base document is listed by the ModelMeta or the allow-list, yet the workspace has rows'
    }
  }
  await input.beforeWrites?.()
  for (const { collection, field, source, ids } of plan) {
    for await (const { documentId, doc } of readStoredDocuments(storage, ids, SHARD_BATCH, timeoutMs)) {
      if (!doc) {
        documents.unreadable += 1
        defects.push({ kind: 'document-unreadable', source, url: urlOf(documentId) })
        continue
      }
      documents.read += 1
      const values = Object.values(readEntityMap<{ id: unknown }>(doc, field, source, urlOf(documentId), defects)).filter(isRecord)
      const { kept, ids: keptIds, dropped } = lastOccurrenceById(collection, values as Array<{ id: unknown }>)
      defects.push(...duplicateIdDefects(source, dropped))
      const entities = kept.flatMap((value, index) => {
        const entityId = keptIds[index]
        return entityId === null ? [] : [{ entityId, data: value as Record<string, unknown> }]
      })
      await input.onBatch?.()
      if (!await writeStaticBaselineEntities(client, key, collection, input.tag, entities, input.onlyOnMark)) {
        return COMPOSITION_SUPERSEDED
      }
    }
  }
  if (documents.unreadable > 0 || refusals.count > 0) {
    return `${documents.unreadable} base document(s) unreadable, ${refusals.count} storage write(s) refused`
  }
  return null
}

// ---------------------------------------------------------------------------
// THE WITNESS ("fsck vérifie sa complétude")

export type StaticBaselineCheckOutcome = 'complete' | 'differs' | 'unseeded' | 'inconclusive'

export interface StaticBaselineCheckReport {
  workspace: WorkspaceKey
  /** null: not applicable (ordinary, sparse draft, copy in preparation) —
   * nothing recorded. */
  outcome: StaticBaselineCheckOutcome | null
  reason: string | null
  /** The seed id (current mark's) the verdict is about (null: unseeded or not
   * applicable). fsck trusts a verdict only for the CURRENT seed. */
  seedId: string | null
  /** Ids the base documents hold and the table lacks / the table holds and
   * the base documents do not / held by both with different values. */
  missing: number
  extra: number
  differing: number
  samples: { missing: string[]; extra: string[]; differing: string[] }
  documents: { read: number; unreadable: number }
  defects: ModelDefect[]
  durationMs: number
}

/**
 * The independent completeness check of a SEEDED workspace's table: the
 * base documents' composition rebuilt by the SAME writer into a temporary
 * shadow of `read_model_static_baseline_entities` on a dedicated session
 * (`pg_temp` first on its search path, proved — the static cold build's
 * technique), then compared with the live rows in one snapshot, by
 * (collection, inner id) and by value (`jsonb` equality).
 *
 * `inconclusive`, never `differs`, when the comparison would not mean
 * anything: a base document is unreadable, or the mark or the seed moved
 * between the start and the comparison. It takes NO seed lock: a seeded
 * workspace has no seed to wait for on its mark, a re-mark is caught by the
 * identity re-check, and holding the lock for a whole shadow build made a
 * door's seed of a fresh mark `busy` (architect N2, correctness N5). `unseeded`: nothing to compare (a partial table
 * is expected), recorded so fsck can tell "owed" from "checked".
 *
 * A later baseline compaction must keep this invariant
 * by rewriting the base documents it folds into: the witness compares the
 * table with the base documents the ModelMeta and the allow-list list.
 *
 * The session is DESTROYED at the end, never returned to the pool: a pooled
 * session keeping the shadow would send the next borrower's baseline writes
 * into it. Records the verdict in `read_model_static_baseline_checks`.
 */
export async function witnessStaticBaseline(options: {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  resolveTimeoutMs?: number
  /** Test seams: after the shadow is built, before the comparison; after the
   * comparison, before the verdict is recorded. */
  onPhase?: (phase: 'shadow-built' | 'compared') => Promise<void> | void
}): Promise<StaticBaselineCheckReport> {
  const { db, workspace: key } = options
  const started = performance.now()
  const defects: ModelDefect[] = []
  const documents = { read: 0, unreadable: 0 }
  const counts = { missing: 0, extra: 0, differing: 0 }
  const samples = { missing: [] as string[], extra: [] as string[], differing: [] as string[] }
  let seedId: string | null = null
  const verdict = (outcome: StaticBaselineCheckOutcome | null, reason: string | null): StaticBaselineCheckReport => ({
    workspace: key, outcome, reason, seedId, ...counts, samples, documents, defects, durationMs: performance.now() - started,
  })

  let result: StaticBaselineCheckReport
  const client = await db.connect()
  // ALWAYS destroyed (the shadow and its search path end with it).
  try {
    const facts = await seedFactsWithSeed(client, key)
    seedId = facts?.seeded ? facts.seedId : null
    if (!facts) {
      result = verdict(null, 'not a static (summary) workspace')
    } else if (facts.notApplicable) {
      result = verdict(null, facts.notApplicable)
    } else if (!facts.seeded) {
      result = verdict('unseeded', 'the table is not proved complete yet (no seed has completed on this mark)')
    } else {
      const { rows: live } = await client.query<{ schema: string | null }>(
        `SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.oid = to_regclass('read_model_static_baseline_entities')`,
      )
      const liveSchema = live[0]?.schema
      if (!liveSchema || liveSchema.startsWith('pg_temp')) {
        throw new Error('static baseline witness: the live table does not resolve on this connection')
      }
      const liveTable = `"${liveSchema.replace(/"/g, '""')}".read_model_static_baseline_entities`
      await client.query(`CREATE TEMP TABLE read_model_static_baseline_entities (LIKE ${liveTable} INCLUDING ALL)`)
      await client.query(`SELECT set_config('search_path', 'pg_temp, ' || current_setting('search_path'), false)`)
      const { rows: shadowed } = await client.query<{ ok: boolean }>(
        `SELECT (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('read_model_static_baseline_entities'))
                = pg_my_temp_schema() AS ok`,
      )
      if (!shadowed[0]?.ok) throw new Error('static baseline witness: the shadow does not shadow the live table')
      const partial = await composeBase({
        client, storage: options.storage, key, rootUrl: facts.rootUrl, allowList: facts.allowList,
        timeoutMs: options.resolveTimeoutMs ?? 15_000, tag: 'witness', defects, documents, ledger: db,
      })
      await options.onPhase?.('shadow-built')
      if (partial) {
        result = verdict('inconclusive', `the witness is partial: ${partial}`)
      } else {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const { rows: still } = await client.query<{ same: boolean }>(
          `SELECT workspace.created_at::text = $3
                  AND ${currentStaticBaselineSeedSql('workspace')} IS NOT DISTINCT FROM $4 AS same
             FROM read_model_static_workspaces workspace
            WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
          [key.landscapeId, key.versionId, facts.mark, facts.seedId],
        )
        const { rows: diff } = await client.query<{ kind: 'missing' | 'extra' | 'differing'; n: string; sample: string[] }>(
          `WITH shadow AS (
             SELECT collection, entity_id, data FROM pg_temp.read_model_static_baseline_entities
              WHERE landscape_id = $1 AND version_id = $2
           ), live AS (
             SELECT collection, entity_id, data FROM ${liveTable}
              WHERE landscape_id = $1 AND version_id = $2
           ), joined AS (
             SELECT CASE WHEN live.entity_id IS NULL THEN 'missing'
                         WHEN shadow.entity_id IS NULL THEN 'extra'
                         WHEN live.data <> shadow.data THEN 'differing' END AS kind,
                    coalesce(shadow.collection, live.collection) || ':' || coalesce(shadow.entity_id, live.entity_id) AS id
               FROM shadow FULL OUTER JOIN live
                 ON live.collection = shadow.collection AND live.entity_id = shadow.entity_id
           )
           SELECT kind, count(*)::text AS n, (array_agg(id ORDER BY id))[1:10] AS sample
             FROM joined WHERE kind IS NOT NULL GROUP BY kind`,
          [key.landscapeId, key.versionId],
        )
        await client.query('COMMIT')
        for (const row of diff) {
          counts[row.kind] = Number(row.n)
          samples[row.kind] = row.sample
        }
        if (!still[0]?.same) {
          result = verdict('inconclusive', 'the workspace was re-marked or re-seeded during the witness')
        } else if (counts.missing + counts.extra + counts.differing > 0) {
          result = verdict('differs', `${counts.missing} missing, ${counts.extra} extra, ${counts.differing} differing`)
        } else {
          result = verdict('complete', null)
        }
      }
    }
  } catch (error) {
    client.release(error instanceof Error ? error : new Error(String(error)))
    throw error
  }
  client.release(new Error('static baseline witness: shadow session ended'))
  await options.onPhase?.('compared')
  if (result.outcome !== null) await recordCheck(db, result)
  return result
}

async function seedFactsWithSeed(client: PoolClient, key: WorkspaceKey): Promise<(SeedFacts & { seedId: string | null }) | null> {
  const facts = await seedFacts(client, key)
  if (!facts) return null
  const { rows } = await client.query<{ seed_id: string | null }>(
    `SELECT ${currentStaticBaselineSeedSql('workspace')} AS seed_id
       FROM read_model_static_workspaces workspace WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return { ...facts, seedId: rows[0]?.seed_id ?? null }
}

/**
 * One row per workspace. A CONCLUSIVE verdict (complete | differs) replaces
 * the verdict only while the seed it judged is still the workspace's
 * current one (the current mark's seed is `$seed`): a slow witness of a previous
 * seed, recording after a re-mark and a new seed, writes its attempt only.
 * Anything else (unseeded, inconclusive) writes the attempt and leaves the
 * verdict alone, so it never erases a `differs`. A workspace demoted
 * meanwhile records nothing (`WHERE EXISTS`).
 */
async function recordCheck(db: Pool, report: StaticBaselineCheckReport): Promise<void> {
  const conclusive = report.outcome === 'complete' || report.outcome === 'differs'
  const params = [
    report.workspace.landscapeId, report.workspace.versionId, report.outcome, report.reason,
    report.missing, report.extra, report.differing,
    JSON.stringify({ samples: report.samples, documents: report.documents, defects: report.defects.slice(0, 20),
      durationMs: Math.round(report.durationMs) }),
    report.seedId,
  ]
  if (conclusive) {
    const { rowCount } = await db.query(
      `INSERT INTO read_model_static_baseline_checks (
         landscape_id, version_id, outcome, seed_id, missing, extra, differing, report, checked_at,
         attempt_outcome, attempt_reason, attempted_at
       )
       SELECT $1, $2, $3, $9, $5, $6, $7, $8::jsonb, now(), $3, $4, now()
        WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces workspace
                       WHERE workspace.landscape_id = $1 AND workspace.version_id = $2
                         AND ${currentStaticBaselineSeedSql('workspace')} = $9)
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET
         outcome = EXCLUDED.outcome, seed_id = EXCLUDED.seed_id, missing = EXCLUDED.missing,
         extra = EXCLUDED.extra, differing = EXCLUDED.differing, report = EXCLUDED.report,
         checked_at = now(), attempt_outcome = EXCLUDED.attempt_outcome,
         attempt_reason = EXCLUDED.attempt_reason, attempted_at = now()`,
      params,
    )
    if (rowCount) return
    params[2] = 'inconclusive'
    params[3] = `a ${report.outcome} verdict of seed ${report.seedId} came after a re-mark or a new seed`
  }
  await db.query(
    `INSERT INTO read_model_static_baseline_checks (landscape_id, version_id, attempt_outcome, attempt_reason, attempted_at)
     SELECT $1, $2, $3, $4, now()
      WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2)
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET
       attempt_outcome = EXCLUDED.attempt_outcome, attempt_reason = EXCLUDED.attempt_reason, attempted_at = now()`,
    params.slice(0, 4),
  )
}

/**
 * The queued maintenance of a summary workspace's baseline (run with the
 * static cold build, `staticColdBuildQueue.ts` wiring in `index.ts`): SEED it
 * when unseeded — the backfill of every workspace marked before the static-plane ageing work
 * step 2 — then WITNESS it. Never on the takeover path.
 */
export async function maintainStaticBaseline(options: {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  resolveTimeoutMs?: number
}): Promise<{ seed: StaticBaselineSeedReport; check: StaticBaselineCheckReport }> {
  const seed = await seedStaticBaseline(options)
  const check = await witnessStaticBaseline(options)
  return { seed, check }
}
