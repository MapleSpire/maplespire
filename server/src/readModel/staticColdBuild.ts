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
 * the static cold build — THE STATIC COLD BUILD: the `ro_*` rows of a summary (static)
 * workspace rebuilt from Automerge into a SHADOW, compared with the live rows,
 * and — when nothing moved meanwhile — the shadow's id sets sealed as the
 * workspace's content digest.
 *
 * WHY. The static plane had no cold build (`staticDeltaProjector.ts`, "a
 * static one has no cold build"): its rows were a source of truth nothing
 * could rebuild, and `projectionIntegrity.ts` read `not-verifiable` for every
 * summary workspace. The baseline IS in Automerge — the performance fixtures'
 * base shards are allow-listed (`object-base`, `connection-base`,
 * `decision-record-base`) though `toPerformanceControlMeta` keeps them out of
 * the ModelMeta, and a promoted workspace keeps its frozen shards in
 * `ModelMeta.objectShardUrls` and `root.shardUrls`. This is the independent
 * witness the seal, the reaper and the version copy need.
 *
 * WHAT IT READS — DURABLE STORAGE ONLY. Every document is materialised from
 * the storage adapter by an EPHEMERAL `Repo` (`network: []`), a few at a time,
 * shut down before the next batch opens (`materializeRegistryDiagrams`'s
 * discipline, `promoteSummaryWorkspace.ts`): no structure holds the whole
 * workspace — one batch of WASM documents and one page of plain copies
 * (`readStoredDocuments`). That is NOT a flat process peak: measured
 *, peak RSS ~1.0 GiB at 12 000
 * objects and ~1.6 GiB at 100 000 (8.3x the objects, 1.6x the peak; most of
 * it external/WASM memory, which never shrinks — the high-water mark of the
 * largest batch seen, not a cause diagnosed further), 37 s and 317 s.
 * The live repo — the one serving peers — is never asked to load a frozen
 * shard, and the storage it is given refuses every write (`readOnlyStorage`).
 * A change the live repo holds and has not saved is not seen. A change saved
 * and projected meanwhile moves the generation (inconclusive); one saved
 * between a pass's snapshot and its flush can make a run read `differs`
 * without moving it — which is why a run seals only when the id sets agree.
 *
 * WHAT IT WRITES. Into the SHADOW: session-local TEMPORARY tables named like
 * the 22 `ro_*` tables, on ONE dedicated connection whose `search_path` puts
 * `pg_temp` first — so the production writers (`upsertObjects`,
 * `upsertConnections`, `syncGroups`, `upsertDiagrams`, `deleteObjects`,
 * `upsertDecisionRecords`, `rebuildReadModelDerivedStats`,
 * `repairWorkspaceC4ParentIds`…) write the shadow with exactly the column
 * values they write live, and nothing here re-implements a row mapper except
 * the diagram membership batch (`writeDiagramDocBatch`, whose row shape is
 * the static `replaceDiagramMembership`'s). The connection is DESTROYED at
 * the end, never returned to the pool: a pooled session that kept these temp
 * tables would send the next borrower's `ro_*` writes into them. Outside the
 * shadow it writes only the seal (`sealContentDigestsAtGeneration`, under the
 * projection mutex) and one row of `read_model_static_cold_builds`.
 *
 * THE COMPOSITION RULE (the static plane's, by its own writers):
 *  - objects / connections: the base shards in order (ModelMeta's list, then
 *    the allow-listed ones it does not name, by document id), then the overlay
 *    segments in canonical order (`canonicalOverlayDocumentIds`: the write
 *    head last), upserted by inner id (last wins), then the ModelMeta
 *    tombstones deleted;
 *  - groups: `ModelMeta.groups`, a full sync (membership and
 *    `effective_parent_id` with it);
 *  - decision records: the base decision shards, then
 *    `ModelMeta.decisionRecords`, then the tombstones;
 *  - diagrams: the registry shards of `root.shardUrls` in order, each entry
 *    merged over the row (`mergeRegistryMetaOverRow`), tombstoned ids skipped;
 *    then each diagram's DiagramDoc (its registry `docUrl`) merged over that
 *    (`mergeDiagramDocOverRow`), its membership and flows from the document;
 *  - the derived tables recomputed (`rebuildReadModelDerivedStats`), and the
 *    fields repairs write straight to SQL recomputed
 *    (`repairWorkspaceC4ParentIds`).
 *  The live plane can legitimately differ from this rule where its result
 *  depends on the ORDER its passes ran: that is a
 *  difference this build reports, not one it hides.
 *
 * WHEN THE COMPARISON COUNTS. Only if the rows held still: the projection
 * state's `observed_generation` and `projected_generation` equal and
 * unchanged from the start of the build to the snapshot the comparison reads,
 * and no saved revision is waiting in `read_model_static_document_queue` at
 * either end. Otherwise the run is `inconclusive` — reported, never sealed.
 *
 * NEVER ON THE TAKEOVER OR RECOVERY PATH: it is a queued
 * maintenance job (`maintenance/staticColdBuildQueue.ts`), its duration and
 * memory measured at 12 000 and 100 000 objects
 *. Nothing in the projector
 * imports it but the maintenance wiring (`staticColdBuild.test.ts`).
 */

import { performance } from 'node:perf_hooks'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import { DIGEST_KINDS, parseDigestRow, type ContentDigest, type DigestKind } from './contentDigest.js'
import { rebuildReadModelDerivedStats, upsertDecisionRecords, deleteDecisionRecords } from './derivedStats.js'
import { duplicateIdDefects, readEntityMap, summarizeModelDefects, type ModelDefect, type ModelDefectSource } from './modelDefects.js'
import { canonicalOverlayDocumentIds } from './overlayHistoryProtocol.js'
import { sealContentDigestsAtGeneration } from './projectionIntegrity.js'
import { withReadModelProjectionTransaction } from './projectionTransaction.js'
import { isProjectionMutexTimeout, isReadModelAuthorityLoss } from './projectionAuthority.js'
import {
  deleteConnections,
  deleteDiagrams,
  deleteObjects,
  insertDiagramFlowIndex,
  lastOccurrenceById,
  syncGroups,
  upsertConnections,
  upsertDiagrams,
  upsertObjects,
  type WorkspaceKey,
} from './projector.js'
import { metaDocumentIdOf } from './projectorService.js'
import { repairWorkspaceC4ParentIds } from './schema.js'
import { mergeDiagramDocOverRow, mergeRegistryMetaOverRow } from './staticDeltaProjector.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'
import type { ConnectionInput, DiagramInput, FlowInput, GroupInput, ObjectInput, Queryable } from './types.js'

/** Every `ro_*` table, shadowed and compared. A table added to the read model
 * and not here is neither rebuilt nor compared: `staticColdBuild.integration.test.ts`
 * checks this list against the schema's `ro_%` tables. */
export const STATIC_COLD_BUILD_TABLES = [
  'ro_objects', 'ro_connections', 'ro_groups', 'ro_diagrams', 'ro_decision_records',
  'ro_object_technologies', 'ro_group_technologies', 'ro_object_tags', 'ro_group_tags', 'ro_object_teams',
  'ro_group_objects', 'ro_diagram_objects', 'ro_diagram_groups', 'ro_diagram_connections', 'ro_connection_flows',
  'ro_flows', 'ro_flow_objects', 'ro_diagram_flow_index',
  'ro_diagram_summaries', 'ro_connection_stats', 'ro_object_child_stats', 'ro_workspace_stats',
] as const

export type StaticColdBuildTable = typeof STATIC_COLD_BUILD_TABLES[number]

/** How many documents one ephemeral Repo materialises before it is shut
 * down. Shards are the large documents (hundreds of entities each); a
 * DiagramDoc is small. */
export const SHARD_BATCH = 2
export const DIAGRAM_DOC_BATCH = 16

export type StaticColdBuildOutcome = 'equal' | 'differs' | 'inconclusive' | 'not-applicable'

export interface StaticColdBuildTableDiff {
  table: StaticColdBuildTable
  /** Rows the live table holds and the shadow does not, column for column
   * (timestamps excluded). A row whose content differs counts once here and
   * once in `shadowOnly`. */
  liveOnly: number
  shadowOnly: number
  /** Up to five primary keys of each side (workspace columns left out). */
  liveSample: string[]
  shadowSample: string[]
}

export interface StaticColdBuildMemory {
  baselineRssBytes: number
  peakRssBytes: number
  peakHeapUsedBytes: number
  peakExternalBytes: number
  peakArrayBuffersBytes: number
  samples: number
}

export interface StaticColdBuildReport {
  workspace: WorkspaceKey
  outcome: StaticColdBuildOutcome
  /** Why a run is `inconclusive` or `not-applicable`. */
  reason: string | null
  /** The generation the comparison was made at (null when it never got there). */
  generation: number | null
  sealed: boolean
  shadowDigests: Partial<Record<DigestKind, ContentDigest>>
  liveDigests: Partial<Record<DigestKind, ContentDigest>>
  diffs: StaticColdBuildTableDiff[]
  /** Sum of `liveOnly + shadowOnly` over every table. */
  rowsOutOfStep: number
  defects: ModelDefect[]
  /** `unreadable`: the root, the ModelMeta, a shard or a registry document —
   * what the four id sets are built from; any makes the run inconclusive.
   * `diagramDocsUnreadable`: DiagramDocs, reported as defects only. */
  documents: { read: number; unreadable: number; diagramDocsUnreadable: number }
  shadowRows: Partial<Record<'objects' | 'connections' | 'groups' | 'diagrams' | 'decisionRecords', number>>
  durationMs: number
  phasesMs: Record<string, number>
  memory: StaticColdBuildMemory
}

export type StaticColdBuildPhase = 'shadow-built' | 'compared'

export interface StaticColdBuildOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  /** Per document. A frozen shard that is not in storage is a defect, not a
   * wait: the default is the promotion's materialisation timeout. */
  resolveTimeoutMs?: number
  /** Seal when the run is conclusive. Default true. */
  seal?: boolean
  /** Record the run in `read_model_static_cold_builds`. Default true. */
  record?: boolean
  memorySampleMs?: number
  /** Test seam: observe (or race) the run between its phases. */
  onPhase?: (phase: StaticColdBuildPhase) => Promise<void> | void
  log?: (message: string) => void
}

interface ControlMarkers {
  observed: number | null
  projected: number | null
  owed: number
}

const unique = (values: readonly unknown[]): string[] =>
  [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0))]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const urlOf = (documentId: string): string => `automerge:${documentId}`

/**
 * The base documents of one collection, in the order their entities are
 * applied: the ModelMeta's list first (its order is the client's last-wins
 * order, overlays excluded — they come after, in canonical order), then the
 * allow-listed base documents the ModelMeta does not name, by document id.
 * Exported for its unit test.
 */
export function orderedBaseDocumentIds(
  listedInMeta: readonly unknown[],
  overlayDocumentIds: ReadonlySet<string>,
  allowListed: readonly string[],
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const pointer of listedInMeta) {
    const id = metaDocumentIdOf(pointer)
    if (!id || overlayDocumentIds.has(id) || seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }
  for (const id of [...allowListed].sort()) {
    if (overlayDocumentIds.has(id) || seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }
  return ordered
}

/** The overlay segments of one collection, canonical order (head last), as
 * the static projector's ModelMeta pass orders them. Exported for its test. */
export function orderedOverlayDocumentIds(segments: readonly unknown[] | undefined, head: unknown): string[] {
  const ids = unique((segments ?? []).map((pointer) => metaDocumentIdOf(pointer)))
  const current = metaDocumentIdOf(head) ?? undefined
  return canonicalOverlayDocumentIds(ids, current)
}

/** The registry documents, `root.shardUrls` in order, the write head
 * appended when a root does not list it. Exported for its test. */
export function orderedRegistryDocumentIds(shardUrls: readonly unknown[] | undefined, writeUrl: unknown): string[] {
  const ids = unique((shardUrls ?? []).map((pointer) => metaDocumentIdOf(pointer)))
  const head = metaDocumentIdOf(writeUrl)
  if (head && !ids.includes(head)) ids.push(head)
  return ids
}

// Moved to `storedDocuments.ts` (shared with the static diagram catch-up catch-up); re-exported
// here for the callers and tests that import them from the cold build.
export { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'

class MemorySampler {
  private readonly timer: NodeJS.Timeout
  readonly memory: StaticColdBuildMemory

  constructor(intervalMs: number) {
    const now = process.memoryUsage()
    this.memory = {
      baselineRssBytes: now.rss,
      peakRssBytes: now.rss,
      peakHeapUsedBytes: now.heapUsed,
      peakExternalBytes: now.external,
      peakArrayBuffersBytes: now.arrayBuffers,
      samples: 1,
    }
    this.timer = setInterval(() => this.sample(), intervalMs)
    this.timer.unref()
  }

  sample(): void {
    const now = process.memoryUsage()
    this.memory.peakRssBytes = Math.max(this.memory.peakRssBytes, now.rss)
    this.memory.peakHeapUsedBytes = Math.max(this.memory.peakHeapUsedBytes, now.heapUsed)
    this.memory.peakExternalBytes = Math.max(this.memory.peakExternalBytes, now.external)
    this.memory.peakArrayBuffersBytes = Math.max(this.memory.peakArrayBuffersBytes, now.arrayBuffers)
    this.memory.samples += 1
  }

  stop(): StaticColdBuildMemory {
    clearInterval(this.timer)
    this.sample()
    return this.memory
  }
}

async function controlMarkers(db: Queryable, key: WorkspaceKey): Promise<ControlMarkers> {
  const { rows } = await db.query<{ observed: string | null; projected: string | null; owed: string }>(
    `SELECT (SELECT observed_generation::text FROM read_model_projection_state
              WHERE landscape_id = $1 AND version_id = $2) AS observed,
            (SELECT projected_generation::text FROM read_model_projection_state
              WHERE landscape_id = $1 AND version_id = $2) AS projected,
            (SELECT count(*)::text FROM read_model_static_document_queue queue
              WHERE queue.landscape_id = $1 AND queue.version_id = $2 AND queue.revision > queue.projected_revision
                -- Only what a projector CAN consume: its pending scan joins
                -- the allow-list. A queue row left for a document off the
                -- allow-list (a write racing the reaper's page) is
                -- never projected, and counted here it read every later
                -- build as moving, for ever (QA review MAJOR 1).
                AND EXISTS (SELECT 1 FROM read_model_static_documents allow
                             WHERE allow.landscape_id = queue.landscape_id AND allow.version_id = queue.version_id
                               AND allow.document_id = queue.document_id)) AS owed`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  return {
    observed: row?.observed === null || row?.observed === undefined ? null : Number(row.observed),
    projected: row?.projected === null || row?.projected === undefined ? null : Number(row.projected),
    owed: Number(row?.owed ?? 0),
  }
}

/** Why two markers say the rows did not hold still, or null when they did. */
export function markersMoved(start: ControlMarkers, end: ControlMarkers): string | null {
  if (start.projected === null || start.observed === null) return 'the workspace has no projection state row'
  if (start.observed !== start.projected) {
    return `a projection was in flight at the start (observed ${start.observed}, projected ${start.projected})`
  }
  if (start.owed > 0) return `${start.owed} saved revision(s) were not yet projected at the start`
  if (end.observed !== start.observed || end.projected !== start.projected) {
    return `the read model moved during the build (generation ${start.projected} -> observed ${end.observed}, projected ${end.projected})`
  }
  if (end.owed > 0) return `${end.owed} saved revision(s) arrived during the build and were not yet projected`
  return null
}

/** The live table's schema, resolved BEFORE the shadow shadows it. */
export async function liveSchemaOf(client: PoolClient): Promise<string> {
  const { rows } = await client.query<{ schema: string | null }>(
    `SELECT n.nspname AS schema FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass('ro_objects')`,
  )
  const schema = rows[0]?.schema
  if (!schema) throw new Error('static cold build: ro_objects does not resolve on this connection')
  if (schema.startsWith('pg_temp')) throw new Error('static cold build: ro_objects already resolves to a temporary table')
  return schema
}

export const qualified = (schema: string, table: string): string =>
  `"${schema.replace(/"/g, '""')}"."${table}"`

/**
 * The shadow: one TEMP table per `ro_*` table, `LIKE` the live one (defaults,
 * generated columns, constraints, indexes — the writers' `ON CONFLICT`
 * targets), with `pg_temp` first on the search path. Then PROVED: every name
 * must now resolve to this session's temporary schema, or nothing is written.
 */
export async function createShadow(client: PoolClient, liveSchema: string): Promise<void> {
  for (const table of STATIC_COLD_BUILD_TABLES) {
    await client.query(`CREATE TEMP TABLE ${table} (LIKE ${qualified(liveSchema, table)} INCLUDING ALL)`)
  }
  await client.query(`SELECT set_config('search_path', 'pg_temp, ' || current_setting('search_path'), false)`)
  const { rows } = await client.query<{ table_name: string; shadowed: boolean }>(
    `SELECT name AS table_name, to_regclass(name) IS NOT NULL
            AND (SELECT relnamespace FROM pg_class WHERE oid = to_regclass(name)) = pg_my_temp_schema() AS shadowed
       FROM unnest($1::text[]) AS name`,
    [[...STATIC_COLD_BUILD_TABLES]],
  )
  const loose = rows.filter((row) => !row.shadowed).map((row) => row.table_name)
  if (loose.length) throw new Error(`static cold build: the shadow does not shadow ${loose.join(', ')}`)
}

/**
 * ANALYZE the shadow's tables. Temporary tables get no autovacuum, so with no
 * statistics the planner estimates `rows=1` for tables that hold thousands,
 * and the writers' per-call derived reads (`refreshConnectionStats` and its
 * siblings, which the production writers run on every batch) become nested
 * loops over the whole shadow — measured at 12 000 objects: ~5 s per
 * `ro_connection_stats` refresh, minutes for the build. Called when the
 * number of documents written reaches a power of two, so the statistics
 * follow the tables' growth at a logarithmic cost.
 */
const ANALYZED_SHADOW_TABLES = [
  'ro_objects', 'ro_connections', 'ro_groups', 'ro_diagrams', 'ro_group_objects', 'ro_diagram_objects',
  'ro_diagram_groups', 'ro_diagram_connections', 'ro_connection_flows', 'ro_connection_stats',
  'ro_object_child_stats', 'ro_diagram_summaries', 'ro_decision_records',
] as const

async function analyzeShadow(client: PoolClient): Promise<void> {
  await client.query(`ANALYZE ${ANALYZED_SHADOW_TABLES.map((table) => `pg_temp.${table}`).join(', ')}`)
}

const isPowerOfTwo = (n: number): boolean => n > 0 && (n & (n - 1)) === 0

async function inTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    const result = await work()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}

interface ColumnInfo { name: string; type: string }

async function comparableColumns(client: PoolClient, liveTable: string): Promise<{ columns: ColumnInfo[]; key: string[] }> {
  const { rows } = await client.query<{ name: string; type: string }>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [liveTable],
  )
  const { rows: keyRows } = await client.query<{ name: string }>(
    `SELECT a.attname AS name
       FROM pg_index i
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position) ON true
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY k.position`,
    [liveTable],
  )
  const workspaceColumns = new Set(['landscape_id', 'version_id'])
  const columns = rows.filter((column) => !workspaceColumns.has(column.name)
    // WHEN a row was written, not WHAT it says.
    && !column.type.startsWith('timestamp'))
  const key = keyRows.map((row) => row.name).filter((name) => !workspaceColumns.has(name))
  return { columns, key }
}

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`

async function diffTable(
  client: PoolClient,
  liveSchema: string,
  table: StaticColdBuildTable,
  key: WorkspaceKey,
): Promise<StaticColdBuildTableDiff> {
  const live = qualified(liveSchema, table)
  const { columns, key: keyColumns } = await comparableColumns(client, live)
  const list = columns.map((column) => ident(column.name)).join(', ')
  const sampleKey = keyColumns.length
    ? `concat_ws('|', ${keyColumns.map(ident).join(', ')})`
    : `md5(row_to_json(side)::text)`
  const { rows } = await client.query<{
    live_only: string; shadow_only: string; live_sample: string[] | null; shadow_sample: string[] | null
  }>(
    `WITH live_rows AS (SELECT ${list} FROM ${live} WHERE landscape_id = $1 AND version_id = $2),
          shadow_rows AS (SELECT ${list} FROM pg_temp.${table} WHERE landscape_id = $1 AND version_id = $2),
          live_only AS (SELECT * FROM live_rows EXCEPT ALL SELECT * FROM shadow_rows),
          shadow_only AS (SELECT * FROM shadow_rows EXCEPT ALL SELECT * FROM live_rows)
     SELECT (SELECT count(*) FROM live_only)::text AS live_only,
            (SELECT count(*) FROM shadow_only)::text AS shadow_only,
            (SELECT array_agg(sample ORDER BY sample) FROM (
               SELECT ${sampleKey} AS sample FROM live_only side ORDER BY 1 LIMIT 5) picked) AS live_sample,
            (SELECT array_agg(sample ORDER BY sample) FROM (
               SELECT ${sampleKey} AS sample FROM shadow_only side ORDER BY 1 LIMIT 5) picked) AS shadow_sample`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  return {
    table,
    liveOnly: Number(row?.live_only ?? 0),
    shadowOnly: Number(row?.shadow_only ?? 0),
    liveSample: row?.live_sample ?? [],
    shadowSample: row?.shadow_sample ?? [],
  }
}

const DIGEST_TABLES: Record<DigestKind, StaticColdBuildTable> = {
  object: 'ro_objects', connection: 'ro_connections', group: 'ro_groups', diagram: 'ro_diagrams',
}

/** `digestSql`'s aggregate over a NAMED table — the live one qualified, the
 * shadow one in `pg_temp` — since the bare name resolves to the shadow here. */
async function digestOf(client: PoolClient, tableRef: string, key: WorkspaceKey): Promise<ContentDigest | null> {
  const { rows } = await client.query<{ n: string; x: string }>(
    `SELECT count(*)::bigint AS n,
            lpad(to_hex(coalesce(bit_xor(('x' || md5(id))::bit(64)::bigint), 0)), 16, '0') AS x
       FROM ${tableRef} WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return parseDigestRow(rows[0])
}

interface ShadowContext {
  client: PoolClient
  /** ANALYZE the shadow's TEMP tables as they grow (they get no autovacuum).
   * False when the writers target the LIVE tables (`buildStaticRows`). */
  analyze: boolean
  storage: StorageAdapterInterface
  key: WorkspaceKey
  orgId: string | null
  timeoutMs: number
  defects: ModelDefect[]
  documents: { read: number; unreadable: number; diagramDocsUnreadable: number }
  refusals: { count: number }
}

async function readOne(context: ShadowContext, documentId: string): Promise<Record<string, unknown> | null> {
  for await (const entry of readStoredDocuments(context.storage, [documentId], 1, context.timeoutMs)) {
    if (entry.doc) context.documents.read += 1
    else context.documents.unreadable += 1
    return entry.doc
  }
  return null
}

/** Stream one collection's documents into the shadow, each document's
 * entities in one transaction (`lastOccurrenceById` within the document, as
 * every live pass does), later documents overwriting earlier ones by id. */
async function streamEntities<T extends { id: string }>(
  context: ShadowContext,
  documentIds: readonly string[],
  field: 'objects' | 'connections' | 'decisionRecords',
  source: ModelDefectSource,
  write: (entities: T[]) => Promise<void>,
): Promise<number> {
  let written = 0
  let documentsWritten = 0
  for await (const { documentId, doc } of readStoredDocuments(context.storage, documentIds, SHARD_BATCH, context.timeoutMs)) {
    documentsWritten += 1
    if (isPowerOfTwo(documentsWritten) && context.analyze) await analyzeShadow(context.client)
    if (!doc) {
      context.documents.unreadable += 1
      context.defects.push({ kind: 'document-unreadable', source, url: urlOf(documentId) })
      continue
    }
    context.documents.read += 1
    const map = readEntityMap<T>(doc, field, source, urlOf(documentId), context.defects)
    const values = Object.values(map).filter((value) => isRecord(value)) as T[]
    if (field === 'decisionRecords') {
      // One inner id under two keys: the last kept, as for every kind (two
      // copies in one `upsertDecisionRecords` statement would raise 21000).
      const last = new Map(values.map((value) => [value.id, value]))
      written += last.size
      await inTransaction(context.client, () => write([...last.values()]))
      continue
    }
    const { kept, dropped } = lastOccurrenceById(field === 'objects' ? 'object' : 'connection', values)
    context.defects.push(...duplicateIdDefects(source, dropped))
    written += kept.length
    await inTransaction(context.client, () => write(kept))
  }
  return written
}

/** The registry phase: every registry document in order, each entry merged
 * over the shadow row (`mergeRegistryMetaOverRow`, the registry pass's rule),
 * a tombstoned id skipped. Keyed by MAP KEY, as the registry pass keys it. */
async function streamRegistry(
  context: ShadowContext,
  documentIds: readonly string[],
  tombstoned: ReadonlySet<string>,
): Promise<void> {
  let documentsWritten = 0
  for await (const { documentId, doc } of readStoredDocuments(context.storage, documentIds, SHARD_BATCH, context.timeoutMs)) {
    documentsWritten += 1
    if (isPowerOfTwo(documentsWritten) && context.analyze) await analyzeShadow(context.client)
    if (!doc) {
      context.documents.unreadable += 1
      context.defects.push({ kind: 'document-unreadable', source: 'registry-shard', url: urlOf(documentId) })
      continue
    }
    context.documents.read += 1
    const map = readEntityMap<DiagramInput & { docUrl?: string }>(doc, 'diagrams', 'registry-shard', urlOf(documentId), context.defects)
    const next: DiagramInput[] = []
    for (const [id, meta] of Object.entries(map)) {
      if (!id || !isRecord(meta) || tombstoned.has(id)) continue
      next.push({ ...(meta as DiagramInput), id })
    }
    if (!next.length) continue
    await inTransaction(context.client, async () => {
      const { rows } = await context.client.query<{ id: string; data: Record<string, unknown> }>(
        `SELECT id, data FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`,
        [context.key.landscapeId, context.key.versionId, next.map((meta) => meta.id)],
      )
      const current = new Map(rows.map((row) => [row.id, row.data]))
      await upsertDiagrams(context.client, context.key, context.orgId,
        next.map((meta) => mergeRegistryMetaOverRow(current.get(meta.id), meta)))
    })
  }
}

interface DiagramRow { id: string; data: Record<string, unknown> }

interface StaticDiagramDocLike extends DiagramInput {
  flows?: Record<string, FlowInput>
}

/**
 * The DiagramDoc phase for one batch of diagrams: each row's document read
 * (its registry `docUrl`), merged over the row (`mergeDiagramDocOverRow`),
 * its membership and flows written as `projectLiveDiagram` +
 * `replaceDiagramMembership` write them — insert-only, the shadow holding no
 * membership for these diagrams yet, and the per-diagram summaries left to
 * the final `rebuildReadModelDerivedStats`. A diagram whose document is
 * absent or unreadable keeps its registry row and the membership its row
 * names, with no flow index (the static plane's `flowIndex: null`).
 */
async function writeDiagramDocBatch(context: ShadowContext, rows: readonly DiagramRow[]): Promise<void> {
  const withDoc = rows
    .map((row) => ({ row, documentId: metaDocumentIdOf(row.data.docUrl) }))
  const documentIds = unique(withDoc.map((entry) => entry.documentId))
  const docs = new Map<string, Record<string, unknown> | null>()
  for await (const { documentId, doc } of readStoredDocuments(context.storage, documentIds, DIAGRAM_DOC_BATCH, context.timeoutMs)) {
    docs.set(documentId, doc)
    if (doc) context.documents.read += 1
    else {
      // NOT a partial witness (round-2 reviews): a DiagramDoc contributes no
      // id to the four sealed tables, and a registered DiagramDoc that never
      // reached this server is a real, lasting state the live plane serves
      // too (its registry row, no flow index). Counted and reported as a
      // defect; the comparison says whether the rows agree.
      context.documents.diagramDocsUnreadable += 1
      context.defects.push({ kind: 'document-unreadable', source: 'diagram', url: urlOf(documentId) })
    }
  }
  const merged: DiagramInput[] = []
  const objectPairs: Array<[string, string]> = []
  const groupPairs: Array<[string, string]> = []
  const connectionPairs: Array<[string, string]> = []
  const flowRows: Array<{ diagramId: string; flowId: string; connectionId: string }> = []
  const flowIndex: Array<{ diagramId: string; flows: FlowInput[] }> = []
  for (const { row, documentId } of withDoc) {
    const doc = documentId ? docs.get(documentId) ?? null : null
    if (doc) {
      const diagramDoc = doc as unknown as StaticDiagramDocLike
      merged.push(mergeDiagramDocOverRow(row.data, diagramDoc, row.id))
      for (const id of unique(diagramDoc.objectIds ?? [])) objectPairs.push([row.id, id])
      for (const id of unique(diagramDoc.groupIds ?? [])) groupPairs.push([row.id, id])
      for (const id of unique(diagramDoc.connectionIds ?? [])) connectionPairs.push([row.id, id])
      const flows = Object.values(diagramDoc.flows ?? {}) as FlowInput[]
      for (const flow of flows) {
        for (const connectionId of unique((flow.steps ?? []).map((step) => step.connectionId))) {
          flowRows.push({ diagramId: row.id, flowId: flow.id, connectionId })
        }
      }
      if (isRecord(diagramDoc.flows)) flowIndex.push({ diagramId: row.id, flows })
    } else {
      for (const id of unique((row.data.objectIds as unknown[] | undefined) ?? [])) objectPairs.push([row.id, id])
      for (const id of unique((row.data.groupIds as unknown[] | undefined) ?? [])) groupPairs.push([row.id, id])
      for (const id of unique((row.data.connectionIds as unknown[] | undefined) ?? [])) connectionPairs.push([row.id, id])
    }
  }
  const { client, key, orgId } = context
  await inTransaction(client, async () => {
    if (merged.length) await upsertDiagrams(client, key, orgId, merged)
    for (const [table, column, pairs] of [
      ['ro_diagram_objects', 'object_id', objectPairs],
      ['ro_diagram_groups', 'group_id', groupPairs],
      ['ro_diagram_connections', 'connection_id', connectionPairs],
    ] as const) {
      if (!pairs.length) continue
      await client.query(
        `INSERT INTO ${table} (landscape_id, version_id, org_id, diagram_id, ${column})
         SELECT $1, $2, $3, pair.diagram_id, pair.member_id
           FROM unnest($4::text[], $5::text[]) AS pair(diagram_id, member_id)`,
        [key.landscapeId, key.versionId, orgId, pairs.map(([diagram]) => diagram), pairs.map(([, member]) => member)],
      )
    }
    if (flowRows.length) {
      await client.query(
        `INSERT INTO ro_connection_flows (landscape_id, version_id, org_id, diagram_id, flow_id, connection_id)
         SELECT $1, $2, $3, item.diagram_id, item.flow_id, item.connection_id
           FROM unnest($4::text[], $5::text[], $6::text[]) AS item(diagram_id, flow_id, connection_id)`,
        [key.landscapeId, key.versionId, orgId,
          flowRows.map((flow) => flow.diagramId), flowRows.map((flow) => flow.flowId), flowRows.map((flow) => flow.connectionId)],
      )
    }
    if (flowIndex.length) await insertDiagramFlowIndex(client, key, orgId, flowIndex)
  })
}

async function streamDiagramDocs(context: ShadowContext): Promise<void> {
  let after = ''
  let pages = 0
  for (;;) {
    pages += 1
    if (isPowerOfTwo(pages) && context.analyze) await analyzeShadow(context.client)
    const { rows } = await context.client.query<DiagramRow>(
      `SELECT id, data FROM ro_diagrams
        WHERE landscape_id = $1 AND version_id = $2 AND id > $3
        ORDER BY id LIMIT $4`,
      [context.key.landscapeId, context.key.versionId, after, DIAGRAM_DOC_BATCH * 4],
    )
    if (!rows.length) return
    await writeDiagramDocBatch(context, rows)
    after = rows[rows.length - 1]!.id
  }
}

async function shadowCount(client: PoolClient, table: StaticColdBuildTable, key: WorkspaceKey): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_temp.${table} WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return Number(rows[0]?.n ?? 0)
}

/** Build the shadow from Automerge (see the module header for the rule). */
async function buildShadow(
  context: ShadowContext,
  allowList: ReadonlyMap<string, string[]>,
  rootUrl: string,
  phasesMs: Record<string, number>,
): Promise<void> {
  const timed = async (phase: string, work: () => Promise<void>) => {
    const startedAt = performance.now()
    await work()
    phasesMs[phase] = Math.round((performance.now() - startedAt) * 10) / 10
  }
  const { client, key, orgId } = context
  const root = await readOne(context, metaDocumentIdOf(rootUrl) ?? '')
  if (!root) {
    context.defects.push({ kind: 'document-unreadable', source: 'root', url: null })
    return
  }
  const metaId = metaDocumentIdOf(root.modelMetaUrl)
  const rawMeta = metaId ? await readOne(context, metaId) : null
  if (!rawMeta) {
    context.defects.push({ kind: metaId ? 'document-unreadable' : 'root-no-model-reference', source: 'model-meta', url: metaId ? urlOf(metaId) : null })
    return
  }
  // the URL fields as their ruling values, plain strings — the ModelMeta
  // pass reads them the same way (`withMetaUrlView`).
  const meta = withMetaUrlView(rawMeta) as Record<string, unknown>
  const objectOverlays = orderedOverlayDocumentIds(meta.editsObjectShardUrls as unknown[] | undefined, meta.editsObjectShardUrl)
  const connectionOverlays = orderedOverlayDocumentIds(meta.editsConnectionShardUrls as unknown[] | undefined, meta.editsConnectionShardUrl)
  const objectBase = orderedBaseDocumentIds(
    (meta.objectShardUrls as unknown[] | undefined) ?? [], new Set(objectOverlays), allowList.get('object-base') ?? [])
  const connectionBase = orderedBaseDocumentIds(
    (meta.connectionShardUrls as unknown[] | undefined) ?? [], new Set(connectionOverlays), allowList.get('connection-base') ?? [])
  const decisionBase = orderedBaseDocumentIds(
    (meta.decisionRecordShardUrls as unknown[] | undefined) ?? [], new Set(), allowList.get('decision-record-base') ?? [])

  await timed('objectsMs', async () => {
    await streamEntities<ObjectInput>(context, [...objectBase, ...objectOverlays], 'objects', 'object-shard',
      (objects) => upsertObjects(client, key, orgId, objects))
  })
  await timed('connectionsMs', async () => {
    await streamEntities<ConnectionInput>(context, [...connectionBase, ...connectionOverlays], 'connections', 'connection-shard',
      (connections) => upsertConnections(client, key, orgId, connections))
  })
  await timed('groupsMs', async () => {
    const groups = Object.values(readEntityMap<GroupInput>(meta, 'groups', 'model-meta', metaId ? urlOf(metaId) : null, context.defects))
      .filter((group) => isRecord(group))
    const { kept, dropped } = lastOccurrenceById('group', groups)
    context.defects.push(...duplicateIdDefects('model-meta', dropped))
    // Tombstoned members excluded, as the static ModelMeta pass does.
    const tombstonedObjects = new Set(unique((meta.deletedObjectIds as unknown[] | undefined) ?? []))
    await inTransaction(client, () => syncGroups(client, key, orgId, kept, { excludeMemberIds: tombstonedObjects }))
  })
  await timed('decisionRecordsMs', async () => {
    await streamEntities<{ id: string }>(context, decisionBase, 'decisionRecords', 'decision-record-shard',
      (records) => upsertDecisionRecords(client, key, orgId, records))
    const own = isRecord(meta.decisionRecords) ? Object.values(meta.decisionRecords).filter(isRecord) : []
    await inTransaction(client, async () => {
      await upsertDecisionRecords(client, key, orgId, own)
      await deleteDecisionRecords(client, key, orgId, unique((meta.deletedDecisionRecordIds as unknown[] | undefined) ?? []))
    })
  })
  const deletedDiagramIds = new Set(unique((meta.deletedDiagramIds as unknown[] | undefined) ?? []))
  await timed('registryMs', async () => {
    await streamRegistry(context, orderedRegistryDocumentIds(root.shardUrls as unknown[] | undefined, root.registryWriteUrl), deletedDiagramIds)
  })
  await timed('diagramDocsMs', () => streamDiagramDocs(context))
  await timed('tombstonesMs', async () => {
    if (context.analyze) await analyzeShadow(client)
    await inTransaction(client, async () => {
      await deleteObjects(client, key, unique((meta.deletedObjectIds as unknown[] | undefined) ?? []))
      await deleteConnections(client, key, unique((meta.deletedConnectionIds as unknown[] | undefined) ?? []))
      await deleteDiagrams(client, key, [...deletedDiagramIds])
    })
  })
  await timed('derivedMs', async () => {
    await inTransaction(client, async () => {
      await rebuildReadModelDerivedStats(client, key, orgId)
      // The fields repairs write straight to SQL, recomputed rather than
      // trusted (`repairWorkspaceC4ParentIds`: the shadow's are written by
      // the same writers, so this is a check that finds nothing to change).
      await repairWorkspaceC4ParentIds(client, key)
    })
  })
}

export interface StaticRowsBuild {
  defects: ModelDefect[]
  documents: { read: number; unreadable: number; diagramDocsUnreadable: number }
  refusals: number
  phasesMs: Record<string, number>
}

/**
 * the same composition, written by the same production writers, into
 * the tables `client` resolves — the LIVE `ro_*` tables of a workspace nobody
 * serves yet (a summary copy in preparation, `versionCopy.ts`), whose rows the
 * caller has emptied first. Same rule, same order, no shadow and no
 * comparison: the rows ARE the build. `allowList` maps the base kinds
 * (`object-base`, `connection-base`, `decision-record-base`) to document ids.
 */
export async function buildStaticRows(options: {
  client: PoolClient
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  orgId: string | null
  rootUrl: string
  allowList: ReadonlyMap<string, string[]>
  resolveTimeoutMs?: number
}): Promise<StaticRowsBuild> {
  const refusals = { count: 0 }
  const context: ShadowContext = {
    client: options.client,
    analyze: false,
    storage: readOnlyStorage(options.storage, refusals),
    key: options.workspace,
    orgId: options.orgId,
    refusals,
    timeoutMs: options.resolveTimeoutMs ?? 15_000,
    defects: [],
    documents: { read: 0, unreadable: 0, diagramDocsUnreadable: 0 },
  }
  const phasesMs: Record<string, number> = {}
  await buildShadow(context, options.allowList, options.rootUrl, phasesMs)
  return { defects: context.defects, documents: context.documents, refusals: refusals.count, phasesMs }
}

interface WorkspaceFacts {
  isStatic: boolean
  /** a summary copy still being built (or failed): its rows are the
   * copy job's work in progress, not a projection to witness. */
  copyState: string | null
  baseVersionId: string | null
  rootUrl: string | null
  orgId: string | null
  allowList: Map<string, string[]>
}

async function workspaceFacts(db: Queryable, key: WorkspaceKey): Promise<WorkspaceFacts> {
  const { rows } = await db.query<{
    base_version_id: string | null; root_url: string | null; org_id: string | null; copy_state: string | null
  }>(
    `SELECT workspace.base_version_id,
            (SELECT copy.state FROM read_model_version_copies copy
              WHERE copy.landscape_id = $1 AND copy.version_id = $2 AND copy.state <> 'published') AS copy_state,
            (SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2) AS root_url,
            (SELECT org_id FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2) AS org_id
       FROM read_model_static_workspaces workspace
      WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  const allowList = new Map<string, string[]>()
  if (row) {
    const { rows: documents } = await db.query<{ document_id: string; kind: string }>(
      `SELECT document_id, kind FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2
          AND kind IN ('object-base', 'connection-base', 'decision-record-base')`,
      [key.landscapeId, key.versionId],
    )
    for (const document of documents) {
      const list = allowList.get(document.kind) ?? []
      list.push(document.document_id)
      allowList.set(document.kind, list)
    }
  }
  return {
    isStatic: Boolean(row),
    copyState: row?.copy_state ?? null,
    baseVersionId: row?.base_version_id ?? null,
    rootUrl: row?.root_url ?? null,
    orgId: row?.org_id ?? null,
    allowList,
  }
}

/** One row per workspace, the LAST run: what an operator
 * read. Cascades away with the workspace's static row. */
async function recordRun(db: Queryable, report: StaticColdBuildReport, startedAt: Date): Promise<void> {
  await db.query(
    `INSERT INTO read_model_static_cold_builds (
       landscape_id, version_id, outcome, reason, generation, sealed, rows_out_of_step,
       report, duration_ms, peak_rss_bytes, started_at, finished_at, sealed_at
     )
     SELECT $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, now(), CASE WHEN $6::boolean THEN now() END
      WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2)
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET
       outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, generation = EXCLUDED.generation,
       -- an unsealed run keeps the date of the last seal.
       sealed_at = CASE WHEN EXCLUDED.sealed THEN now() ELSE GREATEST(read_model_static_cold_builds.sealed_at,
         CASE WHEN read_model_static_cold_builds.sealed THEN read_model_static_cold_builds.finished_at END) END,
       sealed = EXCLUDED.sealed, rows_out_of_step = EXCLUDED.rows_out_of_step, report = EXCLUDED.report,
       duration_ms = EXCLUDED.duration_ms, peak_rss_bytes = EXCLUDED.peak_rss_bytes,
       started_at = EXCLUDED.started_at, finished_at = now()`,
    [
      report.workspace.landscapeId, report.workspace.versionId, report.outcome, report.reason,
      report.generation, report.sealed, report.rowsOutOfStep,
      JSON.stringify({ ...report, defects: summarizeModelDefects(report.defects) }),
      Math.round(report.durationMs), report.memory.peakRssBytes, startedAt,
    ],
  )
}

/**
 * Run the static cold build of one workspace (see the module header).
 * Throws on a failure of its own (a query, the shadow refusing to shadow);
 * an unreadable document is a DEFECT in the report, not a throw.
 */
export async function runStaticColdBuild(options: StaticColdBuildOptions): Promise<StaticColdBuildReport> {
  const { db, workspace: key } = options
  const log = options.log ?? (() => undefined)
  const startedAt = new Date()
  const started = performance.now()
  const sampler = new MemorySampler(options.memorySampleMs ?? 50)
  const phasesMs: Record<string, number> = {}
  const defects: ModelDefect[] = []
  const documents = { read: 0, unreadable: 0, diagramDocsUnreadable: 0 }
  const refusals = { count: 0 }
  const report = (fields: Partial<StaticColdBuildReport> & Pick<StaticColdBuildReport, 'outcome'>): StaticColdBuildReport => ({
    workspace: key,
    reason: null,
    generation: null,
    sealed: false,
    shadowDigests: {},
    liveDigests: {},
    diffs: [],
    rowsOutOfStep: 0,
    defects,
    documents,
    shadowRows: {},
    durationMs: performance.now() - started,
    phasesMs,
    memory: sampler.stop(),
    ...fields,
  })

  let result: StaticColdBuildReport
  try {
    const facts = await workspaceFacts(db, key)
    if (!facts.isStatic) {
      result = report({ outcome: 'not-applicable', reason: 'not a static (summary) workspace' })
    } else if (facts.copyState) {
      result = report({ outcome: 'not-applicable', reason: `a summary copy that is ${facts.copyState}, not yet published` })
    } else if (facts.baseVersionId) {
      result = report({ outcome: 'not-applicable', reason: `a sparse draft: its rows are its base version ${facts.baseVersionId}'s` })
    } else if (!facts.rootUrl) {
      result = report({ outcome: 'not-applicable', reason: 'the workspace has no versions row (deleted)' })
    } else {
      const start = await controlMarkers(db, key)
      const client = await db.connect()
      // DESTROYED, always: this session carries the shadow (see the header).
      let destroyWith: Error = new Error('static cold build: shadow session ended')
      try {
        const liveSchema = await liveSchemaOf(client)
        await createShadow(client, liveSchema)
        const context: ShadowContext = {
          client, analyze: true,
          // a summary COPY's DiagramDocs are forked on first open;
          // until then each reads as its source's chunks pinned at the copy's
          // request (`versionCopy.ts`, `versionCopyAwareStorage`). Any other
          // workspace reads through unchanged.
          storage: readOnlyStorage(versionCopyAwareStorage(db, options.storage), refusals),
          key, orgId: facts.orgId, refusals,
          timeoutMs: options.resolveTimeoutMs ?? 15_000, defects, documents,
        }
        const buildStarted = performance.now()
        await buildShadow(context, facts.allowList, facts.rootUrl, phasesMs)
        phasesMs.shadowMs = Math.round((performance.now() - buildStarted) * 10) / 10
        const shadowRows = {
          objects: await shadowCount(client, 'ro_objects', key),
          connections: await shadowCount(client, 'ro_connections', key),
          groups: await shadowCount(client, 'ro_groups', key),
          diagrams: await shadowCount(client, 'ro_diagrams', key),
          decisionRecords: await shadowCount(client, 'ro_decision_records', key),
        }
        log(`[static-cold-build] ${key.landscapeId}/${key.versionId}: shadow built in ${phasesMs.shadowMs} ms `
          + `(${shadowRows.objects} objects, ${shadowRows.connections} connections, ${shadowRows.diagrams} diagrams)`)
        await options.onPhase?.('shadow-built')

        // THE COMPARISON, in one snapshot of the live rows, with the markers
        // read in the same snapshot.
        const compareStarted = performance.now()
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        let end: ControlMarkers
        const diffs: StaticColdBuildTableDiff[] = []
        const liveDigests: Partial<Record<DigestKind, ContentDigest>> = {}
        const shadowDigests: Partial<Record<DigestKind, ContentDigest>> = {}
        try {
          end = await controlMarkers(client, key)
          for (const table of STATIC_COLD_BUILD_TABLES) diffs.push(await diffTable(client, liveSchema, table, key))
          for (const kind of DIGEST_KINDS) {
            const live = await digestOf(client, qualified(liveSchema, DIGEST_TABLES[kind]), key)
            const shadow = await digestOf(client, `pg_temp.${DIGEST_TABLES[kind]}`, key)
            if (live) liveDigests[kind] = live
            if (shadow) shadowDigests[kind] = shadow
          }
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw error
        }
        phasesMs.compareMs = Math.round((performance.now() - compareStarted) * 10) / 10
        await options.onPhase?.('compared')
        const rowsOutOfStep = diffs.reduce((sum, diff) => sum + diff.liveOnly + diff.shadowOnly, 0)
        // A witness that could not read a document is PARTIAL: its shadow lacks
        // what that document holds, so neither "equal" nor "differs" would be a
        // fact about the rows (review B1/F1: one unreadable shard sealed an id
        // set the rows never had, and the workspace read `mismatch` until the
        // next run; an unreadable root sealed four empty sets).
        const partial = documents.unreadable > 0 || documents.read === 0
          ? `${documents.unreadable} document(s) unreadable, ${documents.read} read: the witness is partial`
          : refusals.count > 0
            ? `${refusals.count} storage write(s) refused: the witness tried to write Automerge`
            : null
        const moved = markersMoved(start, end) ?? partial
        // SEALED ONLY WHEN THE FOUR ID SETS AGREE (review N1). A seal is carried
        // by delta from then on, so one written over ids the live rows do not
        // have can never clear before the next run — whether the difference is
        // corruption, an order the live passes ran in, or a change landing
        // between a pass's snapshot and its flush. A `differs` run is reported
        // (the report row, the queue's error log) and leaves the seals as they
        // are; a content-only difference (ids equal) still seals the ids.
        const idsAgree = DIGEST_KINDS.every((kind) =>
          Boolean(shadowDigests[kind] && liveDigests[kind]
            && shadowDigests[kind]!.n === liveDigests[kind]!.n && shadowDigests[kind]!.x === liveDigests[kind]!.x))
        let sealed = false
        let sealRefusal: string | null = null
        if (!moved && idsAgree && options.seal !== false) {
          // THE SEAL — the shadow's id sets, independent of the rows — only if
          // the row is still at the generation compared (`observed =
          // projected = generation`, under the projection mutex).
          const sealStarted = performance.now()
          try {
            sealed = await withReadModelProjectionTransaction(db, key, 'static', (tx) =>
              sealContentDigestsAtGeneration(tx, key, start.projected!, shadowDigests, defects))
          } catch (error) {
            // A projection holding the mutex past its ceiling, or the plane lost
            // (a demotion): the rows are moving or no longer the static plane's,
            // so there is nothing to seal — the run is inconclusive, not failed.
            if (!isProjectionMutexTimeout(error) && !isReadModelAuthorityLoss(error)) throw error
            sealRefusal = isProjectionMutexTimeout(error)
              ? 'the projection mutex was held past its ceiling at the seal'
              : 'the workspace left the static plane before the seal'
          }
          phasesMs.sealMs = Math.round((performance.now() - sealStarted) * 10) / 10
        }
        const sealMoved = !moved && idsAgree && options.seal !== false && !sealed
          ? sealRefusal ?? 'the read model moved between the comparison and the seal'
          : null
        const reason = moved ?? sealMoved
        result = report({
          outcome: reason ? 'inconclusive' : rowsOutOfStep === 0 ? 'equal' : 'differs',
          reason,
          generation: start.projected,
          sealed,
          shadowDigests,
          liveDigests,
          diffs: diffs.filter((diff) => diff.liveOnly || diff.shadowOnly),
          rowsOutOfStep,
          shadowRows,
        })
        destroyWith = new Error('static cold build: shadow session ended (normal)')
      } finally {
        client.release(destroyWith)
      }
    }
    if (options.record !== false) await recordRun(db, result, startedAt)
    return result
  } finally {
    // On a throw too (review N1/F2): the 50 ms interval must not outlive the run.
    sampler.stop()
  }
}

/** Rebuild-equals-rows, as one line for a log. */
export function summarizeStaticColdBuild(report: StaticColdBuildReport): string {
  const head = `${report.workspace.landscapeId}/${report.workspace.versionId}: ${report.outcome}`
    + `${report.reason ? ` (${report.reason})` : ''}, ${Math.round(report.durationMs)} ms, `
    + `peak rss ${Math.round(report.memory.peakRssBytes / 1048576)} MiB, sealed=${report.sealed}`
  if (!report.diffs.length) return head
  return `${head}; out of step: ${report.diffs.map((diff) => `${diff.table} live-only ${diff.liveOnly} shadow-only ${diff.shadowOnly}`).join(', ')}`
}
