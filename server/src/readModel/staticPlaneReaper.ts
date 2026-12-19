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

import { createHash, randomUUID } from 'node:crypto'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { assertMaintenanceFence, type MaintenanceFence } from '../maintenance/coordinator.js'
import { envNumber } from '../envNumber.js'
import type { WorkspaceKey } from './projector.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import { modelEpochGcRoots } from './modelEpochStore.js'
import { ensureReapedAdmissionGuard } from './schema.js'
import { OVERLAY_RETENTION_DAYS } from './overlayHistoryStore.js'

/**
 * the static-plane reaper — THE STATIC PLANE REAPER.
 *
 * On a summary workspace nothing ever removed a retired overlay segment: the
 * static projector's chain fold (`foldOverlayChain`) takes a folded prefix out
 * of ModelMeta, but its documents stay claimed (`automerge_document_workspace`)
 * and allow-listed (`read_model_static_documents`), and for a static root THAT
 * union is GC's reachability authority (`gc.ts`) — so every segment the
 * workspace ever wrote was a GC root for ever, with its
 * `read_model_overlay_segments` row (and its full `last_projected_snapshot`)
 * beside it. This module is the missing reaper. It removes, for one workspace:
 *
 *  1. the segment's `read_model_overlay_segments` row,
 *  2. its allow-list row, queue and projection-state rows, entity bases,
 *     clear-scan cursor, terminal batch acknowledgements, and its admission
 *     row — after which neither SQL root of `gc.ts` names it,
 *
 * and records a TOMBSTONE (`read_model_static_reaped_documents`), so GC frees
 * the shard on its own next pass, under its own complete-marking rule.
 *
 * REPORT-ONLY BY DEFAULT (`apply: false`): the plan, its exact digest and what
 * it would remove, nothing written but the run row. An apply recomputes the
 * plan and refuses when an expected digest is given and differs
 * (a check that can delete what it inspects reports first).
 *
 * A SEGMENT IS REAPABLE ONLY WHEN ALL OF THESE HOLD, each named in the report
 * when it is the reason a segment is kept:
 *  - not the current head, and `retain_until` set and passed (`retained`
 *    otherwise: NULL means RETAINED, as everywhere else — `gc.ts`);
 *  - outside the RETENTION FLOOR: the old heads of the `floor` most recent
 *    published rotations of its collection are kept whatever their
 *    `retain_until` — the segment a client that went offline at N-1 … N-floor
 *    still writes into (`floor`). The minimum is 3, the count of
 *    previous summaries kept readable for returning offline clients;
 *  - named by no document of the INDEPENDENT ROOT WITNESS: the root and the
 *    ModelMeta of this version, of its drafts and forks (`parent_version_id`)
 *    and of the summary workspaces based on it (`base_version_id`), read from
 *    durable storage through a read-only adapter — every `automerge:` id any
 *    string in them carries, so a field this module does not know about still
 *    protects (`listed`); and by no epoch root (`epoch`) nor saved snapshot
 *    manifest (`snapshot`). An unreadable witness document makes the whole run
 *    `inconclusive`: nothing is reaped;
 *  - fully projected (`unprojected`: a queued revision above the projected
 *    one is a late write still to forward), with no forward in flight
 *    (`forwarding`), no rotation still `admitted` naming it
 *    (`rotation-in-flight`), no ordinary-head retirement, registry fold or
 *    registry rotation naming it (`protocol-row`, the rotated-workspace promotion's forwarding reads
 *    the first), admitted to THIS workspace or to none (`foreign-admission`),
 *    and allow-listed as an overlay or not at all (`unexpected-kind`).
 *
 * THE WITNESS AROUND AN APPLY (exit (1)): the static cold build cold build must read
 * `equal` BEFORE (else `refused`, nothing removed) and AFTER. The tombstones of
 * a run are UNRELEASED until the after-witness passes — GC keeps their storage
 * (`gc.ts`) and `restore` keeps the removed rows — and a failed after-witness
 * PUTS THE ROWS BACK (`witness-failed`). GC marking completeness is GC's own
 * rule: it deletes nothing on an incomplete mark (`gc.ts`, SAFETY 1).
 * What the cold build can and cannot see, said plainly (correctness review
 * m4): it rebuilds `ro_*` from what ModelMeta LISTS, and a candidate is
 * unlisted by construction — so it proves the run neither moved the read
 * model nor took a listed document; it cannot see a lost forwarding base.
 * That is the floor's and the SQL verdicts' job, each with its own test.
 *
 * A CLIENT THAT RETURNS AFTER THE REAP: its document is
 * admitted nowhere and can never be admitted again (a BEFORE INSERT guard on
 * `automerge_document_workspace`, `ensureReapedAdmissionGuard`, refuses every
 * claim of a tombstoned id, a bootstrap-minted one included), and it is off
 * the allow-list, so the static projector never applies it;
 * `acknowledgeDurableHeads` answers it `overlayReaped` from the RELEASED
 * tombstone, whatever the admission says, and the client REROUTES its
 * unconfirmed entity intents into the current head through its
 * conflict-averse carried replay — the batch the server already holds is
 * satisfied by its acknowledgement, and a later edit of another user wins
 * (`src/lib/automerge/bridge.ts`, `rerouteReapedOverlays`). A write
 * that still reaches a reaped document's storage (a stale route cache in a
 * running sync server, a write racing the page that reaps it) lands above
 * `arrival_watermark`: GC keeps it and the reaper reports it (`lateWrites`),
 * never silently. A write racing the page can leave a queue row for a
 * document no longer on the allow-list (its enqueue read the row before the
 * page deleted it): no projector consumes it, the cold build no longer counts
 * it (`staticColdBuild.ts`, `controlMarkers`), and the next apply deletes it
 * (`orphanQueueRows`). The storage hot path is deliberately not changed for
 * this (a share lock there broke the allow-list's delete-and-reinsert in
 * `markStaticReadModelWorkspace`, round-2 review).
 *
 * QUEUED MAINTENANCE ONLY: `staticPlaneReaperQueue.ts` runs it
 * under the due-work row and the coordinator's advisory lock, never on the
 * takeover path. The removal is paged (`pageSize` documents per transaction);
 * each page's transaction time is measured (`pages[].holdMs`) and recorded in
 * an internal measurement record.
 */

/** three previous summaries stay readable for returning clients. */
export const STATIC_REAPER_FLOOR_MIN = 3
export const STATIC_REAPER_FLOOR_ENV = 'STATIC_PLANE_REAPER_FLOOR'
export const DEFAULT_STATIC_REAPER_PAGE = 64

/** The floor, from `STATIC_PLANE_REAPER_FLOOR` (3 by default, never below 3:
 * a dangling `=` must not become 0 — the `envNumber` rule). Read per call. */
export function staticReaperFloor(env: NodeJS.ProcessEnv = process.env): number {
  return envNumber(STATIC_REAPER_FLOOR_ENV, {
    fallback: STATIC_REAPER_FLOOR_MIN,
    minimum: STATIC_REAPER_FLOOR_MIN,
    maximum: 1_000,
    integer: true,
  }, env)
}

export type StaticReapKeepReason =
  | 'current'
  | 'retained'
  | 'floor'
  | 'listed'
  | 'epoch'
  | 'snapshot'
  | 'unprojected'
  | 'forwarding'
  // the static clear repair parked an offline edit
  // on this segment while her dismissal decision is owed (`late_seen` non-empty
  // in its scan row). Reaped, the row and the edit would go with it. Not
  // for ever: the pass that runs once she decides (the resolve, or the
  // prune of her rows, owes it: `owePassToParkedClearEdits`) saves the row
  // with `late_seen` emptied (`staticClearRepair.ts`).
  | 'clear-repair-held'
  | 'rotation-in-flight'
  | 'protocol-row'
  | 'foreign-admission'
  | 'unexpected-kind'
  // a superseded base is not reaped until the superseded-base retirement (the write gate
  // refuses a reaped document) — kept, counted, reported.
  | 'superseded-held'

export interface StaticReapCandidate {
  documentId: string
  collection: 'object' | 'connection'
  retiredAt: string | null
  retainUntil: string
}

export type StaticReaperOutcome =
  | 'reported'
  | 'applied'
  | 'nothing-to-reap'
  | 'refused'
  | 'witness-failed'
  | 'inconclusive'
  | 'not-applicable'

export interface StaticReaperPage {
  documents: number
  /** BEGIN → COMMIT of the page's transaction (ms). */
  holdMs: number
}

export interface StaticReaperReport {
  workspace: WorkspaceKey
  runId: string
  mode: 'report' | 'apply'
  outcome: StaticReaperOutcome
  reason: string | null
  floor: number
  /** sha256 over the workspace and the sorted `collection:documentId` of the
   * candidates; null when there is none. */
  digest: string | null
  candidates: StaticReapCandidate[]
  kept: Partial<Record<StaticReapKeepReason, number>>
  /** What the plan would remove (rows), and the storage GC would then free. */
  rows: { segments: number; staticDocuments: number; admissions: number; segmentBytes: number }
  storage: { documents: number; rows: number; bytes: number }
  /** Overlay documents of the allow-list that no root names, with no segment
   * row: their retirement time is unknown, so they are never reaped. */
  unclassified: number
  /** Tombstones (any run) whose storage holds a write above the watermark. */
  lateWrites: string[]
  /** Documents an earlier run reaped and never released (it stopped between
   * a page and its after-witness), put back by this apply before its plan. */
  abandonedRestored: number
  /** Queue rows of RELEASED tombstones with no allow-list row (a write that
   * raced a page), deleted by an apply. */
  orphanQueueRows: number
  reaped: number
  pages: StaticReaperPage[]
  maxPageHoldMs: number | null
  witness: { before: string | null; after: string | null }
  startedAt: string
  durationMs: number
}

export type StaticReaperColdBuildWitness = () => Promise<{ outcome: string; reason?: string | null }>

export interface StaticReaperOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  /** Remove what the plan names. Default false: report only. */
  apply?: boolean
  /** Apply only if the recomputed digest is this one. */
  expectedDigest?: string
  floor?: number
  pageSize?: number
  /** The static cold build cold build, run before and after an apply. Required to apply. */
  coldBuild?: StaticReaperColdBuildWitness
  fence?: MaintenanceFence
  /** Record the run in `read_model_static_reaper_runs`. Default true. */
  record?: boolean
  resolveTimeoutMs?: number
  /** Test seam: between the plan and the first page. */
  beforeApply?: () => Promise<void>
  /**
   * Reap superseded base documents once their verdicts allow
   * it. Default FALSE, and production passes nothing: a running sync
   * server's write gate still places a reaped document from its in-memory
   * index and accepts a late write that nothing applies, a silent loss for a
   * client without intents. Every superseded base is kept as
   * `superseded-held` until the superseded-base retirement makes the gate refuse reaped documents.
   */
  reapSupersededBases?: boolean
}

const COLLECTIONS = new Set(['object', 'connection'])
const AUTOMERGE_ID = /automerge:([1-9A-HJ-NP-Za-km-z]{20,})/g

/** Every `automerge:` document id carried by any string of a plain value —
 * the conservative reading of "this document names that one". */
export function namedDocumentIds(value: unknown, into: Set<string> = new Set()): Set<string> {
  const stack: unknown[] = [value]
  while (stack.length) {
    const next = stack.pop()
    if (typeof next === 'string') {
      for (const match of next.matchAll(AUTOMERGE_ID)) into.add(match[1]!)
    } else if (Array.isArray(next)) {
      for (const item of next) stack.push(item)
    } else if (next && typeof next === 'object') {
      for (const item of Object.values(next as Record<string, unknown>)) stack.push(item)
    }
  }
  return into
}

function documentIdOfUrl(url: string): string | null {
  const match = /^automerge:([1-9A-HJ-NP-Za-km-z]+)/.exec(url)
  return match ? match[1]! : null
}

export function staticReapDigest(workspace: WorkspaceKey, candidates: readonly StaticReapCandidate[]): string | null {
  if (!candidates.length) return null
  const hash = createHash('sha256')
  hash.update(`${workspace.landscapeId}\u0000${workspace.versionId}\u0000`)
  hash.update(candidates.map((c) => `${c.collection}:${c.documentId}`).sort().join('\n'))
  return hash.digest('hex')
}

interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount?: number | null }>
}

async function relationExists(db: Queryable, table: string): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `SELECT to_regclass(current_schema() || '.' || $1) IS NOT NULL AS present`, [table])
  return rows[0]?.present === true
}

/** The retention FLOOR as a predicate on a `read_model_overlay_segments` row
 * aliased `alias`: its document is the old head of one of the `floorParam`
 * most recent PUBLISHED rotations of its collection. Shared with fsck's
 * retained set (`workspaceFsck.ts`), so the two never disagree. */
export function overlaySegmentFloorSql(alias: string, floorParam: string): string {
  return `(${alias}.document_id IN (
    SELECT ranked.old_document_id FROM (
      SELECT rotation.old_document_id,
             row_number() OVER (ORDER BY COALESCE(rotation.published_at, rotation.created_at) DESC,
                                         rotation.new_document_id DESC) AS depth
        FROM read_model_overlay_rotations rotation
       WHERE rotation.landscape_id = ${alias}.landscape_id AND rotation.version_id = ${alias}.version_id
         AND rotation.collection = ${alias}.collection AND rotation.status = 'published'
    ) ranked WHERE ranked.depth <= ${floorParam}))`
}

/** One row of the SQL verdict: a retired segment, or a superseded base. */
type Verdict = {
  document_id: string
  collection: string
  retired_at: Date | null
  retain_until: Date | null
  is_current: boolean
  retained: boolean
  floored: boolean
  unprojected: boolean
  forwarding: boolean
  /** A parked static clear repair (never set on a superseded base). */
  parked_clear_edit?: boolean
  in_flight: boolean
  protocol_row: boolean
  /** A superseded base held by the base-reaping hold (never set on a segment). */
  held?: boolean
  foreign_admission: boolean
  unexpected_kind: boolean
  segment_bytes: string
}

/**
 * The per-segment SQL verdict, shared by the plan and by every page's re-check
 * so the two can never disagree. `$1`/`$2` the workspace, `$3` the floor, `$4`
 * the document ids to judge (NULL: every segment of the workspace).
 */
async function segmentVerdicts(
  db: Queryable, workspace: WorkspaceKey, floor: number, ids: string[] | null, reapBases: boolean, lock = false,
) {
  // Every table a KEEP column reads is read WITHOUT a presence probe:
  // `read_model_overlay_clear_scans` (parked_clear_edit) and the three of
  // protocol_row (`read_model_ordinary_head_retirements`,
  // `read_model_registry_folds`, `read_model_registry_head_rotations`).
  // `ensureReadModelSchema` (migration 0001-baseline, every boot, before the
  // reaper queue is scheduled) creates them beside
  // `read_model_overlay_segments`, which this statement reads unprobed. A
  // probe answering `false` for an absent one dropped a reason to KEEP a
  // segment: for a protocol_row table the apply committed its removal
  // (tombstoned; the after-witness may put it back), as nothing else on the
  // apply path reads those tables; for the clear-scan table the apply
  // already failed on its copy of the rows, but the plan and its digest
  // listed the segment. Absent, the statement now fails and nothing is reaped.
  const { rows } = await db.query<Verdict>(
    `SELECT segment.document_id, segment.collection, segment.retired_at, segment.retain_until,
            segment.is_current,
            (segment.retain_until IS NULL OR segment.retain_until > now()) AS retained,
            ${overlaySegmentFloorSql('segment', '$3::int')} AS floored,
            EXISTS (SELECT 1 FROM read_model_static_document_queue queue
                     WHERE queue.landscape_id = $1 AND queue.version_id = $2
                       AND queue.document_id = segment.document_id
                       AND queue.revision > queue.projected_revision) AS unprojected,
            EXISTS (SELECT 1 FROM read_model_overlay_batch_acks ack
                     WHERE ack.landscape_id = $1 AND ack.version_id = $2
                       AND ack.document_id = segment.document_id
                       AND ack.status IN ('forwarding', 'forwarding_conflict')) AS forwarding,
            EXISTS (SELECT 1 FROM read_model_overlay_clear_scans scan
                     WHERE scan.landscape_id = $1 AND scan.version_id = $2
                       AND scan.document_id = segment.document_id
                       AND scan.late_seen <> '{}'::jsonb) AS parked_clear_edit,
            EXISTS (SELECT 1 FROM read_model_overlay_rotations rotation
                     WHERE rotation.landscape_id = $1 AND rotation.version_id = $2
                       AND rotation.status = 'admitted'
                       AND segment.document_id IN (rotation.old_document_id, rotation.new_document_id)) AS in_flight,
            (EXISTS (SELECT 1 FROM read_model_ordinary_head_retirements retirement
                     WHERE retirement.document_id = segment.document_id
                        OR retirement.folded_into = segment.document_id)
             OR EXISTS (SELECT 1 FROM read_model_registry_folds fold
                     WHERE fold.landscape_id = $1 AND fold.version_id = $2
                       AND segment.document_id IN (fold.head_document_id, fold.source_document_id))
             OR EXISTS (SELECT 1 FROM read_model_registry_head_rotations registry
                     WHERE registry.landscape_id = $1 AND registry.version_id = $2
                       AND segment.document_id IN (registry.old_document_id, registry.new_document_id))
            ) AS protocol_row,
            EXISTS (SELECT 1 FROM automerge_document_workspace admission
                     WHERE admission.document_id = segment.document_id
                       AND (admission.landscape_id <> $1 OR admission.version_id <> $2)) AS foreign_admission,
            EXISTS (SELECT 1 FROM read_model_static_documents allow
                     WHERE allow.document_id = segment.document_id
                       AND (allow.landscape_id <> $1 OR allow.version_id <> $2
                            OR allow.kind NOT IN ('object-overlay', 'connection-overlay'))) AS unexpected_kind,
            octet_length(segment::text)::text AS segment_bytes
       FROM read_model_overlay_segments segment
      WHERE segment.landscape_id = $1 AND segment.version_id = $2
        AND ($4::text[] IS NULL OR segment.document_id = ANY($4::text[]))
      ORDER BY segment.collection, segment.document_id
      ${lock ? 'FOR UPDATE OF segment' : ''}`,
    [workspace.landscapeId, workspace.versionId, floor, ids],
  )
  const bases = await supersededBaseVerdicts(db, workspace, ids)
  return [...rows, ...bases.map((row) => ({ ...row, held: !reapBases }))]
}

/**
 * the SUPERSEDED BASES, judged with the segment
 * verdict's columns so the plan and every page re-check read one shape. A base
 * the compaction replaced has no segment row; its age is the `committed_at`
 * of the fold whose journal names it (`journal.rewritten[].from`): the fold
 * re-kinds it and writes that row in ONE transaction
 * (`staticBaselineCompactionApply.ts`). Kept `OVERLAY_RETENTION_DAYS` from
 * there, with NO floor by count (the epoch count does not apply to
 * them). No fold naming it: `retained`, for ever. Also kept while a fenced
 * forward is owed on it (`forwarding`: a late write the fence recorded and
 * the projector has not carried yet), while a fold naming it is not `done`
 * (`protocol-row`: its ModelMeta change is still owed), and on the segment
 * rules' queue, admission and allow-list tests. The page locks the
 * allow-list rows before the re-check (`reapPage`), so `lock` adds nothing.
 */
async function supersededBaseVerdicts(db: Queryable, workspace: WorkspaceKey, ids: string[] | null) {
  if (!(await relationExists(db, 'read_model_static_baseline_folds'))) return []
  const { rows } = await db.query<Verdict>(
    `SELECT allow.document_id,
            CASE allow.kind WHEN 'superseded-object-base' THEN 'object' ELSE 'connection' END AS collection,
            fold.committed_at AS retired_at,
            fold.committed_at + make_interval(days => $4) AS retain_until,
            false AS is_current,
            (fold.committed_at IS NULL OR fold.committed_at + make_interval(days => $4) > now()) AS retained,
            false AS floored,
            EXISTS (SELECT 1 FROM read_model_static_document_queue queue
                     WHERE queue.landscape_id = $1 AND queue.version_id = $2
                       AND queue.document_id = allow.document_id
                       AND queue.revision > queue.projected_revision) AS unprojected,
            EXISTS (SELECT 1 FROM read_model_fenced_documents fenced
                     WHERE fenced.landscape_id = $1 AND fenced.version_id = $2
                       AND fenced.document_id = allow.document_id
                       AND fenced.received_revision > fenced.forwarded_revision) AS forwarding,
            false AS in_flight,
            EXISTS (SELECT 1 FROM read_model_static_baseline_folds owed
                     WHERE owed.landscape_id = $1 AND owed.version_id = $2 AND owed.state <> 'done'
                       AND owed.journal->'rewritten' @> jsonb_build_array(jsonb_build_object('from', allow.document_id))) AS protocol_row,
            EXISTS (SELECT 1 FROM automerge_document_workspace admission
                     WHERE admission.document_id = allow.document_id
                       AND (admission.landscape_id <> $1 OR admission.version_id <> $2)) AS foreign_admission,
            EXISTS (SELECT 1 FROM read_model_static_documents other
                     WHERE other.document_id = allow.document_id
                       AND (other.landscape_id <> $1 OR other.version_id <> $2)) AS unexpected_kind,
            '0' AS segment_bytes
       FROM read_model_static_documents allow
       LEFT JOIN LATERAL (
         SELECT max(folds.committed_at) AS committed_at FROM read_model_static_baseline_folds folds
          WHERE folds.landscape_id = $1 AND folds.version_id = $2
            AND folds.journal->'rewritten' @> jsonb_build_array(jsonb_build_object('from', allow.document_id))
       ) fold ON true
      WHERE allow.landscape_id = $1 AND allow.version_id = $2
        AND allow.kind IN ('superseded-object-base', 'superseded-connection-base')
        AND ($3::text[] IS NULL OR allow.document_id = ANY($3::text[]))
      ORDER BY allow.document_id`,
    [workspace.landscapeId, workspace.versionId, ids, OVERLAY_RETENTION_DAYS],
  )
  return rows
}


/** Why the SQL keeps a segment, or null when the SQL would reap it. */
function sqlKeepReason(row: Verdict): StaticReapKeepReason | null {
  if (row.is_current) return 'current'
  if (row.retained) return 'retained'
  if (row.floored) return 'floor'
  if (row.unprojected) return 'unprojected'
  if (row.forwarding) return 'forwarding'
  if (row.parked_clear_edit) return 'clear-repair-held'
  if (row.in_flight) return 'rotation-in-flight'
  if (row.protocol_row) return 'protocol-row'
  if (row.foreign_admission) return 'foreign-admission'
  if (row.unexpected_kind) return 'unexpected-kind'
  if (row.held) return 'superseded-held'
  return null
}

/** The independent root witness: every document id the roots and ModelMetas
 * of this version and of the versions that may share its documents name, read
 * from durable storage. Throws when one of them cannot be read. */
/** The root witness could not be read: the run is `inconclusive`. Any other
 * error is a database fault and throws (review m4). */
export class RootWitnessError extends Error {}

async function rootWitness(
  db: Queryable,
  storage: StorageAdapterInterface,
  workspace: WorkspaceKey,
  timeoutMs: number,
): Promise<{ named: Set<string>; documents: number }> {
  const hasBase = (await db.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'versions' AND column_name = 'parent_version_id') AS present`,
  )).rows[0]?.present === true
  const { rows } = await db.query<{ id: string; root_url: string | null }>(
    `SELECT version.id, version.root_url FROM versions version
      WHERE version.landscape_id = $1
        AND (version.id = $2
             ${hasBase ? 'OR version.parent_version_id = $2' : ''}
             OR EXISTS (SELECT 1 FROM read_model_static_workspaces based
                         WHERE based.landscape_id = version.landscape_id AND based.version_id = version.id
                           AND based.base_version_id = $2))`,
    [workspace.landscapeId, workspace.versionId],
  )
  const own = rows.find((row) => row.id === workspace.versionId)
  if (!own?.root_url || !documentIdOfUrl(own.root_url)) throw new RootWitnessError('the workspace has no root url')
  // A related version with no root names nothing; one whose url is not a
  // document url is refused like an unreadable one.
  const roots = rows.filter((row) => row.root_url).map((row) => {
    const id = documentIdOfUrl(row.root_url!)
    if (!id) throw new RootWitnessError(`version ${row.id} has an unreadable root url`)
    return id
  })
  const named = new Set<string>()
  const store = readOnlyStorage(storage)
  const read = async (ids: string[]): Promise<Record<string, unknown>[]> => {
    const out: Record<string, unknown>[] = []
    for await (const entry of readStoredDocuments(store, ids, 8, timeoutMs)) {
      if (!entry.doc) throw new RootWitnessError(`witness document ${entry.documentId} could not be read`)
      out.push(entry.doc)
    }
    return out
  }
  const rootDocs = await read(roots)
  const metaIds = new Set<string>()
  for (const root of rootDocs) {
    namedDocumentIds(root, named)
    for (const field of ['modelMetaUrl', 'modelUrl']) {
      const value = root[field]
      const id = typeof value === 'string' ? documentIdOfUrl(value) : null
      if (id && field === 'modelMetaUrl') metaIds.add(id)
    }
  }
  const metas = await read([...metaIds])
  for (const meta of metas) namedDocumentIds(meta, named)
  return { named, documents: rootDocs.length + metas.length }
}

async function sqlRootNames(db: Queryable, ids: readonly string[]): Promise<{ epoch: Set<string>; snapshot: Set<string> }> {
  const epoch = new Set<string>()
  const snapshot = new Set<string>()
  if (!ids.length) return { epoch, snapshot }
  const roots = await modelEpochGcRoots(db as never)
  const epochNamed = new Set<string>()
  for (const url of roots.urls) {
    const id = documentIdOfUrl(url)
    if (id) epochNamed.add(id)
  }
  for (const id of ids) if (epochNamed.has(id)) epoch.add(id)
  // Read WITHOUT a presence probe: a snapshot
  // naming a document is a reason to KEEP it, and `landscape_versions` is a
  // GLOBAL table (server/src/db/tableHomes.json). A probe answering "no
  // snapshot" for an absent table let the reaper delete what a snapshot
  // still names; absent, the plan now fails and nothing is reaped (when there
  // is a candidate to ask about: with none, the early return above answers).
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT candidate AS document_id FROM unnest($1::text[]) AS candidate
      WHERE EXISTS (SELECT 1 FROM landscape_versions snapshot
                     WHERE strpos(snapshot.manifest::text, candidate) > 0)`,
    [[...ids]],
  )
  for (const row of rows) snapshot.add(row.document_id)
  return { epoch, snapshot }
}

async function lateWriteTombstones(db: Queryable, workspace: WorkspaceKey): Promise<string[]> {
  if (!(await storageHasArrivalSeq(db))) return []
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT reaped.document_id FROM read_model_static_reaped_documents reaped
      WHERE reaped.landscape_id = $1 AND reaped.version_id = $2
        AND ${reapedLateWriteSql('reaped')}
      ORDER BY reaped.document_id`,
    [workspace.landscapeId, workspace.versionId],
  )
  return rows.map((row) => row.document_id)
}

/** Whether `automerge_storage` carries the arrival clock (`db.ts` adds it;
 * an isolated test schema may not). Without it no late write is decidable,
 * and {@link reapedLateWriteSql} must not be used. */
export async function storageHasArrivalSeq(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'automerge_storage'
         AND column_name = 'arrival_seq') AS present`,
  )
  return rows[0]?.present === true
}

/** A tombstone whose document's storage holds an arrival above its
 * watermark: a write reached it after the reap. Shared with `gc.ts`; needs
 * {@link storageHasArrivalSeq}. */
export function reapedLateWriteSql(alias: string): string {
  return `EXISTS (SELECT 1 FROM automerge_storage stored
                   WHERE split_part(stored.key, '/', 1) = ${alias}.document_id
                     AND split_part(stored.key, '/', 2) <> 'sync-state'
                     AND stored.arrival_seq > COALESCE(${alias}.arrival_watermark, -1))`
}

interface Plan {
  candidates: StaticReapCandidate[]
  kept: Partial<Record<StaticReapKeepReason, number>>
  rows: StaticReaperReport['rows']
  storage: StaticReaperReport['storage']
  unclassified: number
}

async function plan(
  db: Queryable,
  storage: StorageAdapterInterface,
  workspace: WorkspaceKey,
  floor: number,
  timeoutMs: number,
  reapBases: boolean,
): Promise<Plan> {
  const kept: Partial<Record<StaticReapKeepReason, number>> = {}
  const keep = (reason: StaticReapKeepReason) => { kept[reason] = (kept[reason] ?? 0) + 1 }
  const verdicts = await segmentVerdicts(db, workspace, floor, null, reapBases)
  const witness = await rootWitness(db, storage, workspace, timeoutMs)
  const sqlReapable = verdicts.filter((row) => {
    const reason = sqlKeepReason(row)
    if (reason) keep(reason)
    return reason === null
  })
  const notListed = sqlReapable.filter((row) => {
    if (witness.named.has(row.document_id)) { keep('listed'); return false }
    return true
  })
  const roots = await sqlRootNames(db, notListed.map((row) => row.document_id))
  const reapable = notListed.filter((row) => {
    if (roots.epoch.has(row.document_id)) { keep('epoch'); return false }
    if (roots.snapshot.has(row.document_id)) { keep('snapshot'); return false }
    return COLLECTIONS.has(row.collection)
  })
  const candidates = reapable.map((row): StaticReapCandidate => ({
    documentId: row.document_id,
    collection: row.collection as 'object' | 'connection',
    retiredAt: row.retired_at ? new Date(row.retired_at).toISOString() : null,
    retainUntil: new Date(row.retain_until!).toISOString(),
  })).sort((a, b) => (a.collection + a.documentId < b.collection + b.documentId ? -1 : 1))
  const ids = candidates.map((c) => c.documentId)
  const counts = (await db.query<{ static_documents: string; admissions: string; storage_rows: string; storage_bytes: string; storage_documents: string }>(
    `SELECT (SELECT count(*) FROM read_model_static_documents
              WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[]))::text AS static_documents,
            (SELECT count(*) FROM automerge_document_workspace
              WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[]))::text AS admissions,
            (SELECT count(*) FROM automerge_storage
              WHERE split_part(key, '/', 1) = ANY($3::text[]))::text AS storage_rows,
            (SELECT COALESCE(sum(octet_length(data)), 0) FROM automerge_storage
              WHERE split_part(key, '/', 1) = ANY($3::text[]))::text AS storage_bytes,
            (SELECT count(DISTINCT split_part(key, '/', 1)) FROM automerge_storage
              WHERE split_part(key, '/', 1) = ANY($3::text[]))::text AS storage_documents`,
    [workspace.landscapeId, workspace.versionId, ids],
  )).rows[0]!
  const reapableIds = new Set(ids)
  const segmentBytes = reapable.reduce((sum, row) => sum + (reapableIds.has(row.document_id) ? Number(row.segment_bytes) : 0), 0)
  const segmentIds = new Set(verdicts.map((row) => row.document_id))
  const { rows: overlayDocuments } = await db.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('object-overlay', 'connection-overlay')`,
    [workspace.landscapeId, workspace.versionId],
  )
  const unclassified = overlayDocuments
    .filter((row) => !segmentIds.has(row.document_id) && !witness.named.has(row.document_id)).length
  return {
    candidates,
    kept,
    rows: {
      segments: candidates.length,
      staticDocuments: Number(counts.static_documents),
      admissions: Number(counts.admissions),
      segmentBytes,
    },
    storage: {
      documents: Number(counts.storage_documents),
      rows: Number(counts.storage_rows),
      bytes: Number(counts.storage_bytes),
    },
    unclassified,
  }
}

/**
 * Remove one page of candidates in ONE transaction, re-judging each with the
 * plan's own SQL under row locks: a segment whose verdict moved since the plan
 * (a late write queued, a rotation, a forward) is left alone. Returns the ids
 * removed.
 */
async function reapPage(
  client: PoolClient,
  workspace: WorkspaceKey,
  floor: number,
  runId: string,
  page: readonly StaticReapCandidate[],
  fence: MaintenanceFence | undefined,
  reapBases: boolean,
): Promise<string[]> {
  // Demotion takes the workspace row; the allow-list FK orders S → W → D
  // (`schema.ts`), so the workspace row is taken FIRST.
  const { rows: plane } = await client.query(
    `SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2 FOR KEY SHARE`,
    [workspace.landscapeId, workspace.versionId],
  )
  if (!plane.length) throw new Error('the workspace left the static plane during the reap')
  if (fence) await assertMaintenanceFence(client, fence)
  const ids = page.map((candidate) => candidate.documentId)
  // FIRST the fence state of a superseded base (step 5, correctness and
  // architect lenses B1): a fenced record (`recordFencedChanges`) holds its
  // `read_model_fenced_documents` row FOR UPDATE, then re-reads the
  // allow-list row KEY SHARE. Taken here in the same order, a record in
  // progress makes the page wait and the re-check below sees the forward it
  // owes (`forwarding`); a record that starts after waits on the allow-list
  // row and, once the page has deleted it, records nothing (`gone`: the
  // writer reconnects). A segment has no
  // fenced row: this locks nothing for it.
  await client.query(
    `SELECT 1 FROM read_model_fenced_documents
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])
      ORDER BY document_id FOR UPDATE`,
    [workspace.landscapeId, workspace.versionId, ids],
  )
  // The ALLOW-LIST rows, then the queue rows, locked in that order. A storage
  // write enqueues its revision through a SELECT on the allow-list row that
  // takes FOR KEY SHARE (`automergeStorage.ts`, review MAJOR 1): it waits here,
  // and once the page has deleted the row it finds none and enqueues nothing,
  // instead of re-inserting a queue row no projector would ever consume. The
  // same order on both sides: no lock cycle. A write that still lands in
  // storage is above the watermark read below: a reported late write.
  await client.query(
    `SELECT 1 FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])
      ORDER BY document_id FOR UPDATE`,
    [workspace.landscapeId, workspace.versionId, ids],
  )
  await client.query(
    `SELECT 1 FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])
      ORDER BY document_id FOR UPDATE`,
    [workspace.landscapeId, workspace.versionId, ids],
  )
  const verdicts = await segmentVerdicts(client, workspace, floor, ids, reapBases, true)
  const confirmedRows = verdicts.filter((row) => sqlKeepReason(row) === null)
  const confirmed = confirmedRows.map((row) => row.document_id)
  if (!confirmed.length) return []
  const params = [workspace.landscapeId, workspace.versionId, confirmed]
  const take = async (table: string, where = 'landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])') => (
    await client.query<{ document_id: string; row: unknown }>(
      `DELETE FROM ${table} WHERE ${where} RETURNING document_id, to_jsonb(${table}.*) AS row`, params)
  ).rows
  const restore = new Map<string, Record<string, unknown[]>>()
  const keepRows = (table: string, rows: Array<{ document_id: string; row: unknown }>) => {
    for (const { document_id: id, row } of rows) {
      const entry = restore.get(id) ?? {}
      entry[table] = [...(entry[table] ?? []), row]
      restore.set(id, entry)
    }
  }
  const segments = await take('read_model_overlay_segments')
  keepRows('read_model_overlay_segments', segments)
  keepRows('read_model_static_documents', await take('read_model_static_documents'))
  keepRows('read_model_static_document_queue', await take('read_model_static_document_queue'))
  keepRows('read_model_static_document_state', await take('read_model_static_document_state'))
  keepRows('read_model_overlay_entity_bases', await take('read_model_overlay_entity_bases'))
  keepRows('read_model_overlay_clear_scans', await take('read_model_overlay_clear_scans'))
  // A superseded base's fence state (step 5): locked first above, so the
  // re-check's `forwarding` is the state these deletes see — nothing is owed
  // on what they take; a reaped document is fenced no more.
  keepRows('read_model_fenced_documents', await take('read_model_fenced_documents'))
  keepRows('read_model_fenced_changes', await take('read_model_fenced_changes'))
  // NOT the batch acknowledgements: a client that sent a batch, saw it reach
  // the server and went offline before polling `/overlay-batches/status`
  // still asks about it, and only the terminal row answers it.
  keepRows('automerge_document_workspace', await take('automerge_document_workspace'))
  // The tombstone's collection and window come from the VERDICT: a superseded
  // base has no segment row; a segment's verdict carries its row's values.
  const byVerdict = new Map(confirmedRows.map((row) => [row.document_id, row]))
  const { rows: watermarks } = await client.query<{ document_id: string; watermark: string | null }>(
    `SELECT candidate AS document_id,
            ${await storageHasArrivalSeq(client) ? `(SELECT max(stored.arrival_seq) FROM automerge_storage stored
              WHERE split_part(stored.key, '/', 1) = candidate)::text` : 'NULL::text'} AS watermark
       FROM unnest($1::text[]) AS candidate`,
    [confirmed],
  )
  const watermarkOf = new Map(watermarks.map((row) => [row.document_id, row.watermark]))
  await client.query(
    `INSERT INTO read_model_static_reaped_documents (
       landscape_id, version_id, document_id, collection, run_id,
       retired_at, retain_until, arrival_watermark, restore)
     SELECT $1, $2, item.document_id, item.collection, $3,
            item.retired_at, item.retain_until, item.watermark, item.restore
       FROM jsonb_to_recordset($4::jsonb) AS item(
         document_id text, collection text, retired_at timestamptz,
         retain_until timestamptz, watermark bigint, restore jsonb)
     ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET
       run_id = EXCLUDED.run_id, reaped_at = now(), released_at = NULL,
       arrival_watermark = EXCLUDED.arrival_watermark, restore = EXCLUDED.restore`,
    [workspace.landscapeId, workspace.versionId, runId, JSON.stringify(confirmed.map((id) => {
      const verdict = byVerdict.get(id)!
      return {
        document_id: id,
        collection: verdict.collection,
        retired_at: verdict.retired_at ?? null,
        retain_until: verdict.retain_until,
        watermark: watermarkOf.get(id) ?? null,
        restore: restore.get(id) ?? {},
      }
    }))],
  )
  return confirmed
}

/** Put a run's unreleased tombstones back: the rows each one removed.
 *
 * PAGED like the reap (review MAJOR 3): `pageSize` tombstones per
 * transaction, each under the same `lock_timeout` and fence, the client handed
 * back broken when its ROLLBACK fails. A tombstone and the rows it restores
 * change in ONE transaction, and GC reads the static manifest and the
 * tombstones in ONE statement (`gc.ts`), so the document is in one set or the
 * other in every snapshot GC can take (durability review B1).
 *
 * Each row is inserted with ITS OWN columns only: a column added after the
 * reap takes its default instead of a NULL that would fail it (review m1). */
async function restoreRun(
  db: Pool,
  workspace: WorkspaceKey,
  runId: string,
  options: { pageSize?: number; fence?: MaintenanceFence } = {},
): Promise<number> {
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_STATIC_REAPER_PAGE)
  let restored = 0
  for (;;) {
    const client = await db.connect()
    let inTransaction = false
    let broken = false
    let count: number
    try {
      await client.query('BEGIN')
      inTransaction = true
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      if (options.fence) await assertMaintenanceFence(client, options.fence)
      const { rows } = await client.query<{ document_id: string; restore: Record<string, Record<string, unknown>[]> | null }>(
        `DELETE FROM read_model_static_reaped_documents
          WHERE (landscape_id, version_id, document_id) IN (
            SELECT landscape_id, version_id, document_id FROM read_model_static_reaped_documents
             WHERE landscape_id = $1 AND version_id = $2 AND run_id = $3 AND released_at IS NULL
             ORDER BY document_id LIMIT $4 FOR UPDATE)
          RETURNING document_id, restore`,
        [workspace.landscapeId, workspace.versionId, runId, pageSize],
      )
      for (const row of rows) {
        // The allow-list (the parent of nothing here, but the projector's
        // authority) first; the admission, which GC reads, with the rest.
        for (const table of RESTORE_ORDER) {
          for (const value of row.restore?.[table] ?? []) {
            const columns = Object.keys(value).map((column) => `"${column.replace(/"/g, '""')}"`).join(', ')
            await client.query(
              `INSERT INTO ${table} (${columns})
               SELECT ${columns} FROM jsonb_populate_record(NULL::${table}, $1::jsonb) ON CONFLICT DO NOTHING`,
              [JSON.stringify(value)],
            )
          }
        }
      }
      await client.query('COMMIT')
      inTransaction = false
      count = rows.length
    } catch (error) {
      if (inTransaction) await client.query('ROLLBACK').catch(() => { broken = true })
      client.release(broken)
      throw error
    }
    client.release()
    restored += count
    if (count < pageSize) return restored
  }
}

/** `restoreRun`, for the tests that race it against GC's mark. */
export const restoreStaticReapRun = restoreRun

const RESTORE_ORDER = [
  'read_model_static_documents', 'read_model_overlay_segments', 'read_model_static_document_queue',
  'read_model_static_document_state', 'read_model_overlay_entity_bases', 'read_model_overlay_clear_scans',
  'read_model_fenced_documents', 'read_model_fenced_changes', 'automerge_document_workspace',
] as const

/** Unreleased tombstones of OTHER runs (a run that committed pages and never
 * reached its after-witness: the process died) are put back before anything
 * else, in report mode too: an unreleased tombstone is a GC root, and nothing
 * else would ever settle it. On a workspace that LEFT the static plane (a
 * demotion mid-run) the rows cannot go back, their parent row is gone: the
 * tombstones are RELEASED instead, and logged; the document is then whatever
 * the ordinary plane's reachability says it is (durability review M1). */
async function settleAbandonedRuns(
  db: Pool,
  workspace: WorkspaceKey,
  currentRunId: string,
  isStatic: boolean,
  options: { pageSize?: number; fence?: MaintenanceFence },
): Promise<number> {
  if (!isStatic) {
    const { rowCount } = await db.query(
      `UPDATE read_model_static_reaped_documents SET released_at = now(), restore = NULL
        WHERE landscape_id = $1 AND version_id = $2 AND released_at IS NULL`,
      [workspace.landscapeId, workspace.versionId],
    )
    if (rowCount) {
      console.warn(JSON.stringify({
        event: 'static_reaper.stranded_tombstones_released', landscapeId: workspace.landscapeId,
        versionId: workspace.versionId, count: rowCount,
      }))
    }
    return 0
  }
  const { rows } = await db.query<{ run_id: string }>(
    `SELECT DISTINCT run_id FROM read_model_static_reaped_documents
      WHERE landscape_id = $1 AND version_id = $2 AND released_at IS NULL AND run_id <> $3`,
    [workspace.landscapeId, workspace.versionId, currentRunId],
  )
  let restored = 0
  for (const row of rows) restored += await restoreRun(db, workspace, row.run_id, options)
  return restored
}

async function recordRun(db: Queryable, report: StaticReaperReport): Promise<void> {
  await db.query(
    `INSERT INTO read_model_static_reaper_runs (
       landscape_id, version_id, run_id, mode, outcome, reason, digest, candidates, reaped,
       max_page_hold_ms, report, started_at, finished_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, now()
      WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2)
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET
       run_id = EXCLUDED.run_id, mode = EXCLUDED.mode, outcome = EXCLUDED.outcome, reason = EXCLUDED.reason,
       digest = EXCLUDED.digest, candidates = EXCLUDED.candidates, reaped = EXCLUDED.reaped,
       max_page_hold_ms = EXCLUDED.max_page_hold_ms, report = EXCLUDED.report,
       started_at = EXCLUDED.started_at, finished_at = now()`,
    [report.workspace.landscapeId, report.workspace.versionId, report.runId, report.mode, report.outcome,
      report.reason, report.digest, report.candidates.length, report.reaped, report.maxPageHoldMs,
      JSON.stringify({ ...report, candidates: report.candidates.slice(0, 1_000) }), report.startedAt],
  )
}

/** Run the reaper on one summary workspace. Never throws for a refusal: the
 * report says why; throws only on a database fault (the queue retries). */
export async function runStaticPlaneReaper(options: StaticReaperOptions): Promise<StaticReaperReport> {
  const started = performance.now()
  const startedAt = new Date().toISOString()
  const floor = Math.max(STATIC_REAPER_FLOOR_MIN, Math.floor(options.floor ?? staticReaperFloor()))
  const pageSize = Math.max(1, Math.floor(options.pageSize ?? DEFAULT_STATIC_REAPER_PAGE))
  const mode = options.apply ? 'apply' : 'report'
  const report: StaticReaperReport = {
    workspace: options.workspace,
    runId: randomUUID(),
    mode,
    outcome: 'reported',
    reason: null,
    floor,
    digest: null,
    candidates: [],
    kept: {},
    rows: { segments: 0, staticDocuments: 0, admissions: 0, segmentBytes: 0 },
    storage: { documents: 0, rows: 0, bytes: 0 },
    unclassified: 0,
    lateWrites: [],
    abandonedRestored: 0,
    orphanQueueRows: 0,
    reaped: 0,
    pages: [],
    maxPageHoldMs: null,
    witness: { before: null, after: null },
    startedAt,
    durationMs: 0,
  }
  const finish = async (outcome: StaticReaperOutcome, reason: string | null = null) => {
    report.outcome = outcome
    report.reason = reason
    report.maxPageHoldMs = report.pages.length ? Math.max(...report.pages.map((p) => p.holdMs)) : null
    report.durationMs = Math.round(performance.now() - started)
    if (options.record !== false) await recordRun(options.db, report)
    return report
  }
  const { rows: plane } = await options.db.query(
    `SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2`,
    [options.workspace.landscapeId, options.workspace.versionId],
  )
  report.abandonedRestored = await settleAbandonedRuns(
    options.db, options.workspace, report.runId, plane.length > 0, { pageSize, fence: options.fence })
  if (!plane.length) return finish('not-applicable', 'not a summary (static) workspace')
  if (options.apply) {
    const { rowCount } = await options.db.query(
      `DELETE FROM read_model_static_document_queue queue
        USING read_model_static_reaped_documents reaped
        WHERE reaped.landscape_id = $1 AND reaped.version_id = $2 AND reaped.released_at IS NOT NULL
          AND queue.landscape_id = reaped.landscape_id AND queue.version_id = reaped.version_id
          AND queue.document_id = reaped.document_id
          AND NOT EXISTS (SELECT 1 FROM read_model_static_documents allow
                           WHERE allow.landscape_id = queue.landscape_id AND allow.version_id = queue.version_id
                             AND allow.document_id = queue.document_id)`,
      [options.workspace.landscapeId, options.workspace.versionId],
    )
    report.orphanQueueRows = rowCount ?? 0
  }

  const timeoutMs = options.resolveTimeoutMs ?? 60_000
  let planned: Plan
  try {
    planned = await plan(options.db, options.storage, options.workspace, floor, timeoutMs, options.reapSupersededBases === true)
  } catch (error) {
    if (!(error instanceof RootWitnessError)) throw error
    return finish('inconclusive', `root witness: ${error.message}`)
  }
  Object.assign(report, {
    candidates: planned.candidates,
    kept: planned.kept,
    rows: planned.rows,
    storage: planned.storage,
    unclassified: planned.unclassified,
    digest: staticReapDigest(options.workspace, planned.candidates),
  })
  report.lateWrites = await lateWriteTombstones(options.db, options.workspace)
  if (report.lateWrites.length) {
    console.warn(JSON.stringify({
      event: 'static_reaper.late_writes', landscapeId: options.workspace.landscapeId,
      versionId: options.workspace.versionId, count: report.lateWrites.length,
    }))
  }
  if (!options.apply) return finish('reported')
  if (options.expectedDigest !== undefined && options.expectedDigest !== report.digest) {
    return finish('refused', `digest changed: expected ${options.expectedDigest}, got ${report.digest ?? 'none'}`)
  }
  if (!planned.candidates.length) return finish('nothing-to-reap')
  if (!options.coldBuild) return finish('refused', 'an apply needs the cold build witness')

  const before = await options.coldBuild()
  report.witness.before = before.outcome
  if (before.outcome !== 'equal') {
    return finish('refused', `cold build before: ${before.outcome}${before.reason ? ` (${before.reason})` : ''}`)
  }
  // The ModelMeta read again AFTER the witness, right before the pages: a
  // candidate listed in between is dropped from the run (never re-planned in).
  let named: Set<string>
  try {
    named = (await rootWitness(options.db, options.storage, options.workspace, timeoutMs)).named
  } catch (error) {
    if (!(error instanceof RootWitnessError)) throw error
    return finish('inconclusive', `root witness (re-read): ${error.message}`)
  }
  // The admission guard must exist before any tombstone does: it is what
  // stops a reaped document from being claimed again (`schema.ts`).
  await ensureReapedAdmissionGuard(options.db)
  const toReap = planned.candidates.filter((candidate) => !named.has(candidate.documentId))
  await options.beforeApply?.()

  for (let offset = 0; offset < toReap.length; offset += pageSize) {
    const page = toReap.slice(offset, offset + pageSize)
    let failure: unknown
    // CLAUDE.md rule 3: the client is handed back in the `finally`, whatever
    // throws; a ROLLBACK that fails too destroys it instead of pooling a
    // session in an unknown transaction state. A failed CONNECT is a failure
    // of the run too: the pages already committed are put back.
    let client: PoolClient
    try {
      client = await options.db.connect()
    } catch (error) {
      await restoreRun(options.db, options.workspace, report.runId, { pageSize, fence: options.fence }).catch((restoreError: unknown) => {
        console.error('[static-reaper] restoring the committed pages failed too; the next run restores them', restoreError)
      })
      throw error
    }
    let inTransaction = false
    let broken = false
    try {
      const pageStarted = performance.now()
      await client.query('BEGIN')
      inTransaction = true
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      const removed = await reapPage(client, options.workspace, floor, report.runId, page, options.fence, options.reapSupersededBases === true)
      await client.query('COMMIT')
      inTransaction = false
      report.pages.push({ documents: removed.length, holdMs: Math.round((performance.now() - pageStarted) * 100) / 100 })
      report.reaped += removed.length
    } catch (error) {
      failure = error
      if (inTransaction) await client.query('ROLLBACK').catch(() => { broken = true })
    } finally {
      client.release(broken)
    }
    if (failure !== undefined) {
      // The pages already committed are UNRELEASED (GC keeps their storage):
      // put them back now rather than leave them to the next run.
      await restoreRun(options.db, options.workspace, report.runId, { pageSize, fence: options.fence }).catch((restoreError: unknown) => {
        console.error('[static-reaper] restoring the committed pages failed too; the next run restores them', restoreError)
      })
      throw failure
    }
  }

  const after = await options.coldBuild()
  report.witness.after = after.outcome
  if (after.outcome !== 'equal') {
    const restored = await restoreRun(options.db, options.workspace, report.runId, { pageSize, fence: options.fence })
    report.reaped = 0
    return finish('witness-failed', `cold build after: ${after.outcome}${after.reason ? ` (${after.reason})` : ''}; `
      + `${restored} document(s) put back`)
  }
  await options.db.query(
    `UPDATE read_model_static_reaped_documents SET released_at = now(), restore = NULL
      WHERE landscape_id = $1 AND version_id = $2 AND run_id = $3 AND released_at IS NULL`,
    [options.workspace.landscapeId, options.workspace.versionId, report.runId],
  )
  return finish(report.reaped ? 'applied' : 'nothing-to-reap')
}

export function summarizeStaticPlaneReaper(report: StaticReaperReport): string {
  const kept = Object.entries(report.kept).map(([reason, count]) => `${reason} ${count}`).join(', ')
  return `${report.workspace.landscapeId}/${report.workspace.versionId}: ${report.mode} ${report.outcome}`
    + `${report.reason ? ` (${report.reason})` : ''}; candidates ${report.candidates.length}, reaped ${report.reaped}, `
    + `storage ${report.storage.bytes} B in ${report.storage.documents} document(s); kept ${kept || 'none'}; `
    + `digest ${report.digest ?? 'none'}; max page hold ${report.maxPageHoldMs ?? '-'} ms; ${report.durationMs} ms`
}
