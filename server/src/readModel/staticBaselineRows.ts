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
 * the object and connection rows of a summary workspace brought to the
 * values of its frozen base documents.
 *
 * WHY. A promotion commits the static rows, detaches the ordinary projector,
 * then waits for every server's baseline fence to arm. A base document still
 * accepts (and acknowledges) a write during that wait, and nobody projects it:
 * the ordinary projector is gone and the static one never opens a base
 * document. The seed that follows reads the final base documents into
 * `read_model_static_baseline_entities`; this compares the rows with that
 * table and writes the ones that differ.
 *
 * WHAT IT NEVER TOUCHES:
 *  - an entity an overlay segment holds, in its stored document or in what the
 *    static projector recorded of it: the overlay's value is the served one;
 *  - an entity ModelMeta's tombstones name: the ModelMeta pass owns its row;
 *  - anything at all unless the table is sealed for the current mark and every
 *    document read here was read whole.
 * A row is removed only when neither the baseline nor ANY allow-listed overlay
 * document, listed by ModelMeta or not, holds the entity.
 *
 * The documents are read before the projection mutex, the rows compared and
 * written under it. ModelMeta's stored revision must not have moved between
 * the two, else the whole is done again. An overlay pass that commits first is
 * seen in the recorded snapshots; one that commits after writes its own value
 * over these rows, or finds the baseline through the "no winner" fallback.
 */

import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { captureSparseDraftEntityBases } from '../draft/sparse.js'
import { appendReadModelChange, type ReadModelChangePayload } from './changeFeed.js'
import { IdSetDeltaRecorder, withIdSetDeltaRecorder } from './contentDigest.js'
import { analyzeWithinCeiling } from './derivedStats.js'
import { bumpDiagramRenderGenerations } from './diagramRenderGeneration.js'
import { advanceReadModelGenerationWithinTransaction } from './health.js'
import { objectChangeWithCacheNeighbours } from './objectExplorer.js'
import type { OverlayCollection } from './overlayHistoryProtocol.js'
import { isProjectionMutexTimeout } from './projectionAuthority.js'
import { carryContentDigestsInTransaction } from './projectionIntegrity.js'
import { withReadModelProjectionTransaction } from './projectionTransaction.js'
import { deleteConnections, deleteObjects, upsertConnections, upsertObjects, type WorkspaceKey } from './projector.js'
import { metaDocumentIdOf } from './projectorService.js'
import { repairWorkspaceC4ParentIds } from './schema.js'
import { currentStaticBaselineSeedSql } from './staticBaselineSeed.js'
import { orderedOverlayDocumentIds, SHARD_BATCH } from './staticColdBuild.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import type { ConnectionInput, ObjectInput, Queryable } from './types.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'

const COLLECTIONS = ['object', 'connection'] as const
const ATTEMPTS = 3
const STATISTICS_LOCK_WAIT_MS = 3_000
const STATISTICS_TIMEOUT_MS = 10_000
const COMPARED_TABLES = ['read_model_static_baseline_entities', 'ro_objects', 'ro_connections'] as const
const SNAPSHOT_VERSION_SQL = "last_projected_revision::text || ':' || md5(last_projected_snapshot::text)"

export type StaticBaselineRowsOutcome = 'repaired' | 'unchanged' | 'not-applicable' | 'incomplete' | 'failed'

export interface StaticBaselineRowsReport {
  outcome: StaticBaselineRowsOutcome
  reason: string | null
  objects: { written: number; removed: number }
  connections: { written: number; removed: number }
  /** Rows that differ and were left alone: missing while a replaced ModelMeta
   * epoch may name them deleted, or held by a recorded snapshot alone. */
  left: number
}

/** Keeps, with the mark, the recorded snapshots as they stand now, by document.
 * One that has not moved since was recorded before the mark, by an earlier
 * promotion, and says nothing of what is served now. Its revision and content,
 * not `xmin`: a ModelMeta pass updates the row without recording. In the
 * transaction of the mark: a promotion interrupted right after it is finished
 * by the repair, which has nothing else to know them by. */
export async function recordOverlaySnapshotsAtMark(db: Queryable, key: WorkspaceKey): Promise<void> {
  await db.query(
    `UPDATE read_model_static_workspaces SET overlay_snapshots_at_mark = (
       SELECT COALESCE(jsonb_object_agg(document_id, ${SNAPSHOT_VERSION_SQL}), '{}'::jsonb) FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2)
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
}

const report = (outcome: StaticBaselineRowsOutcome, reason: string | null = null): StaticBaselineRowsReport => ({
  outcome, reason, objects: { written: 0, removed: 0 }, connections: { written: 0, removed: 0 }, left: 0,
})

interface Held {
  /** In the stored document of a segment ModelMeta lists. */
  listed: Set<string>
  /** In what the projector recorded of one. */
  recorded: Set<string>
  /** In either, of any allow-listed segment. */
  any: Set<string>
}
interface Facts {
  metaId: string
  revision: string
  /** A replaced ModelMeta epoch may hold deletions the current one lacks. */
  replacedMeta: boolean
  listedDocuments: Record<OverlayCollection, string[]>
  held: Record<OverlayCollection, Held>
  tombstones: Record<OverlayCollection, string[]>
}

const metaState = async (db: Queryable, key: WorkspaceKey, metaId: string): Promise<{ revision: string; replaced: boolean }> => {
  const { rows } = await db.query<{ revision: string; replaced: boolean }>(
    `SELECT COALESCE((SELECT revision FROM read_model_static_document_queue
              WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3), 0)::text AS revision,
            EXISTS (SELECT 1 FROM read_model_static_documents
              WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-epoch-source') AS replaced`,
    [key.landscapeId, key.versionId, metaId],
  )
  return rows[0]!
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []

/** Adds the keys and the inner ids of a segment's entries. */
function addHeld(into: Set<string>, entries: unknown): void {
  if (entries === null || typeof entries !== 'object') return
  for (const [entryKey, value] of Object.entries(entries)) {
    into.add(entryKey)
    const id = (value as { id?: unknown } | null)?.id
    if (typeof id === 'string') into.add(id)
  }
}

/** What the documents say; a string when one of them could not be read. */
async function readFacts(
  db: Pool, storage: StorageAdapterInterface, key: WorkspaceKey, timeoutMs: number,
): Promise<Facts | string> {
  const stored = readOnlyStorage(versionCopyAwareStorage(db, storage))
  const readOne = async (documentId: string | null): Promise<Record<string, unknown> | null> => {
    if (documentId) for await (const { doc } of readStoredDocuments(stored, [documentId], 1, timeoutMs)) return doc
    return null
  }
  const { rows: versions } = await db.query<{ root_url: string }>(
    'SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2', [key.landscapeId, key.versionId])
  const root = await readOne(metaDocumentIdOf(versions[0]?.root_url))
  const metaId = metaDocumentIdOf(root?.modelMetaUrl)
  if (!metaId) return 'the root is unreadable'
  // BEFORE the document: a write stored after this read moves it.
  const { revision, replaced } = await metaState(db, key, metaId)
  const rawMeta = await readOne(metaId)
  if (!rawMeta) return 'the ModelMeta is unreadable'
  const meta = withMetaUrlView(rawMeta) as Record<string, unknown>
  const { rows: allowed } = await db.query<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('object-overlay', 'connection-overlay')`,
    [key.landscapeId, key.versionId],
  )
  const listedDocuments = {
    object: orderedOverlayDocumentIds(meta.editsObjectShardUrls as unknown[] | undefined, meta.editsObjectShardUrl),
    connection: orderedOverlayDocumentIds(meta.editsConnectionShardUrls as unknown[] | undefined, meta.editsConnectionShardUrl),
  }
  const held: Facts['held'] = {
    object: { listed: new Set(), recorded: new Set(), any: new Set() },
    connection: { listed: new Set(), recorded: new Set(), any: new Set() },
  }
  for (const collection of COLLECTIONS) {
    const listed = new Set(listedDocuments[collection])
    const documents = new Set([
      ...listed, ...allowed.filter((row) => row.kind === `${collection}-overlay`).map((row) => row.document_id),
    ])
    for await (const { documentId, doc } of readStoredDocuments(stored, [...documents], SHARD_BATCH, timeoutMs)) {
      if (!doc) return `the ${collection} overlay ${documentId} is unreadable`
      const entries = doc[collection === 'object' ? 'objects' : 'connections']
      addHeld(held[collection].any, entries)
      if (listed.has(documentId)) addHeld(held[collection].listed, entries)
    }
  }
  return {
    metaId, revision, replacedMeta: replaced, listedDocuments, held,
    tombstones: { object: strings(meta.deletedObjectIds), connection: strings(meta.deletedConnectionIds) },
  }
}

/** The baseline values whose row differs or is missing, and the rows no
 * document holds. */
async function rowsThatDiffer<T extends { id: string }>(
  tx: Queryable, key: WorkspaceKey, collection: OverlayCollection, facts: Facts,
): Promise<{ upserts: T[]; deleteIds: string[]; left: number }> {
  const table = collection === 'object' ? 'ro_objects' : 'ro_connections'
  const { rows } = await tx.query<{ data: T; left: boolean }>(
    `SELECT baseline.data, (served.id IS NULL AND $6::boolean) OR baseline.entity_id = ANY($7::text[]) AS left
       FROM read_model_static_baseline_entities baseline
       LEFT JOIN ${table} served
         ON served.landscape_id = $1 AND served.version_id = $2 AND served.id = baseline.entity_id
      WHERE baseline.landscape_id = $1 AND baseline.version_id = $2 AND baseline.collection = $3
        AND baseline.data->>'id' = baseline.entity_id
        AND served.data IS DISTINCT FROM baseline.data
        AND NOT (baseline.entity_id = ANY($4::text[])) AND NOT (baseline.entity_id = ANY($5::text[]))
      ORDER BY baseline.entity_id`,
    [key.landscapeId, key.versionId, collection, [...facts.held[collection].listed], facts.tombstones[collection],
      facts.replacedMeta, [...facts.held[collection].recorded]],
  )
  const { rows: orphans } = await tx.query<{ id: string }>(
    `SELECT served.id FROM ${table} served
      WHERE served.landscape_id = $1 AND served.version_id = $2
        AND NOT EXISTS (
          SELECT 1 FROM read_model_static_baseline_entities baseline
           WHERE baseline.landscape_id = $1 AND baseline.version_id = $2 AND baseline.collection = $3
             AND baseline.entity_id = served.id)
        AND NOT (served.id = ANY($4::text[])) AND NOT (served.id = ANY($5::text[]))
      ORDER BY served.id`,
    [key.landscapeId, key.versionId, collection, [...facts.held[collection].any], facts.tombstones[collection]],
  )
  const upserts = rows.filter((row) => !row.left).map((row) => row.data)
  return { upserts, deleteIds: orphans.map((row) => row.id), left: rows.length - upserts.length }
}

async function writeRows(
  tx: Queryable, key: WorkspaceKey, orgId: string | null,
  objects: { upserts: ObjectInput[]; deleteIds: string[] },
  connections: { upserts: ConnectionInput[]; deleteIds: string[] },
): Promise<void> {
  const { rows } = await tx.query<{ projected: string }>(
    `SELECT projected_generation::text AS projected FROM read_model_projection_state
      WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
  const objectIds = [...objects.upserts.map(({ id }) => id), ...objects.deleteIds]
  const connectionIds = [...connections.upserts.map(({ id }) => id), ...connections.deleteIds]
  const recorder = new IdSetDeltaRecorder()
  await withIdSetDeltaRecorder(tx, recorder, async () => {
    const token = await advanceReadModelGenerationWithinTransaction(tx, key, orgId)
    const connectionChange: ReadModelChangePayload = {
      kind: 'connections', upsertIds: connections.upserts.map(({ id }) => id), deleteIds: connections.deleteIds,
    }
    // Before the rows move: the neighbours are read from them.
    const objectChange = await objectChangeWithCacheNeighbours(tx, key, {
      kind: 'objects', upsertIds: objects.upserts.map(({ id }) => id), deleteIds: objects.deleteIds,
    })
    await captureSparseDraftEntityBases(tx, key, 'object', objectIds)
    await captureSparseDraftEntityBases(tx, key, 'connection', connectionIds)
    await bumpDiagramRenderGenerations(tx, key, token.generation, { objectIds, connectionIds })
    await upsertObjects(tx, key, orgId, objects.upserts)
    // As the ModelMeta pass: a deletion rewrites the diagrams that hold the id.
    const { rows: holding } = await tx.query<{ diagram_id: string }>(
      `SELECT diagram_id FROM ro_diagram_objects
        WHERE landscape_id = $1 AND version_id = $2 AND object_id = ANY($3::text[])
       UNION
       SELECT diagram_id FROM ro_diagram_connections
        WHERE landscape_id = $1 AND version_id = $2 AND connection_id = ANY($4::text[])`,
      [key.landscapeId, key.versionId, objects.deleteIds, connections.deleteIds],
    )
    await captureSparseDraftEntityBases(tx, key, 'diagram', holding.map((row) => row.diagram_id), { deepSelfOnly: true })
    await deleteObjects(tx, key, objects.deleteIds)
    await upsertConnections(tx, key, orgId, connections.upserts)
    await deleteConnections(tx, key, connections.deleteIds)
    const reparented = await repairWorkspaceC4ParentIds(tx, key)
    await appendReadModelChange(tx, key, token, reparented.length || (objectIds.length && connectionIds.length)
      ? { kind: 'reset', scope: 'all' }
      : objectIds.length ? objectChange : connectionChange)
  })
  if (rows[0]) await carryContentDigestsInTransaction(tx, key, Number(rows[0].projected), recorder.deltasByKind())
}

/** Refresh query statistics after seeding so that the planner can estimate
 * row counts before the projection mutex is held. Use
 * one short transaction per table: no two table locks are held together.
 * Bounded, and never a reason not to compare: without it, writing thousands of
 * rows holds the mutex for seconds, and another projection tries again. */
async function refreshStatistics(db: Pool, key: WorkspaceKey): Promise<void> {
  let client: PoolClient | undefined
  let failure: Error | undefined
  try {
    client = await db.connect()
    for (const table of COMPARED_TABLES) {
      await client.query('BEGIN')
      await client.query(`SET LOCAL statement_timeout = '${STATISTICS_TIMEOUT_MS}ms'`)
      await analyzeWithinCeiling(client, key, [table], { lockWaitMs: STATISTICS_LOCK_WAIT_MS })
      await client.query('COMMIT')
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error))
    console.warn(`[read-model] rows compared without fresh statistics for ${key.landscapeId}/${key.versionId}:`, error)
  } finally {
    // Closed, not given back, when a transaction may still be open on it.
    client?.release(failure)
  }
}

async function attempt(options: StaticBaselineRowsOptions): Promise<StaticBaselineRowsReport | 'moved'> {
  const { db, storage, workspace: key } = options
  const facts = await readFacts(db, storage, key, options.resolveTimeoutMs ?? 15_000)
  if (typeof facts === 'string') return report('incomplete', facts)
  await options.onPhase?.('documents-read')
  return withReadModelProjectionTransaction(db, key, 'static', async (tx) => {
    const { rows: workspaces } = await tx.query<{ usable: boolean; org_id: string | null; at_mark: Record<string, string> | null }>(
      `SELECT ${currentStaticBaselineSeedSql('workspace')} IS NOT NULL AND workspace.base_version_id IS NULL AS usable,
              workspace.overlay_snapshots_at_mark AS at_mark,
              (SELECT org_id FROM read_model_projection_state state
                WHERE state.landscape_id = $1 AND state.version_id = $2) AS org_id
         FROM read_model_static_workspaces workspace
        WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
      [key.landscapeId, key.versionId],
    )
    if (!workspaces[0]?.usable) return report('not-applicable', 'no sealed baseline of its own for the current mark')
    const now = await metaState(tx, key, facts.metaId)
    if (now.revision !== facts.revision || now.replaced !== facts.replacedMeta) return 'moved'
    const { rows: segments } = await tx.query<{ collection: OverlayCollection; document_id: string; version: string; snapshot: unknown }>(
      `SELECT collection, document_id, ${SNAPSHOT_VERSION_SQL} AS version, last_projected_snapshot AS snapshot
         FROM read_model_overlay_segments WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId],
    )
    for (const segment of segments) {
      // Recorded before the mark, by an earlier promotion maybe: not current. No
      // versions kept (marked by an older server): each counts as current, which
      // touches fewer rows, never more.
      if (workspaces[0].at_mark?.[segment.document_id] === segment.version) continue
      addHeld(facts.held[segment.collection].any, segment.snapshot)
      if (facts.listedDocuments[segment.collection].includes(segment.document_id)) {
        addHeld(facts.held[segment.collection].recorded, segment.snapshot)
      }
    }
    // Even with statistics, one workspace among many may be planned as one row:
    // PostgreSQL multiplies the odds of the two columns of its key. These two
    // never gain from a nested loop.
    const { rows: planner } = await tx.query<{ nested: string }>(`SELECT current_setting('enable_nestloop') AS nested`)
    await tx.query('SET LOCAL enable_nestloop = off')
    const objects = await rowsThatDiffer<ObjectInput>(tx, key, 'object', facts)
    const connections = await rowsThatDiffer<ConnectionInput>(tx, key, 'connection', facts)
    await tx.query(`SELECT set_config('enable_nestloop', $1, true)`, [planner[0]!.nested])
    const result: StaticBaselineRowsReport = {
      outcome: 'repaired', reason: null,
      objects: { written: objects.upserts.length, removed: objects.deleteIds.length },
      connections: { written: connections.upserts.length, removed: connections.deleteIds.length },
      left: objects.left + connections.left,
    }
    if (![objects, connections].some(({ upserts, deleteIds }) => upserts.length || deleteIds.length)) {
      return { ...result, outcome: 'unchanged' }
    }
    await writeRows(tx, key, workspaces[0].org_id, objects, connections)
    return result
  })
}

export interface StaticBaselineRowsOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  resolveTimeoutMs?: number
  /** Test seam: the documents are read, the mutex not taken yet. */
  onPhase?: (phase: 'documents-read') => Promise<void> | void
}

/** See the module header. Never throws: a failure is reported and logged as
 * `read_model.static_baseline_rows_unfinished`, with its reason. */
export async function repairRowsFromStaticBaseline(options: StaticBaselineRowsOptions): Promise<StaticBaselineRowsReport> {
  let result = report('failed', `the ModelMeta moved, or the projection mutex was held, during ${ATTEMPTS} attempts`)
  try {
    await refreshStatistics(options.db, options.workspace)
    for (let tries = 0; tries < ATTEMPTS; tries += 1) {
      const outcome = await attempt(options).catch((error: unknown) => {
        if (isProjectionMutexTimeout(error)) return 'moved' as const
        throw error
      })
      if (outcome === 'moved') continue
      result = outcome
      break
    }
  } catch (error) {
    result = report('failed', error instanceof Error ? error.message : String(error))
  }
  const line = JSON.stringify({
    event: result.outcome === 'repaired' ? 'read_model.static_baseline_rows_repaired' : 'read_model.static_baseline_rows_unfinished',
    workspace: `${options.workspace.landscapeId}/${options.workspace.versionId}`,
    ...result,
  })
  // On stderr, always: `seed:static-baseline --json` owns stdout.
  if (result.outcome !== 'unchanged' || result.left) console.warn(line)
  return result
}
