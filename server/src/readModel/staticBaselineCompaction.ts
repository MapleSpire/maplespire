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
 * the static-plane ageing work, step 3 — PLAN the compaction of a summary workspace's static
 * baseline: which overlay segments would leave the listed chain for the
 * baseline, and whether the workspace is ready for it.
 *
 * REPORT ONLY. This module changes no Automerge document, no ModelMeta and no
 * row but its own report (`read_model_static_compaction_runs`). The pass that
 * APPLIES a plan is the next step of the static-plane ageing work: the baseline table and the base
 * documents have to move together,
 * so neither is written here.
 *
 * WHAT LEAVES THE CHAIN. The chain fold seals a product at
 * `OVERLAY_SEGMENT_ENTITY_CEILING` entities and never folds it again, so the
 * sealed run only grows (472 listed segments at 3 years, an internal measurement record
 * line (e)), and the projector holds every listed entry in memory (~3.2 KiB
 * each, same record, `erratumReadPoint`). The plan takes the OLDEST PREFIX of
 * the retired chain that ends on a sealed product.
 *
 * WHY A PREFIX. The baseline sits under the whole chain. A segment moved into
 * it while an OLDER one stays listed would fall below that older segment, and
 * an old value would win. So an unsealed segment below a sealed product is
 * carried along, and a segment that cannot be taken stops the prefix.
 *
 * A SEGMENT IS TAKEN only when its content is settled: it has a segment row
 * carrying a projected snapshot (or its document reads empty), no queued
 * revision above the projected one (which also covers a forward FROM it: the
 * source is acknowledged last), no forward in flight INTO it, no admitted
 * rotation naming it, and it is allow-listed as this workspace's overlay and
 * admitted to no other workspace. A segment named by an
 * ordinary-head retirement is NOT excluded: compaction unlists a segment, it
 * does not delete its document (the reaper does, under its own floor).
 *
 * The plan reads the ModelMeta and the SQL facts at different moments: it is
 * advice. Its `digest` identifies WHAT IT TAKES: the ordered segments, their
 * projected snapshot and the last write acknowledged on each, the mark and the
 * seed. Not the head, the blockers or the baseline's verdict: an apply re-plans
 * and re-checks those, then compares the digest.
 */

import { createHash, randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { OVERLAY_SEGMENT_ENTITY_CEILING } from './overlayChainFold.js'
import { canonicalOverlayDocumentIds, type OverlayCollection } from './overlayHistoryProtocol.js'
import type { WorkspaceKey } from './projector.js'
import { metaDocumentIdOf } from './projectorService.js'
import { currentStaticBaselineSeedSql } from './staticBaselineSeed.js'
import { readOnlyStorage, readStoredDocuments } from './storedDocuments.js'
import type { Queryable } from './types.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'

/**
 * Sealed products of ONE collection before a pass is worth its rewrite of the
 * base documents. 8 products are 8 192 entries, ~26 MiB of projector heap at
 * the ~3.2 KiB per entry of an internal measurement record, ~51 MiB for two
 * collections, against the 64 MiB of growth its line (d) allows. That leaves
 * out the unsealed tail (the fold waits for its own minimum chain), which may
 * take the rest. NOT measured: the static-plane ageing work's re-measure judges it, and a threshold
 * on listed entries replaces it if the tail decides.
 */
export const STATIC_COMPACTION_MIN_SEALED = 8

/** Entries of one collection one pass may take (64 full products). Not
 * measured either: the apply step owns the bound, with its lock hold. */
export const STATIC_COMPACTION_ENTRY_BUDGET = 65_536

export type StaticCompactionBlocker =
  /** Listed, and no `read_model_overlay_segments` row says what it holds. */
  | 'no-row'
  /** A row still at its `'{}'` default: never projected, not "empty". */
  | 'no-snapshot'
  | 'current'
  | 'unprojected'
  | 'forwarding'
  | 'rotation-in-flight'
  | 'foreign-admission'
  | 'unexpected-kind'

export type StaticCompactionSkip = 'no-current-head' | 'head-not-listed' | 'below-threshold' | 'blocked'

export interface StaticCompactionSegmentFacts {
  entities: number
  /** `last_projected_revision`: the snapshot the plan read. */
  revision: number
  /** The queue's `projected_revision`. A late write on a retired segment is
   * forwarded to the head and acknowledged HERE only: its row never moves. */
  acknowledged: number
  blocker: StaticCompactionBlocker | null
}

export interface StaticCompactionPlan {
  /** Document ids to move into the baseline, OLDEST FIRST. */
  prefix: string[]
  /** What stays listed, the write head last. */
  remaining: string[]
  /** Entries of the prefix (an entity held by two segments counts twice). */
  entries: number
  /** Sealed products in the whole retired chain. */
  sealed: number
  /** The segment that stopped the prefix while a sealed product sat above. */
  blockedBy: { documentId: string; reason: StaticCompactionBlocker } | null
  skippedReason: StaticCompactionSkip | null
}

/** Pure. `listed` is the ModelMeta's segment list (document ids, its order),
 * `current` the write head. */
export function planStaticBaselineCompaction(input: {
  listed: readonly string[]
  current: string | undefined
  segments: ReadonlyMap<string, StaticCompactionSegmentFacts>
  sealedAt: number
  minSealed: number
  entryBudget: number
}): StaticCompactionPlan {
  const { current, segments, sealedAt, minSealed, entryBudget } = input
  const ordered = canonicalOverlayDocumentIds(input.listed, current)
  const skip = (
    skippedReason: StaticCompactionSkip,
    sealed = 0,
    blockedBy: StaticCompactionPlan['blockedBy'] = null,
  ): StaticCompactionPlan => ({ prefix: [], remaining: ordered, entries: 0, sealed, blockedBy, skippedReason })
  // The two refusals of `planOverlayChainFold`, for its reasons: without a
  // head the list itself names, nothing says which segment clients write into.
  if (!current) return skip('no-current-head')
  if (!input.listed.includes(current)) return skip('head-not-listed')

  const retired = ordered.slice(0, -1)
  const isSealed = (id: string) => (segments.get(id)?.entities ?? 0) >= sealedAt
  const sealed = retired.filter(isSealed).length
  if (sealed < Math.max(1, minSealed)) return skip('below-threshold', sealed)

  const lastSealedAt = retired.map(isSealed).lastIndexOf(true)
  let taken = 0
  let entries = 0
  let entriesSeen = 0
  let blockedBy: StaticCompactionPlan['blockedBy'] = null
  for (let at = 0; at <= lastSealedAt; at += 1) {
    const id = retired[at]!
    const facts = segments.get(id)
    const reason = facts ? facts.blocker : 'no-row'
    if (reason) {
      blockedBy = { documentId: id, reason }
      break
    }
    entriesSeen += facts!.entities
    // Never before the first product: a run larger than the budget would
    // otherwise be refused by every pass, for ever.
    if (taken > 0 && entriesSeen > entryBudget) break
    if (!isSealed(id)) continue
    taken = at + 1
    entries = entriesSeen
  }
  if (!taken) return skip('blocked', sealed, blockedBy)
  return { prefix: ordered.slice(0, taken), remaining: ordered.slice(taken), entries, sealed, blockedBy, skippedReason: null }
}

export interface StaticCompactionDigestSegment {
  collection: OverlayCollection
  documentId: string
  entities: number
  revision: number
  acknowledged: number
}

/** sha256 of what a plan takes, in order (module header); null when it takes
 * nothing. */
export function staticCompactionDigest(input: {
  workspace: WorkspaceKey
  mark: string
  seedId: string | null
  segments: readonly StaticCompactionDigestSegment[]
}): string | null {
  if (!input.segments.length) return null
  return createHash('sha256').update(JSON.stringify([
    input.workspace.landscapeId, input.workspace.versionId, input.mark, input.seedId,
    input.segments.map((s) => [s.collection, s.documentId, s.entities, s.revision, s.acknowledged]),
  ])).digest('hex')
}

/**
 *  - `planned`: at least one collection has a prefix, and the baseline is
 *    seeded and not known to differ (`baselineVerdict` null = never witnessed:
 *    an apply needs `complete`);
 *  - `not-ready`: a prefix exists but the baseline cannot receive it (unseeded,
 *    or its last witness read `differs`) — `reason` says which;
 *  - `blocked`: nothing can be taken although a collection is past the
 *    threshold, or its ModelMeta names no usable head (`reason`);
 *  - `nothing-to-compact`: below the threshold; `not-applicable` (no static row, a sparse draft, a
 *    copy in preparation); `inconclusive` (root or ModelMeta unreadable).
 */
export type StaticCompactionOutcome = 'planned' | 'not-ready' | 'blocked' | 'nothing-to-compact' | 'not-applicable' | 'inconclusive'

export interface StaticCompactionCollectionReport extends StaticCompactionPlan {
  /** Listed segments, the head included. */
  listed: number
  /** Of the prefix: distinct entities, those the baseline table already holds
   * (their value would be replaced) and those it does not (added). */
  distinct: number
  replaces: number
  adds: number
}

export interface StaticCompactionReport {
  workspace: WorkspaceKey
  runId: string
  outcome: StaticCompactionOutcome
  reason: string | null
  digest: string | null
  /** The last witness of the CURRENT seed; null = none concluded. */
  baselineVerdict: 'complete' | 'differs' | null
  object: StaticCompactionCollectionReport | null
  connection: StaticCompactionCollectionReport | null
  startedAt: string
  durationMs: number
}

export interface StaticCompactionOptions {
  db: Queryable
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  minSealed?: number
  entryBudget?: number
  sealedAt?: number
  resolveTimeoutMs?: number
}

interface WorkspaceFacts extends Record<string, unknown> {
  mark: string
  base_version_id: string | null
  copy_state: string | null
  root_url: string | null
  seed_id: string | null
  verdict: 'complete' | 'differs' | null
}

async function workspaceFacts(db: Queryable, key: WorkspaceKey): Promise<WorkspaceFacts | null> {
  const { rows } = await db.query<WorkspaceFacts>(
    // The mark in microseconds: its text follows each session's TimeZone.
    `SELECT (EXTRACT(EPOCH FROM workspace.created_at) * 1000000)::bigint::text AS mark, workspace.base_version_id,
            (SELECT copy.state FROM read_model_version_copies copy
              WHERE copy.landscape_id = $1 AND copy.version_id = $2 AND copy.state <> 'published') AS copy_state,
            (SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2) AS root_url,
            ${currentStaticBaselineSeedSql('workspace')} AS seed_id,
            (SELECT bc.outcome FROM read_model_static_baseline_checks bc
              WHERE bc.landscape_id = $1 AND bc.version_id = $2
                AND bc.seed_id = ${currentStaticBaselineSeedSql('workspace')}) AS verdict
       FROM read_model_static_workspaces workspace
      WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return rows[0] ?? null
}

/** The SQL facts of the listed segments of one collection, by document id. */
async function segmentFacts(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  ids: readonly string[],
): Promise<Map<string, StaticCompactionSegmentFacts>> {
  const { rows } = await db.query<{ document_id: string; entities: string; revision: string; acknowledged: string; blocker: StaticCompactionBlocker | null }>(
    `SELECT segment.document_id,
            (SELECT count(*) FROM jsonb_object_keys(segment.last_projected_snapshot))::text AS entities,
            segment.last_projected_revision::text AS revision,
            COALESCE((SELECT queue.projected_revision FROM read_model_static_document_queue queue
                       WHERE queue.landscape_id = $1 AND queue.version_id = $2
                         AND queue.document_id = segment.document_id), 0)::text AS acknowledged,
            CASE
              WHEN segment.is_current THEN 'current'
              WHEN NOT EXISTS (SELECT 1 FROM read_model_static_documents allow
                                WHERE allow.landscape_id = $1 AND allow.version_id = $2
                                  AND allow.document_id = segment.document_id AND allow.kind = $3 || '-overlay')
                THEN 'unexpected-kind'
              WHEN EXISTS (SELECT 1 FROM automerge_document_workspace admission
                            WHERE admission.document_id = segment.document_id
                              AND (admission.landscape_id <> $1 OR admission.version_id <> $2))
                THEN 'foreign-admission'
              WHEN EXISTS (SELECT 1 FROM read_model_overlay_rotations rotation
                            WHERE rotation.landscape_id = $1 AND rotation.version_id = $2
                              AND rotation.status = 'admitted'
                              AND segment.document_id IN (rotation.old_document_id, rotation.new_document_id))
                THEN 'rotation-in-flight'
              WHEN EXISTS (SELECT 1 FROM read_model_static_document_queue queue
                            WHERE queue.landscape_id = $1 AND queue.version_id = $2
                              AND queue.document_id = segment.document_id
                              AND queue.revision > queue.projected_revision)
                THEN 'unprojected'
              WHEN EXISTS (SELECT 1 FROM read_model_overlay_batch_acks ack
                            WHERE ack.landscape_id = $1 AND ack.version_id = $2
                              AND ack.document_id = segment.document_id
                              AND ack.status IN ('forwarding', 'forwarding_conflict'))
                THEN 'forwarding'
              WHEN segment.last_projected_revision = 0 AND segment.last_projected_snapshot = '{}'::jsonb
                THEN 'no-snapshot'
            END AS blocker
       FROM read_model_overlay_segments segment
      WHERE segment.landscape_id = $1 AND segment.version_id = $2 AND segment.collection = $3
        AND segment.document_id = ANY($4::text[])`,
    [key.landscapeId, key.versionId, collection, [...ids]],
  )
  return new Map(rows.map((row) => [row.document_id, {
    entities: Number(row.entities), revision: Number(row.revision), acknowledged: Number(row.acknowledged), blocker: row.blocker,
  }]))
}

/** What the prefix would do to the baseline table, by INNER id (its key). */
async function prefixEffect(
  db: Queryable,
  key: WorkspaceKey,
  collection: OverlayCollection,
  prefix: readonly string[],
): Promise<{ distinct: number; replaces: number; adds: number }> {
  if (!prefix.length) return { distinct: 0, replaces: 0, adds: 0 }
  const { rows } = await db.query<{ distinct_ids: string; held: string }>(
    `WITH ids AS (
       SELECT DISTINCT COALESCE(entry.value->>'id', entry.key) AS id
         FROM read_model_overlay_segments segment
        CROSS JOIN LATERAL jsonb_each(segment.last_projected_snapshot) entry
        WHERE segment.landscape_id = $1 AND segment.version_id = $2 AND segment.collection = $3
          AND segment.document_id = ANY($4::text[])
     )
     SELECT count(*)::text AS distinct_ids, count(baseline.entity_id)::text AS held
       FROM ids LEFT JOIN read_model_static_baseline_entities baseline
         ON baseline.landscape_id = $1 AND baseline.version_id = $2 AND baseline.collection = $3
        AND baseline.entity_id = ids.id`,
    [key.landscapeId, key.versionId, collection, [...prefix]],
  )
  const distinct = Number(rows[0]?.distinct_ids ?? 0)
  const replaces = Number(rows[0]?.held ?? 0)
  return { distinct, replaces, adds: distinct - replaces }
}

const recordRun = (db: Queryable, report: StaticCompactionReport) => recordStaticCompactionRun(db, report)

/** The workspace's LAST run (one row). The pass that applies records its own
 * outcome over the report it planned from. */
export async function recordStaticCompactionRun(
  db: Queryable,
  report: StaticCompactionReport,
  over: { mode: 'report' | 'apply'; outcome: string; reason: string | null } = { mode: 'report', outcome: report.outcome, reason: report.reason },
): Promise<void> {
  const taken = [report.object, report.connection]
  await db.query(
    `INSERT INTO read_model_static_compaction_runs (
       landscape_id, version_id, run_id, mode, outcome, reason, digest, prefix_segments, prefix_entries,
       report, started_at, finished_at)
     SELECT $1, $2, $3, $11, $4, $5, $6, $7, $8, $9::jsonb, $10, now()
      WHERE EXISTS (SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2)
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET
       run_id = EXCLUDED.run_id, mode = EXCLUDED.mode, outcome = EXCLUDED.outcome, reason = EXCLUDED.reason,
       digest = EXCLUDED.digest, prefix_segments = EXCLUDED.prefix_segments,
       prefix_entries = EXCLUDED.prefix_entries, report = EXCLUDED.report,
       started_at = EXCLUDED.started_at, finished_at = now()`,
    [report.workspace.landscapeId, report.workspace.versionId, report.runId, over.outcome, over.reason,
      report.digest, taken.reduce((sum, c) => sum + (c?.prefix.length ?? 0), 0),
      taken.reduce((sum, c) => sum + (c?.entries ?? 0), 0), JSON.stringify(report), report.startedAt, over.mode],
  )
}

/** Plan one workspace's compaction and record the report. A refusal is an
 * `outcome`; a failed query throws (the queue retries). */
export async function reportStaticBaselineCompaction(options: StaticCompactionOptions): Promise<StaticCompactionReport> {
  const { db, workspace: key } = options
  const started = performance.now()
  const report: StaticCompactionReport = {
    workspace: key, runId: randomUUID(), outcome: 'not-applicable', reason: null, digest: null, baselineVerdict: null,
    object: null, connection: null, startedAt: new Date().toISOString(), durationMs: 0,
  }
  const finish = async (outcome: StaticCompactionOutcome, reason: string | null = null) => {
    Object.assign(report, { outcome, reason, durationMs: Math.round(performance.now() - started) })
    await recordRun(db, report)
    return report
  }

  const facts = await workspaceFacts(db, key)
  if (!facts) return finish('not-applicable', 'not a static (summary) workspace')
  report.baselineVerdict = facts.verdict
  if (facts.base_version_id) {
    return finish('not-applicable', `a sparse draft: its baseline is its base version ${facts.base_version_id}'s`)
  }
  if (!facts.root_url) return finish('not-applicable', 'the workspace has no versions row (deleted)')
  if (facts.copy_state) return finish('not-applicable', `a summary copy that is ${facts.copy_state}, not yet published`)

  const storage = readOnlyStorage(versionCopyAwareStorage(db, options.storage))
  const readOne = async (documentId: string | null): Promise<Record<string, unknown> | null> => {
    if (!documentId) return null
    for await (const entry of readStoredDocuments(storage, [documentId], 1, options.resolveTimeoutMs ?? 60_000)) return entry.doc
    return null
  }
  const root = await readOne(metaDocumentIdOf(facts.root_url))
  if (!root) return finish('inconclusive', 'the root could not be read')
  const rawMeta = await readOne(metaDocumentIdOf(root.modelMetaUrl))
  if (!rawMeta) return finish('inconclusive', 'the ModelMeta could not be read')
  const meta = withMetaUrlView(rawMeta) as Record<string, unknown>

  const digested: StaticCompactionDigestSegment[] = []
  for (const [collection, listField, headField, mapField] of [
    ['object', 'editsObjectShardUrls', 'editsObjectShardUrl', 'objects'],
    ['connection', 'editsConnectionShardUrls', 'editsConnectionShardUrl', 'connections'],
  ] as const) {
    const listed = [...new Set(((meta[listField] as unknown[] | undefined) ?? [])
      .map((pointer) => metaDocumentIdOf(pointer))
      .filter((id): id is string => Boolean(id)))]
    const segments = await segmentFacts(db, key, collection, listed)
    // A first head nobody wrote to is rotated out EMPTY at a start, and its row
    // keeps revision 0 and `'{}'` for ever: the row cannot tell it from a
    // segment never projected, its document can. Unread, it would sit below
    // every product and block each plan.
    for (const [documentId, segment] of segments) {
      if (segment.blocker !== 'no-snapshot') continue
      const doc = await readOne(documentId)
      if (doc && !Object.keys((doc[mapField] as object | undefined) ?? {}).length) segment.blocker = null
    }
    const plan = planStaticBaselineCompaction({
      listed,
      current: metaDocumentIdOf(meta[headField]) ?? undefined,
      segments,
      sealedAt: options.sealedAt ?? OVERLAY_SEGMENT_ENTITY_CEILING,
      minSealed: options.minSealed ?? STATIC_COMPACTION_MIN_SEALED,
      entryBudget: options.entryBudget ?? STATIC_COMPACTION_ENTRY_BUDGET,
    })
    report[collection] = { ...plan, listed: listed.length, ...await prefixEffect(db, key, collection, plan.prefix) }
    for (const documentId of plan.prefix) {
      const { entities, revision, acknowledged } = segments.get(documentId)!
      digested.push({ collection, documentId, entities, revision, acknowledged })
    }
  }
  report.digest = staticCompactionDigest({ workspace: key, mark: facts.mark, seedId: facts.seed_id, segments: digested })
  if (!report.digest) {
    const stopped = (['object', 'connection'] as const).flatMap((collection) => {
      const { skippedReason, blockedBy } = report[collection]!
      if (skippedReason === 'below-threshold') return []
      return [`${collection}: ${blockedBy ? `${blockedBy.documentId} (${blockedBy.reason})` : skippedReason}`]
    })
    return stopped.length ? finish('blocked', stopped.join('; ')) : finish('nothing-to-compact')
  }
  if (!facts.seed_id) return finish('not-ready', 'the static baseline is unseeded (npm run seed:static-baseline)')
  if (facts.verdict === 'differs') {
    return finish('not-ready', 'the static baseline differs from its base documents (npm run seed:static-baseline -- --reseed)')
  }
  return finish('planned')
}

export function summarizeStaticCompaction(report: StaticCompactionReport): string {
  const side = (name: string, c: StaticCompactionCollectionReport | null) => c
    ? `${name} ${c.prefix.length}/${c.listed} segments, ${c.entries} entries (${c.distinct} distinct: ${c.replaces} replaced, ${c.adds} added)`
      + `${c.skippedReason ? `, ${c.skippedReason}` : ''}`
      + `${c.blockedBy ? `, stopped by ${c.blockedBy.documentId} (${c.blockedBy.reason})` : ''}`
    : `${name} not planned`
  return `${report.workspace.landscapeId}/${report.workspace.versionId}: report ${report.outcome}`
    + `${report.reason ? ` (${report.reason})` : ''}; ${side('objects', report.object)}; ${side('connections', report.connection)}; `
    + `digest ${report.digest ?? 'none'}; ${report.durationMs} ms`
}
