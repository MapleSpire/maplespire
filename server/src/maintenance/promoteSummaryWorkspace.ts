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
 * The ordinary→summary PROMOTION primitive, and its de-promotion.
 *
 * The summary world also serves sparse drafts (`draft/sparse.ts`) and the
 * performance fixtures (`performanceSeed/`), via `StaticDeltaProjector` +
 * `read_model_static_workspaces` / `read_model_static_documents`. This module is
 * the ENTRY DOOR for an ordinary landscape that has grown massive, the door back
 * out, and the door that FINISHES a half-open one:
 *
 *   {@link promoteSummaryWorkspace}  ordinary → summary (mints a write head)
 *   {@link demoteSummaryWorkspace}   summary  → ordinary (deletes the static rows)
 *   {@link repairSummaryFlag}        hybrid   → summary (the ROOT half, after what an interrupted promotion left)
 *
 * The third exists because the hybrid state is REACHABLE two ways — a crash
 * between the promotion's commit and its root flip, and a flag stripped by hand
 * from a static fixture — and neither of the first two can regularise it:
 * `promote` refuses (`already-summary`, it would mint a SECOND write head and
 * split the mutable registry) and `demote` refuses any source it did not
 * promote.
 *
 * WHAT IT BUYS on a very large landscape (figures from a ~10k-diagram workspace):
 *
 *  - `bridge.ts`'s `if (!registrySummaryOnly)` branch — which resolves every
 *    registry shard (tens of MB over the socket, ~78 s) — stops executing. Only
 *    `registryWriteUrl` is resolved.
 *  - `planRegistryWrites` returns `{reconcile: [], placeIds: []}` once
 *    `registrySummaryOnly` holds, removing the O(n²) registry reconcile pass
 *    (~85 s in the first `flushWrite`).
 *  - `docScope`'s walk skips registry + base shards under `summaryOnly`
 *    (previously ~33 s, almost all WASM materialisation of registry shards).
 *
 * OPERATOR-TRIGGERED ONLY. There is deliberately no automatic threshold: a
 * boot-contract switch fired by a diagram count would be a surprise to users.
 * `npm run promote-summary` reports by default; `--apply` is the second,
 * explicit decision.
 *
 * TWO RULES THIS MODULE IS BUILT AROUND
 *
 *  1. **Never a parent before its children.** The write head is durable AND
 *     claimed, and the allow-list + static row are COMMITTED, before the root
 *     names any of it. The reason is asymmetric damage: a summary root with no
 *     static row is fsck `data-loss` (no client can list or open a diagram —
 *     the walk skips the registry by design and the baseline is server-owned),
 *     while a static row under a not-yet-summary root is fsck `degraded`. A
 *     crash lands in the second, never the first.
 *
 *     ⚠ `degraded` is the RECOVERABLE damage, not the harmless one: the static
 *     row alone ARMS the baseline write fence, and under the ordinary contract
 *     every registry shard a classic client would write a diagram creation or a
 *     rename into carries kind `registry` — baseline. From the commit until the
 *     root flip (or until a repair) those writes are DROPPED at the wire and
 *     that tab's sync badge honestly stays on "Enregistrement…". Nothing
 *     already durable is lost, and reads are untouched; new registry writes
 *     from a classic tab are. Which is why the crash window is not left to be
 *     discovered — {@link repairSummaryFlag} finishes it in one command.
 *  2. **Witnesses only, never a cache the promotion itself feeds.** Every
 *     precondition is answered by something independent of what the promotion
 *     writes: the read-model content seals, the arrival-watermark coverage, the
 *     registry shards materialised straight from Automerge storage, the claim
 *     tables. Nothing here asks the read model to vouch for the read model:
 *     a durability decision may consult DURABILITY WITNESSES only.
 *
 * THE FENCE WAIT. `buildBaselineWriteFence` caches its verdicts for
 * {@link BASELINE_FENCE_TTL_MS}; a server that answered "no static world" a
 * moment before the COMMIT keeps answering it for a while. So between the
 * commit and the root flip this module WAITS OUT the fence's full arming bound
 * ({@link BASELINE_FENCE_ARMING_BOUND_MS}). Without the wait, a baseline write
 * arriving inside the window would be applied and acked, and it would be
 * invisible to the summary world that starts one instant later — silent
 * CRDT↔SQL divergence. The quiesce must also not be lifted before the wait
 * ends; the caller lifts it by draining/accepting sockets AFTER this returns.
 *
 * WHAT IS NOT TOUCHED. The existing baseline registry shards stay in
 * `root.shardUrls`, kind `registry`, frozen and referenced. Removing them would
 * make fsck's reachability report one `document-orphaned` finding per shard, break
 * the static GC's SQL manifest, and break `staticRegistryReferenceRepair` /
 * `degenerateRootRepair`. Nobody LOADS them any more — that is the point — but
 * a deleted shard is a repair that becomes impossible later.
 */

import { getHeads, merge as mergeDocs } from '@automerge/automerge'
import {
  Repo,
  generateAutomergeUrl,
  isValidAutomergeUrl,
  type DocHandle,
  type DocumentId,
  type StorageAdapterInterface,
} from '@automerge/automerge-repo'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { cachedHandles, findReadyDocument } from '../automergeRepoCompat.js'
import type { AutomergeResidencyLeases } from '../automergeResidency.js'
import { copyRootShape, ROOT_SHAPE_FIELDS, type WorkspaceRootShape } from '../rootShape.js'
import { BASELINE_FENCE_ARMING_BOUND_MS, isBaselineDocumentKind } from '../rbac/docScope.js'
import { CLAIM_PROTOCOL_VERSION, claimWorkspaceDocuments } from '../rbac/documentClaims.js'
import { readWorkspaceCoverage } from '../rbac/claimCoverage.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from '../readModel/staticWorkspace.js'
import { markStaticEntryWatermarks } from '../readModel/arrivalWatermark.js'
import { verifyWorkspaceIntegrity } from '../readModel/projectionIntegrity.js'
import { claimLifecycleWriteFence, getWorkspaceProjectionFreshness } from '../readModel/health.js'
import { PROJECTION_MUTEX_WAIT_MS, isDeadlockVictim, isProjectionMutexTimeout } from '../readModel/projectionAuthority.js'
import {
  acquireLifecycleApplyLock,
  releaseLifecycleApplyLock,
} from './lifecycleApplyLock.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import {
  forwardsLateWrites,
  loadOrdinaryHeadRetirements,
  retiredHeadLateWritesPending,
  type OrdinaryHeadRetirement,
} from '../readModel/ordinaryHeadForwarding.js'
import { countModelEpochBlockers, listStaticEpochLateWriteSources } from '../readModel/modelEpochStore.js'
import { modelEpochLock, type RollLock } from '../readModel/modelEpochRoll.js'
import type { Queryable } from '../readModel/types.js'
import { collectReferencedUrls, fsckWorkspace, type WorkspaceFsckReport } from './workspaceFsck.js'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { DOCUMENT_CONTENT_CHUNK_TYPES, documentContentChunkFilter } from '../documentContent.js'
import { recordOverlaySnapshotsAtMark, repairRowsFromStaticBaseline, type StaticBaselineRowsReport } from '../readModel/staticBaselineRows.js'
import { readOnlyStorage, readStoredDocuments } from '../readModel/storedDocuments.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { seedAfterMark, type SeedAfterMarkResult } from '../readModel/staticBaselineSeed.js'

// ============================================================================
// Shapes
// ============================================================================

/** The `read_model_static_workspaces.source` this module writes. A NEW value:
 * an operator-promoted ordinary landscape is neither a performance fixture nor
 * a sparse draft, and the distinction is what makes de-promotion safe to refuse
 * for the other two. */
export const PROMOTED_STATIC_SOURCE = 'promoted'

/** Tries of one base document's flush before the baseline seed gives up. */
const BASELINE_FLUSH_ATTEMPTS = 3
/** Base documents flushed at once: the storage adapter's default permits. More
 * would make the flush time itself out in the adapter's queue. */
const BASELINE_FLUSH_CONCURRENCY = 4

/**
 * Make these documents durable, each retried on its OWN failure. One
 * `repo.flush` of them all rejects on the first refusal while the others are
 * still failing, and a retry joins those saves and fails with them.
 */
async function flushBaseDocuments(repo: Repo, documentIds: readonly DocumentId[]): Promise<void> {
  const queue = [...documentIds]
  const failures: unknown[] = []
  await Promise.all(Array.from({ length: BASELINE_FLUSH_CONCURRENCY }, async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await repo.flush([id])
          break
        } catch (error) {
          if (attempt < BASELINE_FLUSH_ATTEMPTS) continue
          failures.push(error)
          break
        }
      }
    }
  }))
  if (failures.length) throw failures[0]
}

/** What an operator does when the rows are not all proved right; empty when they
 * are. A failed or refused seed: the server may still hold an unsaved write, and
 * a seed without `--reseed` would call a table without it complete. */
export function rowsAdvice(seed: SeedAfterMarkResult, rows: StaticBaselineRowsReport | null): string[] {
  const command = 'npm run seed:static-baseline -- --landscape <id> --version <id> --apply'
  if (seed.outcome !== 'seeded') {
    return [`the rows are NOT proved right. Wait until the server has saved its documents, then: ${command} --reseed`]
  }
  return rows && ['repaired', 'unchanged'].includes(rows.outcome) && rows.left === 0
    ? [] : [`the rows are NOT all proved right. Run: ${command}`]
}

/** What a classic tab did to the diagram registry while the fence was arming. */
export interface FrozenDiagramsReport {
  outcome: 'settled' | 'incomplete'
  reason: string | null
  created: number
  deleted: number
  /** What the workspace holds once settled. Counted, not derived from the rows:
   * a run interrupted after settling has already moved the documents. */
  total: number
}

/**
 * a diagram a classic tab created or deleted in a frozen registry shard
 * while the fence was arming. The static plane never reads those shards: the
 * creation goes in the write head and the deletion in ModelMeta's tombstones,
 * where a summary client would have written them, and their own passes do the
 * rows and the allow-list. An edit of an existing diagram needs nothing: its
 * document holds it and is not frozen. Deleted then put back, it has ANOTHER
 * document (`ensureDiagramDoc` in the bridge): the head names that one, unless a
 * registry still names the row's.
 *
 * An id is deleted when it has a row and NO registry of the root holds it. The
 * verdict refused a workspace where the two differed, so the row's diagram was
 * in a registry then. EVERY registry counts, not the frozen ones alone: a head
 * the server retired still carries its diagrams. Not a client's inbox: it keeps
 * what the server has folded, a diagram deleted since too, and the verdict did
 * not read it. A registry that cannot be read: nothing is written.
 *
 * Reads only: `write` is for the caller, once nothing can stop the flip but a
 * failure. A shard a tab opens after that last check is missed: the time of the
 * last writes, not of the whole wait. A tombstone left by a run that stopped
 * would hide a diagram the tab puts back afterwards, for ever: a classic tab
 * lifts none.
 */
async function settleFrozenDiagrams(input: {
  db: Pool
  storage: StorageAdapterInterface
  repo: Repo
  workspace: WorkspaceKey
  metaHandle: DocHandle<Record<string, unknown>>
  writeHead: DocHandle<{ diagrams: Record<string, unknown> }>
  resolveTimeoutMs: number
}): Promise<{ report: FrozenDiagramsReport; owed: boolean; write: () => Promise<void> }> {
  const { db, workspace, metaHandle, writeHead } = input
  const { rows: listed } = await db.query<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('registry', 'registry-shard')`,
    [workspace.landscapeId, workspace.versionId],
  )
  const writable = new Set(listed.filter((row) => row.kind !== 'registry').map((row) => row.document_id))
  const registryIds = listed.map((row) => row.document_id)
    .filter((id) => id !== writeHead.documentId)
  await flushBaseDocuments(input.repo, registryIds as DocumentId[])
  const rows = await readModelDiagramUrls(db, workspace)
  const held = new Set(Object.keys(writeHead.doc()?.diagrams ?? {}))
  const created = new Map<string, unknown>()
  const unchanged = new Set<string>()
  for await (const { documentId, doc } of readStoredDocuments(
    readOnlyStorage(input.storage), registryIds, 1, input.resolveTimeoutMs)) {
    if (!doc) throw new Error(`the registry ${documentId} is unreadable`)
    for (const [id, meta] of Object.entries((doc.diagrams ?? {}) as Record<string, unknown>)) {
      if (meta === null || typeof meta !== 'object') continue
      const { docUrl } = meta as { docUrl?: unknown }
      if (rows.has(id) && (!docUrl || !rows.get(id) || docUrl === rows.get(id))) unchanged.add(id)
      if (!writable.has(documentId) && !held.has(id)) created.set(id, meta)
      // Held elsewhere by a document clients still write: it is not lost.
      else if (writable.has(documentId)) created.delete(id)
      held.add(id)
    }
  }
  const tombstoned = new Set((metaHandle.doc()?.deletedDiagramIds as string[] | undefined) ?? [])
  for (const id of [...tombstoned, ...unchanged]) created.delete(id)
  const deleted = [...rows.keys()].filter((id) => !held.has(id) && !tombstoned.has(id))
  const total = [...held].filter((id) => !tombstoned.has(id)).length
  // What the rows do not show yet, moved by this run or by one that died before
  // the passes were owed.
  const inHead = Object.entries((writeHead.doc()?.diagrams ?? {}) as Record<string, { docUrl?: unknown } | null>)
  const owed = created.size > 0 || deleted.length > 0 || [...tombstoned].some((id) => rows.has(id))
    || inHead.some(([id, meta]) => !tombstoned.has(id) && (!rows.has(id) || (!!meta?.docUrl && meta.docUrl !== rows.get(id))))
  const write = async (): Promise<void> => {
    // Before the head names them: a document no list names is not served.
    await registerStaticReadModelDocuments(db, workspace, [...created].flatMap(([id, meta]) => {
      const { docUrl } = meta as { docUrl?: unknown }
      return typeof docUrl === 'string' && docUrl ? [{ documentId: documentIdOf(docUrl), kind: 'diagram' as const, entityId: id }] : []
    }))
    if (created.size) writeHead.change((doc) => { for (const [id, meta] of created) doc.diagrams[id] = meta })
    if (deleted.length) {
      metaHandle.change((doc) => {
        if (!Array.isArray(doc.deletedDiagramIds)) doc.deletedDiagramIds = []
        ;(doc.deletedDiagramIds as string[]).push(...deleted)
      })
    }
  }
  return { report: { outcome: 'settled', reason: null, created: created.size, deleted: deleted.length, total }, owed, write }
}

/** The baseline documents (object, connection, decision and registry shards) the
 * root and ModelMeta name and the allow-list lacks. */
function baselineOpenedMeanwhile(
  root: Record<string, unknown>, modelMeta: Record<string, unknown> | undefined, writeHeadUrl: string, listed: ReadonlySet<string>,
): AllowListEntry[] {
  return buildPromotionAllowList({ root, modelMeta, registries: [], rootUrl: 'automerge:root', writeHeadUrl, diagramDocUrls: new Map() })
    .entries.filter((entry) => isBaselineDocumentKind(entry.kind) && !listed.has(entry.documentId))
}

const STORED_READ_TIMEOUT_MS = 15_000

/** What is stored of these documents, added to what this Repo holds. An
 * operator script's Repo has no network: its handles stay as they were loaded,
 * and what a tab named since, through a server, is only in storage. Bounded: a
 * read that never ends would hold the workspace's lifecycle lock. One that ends
 * past the bound is merged all the same: it only adds. */
export async function addWhatIsStored(
  repo: Repo, handles: ReadonlyArray<DocHandle<Record<string, unknown>>>, timeoutMs = STORED_READ_TIMEOUT_MS,
): Promise<void> {
  for (const handle of handles) {
    const read = repo.storageSubsystem?.loadDoc<Record<string, unknown>>(handle.documentId).then((stored) => {
      if (stored) handle.update((held) => mergeDocs(held, stored))
    })
    let timer: NodeJS.Timeout | undefined
    await Promise.race([read, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${handle.documentId}: stored document not read within ${timeoutMs} ms`)), timeoutMs)
    })]).finally(() => clearTimeout(timer))
  }
}

/** A classic tab whose shard is full opens another one, during the wait too.
 * In no list, it is neither fenced nor read by the seed: listed here, then the
 * fence is waited for again, for that document. Twice at most: one opened after
 * that stops the flip (`settleFrozenDocuments`), and the repair waits again. */
async function listBaselineOpenedMeanwhile(input: {
  db: Pool
  repo: Repo
  workspace: WorkspaceKey
  rootHandle: DocHandle<Record<string, unknown>>
  metaHandle: DocHandle<Record<string, unknown>>
  writeHeadUrl: string
  sleep: (ms: number) => Promise<void>
}): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    const opened = await unlistedBaseline(input)
    if (!opened.length) return
    await registerStaticReadModelDocuments(input.db, input.workspace, opened)
    await input.sleep(BASELINE_FENCE_ARMING_BOUND_MS)
  }
}

async function unlistedBaseline(input: {
  db: Pool
  repo: Repo
  workspace: WorkspaceKey
  rootHandle: DocHandle<Record<string, unknown>>
  metaHandle: DocHandle<Record<string, unknown>>
  writeHeadUrl: string
}): Promise<AllowListEntry[]> {
  await addWhatIsStored(input.repo, [input.rootHandle, input.metaHandle])
  const { rows } = await input.db.query<{ document_id: string }>(
    'SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2',
    [input.workspace.landscapeId, input.workspace.versionId])
  return baselineOpenedMeanwhile(
    input.rootHandle.doc()!, input.metaHandle.doc(), input.writeHeadUrl, new Set(rows.map((row) => row.document_id)))
}

/**
 * Step 5b, once every server's fence is armed: no classic write can land in a
 * frozen document any more, and every one accepted since the commit is in it.
 *
 *  - the seed reads DURABLE storage, so what this Repo holds is flushed first
 *    (architect lens N4). Through the route the workspace is owned by this
 *    server's cell and its writes land in this Repo; `scripts/promote-summary.ts`
 *    has a Repo of its own and cannot flush what a server still holds.
 *    `repo.flush` skips a document it does not hold;
 *  - a refused save (the storage pool's permit timeout) is retried, then
 *    reported as a failed seed: thrown, it would leave the static row committed
 *    and the root not flipped; ignored, the seed would seal a baseline without
 *    the write it could not save. `reseed`: a seed by another door since the
 *    mark read the base documents before the fence and before this flush;
 *  - the object and connection rows are then brought to that baseline
 *    (`staticBaselineRows.ts`), and the diagrams to the registry.
 * Never throws: what could not be done is in the report and logged. For the
 * rows, the operator's answer is `seed:static-baseline -- --apply`; for the
 * diagrams, both callers stop before the flip and the repair door does it again.
 */
async function settleFrozenDocuments(input: {
  db: Pool
  repo: Repo
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  rootHandle: DocHandle<Record<string, unknown>>
  metaHandle: DocHandle<Record<string, unknown>>
  writeHead: DocHandle<{ diagrams: Record<string, unknown> }>
  door: string
  resolveTimeoutMs: number
  sleep: (ms: number) => Promise<void>
}): Promise<{
  baselineSeed: SeedAfterMarkResult
  baselineRows: StaticBaselineRowsReport | null
  baselineDiagrams: FrozenDiagramsReport
  /** What the flush of the documents took. */
  baselineFlushMs: number
}> {
  const { db, repo, storage, workspace, door } = input
  let baselineFlushMs = 0
  let unlisted: unknown
  await listBaselineOpenedMeanwhile({ ...input, writeHeadUrl: input.writeHead.url }).catch((error: unknown) => { unlisted = error })
  const baselineSeed = await seedAfterMark(db, storage, workspace, door, {
    reseed: true,
    prepare: async () => {
      const flushStarted = performance.now()
      try {
        const { rows: listed } = await db.query<{ document_id: string }>(
          `SELECT document_id FROM read_model_static_documents
            WHERE landscape_id = $1 AND version_id = $2 AND kind = ANY($3::text[])`,
          [workspace.landscapeId, workspace.versionId,
            ['object-base', 'connection-base', 'object-overlay', 'connection-overlay', 'model-meta']],
        )
        await flushBaseDocuments(repo, listed.map((row) => row.document_id as DocumentId))
      } finally {
        baselineFlushMs = Math.round(performance.now() - flushStarted)
      }
    },
  })
  const baselineRows = baselineSeed.outcome === 'seeded'
    ? await repairRowsFromStaticBaseline({ db, storage, workspace })
    : null
  let baselineDiagrams: FrozenDiagramsReport
  try {
    // A shard no list names stops being served once the root is flipped.
    if (unlisted) throw unlisted
    // Opened since the last wait: not frozen, and read by nothing above. Asked
    // before the registries are read, all of them listed then, and after.
    const refuseLate = async (): Promise<void> => {
      const late = await unlistedBaseline({ ...input, writeHeadUrl: input.writeHead.url })
      if (late.length) throw new Error(`${late.length} baseline document(s) opened since the last wait`)
    }
    await refuseLate()
    const { report, owed, write } = await settleFrozenDiagrams({
      db, repo, storage, workspace, metaHandle: input.metaHandle, writeHead: input.writeHead,
      resolveTimeoutMs: input.resolveTimeoutMs,
    })
    await refuseLate()
    await write()
    // `repo.flush` skips an evicted document without a word.
    assertPromotionHandlesCached(repo, [input.metaHandle, input.writeHead])
    await flushBaseDocuments(repo, [input.writeHead.documentId, input.metaHandle.documentId])
    assertPromotionHandlesCached(repo, [input.metaHandle, input.writeHead])
    // Owed a static pass. An operator script's storage does not enqueue what
    // it saves (`trackStaticReadModel` is the sync server's). ModelMeta always:
    // a deletion saved just before the mark is in its tombstones, was enqueued
    // for no plane, and the row comparison leaves it to that pass. The head only
    // when the rows lack something: until its pass fsck answers `incomplete`,
    // and a demoted workspace could not be promoted again.
    await enrolForwardingHeads(db, workspace, [...(owed ? [input.writeHead.documentId] : []), input.metaHandle.documentId])
    baselineDiagrams = report
  } catch (error) {
    baselineDiagrams = { outcome: 'incomplete', reason: error instanceof Error ? error.message : String(error), created: 0, deleted: 0, total: 0 }
  }
  if (baselineDiagrams.outcome !== 'settled') {
    console.warn(JSON.stringify({
      event: 'read_model.frozen_diagrams_unsettled', door,
      workspace: `${workspace.landscapeId}/${workspace.versionId}`, reason: baselineDiagrams.reason,
    }))
  }
  return { baselineSeed, baselineRows, baselineDiagrams, baselineFlushMs }
}

export type StaticDocumentKind =
  | 'root'
  | 'model-meta'
  | 'model-legacy'
  | 'object-base'
  | 'connection-base'
  | 'decision-record-base'
  | 'object-overlay'
  | 'connection-overlay'
  | 'registry'
  | 'registry-shard'
  | 'registry-inbox'
  | 'diagram'
  /** a SUPERSEDED ModelMeta-epoch document (an old ModelMeta,
   * an old base shard) a client offline since before a roll may still write.
   * WRITABLE (not a baseline kind), and in no projection queue
   * (`READ_MODEL_QUEUE_DOCUMENT_KINDS`): the epoch sweep carries its late
   * writes, under the static fence, into the current ModelMeta and the
   * static write head. */
  | 'model-epoch-source'

export interface AllowListEntry {
  documentId: string
  kind: StaticDocumentKind
  entityId?: string
}

export type PromotionBlockerCode =
  | 'no-such-workspace'
  | 'root-unresolved'
  /** The root NAMES a ModelMeta and it did not resolve. Distinct from
   * `monolith-workspace` (names none) and from `root-unresolved`: without the
   * ModelMeta there is no overlay/base inventory, so the allow-list cannot be
   * built — and an apply that discovers this must SAY so rather than return a
   * report with no blockers and nothing applied. */
  | 'meta-unresolved'
  | 'monolith-workspace'
  | 'already-summary'
  /** Another promotion of this exact workspace holds the apply lock. Not a
   * defect — the second caller simply did not get the door. */
  | 'promotion-in-flight'
  /** A witness the verdict was computed from MOVED between the ~33 s of
   * evidence-gathering and the transaction. The verdict is stale by
   * construction, so it is discarded rather than acted on. */
  | 'witness-moved'
  /** The workspace's ordinary write-head retirement rows
   * (`ordinaryHeadForwarding.ts`) are in a state the static plane cannot carry
   * — unreadable, a `folded` row, a retired head ModelMeta no longer lists,
   * one that did not resolve, one whose late writes are not forwarded yet —
   * or the row set MOVED while the promotion ran (a rotation). A rotated
   * workspace whose rows are settled is promotable since the rotated-workspace promotion: the static
   * plane forwards from the rows (`staticDeltaProjector.ts`,
   * `forwardOrdinaryRetiredHead`). */
  | 'ordinary-head-retirements'
  /** an epoch roll is in flight, or a superseded epoch's documents
   * are still live (their late writes are carried by the epoch forwarder,
   * which the static plane does not run). */
  | 'model-epoch-late-writes'
  | 'fsck-not-clean'
  | 'read-model-not-sealed'
  | 'read-model-not-caught-up'
  | 'projector-instance-mismatch'
  | 'crdt-sql-divergence'
  | 'registry-unresolved'
  | 'claim-coverage-missing'
  | 'peers-connected'
  | 'quiesce-unproven'
  | 'allow-list-incomplete'
  | 'allow-list-unclassified'

export interface PromotionBlocker {
  code: PromotionBlockerCode
  detail: string
}

export interface PromotionWitnesses {
  /** fsck's own verdict — status plus the two write-head structural checks. */
  fsck: {
    status: WorkspaceFsckReport['status']
    findings: number
    modelWriteHead: 'ran' | 'skipped'
    writeHeadVersion: 'ran' | 'skipped'
  } | null
  /** Read-model content seals versus the actual `ro_*` aggregates. */
  integrity: { outcome: string; summary: string } | null
  /** The arrival-watermark witness. This is what actually defeats the
   * stale-state trap: a `read_model_projection_state` row left by a PREVIOUS process
   * carries a plausible generation, but it cannot cover storage arrivals minted
   * after it — `absenceProvable` compares the two and refuses. */
  freshness: { status: string; caughtUp: boolean; absenceProvable: boolean } | null
  projectorInstanceId: string | null
  coverage: { covered: boolean; protocol: number } | null
  /** MEASURED live sockets on this workspace, or `null` when this process
   * cannot see them (a standalone script has no WebSocket server). `null` is
   * not zero — see `quiesce` below. */
  connectedPeers: number | null
  /** How the quiesce was established: measured in-process, or asserted by the
   * operator with `--assume-quiesced`. Recorded so a promotion report never
   * reads as "proved" when it was "promised". */
  quiesce: 'measured' | 'operator-asserted' | 'unknown'
  /** The registry materialisation pass — one shard at a time, ephemeral repo
   * per shard, nothing retained but `id -> docUrl`. */
  registry: {
    shards: number
    shardsUnresolved: number
    diagramsInCrdt: number
    diagramsInReadModel: number
    materializeMs: number
  } | null
}

export interface PromotionPlan {
  /** Every document the promoted allow-list will carry, kinds included. */
  allowList: AllowListEntry[]
  /** Reachable documents this module could not give a kind to. Non-empty is an
   * ABORT: an unlisted document stops resolving durably once the static row
   * lands (`resolveDurable`'s `static_allowed` filter). */
  unclassified: string[]
  /** Admitted to the workspace but absent from the allow-list — the same fatal
   * shape, discovered from the other side. */
  admittedButUnlisted: string[]
  /** In the allow-list but not admitted (the fresh write head is excluded — it
   * is claimed inside the promotion's own transaction). */
  listedButUnadmitted: string[]
  diagramCount: number
  /** The frozen baseline registry shards. They STAY in `root.shardUrls`. */
  frozenRegistryShards: number
}

/**
 * The blockers an operator may explicitly override, and the ONLY ones.
 *
 * The quiesce protects against a loss that is real but BOUNDED and NAMED:
 *
 *  - a classic tab's in-flight ENTITY writes. Its DiagramDoc writes survive —
 *    those are ordinary CRDT documents, still writable under the fence.
 *  - a DIAGRAM CREATED in the window, the sharper half: a classic tab creates a diagram by writing
 *    into a baseline registry shard, the server ACKS it while the fence is not
 *    yet armed for that document, and the moment the static row lands the new
 *    diagram is in a document `resolveDurable`'s `static_allowed` filter does
 *    not list. It was accepted, it is in storage, and it is unreachable. The
 *    drain below is what shortens that window to nothing on the overridden
 *    path: under an override the peers are asked to reconnect BEFORE the
 *    commit, not after the root flip.
 *
 * Every other precondition protects against a loss that is unbounded or silent
 * — an unlisted document that stops resolving forever, a read model that never
 * matched the CRDT — and none of those has an override, deliberately.
 *
 * The override exists because the online case is a REAL operational scenario
 * (the residual window is closed by the baseline fence plus the client's epoch
 * guard), and because the epoch guard's own e2e —
 * `e2e/boot/workspace-contract-promotion.spec.ts` — has to promote a workspace
 * with a live classic tab on it, which is by definition not quiesced.
 *
 * PINNED AS A SET by the unit suite: adding a code here is a decision about
 * what an operator may wave through, so it must fail a test.
 */
export const OVERRIDABLE_BLOCKERS: ReadonlySet<PromotionBlockerCode> = new Set([
  'peers-connected',
  'quiesce-unproven',
])

export interface SummaryPromotionReport {
  workspace: WorkspaceKey
  rootUrl: string | null
  mode: 'report' | 'apply'
  /**
   * FALSE when this door could not prove, at release time, that its session
   * still held the workspace's apply lock.
   *
   * Absent on a run that never took the lock (a report, or a refusal before
   * the door) — so absence means "no critical section", never "it was fine".
   *
   * It is NOT a retry hint. It says some part of this run's writes happened
   * with nothing excluding the other three doors, because Postgres drops a
   * dead backend's advisory locks instantly and silently. The answer is fsck,
   * not another attempt.
   */
  exclusionProven?: boolean
  /** Empty ⇒ the promotion may proceed. Non-empty ⇒ it did not, and will not. */
  blockers: PromotionBlocker[]
  /** Blockers the operator explicitly overrode with `allowConnectedPeers`. They
   * are REPORTED, never dropped: a promotion that ran over a live tab must say
   * so in its own record, and in the audit entry. */
  overridden: PromotionBlocker[]
  witnesses: PromotionWitnesses
  plan: PromotionPlan | null
  applied: {
    writeHeadUrl: string
    allowListSize: number
    staticSource: string
    /** Milliseconds actually waited between the COMMIT and the root flip. Must
     * be ≥ {@link BASELINE_FENCE_ARMING_BOUND_MS} — the fence's FULL arming
     * bound, not one TTL; it is reported so an operator log can be checked
     * against the constant without reading this file. */
    fenceWaitMs: number
    diagramCount: number
    /** the static baseline seed run between the fence wait and
     * the flip. Anything but `seeded` is owed a check by the operator
     * (docs/operations/summary-promotion.md): unseeded, or with `busy`
     * possibly sealed by another run that read before the flush. */
    baselineSeed: SeedAfterMarkResult
    /** The diagrams created or deleted in a frozen registry meanwhile. */
    baselineDiagrams: FrozenDiagramsReport
    /** The rows brought to the base documents as the fence left them; null
     * when the baseline was not sealed, so nothing could be compared. */
    baselineRows: StaticBaselineRowsReport | null
    /** Flushing the base documents just before that seed, in milliseconds. */
    baselineFlushMs: number
  } | null
}

// ============================================================================
// The allow-list builder — PURE
// ============================================================================

const documentIdOf = (value: string): string => value.replace(/^automerge:/, '').split('?')[0]

const urlList = (value: unknown): string[] => (
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && isValidAutomergeUrl(entry))
    : []
)

const oneUrl = (value: unknown): string | null => (
  typeof value === 'string' && isValidAutomergeUrl(value) ? value : null
)

export interface AllowListInput {
  rootUrl: string
  root: Record<string, unknown>
  /** `undefined` only for a monolith workspace, which cannot be promoted. */
  modelMeta: Record<string, unknown> | undefined
  /** The resolved registry shards, in `root.shardUrls` order; `undefined` for
   * one that did not resolve (the caller aborts on those separately). Only
   * `diagrams[id].docUrl` is read, so a SLIMMED `{diagrams: {id: {docUrl}}}` is
   * a legal argument — and is what the materialisation pass produces, so no
   * registry content is retained. */
  registries: readonly (Record<string, unknown> | undefined)[]
  /** The FRESH registry write head. Never a member of `root.shardUrls` yet. */
  writeHeadUrl: string
  /** `diagram id -> DiagramDoc url`, from `ro_diagrams`. The allow-list is
   * derived from the READ MODEL because the read model is what the summary
   * world serves; precondition 3 has already proved it equals the CRDT. */
  diagramDocUrls: ReadonlyMap<string, string>
  /** the superseded ModelMeta-epoch documents still writable
   * (`listStaticEpochLateWriteSources`), as document ids. Listed FIRST, as
   * `model-epoch-source`: a document the current topology also names keeps
   * the kind that topology gives it. */
  epochLateWriteSources?: readonly string[]
}

/**
 * Carry already-admitted overlay segments across a re-promotion.
 *
 * `buildPromotionAllowList` derives overlay entries from ModelMeta's plural
 * lists, and the chain fold REMOVES a folded prefix from those lists. Since
 * `markStaticReadModelWorkspace` deletes the whole allow-list before
 * reinserting, a re-promotion after a fold would drop the folded segments'
 * rows — and on a static workspace `resolveDurable` answers from exactly that
 * table, so all three sync gates would DENY those documents with no mechanism
 * to lift it. An offline client reconnecting on a folded head would be
 * quarantined permanently.
 *
 * Pure, and separate from the SQL, because the caller lives inside a
 * transaction that only the DB-gated integration suite ever executes.
 */
export function mergePreservedOverlayEntries<T extends { documentId: string; kind: string }>(
  entries: readonly T[],
  admittedOverlays: readonly { document_id: string; kind: string }[],
): (T | { documentId: string; kind: string })[] {
  const known = new Set(entries.map((entry) => entry.documentId))
  const preserved: { documentId: string; kind: string }[] = []
  for (const row of admittedOverlays) {
    // Deduplicate against BOTH the built list and the rows already taken: the
    // query can legitimately return a document twice if the two tables
    // disagree, and a duplicate id would violate the allow-list's uniqueness.
    if (known.has(row.document_id)) continue
    known.add(row.document_id)
    preserved.push({ documentId: row.document_id, kind: row.kind })
  }
  return [...entries, ...preserved]
}

/**
 * Build the complete static allow-list for a promotion.
 *
 * The reachable set comes from `collectReferencedUrls` — fsck's own walk —
 * rather than from a second hand-written traversal: the allow-list and fsck's
 * reachability MUST agree, and one producer guarantees it. A document reachable
 * but unclassified is returned in `unclassified` and is an abort, never a silent
 * omission: after the static row lands, `resolveDurable`'s `static_allowed`
 * filter makes an unlisted document permanently unresolvable.
 *
 * ⚠ The write head lives inside the registry shard list, and kind `registry`
 * is baseline: labelling the write head `registry` would make the baseline
 * write fence drop every diagram creation and rename. Here the write head is
 * applied LAST and its kind is forced to `registry-shard`;
 * `assertWriteHeadIsWritable` below re-checks it against the ONE kind
 * predicate before anything is committed.
 */
export function buildPromotionAllowList(input: AllowListInput): {
  entries: AllowListEntry[]
  unclassified: string[]
} {
  const { root, modelMeta: modelMetaRaw, registries, rootUrl, writeHeadUrl, diagramDocUrls } = input
  const referenced = collectReferencedUrls(root, modelMetaRaw, registries)
  // The topology below is the RULING one, as plain strings.
  const modelMeta = modelMetaRaw ? withMetaUrlView(modelMetaRaw) : undefined

  const byId = new Map<string, AllowListEntry>()
  const put = (url: string, kind: StaticDocumentKind, entityId?: string): void => {
    const id = documentIdOf(url)
    byId.set(id, entityId ? { documentId: id, kind, entityId } : { documentId: id, kind })
  }

  // FIRST, so every kind below overwrites it.
  for (const id of input.epochLateWriteSources ?? []) put(id, 'model-epoch-source')

  // Overlay heads first, so the base pass below can subtract them and the
  // overwrite order stays explicit rather than accidental.
  const objectOverlays = new Set<string>([
    ...urlList(modelMeta?.editsObjectShardUrls),
    ...(oneUrl(modelMeta?.editsObjectShardUrl) ? [oneUrl(modelMeta?.editsObjectShardUrl)!] : []),
  ])
  const connectionOverlays = new Set<string>([
    ...urlList(modelMeta?.editsConnectionShardUrls),
    ...(oneUrl(modelMeta?.editsConnectionShardUrl) ? [oneUrl(modelMeta?.editsConnectionShardUrl)!] : []),
  ])

  for (const url of urlList(modelMeta?.objectShardUrls)) {
    if (!objectOverlays.has(url)) put(url, 'object-base')
  }
  for (const url of urlList(modelMeta?.connectionShardUrls)) {
    if (!connectionOverlays.has(url)) put(url, 'connection-base')
  }
  for (const url of urlList(modelMeta?.decisionRecordShardUrls)) put(url, 'decision-record-base')
  // RETIRED overlay segments are still listed in `editsObjectShardUrls`; they
  // are overlays, not baseline, and labelling them `*-base` would fence the
  // very documents a rotation may still need to fold. All of them get the
  // writable overlay kind.
  for (const url of objectOverlays) put(url, 'object-overlay')
  for (const url of connectionOverlays) put(url, 'connection-overlay')

  // The frozen baseline registry. These KEEP their place in `root.shardUrls`
  // (see the module header) and are exactly what the fence must freeze.
  for (const url of urlList(root.shardUrls)) put(url, 'registry')

  const legacy = oneUrl(root.modelUrl)
  if (legacy) put(legacy, 'model-legacy')
  const metaUrl = oneUrl(root.modelMetaUrl)
  if (metaUrl) put(metaUrl, 'model-meta')
  // client registry inboxes (a re-promotion after a demotion finds
  // them claimed). WRITABLE, never baseline: their clients keep writing them.
  for (const url of urlList(modelMetaRaw?.registryInboxUrls)) put(url, 'registry-inbox')

  for (const [diagramId, docUrl] of diagramDocUrls) {
    if (!isValidAutomergeUrl(docUrl)) continue
    put(docUrl, 'diagram', diagramId)
  }

  // The root itself is not in `referenced` (collectReferencedUrls excludes it).
  put(rootUrl, 'root')
  // LAST, and unconditional: the write head is the one document of a summary
  // workspace that a client MUST keep writing.
  put(writeHeadUrl, 'registry-shard')

  const unclassified = referenced
    .map(documentIdOf)
    .filter((id) => !byId.has(id))

  return { entries: [...byId.values()], unclassified: [...new Set(unclassified)] }
}

/**
 * Executable check IN the promotion path (not only in a test): the write head
 * must be writable under the ONE kind predicate, and no baseline-kinded entry
 * may carry its document id.
 */
export function assertWriteHeadIsWritable(entries: readonly AllowListEntry[], writeHeadUrl: string): void {
  const id = documentIdOf(writeHeadUrl)
  const mine = entries.filter((entry) => entry.documentId === id)
  if (mine.length !== 1) {
    throw new Error(`promotion allow-list carries ${mine.length} entries for the write head ${id}; expected exactly 1`)
  }
  if (mine[0].kind !== 'registry-shard' || isBaselineDocumentKind(mine[0].kind)) {
    throw new Error(
      `promotion allow-list labelled the registry write head '${mine[0].kind}': the baseline write fence would `
      + 'drop every diagram creation and rename on this workspace (the performance-fixture defect). '
      + "The write head is ALWAYS 'registry-shard'.",
    )
  }
}

// ============================================================================
// Ordinary write-head retirements
// ============================================================================

/**
 * What the promotion needs to know about the workspace's ordinary write-head
 * retirement rows (`ordinaryHeadForwarding.ts`). Each list names rows as
 * `collection:documentId`.
 *
 * Since the rotated-workspace promotion the static plane carries the late writes of a head with a
 * forwarding row (`retired`, with H_r) from `forwarded_heads ?? H_r`. What it
 * cannot carry is refused:
 *
 *  - `folded`: a head the ordinary chain fold merged into a product. ModelMeta
 *    no longer lists it, so the allow-list built from ModelMeta would not
 *    cover it and the static plane would never watch it, while its late
 *    writes are still to be forwarded (and the product's marker means
 *    nothing to the static plane);
 *  - `unlisted`: a forwarding head ModelMeta does not list — the same hole;
 *  - `unresolved`: a forwarding head whose document did not resolve, so the
 *    next check could not run;
 *  - `current`: a forwarding row naming the CURRENT head — a rotation that
 *    crashed between its row and its repoint (`ordinaryHeadRotator.ts` step
 *    7). Harmless on the ordinary plane, where the next rotation's upsert
 *    rewrites H_r; the static plane never rewrites it, and once its own
 *    rotation retires that head the row path would forward from the STALE
 *    H_r: every write the head took while current reads as late, and the
 *    three-way merge undoes a later revert of any such field. The remedy is the
 *    ordinary rotator finishing a rotation of that head (it stays due);
 *  - `pending`: a listed, non-current forwarding head whose live heads differ
 *    from `forwarded_heads ?? H_r` — late writes the ordinary forwarder has
 *    not carried yet. Refused so that the operator sees them; not the only
 *    guard any more: step 3 enrols every listed forwarding head in the static
 *    queue (`forwarding`), so the static plane runs one pass of each at
 *    attach and carries what any of them still holds — including a write
 *    that lands after this verdict and before the commit, which neither the
 *    ordinary forwarder (fenced off) nor a storage enqueue (the static rows
 *    are not visible yet) would carry.
 *
 * An `admitted` row forwards nothing on either plane (no production writer
 * writes one).
 *
 * `identity` is one string per row (collection, document, status, H_r),
 * sorted: what the re-reads under the lock and inside step 3 compare. A
 * rotation that commits meanwhile adds a row, or moves the H_r of the row a
 * crashed rotation left — either way the allow-list built from the earlier
 * ModelMeta misses the head it published.
 */
export interface OrdinaryRetirementFacts {
  rows: number
  identity: string[]
  folded: string[]
  unlisted: string[]
  unresolved: string[]
  current: string[]
  pending: string[]
  /** Document ids of the listed, non-current forwarding heads: what step 3
   * enrols in the static queue. */
  forwarding: string[]
}

/** The comparable identity of a set of retirement rows (see
 * {@link OrdinaryRetirementFacts}). */
export function ordinaryRetirementIdentity(rows: Iterable<OrdinaryHeadRetirement>): string[] {
  return [...rows]
    .map((row) => `${row.collection}:${row.documentId}:${row.status}:${[...(row.retirementHeads ?? [])].sort().join(',')}`)
    .sort()
}

async function gatherOrdinaryRetirementFacts(args: {
  db: Queryable
  repo: Repo
  workspace: WorkspaceKey
  modelMeta: Record<string, unknown> | undefined
  resolveTimeoutMs: number
}): Promise<OrdinaryRetirementFacts> {
  const rows = await loadOrdinaryHeadRetirements(args.db, args.workspace)
  const facts: OrdinaryRetirementFacts = {
    rows: rows.size,
    identity: ordinaryRetirementIdentity(rows.values()),
    folded: [],
    unlisted: [],
    unresolved: [],
    current: [],
    pending: [],
    forwarding: [],
  }
  if (!rows.size) return facts
  const meta = args.modelMeta ? withMetaUrlView(args.modelMeta) : undefined
  const listed = {
    object: new Set(urlList(meta?.editsObjectShardUrls).map(documentIdOf)),
    connection: new Set(urlList(meta?.editsConnectionShardUrls).map(documentIdOf)),
  }
  const current = {
    object: oneUrl(meta?.editsObjectShardUrl) ? documentIdOf(oneUrl(meta?.editsObjectShardUrl)!) : null,
    connection: oneUrl(meta?.editsConnectionShardUrl) ? documentIdOf(oneUrl(meta?.editsConnectionShardUrl)!) : null,
  }
  for (const row of rows.values()) {
    const name = `${row.collection}:${row.documentId}`
    if (row.status === 'folded') { facts.folded.push(name); continue }
    if (!forwardsLateWrites(row)) continue
    if (!listed[row.collection].has(row.documentId)) { facts.unlisted.push(name); continue }
    if (current[row.collection] === row.documentId) { facts.current.push(name); continue }
    facts.forwarding.push(row.documentId)
    const handle = await findReadyDocument<unknown>(
      args.repo, `automerge:${row.documentId}`, args.resolveTimeoutMs,
    ).catch(() => null)
    const doc = handle?.doc()
    if (!doc) { facts.unresolved.push(name); continue }
    if (retiredHeadLateWritesPending(row, getHeads(doc as never))) facts.pending.push(name)
  }
  return facts
}

/** Owe one static pass for each of `documentIds`: the
 * queue row the storage enqueue would have written, at revision 1. A row
 * already there is moved PAST what it projected, never left as it is: the
 * queue has no foreign key and a demotion keeps it, so a head that was a
 * static segment in an earlier static period carries a SETTLED row into a
 * re-promotion, and "do nothing" would owe it nothing (locks/QA lens, round
 * 2, measured). The shape of `reopenDiagramDocuments`. */
async function enrolForwardingHeads(db: Queryable, key: WorkspaceKey, documentIds: readonly string[]): Promise<void> {
  if (!documentIds.length) return
  await db.query(
    `INSERT INTO read_model_static_document_queue (
       landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
     )
     SELECT $1, $2, document_id, 1, 0, now() FROM unnest($3::text[]) AS document_id
     ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE SET
       revision = GREATEST(read_model_static_document_queue.revision,
                           read_model_static_document_queue.projected_revision) + 1,
       enqueued_at = now()`,
    [key.landscapeId, key.versionId, [...documentIds]],
  )
}

const sameIdentity = (left: readonly string[], right: readonly string[]): boolean => (
  left.length === right.length && left.every((entry, index) => entry === right[index])
)

// ============================================================================
// Preconditions — PURE
// ============================================================================

export interface PromotionFacts {
  rootUrl: string | null
  root: Record<string, unknown> | undefined
  fsck: WorkspaceFsckReport | null
  integrity: { outcome: string } | null
  freshness: { status: string; caughtUp: boolean; absenceProvable: boolean } | null
  projectorInstanceId: string | null
  /** When the caller can name the projector instance of the CURRENT run (the
   * server can; a standalone script cannot), a mismatch is an abort. */
  expectedProjectorInstanceId: string | null
  coverage: { covered: boolean; protocol: number } | null
  /** `null` = this process cannot see the sockets. Never treated as zero. */
  connectedPeers: number | null
  /** The operator's explicit `--assume-quiesced`. Only meaningful when
   * `connectedPeers` is `null`; it can never override a MEASURED non-zero. */
  quiesceAssertedByOperator: boolean
  staticSource: string | null
  /** `id -> docUrl` materialised from the registry shards. */
  crdtDiagrams: ReadonlyMap<string, string> | null
  /** `id -> docUrl` read from `ro_diagrams`. */
  readModelDiagrams: ReadonlyMap<string, string> | null
  unresolvedRegistryShards: readonly string[]
  /** The workspace's `read_model_ordinary_head_retirements` rows, as the
   * static plane will meet them; `null` when they could not be read — never
   * read as none. */
  ordinaryHeadRetirements: OrdinaryRetirementFacts | null
  /** an epoch roll in flight plus the superseded epoch documents
   * still live (late-write sources); `null` when they could not be counted. */
  modelEpochBlockers: number | null
}

/** How many mismatching ids a blocker message names before it truncates. */
const BLOCKER_SAMPLE = 5

const sample = (values: readonly string[]): string => (
  values.length <= BLOCKER_SAMPLE
    ? values.join(', ')
    : `${values.slice(0, BLOCKER_SAMPLE).join(', ')} … (+${values.length - BLOCKER_SAMPLE} more)`
)

/**
 * The six promotion preconditions, as a pure function of already-gathered facts.
 *
 * Pure on purpose, like `checkWorkspaceStructure`: the deciding code is what
 * has to be testable without a database, a repo or a clock.
 */
export function evaluatePromotionPreconditions(facts: PromotionFacts): PromotionBlocker[] {
  const blockers: PromotionBlocker[] = []
  const block = (code: PromotionBlockerCode, detail: string) => blockers.push({ code, detail })

  if (!facts.rootUrl) {
    block('no-such-workspace', 'no versions row / root_url for this workspace')
    return blockers
  }
  if (!facts.root) {
    block('root-unresolved', `the root document ${facts.rootUrl} did not resolve`)
    return blockers
  }

  // ── already summary ───────────────────────────────────────────────────────
  // Both halves, because either one alone is the hybrid state fsck reports.
  if (facts.root.registrySummaryOnly === true || facts.staticSource !== null) {
    const hybrid = facts.root.registrySummaryOnly !== true && facts.staticSource !== null
    block(
      'already-summary',
      `this workspace is already in the summary world (registrySummaryOnly=${String(facts.root.registrySummaryOnly === true)}, `
      + `read_model_static_workspaces.source=${facts.staticSource ?? 'none'}). Promotion is not idempotent — `
      + 'it mints a NEW write head, and a second one would split the mutable registry. '
      + (hybrid
        // The HALF-OPEN state, and the way out of it BY NAME. Reached by a crash
        // between the commit and the root flip, or by a flag stripped from a
        // static fixture by hand. Promote and demote both refuse it, so the
        // message names the repair door explicitly.
        ? 'This one is HYBRID (static rows, ordinary root): the baseline write fence is already armed, '
          + 'so a classic tab\'s diagram creations and renames are being dropped right now. Finish it with '
          + '`npm run repair-summary-flag -- --apply` (POST /api/platform/workspace/repair-summary-flag), '
          + 'which restores the root half ONLY and mints nothing.'
        : 'To take it back out, use `npm run demote-summary -- --apply` '
          + '(POST /api/platform/workspace/demote-summary).'),
    )
  }

  // ── 1. sharded root with durable heads ────────────────────────────────────
  if (!oneUrl(facts.root.modelMetaUrl)) {
    block(
      'monolith-workspace',
      'the root names no ModelMeta: a monolith workspace has no overlay write heads and no base shards, '
      + 'so there is no baseline for the summary contract to freeze. Shard it server-side first.',
    )
  }

  // ── 4. fsck clean (and 1: the two structural checks must have RUN) ────────
  if (!facts.fsck) {
    block('fsck-not-clean', 'fsck did not run')
  } else if (facts.fsck.status !== 'clean') {
    const worst = facts.fsck.findings.map((finding) => `${finding.severity}/${finding.check}`)
    block(
      'fsck-not-clean',
      `fsck reports ${facts.fsck.status}${worst.length ? `: ${sample([...new Set(worst)])}` : ''}. `
      + 'A promotion arms `static_allowed`, so every pre-existing structural defect becomes permanent '
      + 'for cold clients. Repair first.',
    )
  } else {
    for (const check of ['model-write-head', 'write-head-version'] as const) {
      if (!facts.fsck.checksRun.includes(check)) {
        block('fsck-not-clean', `fsck skipped ${check}, so the durable write-head invariant was never established`)
      }
    }
    if (!facts.fsck.checksRun.includes('stored-document-complete')) {
      block('fsck-not-clean', 'fsck skipped stored-document-complete, so a stored document may be incomplete')
    }
  }

  // ── 2. read model complete and SEALED ─────────────────────────────────────
  if (!facts.integrity || facts.integrity.outcome !== 'verified') {
    block(
      'read-model-not-sealed',
      `the T1.3b content seals answer '${facts.integrity?.outcome ?? 'absent'}', not 'verified'. `
      + 'The summary world serves its global views from ro_*; promoting on unsealed rows publishes '
      + 'whatever drift is in them.',
    )
  }
  if (!facts.freshness) {
    block('read-model-not-caught-up', 'projection freshness could not be read')
  } else {
    if (facts.freshness.status !== 'healthy' || !facts.freshness.caughtUp) {
      block(
        'read-model-not-caught-up',
        `projection status '${facts.freshness.status}', caughtUp=${facts.freshness.caughtUp}: `
        + 'projected_generation has not met observed_generation for this workspace',
      )
    }
    if (!facts.freshness.absenceProvable) {
      // A stale `read_model_projection_state` row from a previous process looks
      // exactly like data — but it cannot cover an arrival minted after it,
      // and this predicate compares the two.
      block(
        'read-model-not-caught-up',
        'the arrival-watermark witness refuses: a durable write exists that the last completed projection '
        + 'provably does not include. A stale projection-state row would read healthy here — this is the '
        + 'check that tells them apart.',
      )
    }
  }
  if (
    facts.expectedProjectorInstanceId !== null
    && facts.projectorInstanceId !== facts.expectedProjectorInstanceId
  ) {
    block(
      'projector-instance-mismatch',
      `read_model_projection_state.projector_instance_id is ${facts.projectorInstanceId ?? 'NULL'}, not this run's `
      + `${facts.expectedProjectorInstanceId}: the row was written by another process and says nothing about now`,
    )
  }

  // ── 3. CRDT ↔ SQL equivalence, on IDS and docUrl ──────────────────────────
  if (facts.unresolvedRegistryShards.length > 0) {
    block(
      'registry-unresolved',
      `${facts.unresolvedRegistryShards.length} registry shard(s) did not resolve: ${sample(facts.unresolvedRegistryShards)}. `
      + 'Their diagrams cannot be compared, so the allow-list cannot be proven complete.',
    )
  }
  if (!facts.crdtDiagrams || !facts.readModelDiagrams) {
    block('crdt-sql-divergence', 'the registry↔read-model comparison did not run')
  } else {
    const missingFromReadModel: string[] = []
    const urlMismatch: string[] = []
    for (const [id, docUrl] of facts.crdtDiagrams) {
      const projected = facts.readModelDiagrams.get(id)
      if (projected === undefined) missingFromReadModel.push(id)
      else if (projected !== docUrl) urlMismatch.push(id)
    }
    const missingFromCrdt = [...facts.readModelDiagrams.keys()].filter((id) => !facts.crdtDiagrams!.has(id))
    if (missingFromReadModel.length) {
      block(
        'crdt-sql-divergence',
        `${missingFromReadModel.length} diagram(s) exist in the registry shards but not in ro_diagrams `
        + `(${sample(missingFromReadModel)}). Their DiagramDocs would be absent from the allow-list and `
        + 'resolveDurable would stop resolving them the moment the static row lands — the document would '
        + 'still be in storage and unreachable forever.',
      )
    }
    if (missingFromCrdt.length) {
      block(
        'crdt-sql-divergence',
        `${missingFromCrdt.length} diagram(s) exist in ro_diagrams but in no registry shard `
        + `(${sample(missingFromCrdt)}): the read model is ahead of, or diverged from, the CRDT`,
      )
    }
    if (urlMismatch.length) {
      block(
        'crdt-sql-divergence',
        `${urlMismatch.length} diagram(s) point at a different document in ro_diagrams than in the registry `
        + `(${sample(urlMismatch)}): the allow-list would admit one document and the client would open the other`,
      )
    }
  }

  // ── ordinary writer-head rotation ─────────────────────────────────────────
  // A rotated ordinary workspace keeps its retired heads listed, and a client
  // offline across the rotation keeps writing into one. Since the rotated-workspace promotion the
  // static plane reads the rows and forwards those writes into its current
  // head from `forwarded_heads ?? H_r` (`staticDeltaProjector.ts`,
  // `forwardOrdinaryRetiredHead`), so a rotated workspace is promotable. Only
  // the row states it cannot carry are refused (see
  // {@link OrdinaryRetirementFacts}).
  const retirements = facts.ordinaryHeadRetirements
  if (retirements === null) {
    block('ordinary-head-retirements', 'read_model_ordinary_head_retirements could not be read, so it is not known '
      + 'whether a retired write head still has late writes the static plane could not carry')
  } else {
    if (retirements.folded.length) {
      block('ordinary-head-retirements', `${retirements.folded.length} retired ordinary write head(s) were FOLDED by `
        + `the ordinary chain fold (${sample(retirements.folded)}): ModelMeta no longer lists them, so the `
        + 'allow-list would not cover them and the static plane would never carry their late writes. '
        + 'Promotion of a workspace with an ordinary chain fold is not supported.')
    }
    if (retirements.unlisted.length) {
      block('ordinary-head-retirements', `${retirements.unlisted.length} retired ordinary write head(s) still forward `
        + `late writes but are not listed in ModelMeta (${sample(retirements.unlisted)}): the allow-list would not `
        + 'cover them and the static plane would never watch them.')
    }
    if (retirements.unresolved.length) {
      block('ordinary-head-retirements', `${retirements.unresolved.length} retired ordinary write head(s) did not `
        + `resolve (${sample(retirements.unresolved)}), so it is not known whether `
        + 'they hold late writes not forwarded yet.')
    }
    if (retirements.current.length) {
      block('ordinary-head-retirements', `${retirements.current.length} forwarding retirement row(s) name the CURRENT `
        + `write head (${sample(retirements.current)}): a rotation crashed between its row and its repoint. The static `
        + 'plane would forward from that stale H_r once it retires the head, and undo later reverts. Let the ordinary '
        + 'rotator finish a rotation of that head (it stays due while AM_ORDINARY_HEAD_ROTATION is on), then re-run.')
    }
    if (retirements.pending.length) {
      block('ordinary-head-retirements', `${retirements.pending.length} retired ordinary write head(s) hold late `
        + `writes the ordinary forwarder has not carried yet (${sample(retirements.pending)}). Let the ordinary `
        + 'projector forward them (its next pass of each head), so the promotion hands over settled rows, then re-run.')
    }
  }
  // the model-epoch design epochs: a roll in flight
  // is about to rewrite the root, and a forward journal (open or
  // quarantined) names targets routed for the ordinary plane. Both end —
  // with their pass, or the operator's quarantine door — so the refusal is
  // TRANSIENT; no duration is measured. Superseded
  // documents still receiving late writes no longer refuse — the static plane
  // runs the epoch sweep and the promotion allow-lists them.
  if (facts.modelEpochBlockers === null) {
    block('model-epoch-late-writes', 'the model epoch tables could not be read, so it is not known whether a '
      + 'roll or a forward journal is in flight')
  } else if (facts.modelEpochBlockers > 0) {
    block('model-epoch-late-writes', `${facts.modelEpochBlockers} model epoch roll(s) or forward journal(s) are in `
      + 'flight (a quarantined journal included): a roll is about to rewrite the root, a journal names targets '
      + 'routed for the ordinary plane. Re-run once they end; a quarantined journal needs '
      + '`repair-epoch-forward-quarantine` first.')
  }

  // ── 5. document-claim coverage marker present ─────────────────────────────
  if (!facts.coverage || !facts.coverage.covered || facts.coverage.protocol < CLAIM_PROTOCOL_VERSION) {
    block(
      'claim-coverage-missing',
      `workspace_claim_coverage is ${facts.coverage ? `covered=${facts.coverage.covered} protocol=${facts.coverage.protocol}` : 'absent'} `
      + `(current protocol ${CLAIM_PROTOCOL_VERSION}). Without the marker the static row changes the walk memo's `
      + 'semantics at the worst possible moment. Let the workspace earn its marker first.',
    )
  }

  // ── 6. quiesce ────────────────────────────────────────────────────────────
  // Do not "relax" this without knowing the reason: a CLASSIC tab does not
  // journal its entity writes — the
  // client-side intent capture is gated on `bfsActive` — so any object or
  // connection edit in flight between the fence commit and that tab's reload
  // is lost with no journal to replay it from. Its DiagramDoc edits survive
  // (those are ordinary CRDT documents, still writable under the fence); its
  // ENTITY edits do not. That asymmetry, not tidiness, is the quiesce.
  const quiesceReason = 'v1 refuses an online promotion because a CLASSIC tab does not journal its entity writes '
    + '(the client intent capture is gated on `bfsActive`): any object/connection edit in flight between the '
    + "fence commit and that tab's reload is lost with no journal to replay it from. DiagramDoc edits would "
    + 'survive; entity edits would not.'
  if (facts.connectedPeers !== null && facts.connectedPeers > 0) {
    block(
      'peers-connected',
      `${facts.connectedPeers} peer(s) are connected to this workspace. ${quiesceReason} `
      + 'Close every session on this workspace and re-run.',
    )
  } else if (facts.connectedPeers === null && !facts.quiesceAssertedByOperator) {
    // `null` is NOT zero. A process with no WebSocket server (the standalone
    // script) has PROVED nothing; a fabricated zero would make the
    // precondition read as satisfied on exactly the runs where it was never
    // checked.
    block(
      'quiesce-unproven',
      'this process cannot see the workspace\'s live sockets, so the quiesce is unproven. '
      + `${quiesceReason} Either promote through the server route (which measures the census), or confirm no `
      + 'session is open on this workspace and re-run with --assume-quiesced WITH THE SYNC SERVER RUNNING: a '
      + 'stopped server leaves the projection `idle`, and read-model-not-caught-up refuses every time '
      + '.',
    )
  }

  return blockers
}

// ============================================================================
// Registry materialisation
// ============================================================================

/**
 * Materialise every registry shard ONE AT A TIME and keep nothing but
 * `diagram id -> docUrl`.
 *
 * A fresh `Repo` per shard, shut down before the next one opens: memory is
 * bounded to ONE shard's WASM document, not to the workspace. This is the
 * `flushAndClose` discipline of `performanceSeed/workspace.ts`, applied to a
 * read.
 *
 * The return value is a SLIM `{diagrams: {id: {docUrl}}}` rather than the
 * shard document: retaining the resolved docs (or their handles) would keep
 * every shard's WASM memory alive for the whole pass.
 *
 * `network: []` on purpose: with an adapter attached and no peer connected,
 * `repo.find()` never settles for a missing document — which is exactly the
 * condition this pass has to be able to report.
 */
export async function materializeRegistryDiagrams(
  storage: StorageAdapterInterface,
  shardUrls: readonly string[],
  options: { resolveTimeoutMs?: number; onShard?: (done: number, total: number) => void } = {},
): Promise<{
  diagrams: Map<string, string>
  duplicateIds: string[]
  unresolved: string[]
  slimRegistries: Record<string, unknown>[]
  elapsedMs: number
}> {
  const timeoutMs = options.resolveTimeoutMs ?? 15_000
  const startedAt = Date.now()
  const diagrams = new Map<string, string>()
  const duplicateIds: string[] = []
  const unresolved: string[] = []
  const slimRegistries: Record<string, unknown>[] = []

  for (const [index, shardUrl] of shardUrls.entries()) {
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    try {
      const handle = await findReadyDocument<Record<string, unknown>>(repo, shardUrl, timeoutMs)
      const doc = handle.doc()
      const entries = doc && typeof doc.diagrams === 'object' && doc.diagrams !== null && !Array.isArray(doc.diagrams)
        ? Object.entries(doc.diagrams as Record<string, { docUrl?: unknown }>)
        : []
      const slim: Record<string, { docUrl: string }> = {}
      for (const [id, meta] of entries) {
        const docUrl = typeof meta?.docUrl === 'string' ? meta.docUrl : ''
        if (diagrams.has(id) && diagrams.get(id) !== docUrl) duplicateIds.push(id)
        diagrams.set(id, docUrl)
        slim[id] = { docUrl }
      }
      slimRegistries.push({ diagrams: slim })
    } catch {
      unresolved.push(shardUrl)
    } finally {
      // Drop the repo (and with it the document's WASM memory) before the next
      // shard is opened. Not in a `catch` — a failure must release it too.
      await repo.shutdown().catch(() => undefined)
    }
    options.onShard?.(index + 1, shardUrls.length)
  }

  return { diagrams, duplicateIds, unresolved, slimRegistries, elapsedMs: Date.now() - startedAt }
}

// ============================================================================
// The promotion
// ============================================================================

/** The observable points of the ordered transaction. A caller (and the ordering
 * tests) can inspect DURABLE state at each of them; a hook that THROWS
 * simulates a crash exactly there. */
export type PromotionStep =
  | 'write-head-durable'
  | 'allow-list-built'
  | 'static-committed'
  | 'projector-released'
  | 'fence-waited'
  | 'baseline-seeded'
  | 'root-flipped'

export interface PromotionHooks {
  /** Detach the ORDINARY projector. Wired to `ProjectorFleet.release` in
   * production; the fleet also refuses to re-attach a static workspace, so the
   * two together close the double-projection window. */
  releaseOrdinaryProjector?: (key: WorkspaceKey, reason: string) => void
  /** Feed the in-process doc index the newly claimed write head, AFTER the
   * commit (the index API takes a pool, so it cannot join the transaction —
   * the durable claim inside the transaction is what matters, this is the cache
   * catching up). */
  announceDocuments?: (args: { key: WorkspaceKey; rootUrl: string; documentIds: string[] }) => Promise<void> | void
  /** Ask any socket bound to this workspace to reconnect. Normally a no-op
   * belt — the quiesce precondition already proved there are none — but it
   * matters under the `allowConnectedPeers` override. */
  drainPeers?: (key: WorkspaceKey, reason: string) => void
  /** Test seam: observe (or interrupt) the ordered transaction. */
  onStep?: (step: PromotionStep) => Promise<void> | void
}

export interface PromoteSummaryOptions {
  db: Pool
  /**
   * The pool the lifecycle apply LOCK TOKEN is taken from. Defaults to `db`,
   * which is what tests want (an injected pool is usually an isolated schema).
   * Production passes `lifecycleApplyPool` so a long-held lock (tens of
   * seconds) does not pin a general-purpose connection; under concurrent
   * promotions that starved the primary pool.
   */
  lockDb?: Pool
  repo: Repo
  /** The live repo's shared residency registry. An isolated caller with no
   * eviction machinery must explicitly pass null. */
  residency: AutomergeResidencyLeases | null
  /** Storage for the ephemeral per-shard repos of the CRDT↔SQL comparison. */
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  /** DEFAULT FALSE — report only, like fsck and repairDegenerateRoots. */
  apply?: boolean
  /** MEASURE the live sockets on this workspace. Return `null` for "this
   * process cannot see them" — never a fabricated 0. Omitting the option is
   * the same as returning `null`. */
  connectedPeers?: () => number | null | Promise<number | null>
  /** The operator's `--assume-quiesced`. Unblocks an UNMEASURABLE census only;
   * it can never override a measured non-zero one. */
  assumeQuiesced?: boolean
  /** The operator's `--allow-connected-peers`. Moves the quiesce blockers into
   * `overridden` instead of refusing. See {@link OVERRIDABLE_BLOCKERS} — this
   * is the ONLY overridable precondition, and what it costs is a live classic
   * tab's in-flight ENTITY writes. */
  allowConnectedPeers?: boolean
  /** The projector instance id of the current run, when the caller knows it. */
  expectedProjectorInstanceId?: string | null
  hooks?: PromotionHooks
  /** Injected for the fence-wait test; production uses real time. */
  clock?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Per-document resolve ceiling. `repo.find()` never settles without it. */
  resolveTimeoutMs?: number
  onProgress?: (message: string) => void
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

async function readRootUrl(db: Queryable, key: WorkspaceKey): Promise<string | null> {
  const { rows } = await db.query<{ root_url: string }>(
    'SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2',
    [key.landscapeId, key.versionId],
  )
  return rows[0]?.root_url ?? null
}

async function readStaticSource(db: Queryable, key: WorkspaceKey): Promise<string | null> {
  const { rows } = await db.query<{ source: string }>(
    'SELECT source FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2',
    [key.landscapeId, key.versionId],
  )
  return rows[0]?.source ?? null
}

async function readModelDiagramUrls(db: Queryable, key: WorkspaceKey): Promise<Map<string, string>> {
  const { rows } = await db.query<{ id: string; doc_url: string | null }>(
    `SELECT id, data->>'docUrl' AS doc_url FROM ro_diagrams
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return new Map(rows.map((row) => [row.id, row.doc_url ?? '']))
}

async function readAdmittedIds(db: Queryable, key: WorkspaceKey): Promise<Set<string>> {
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT document_id FROM automerge_document_workspace
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return new Set(rows.map((row) => row.document_id))
}

async function readProjectorInstanceId(db: Queryable, key: WorkspaceKey): Promise<string | null> {
  const { rows } = await db.query<{ projector_instance_id: string | null }>(
    `SELECT projector_instance_id FROM read_model_projection_state
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  return rows[0]?.projector_instance_id ?? null
}

/**
 * Apply a rebuilt root shape ONTO the live root document, in place.
 *
 * In place, not a rotation: the URL must not change. Every client cache, every
 * `versions.root_url`, every share link and the residency pin all key off it,
 * and a rotation would turn a bounded operation into a fleet-wide cache
 * invalidation. The VALUE still goes through `copyRootShape`, so the promotion
 * is not an eleventh root producer with its own literal — and a key outside
 * `ROOT_SHAPE_FIELDS` on a damaged root is dropped rather than carried over.
 */
function applyRootShape(handle: DocHandle<Record<string, unknown>>, next: WorkspaceRootShape): void {
  const fields = next as unknown as Record<string, unknown>
  handle.change((doc) => {
    for (const field of ROOT_SHAPE_FIELDS) {
      // the model-epoch design epochs (the second guard): the shape was built
      // from a view read EARLIER, and the ModelMeta pointer is what an epoch
      // roll moves. A root that already names a ModelMeta keeps the one it
      // names NOW — re-assigning it from the earlier view would revert a
      // repoint. (The first guard is the lifecycle lock, which every roll
      // holds for its whole duration.) None of the three doors changes the
      // pointer on purpose: each rebuilds the shape from the root it read.
      if (field === 'modelMetaUrl' && typeof doc.modelMetaUrl === 'string' && doc.modelMetaUrl !== '') continue
      const value = fields[field]
      if (value === undefined) {
        if (field in doc) delete doc[field]
      } else {
        doc[field] = value
      }
    }
  })
}

/** Thrown INSIDE the step-3 transaction when retirement rows are visible after
 * the write fence: an ordinary rotation committed between the evidence and the
 * fence. Rolled back and reported as the `ordinary-head-retirements` blocker. */
class RotatedDuringPromotionError extends Error {
  constructor(readonly before: number, readonly after: number) {
    super(`the ordinary write-head retirement rows changed while this promotion was applying (${before} → ${after} `
      + 'row(s): a rotation ran after the evidence was gathered). The step-3 transaction was rolled back: no static '
      + 'row, no allow-list, no fence. The minted write head is unclaimed and named by nothing.')
    this.name = 'RotatedDuringPromotionError'
  }
}

/** Thrown INSIDE the step-3 transaction when a document was admitted after the
 * list was drawn up: the ordinary compaction claims its new overlay
 * head before ModelMeta names it. Marked without it, a promotion that then died
 * could not be repaired: the repair refuses a document admitted before the mark
 * that no list names. */
class AdmittedDuringPromotionError extends Error {
  constructor(documentIds: readonly string[]) {
    super(`${documentIds.length} document(s) were admitted while this promotion was applying (${sample(documentIds)}). `
      + 'The step-3 transaction was rolled back: no static row, no allow-list, no fence. Re-run.')
    this.name = 'AdmittedDuringPromotionError'
  }
}

/**
 * Re-read, under the lock and immediately before BEGIN, the witnesses that can
 * MOVE — and refuse the apply if any of them did.
 *
 * The lock alone does not close this: the neighbour that made the workspace
 * summary may have committed and released before this promotion ever asked for
 * the door, and a verdict computed against facts tens of seconds old would then
 * apply on top of it. Evidence has a lifetime, and acting on expired evidence
 * is the failure, not the delay.
 *
 * Only the volatile ones. fsck, the content seals and the registry↔read-model
 * comparison are not re-run: each costs the whole materialisation pass again,
 * and each is already protected by something that outlives the window (the
 * allow-list is committed in the same transaction as the static row; a
 * divergence appearing inside the window would have to come from a writer this
 * promotion just proved is not there).
 *
 * Returns the reason as a string, or `null` when nothing moved.
 */
async function volatileWitnessesMoved(args: {
  db: Pool
  workspace: WorkspaceKey
  rootHandle: DocHandle<Record<string, unknown>>
  before: {
    staticSource: string | null
    freshness: { status: string; caughtUp: boolean; absenceProvable: boolean } | null
    registrySummaryOnly: boolean
    /** {@link OrdinaryRetirementFacts.identity} at the verdict. */
    retirementIdentity: readonly string[]
  }
  connectedPeers?: () => number | null | Promise<number | null>
}): Promise<string | null> {
  const { db, workspace, rootHandle, before } = args

  // A rotation committing its row while the evidence was gathered: the
  // allow-list was planned from a ModelMeta that does not list its child.
  const retirements = ordinaryRetirementIdentity((await loadOrdinaryHeadRetirements(db, workspace)).values())
  if (!sameIdentity(retirements, before.retirementIdentity)) {
    return `the ordinary write-head retirement rows changed while this promotion was gathering its evidence `
      + `(${before.retirementIdentity.length} → ${retirements.length} row(s): a rotation ran). Nothing was written.`
  }

  const staticSource = await readStaticSource(db, workspace)
  if (staticSource !== before.staticSource) {
    return `read_model_static_workspaces.source changed from ${before.staticSource ?? 'none'} to `
      + `${staticSource ?? 'none'} while this promotion was gathering its evidence: another promotion `
      + 'won the race. Nothing was written.'
  }

  const rootNow = rootHandle.doc()
  if ((rootNow?.registrySummaryOnly === true) !== before.registrySummaryOnly) {
    return 'the root document became summary-only while this promotion was gathering its evidence. '
      + 'Nothing was written.'
  }

  const freshness = await getWorkspaceProjectionFreshness(db, workspace)
  if (!freshness || freshness.status !== 'healthy' || !freshness.caughtUp || !freshness.absenceProvable) {
    // The message names the VERDICT and the two things that can produce it,
    // and asserts neither. "A durable write arrived" is often wrong:
    // `projectionStatusSql`'s `stale` branch is `newest_durable_write_at >
    // last_projected_at AND newest_durable_write_at < now() -
    // DEFAULT_STALE_GRACE_MS`, so a write to an admitted document the ordinary
    // projector never projects (a DiagramDoc, a registry shard, the root) can
    // cross the grace on its own during evidence gathering — the clock moved,
    // not the data.
    const was = before.freshness
    return `projection freshness is '${freshness?.status ?? 'unreadable'}', `
      + `caughtUp=${String(freshness?.caughtUp)}, absenceProvable=${String(freshness?.absenceProvable)} `
      + `(at the plan: '${was?.status ?? 'unreadable'}', caughtUp=${String(was?.caughtUp)}, `
      + `absenceProvable=${String(was?.absenceProvable)}). Either a durable write landed that the read `
      + 'model does not cover, or an older uncovered write crossed the staleness grace while this '
      + 'promotion was gathering evidence. Either way the allow-list it planned is not provably '
      + 'complete. Nothing was written.'
  }

  if (args.connectedPeers) {
    const peers = await args.connectedPeers()
    if (peers !== null && peers > 0) {
      return `${peers} peer(s) connected to this workspace while the promotion was gathering its evidence. `
        + 'Nothing was written.'
    }
  }
  return null
}

/**
 * Promote an ordinary workspace into the summary world.
 *
 * REPORT-ONLY unless `apply` is true. The report is the same shape either way,
 * so a dry run tells an operator exactly what an apply would do — including the
 * registry materialisation that precondition 3 costs (~33 s at 10k diagrams),
 * a deliberate one-off payment.
 */
export async function promoteSummaryWorkspace(options: PromoteSummaryOptions): Promise<SummaryPromotionReport> {
  const owner = `promotion:${randomUUID()}`
  const workspace = `${options.workspace.landscapeId}/${options.workspace.versionId}`
  // Arm cleanup before resolving the first document. Reporting, refusal and
  // every failure path own the same bounded lifetime as a successful apply.
  try {
    return await runSummaryPromotion(options, (handle) => {
      assertPromotionHandlesCached(options.repo, [handle])
      options.residency?.acquire(handle, owner, workspace)
    })
  } finally {
    options.residency?.releaseOwner(owner)
  }
}

function assertPromotionHandlesCached(repo: Repo, handles: readonly DocHandle<unknown>[]): void {
  const cached = cachedHandles(repo)
  for (const handle of handles) {
    if (cached[handle.documentId] !== handle || handle.state === 'deleted') {
      throw new Error(`promotion control document ${handle.documentId} was evicted or replaced`)
    }
  }
}

async function runSummaryPromotion(
  options: PromoteSummaryOptions,
  retain: (handle: DocHandle<unknown>) => void,
): Promise<SummaryPromotionReport> {
  const {
    db, lockDb, repo, storage, workspace, apply = false,
    assumeQuiesced = false, allowConnectedPeers = false,
    expectedProjectorInstanceId = null,
    hooks = {},
    clock = Date.now,
    sleep = realSleep,
    resolveTimeoutMs = 15_000,
    onProgress,
  } = options
  const say = (message: string) => onProgress?.(message)

  const report: SummaryPromotionReport = {
    workspace,
    rootUrl: null,
    mode: apply ? 'apply' : 'report',
    blockers: [],
    overridden: [],
    witnesses: {
      fsck: null, integrity: null, freshness: null,
      projectorInstanceId: null, coverage: null,
      connectedPeers: null, quiesce: 'unknown', registry: null,
    },
    plan: null,
    applied: null,
  }

  const rootUrl = await readRootUrl(db, workspace)
  report.rootUrl = rootUrl
  if (!rootUrl) {
    report.blockers = evaluatePromotionPreconditions({
      rootUrl: null, root: undefined, fsck: null, integrity: null, freshness: null,
      projectorInstanceId: null, expectedProjectorInstanceId, coverage: null,
      connectedPeers: null, quiesceAssertedByOperator: assumeQuiesced,
      staticSource: null, crdtDiagrams: null, readModelDiagrams: null,
      unresolvedRegistryShards: [], ordinaryHeadRetirements: null, modelEpochBlockers: null,
    })
    return report
  }

  // ⚠ WITNESS ASYMMETRY, deliberate. The registry shards are materialised
  // from an EPHEMERAL repo over the storage adapter — a strictly durable
  // witness — while the root and the ModelMeta are resolved from the CALLER'S
  // repo, which on the sync server may answer from memory or from a peer.
  //
  // It is not symmetrical for a reason: these two handles are not only read,
  // they are MUTATED at step 6, and a mutation must go through the repo that
  // owns the document's sync identity. Resolving them twice — once for the
  // verdict, once for the write — would give the promotion two copies of the
  // same document and no rule for which one it decided against.
  //
  // What covers the gap instead: `modelMetaUrl` is in fsck's reachable set, and
  // fsck's `document-present` check answers presence from `automerge_storage`
  // BY SQL, so a ModelMeta that exists only in this process's memory fails
  // precondition 4 before it can reach the allow-list. The root itself is
  // excluded from that walk (fsck never checks its own entry point), so the
  // residual is exactly one document — the one named by `versions.root_url`,
  // which no client can have reached this workspace without, and which step 6
  // flushes explicitly.
  say(`resolving the control documents of ${workspace.landscapeId}/${workspace.versionId}`)
  const rootHandle = await findReadyDocument<Record<string, unknown>>(repo, rootUrl, resolveTimeoutMs)
    .catch(() => null)
  if (rootHandle) retain(rootHandle)
  const root = rootHandle?.doc()
  const metaUrl = oneUrl(root?.modelMetaUrl)
  const metaHandle = metaUrl
    ? await findReadyDocument<Record<string, unknown>>(repo, metaUrl, resolveTimeoutMs).catch(() => null)
    : null
  if (metaHandle) retain(metaHandle)
  const modelMeta = metaHandle?.doc()

  // ── the witnesses ─────────────────────────────────────────────────────────
  say('running fsck')
  const fsck = await fsckWorkspace(db, repo, workspace, rootUrl, { resolveTimeoutMs })
  const [integrity, freshness, coverage, projectorInstanceId, staticSource] = await Promise.all([
    verifyWorkspaceIntegrity(db, workspace),
    getWorkspaceProjectionFreshness(db, workspace),
    readWorkspaceCoverage(db, workspace),
    readProjectorInstanceId(db, workspace),
    readStaticSource(db, workspace),
  ])
  const connectedPeers = options.connectedPeers ? await options.connectedPeers() : null

  say(`materialising ${urlList(root?.shardUrls).length} registry shard(s), one at a time`)
  const registryUrls = urlList(root?.shardUrls)
  const materialized = await materializeRegistryDiagrams(storage, registryUrls, {
    resolveTimeoutMs,
    onShard: (done, total) => say(`  registry shard ${done}/${total}`),
  })
  const readModelDiagrams = await readModelDiagramUrls(db, workspace)

  report.witnesses = {
    fsck: {
      status: fsck.status,
      findings: fsck.findings.length,
      modelWriteHead: fsck.checksRun.includes('model-write-head') ? 'ran' : 'skipped',
      writeHeadVersion: fsck.checksRun.includes('write-head-version') ? 'ran' : 'skipped',
    },
    integrity: { outcome: integrity.outcome, summary: integrity.summary },
    freshness: {
      status: freshness.status,
      caughtUp: freshness.caughtUp,
      absenceProvable: freshness.absenceProvable,
    },
    projectorInstanceId,
    coverage: coverage ? { covered: coverage.covered, protocol: coverage.protocol } : null,
    connectedPeers,
    quiesce: connectedPeers !== null ? 'measured' : assumeQuiesced ? 'operator-asserted' : 'unknown',
    registry: {
      shards: registryUrls.length,
      shardsUnresolved: materialized.unresolved.length,
      diagramsInCrdt: materialized.diagrams.size,
      diagramsInReadModel: readModelDiagrams.size,
      materializeMs: materialized.elapsedMs,
    },
  }

  const retirementFacts = await gatherOrdinaryRetirementFacts({
    db, repo, workspace, modelMeta, resolveTimeoutMs,
  }).catch(() => null)
  report.blockers = evaluatePromotionPreconditions({
    rootUrl,
    root,
    fsck,
    integrity,
    freshness,
    projectorInstanceId,
    expectedProjectorInstanceId,
    coverage: coverage ? { covered: coverage.covered, protocol: coverage.protocol } : null,
    connectedPeers,
    quiesceAssertedByOperator: assumeQuiesced,
    staticSource,
    crdtDiagrams: materialized.diagrams,
    readModelDiagrams,
    unresolvedRegistryShards: materialized.unresolved,
    ordinaryHeadRetirements: retirementFacts,
    modelEpochBlockers: await countModelEpochBlockers(db, workspace).catch(() => null),
  })
  // the superseded epoch documents the allow-list must carry. Read
  // again under the `model-epoch:` key at apply (step 0d); unreadable here is
  // a refusal, never an empty list (an omitted one could never sync again).
  const epochLateWriteSources = await listStaticEpochLateWriteSources(db, workspace).catch(() => null)
  if (epochLateWriteSources === null) {
    report.blockers.push({
      code: 'model-epoch-late-writes',
      detail: 'the superseded model epoch documents could not be listed, so the allow-list would not be known to '
        + 'carry them: a client still writing one could never deliver its late write',
    })
  }
  if (materialized.duplicateIds.length) {
    report.blockers.push({
      code: 'crdt-sql-divergence',
      detail: `${materialized.duplicateIds.length} diagram id(s) appear in more than one registry shard with `
        + `different documents (${sample(materialized.duplicateIds)})`,
    })
  }

  // ── the two CONTROL documents, as BLOCKERS rather than as a silent exit ────
  // The apply path needs live handles on the root and (for a sharded workspace)
  // on the ModelMeta. Without an explicit blocker, `apply` + zero blockers +
  // `applied: null` would be a 200 from the route and a zero exit code from
  // the script — both read as "done" by an operator.
  if (!rootHandle && !report.blockers.some((blocker) => blocker.code === 'root-unresolved')) {
    report.blockers.push({
      code: 'root-unresolved',
      detail: `the root document ${rootUrl} did not resolve within ${resolveTimeoutMs} ms, so no handle exists `
        + 'to flip. Nothing was written.',
    })
  }
  if (rootHandle && metaUrl && !metaHandle) {
    report.blockers.push({
      code: 'meta-unresolved',
      detail: `the root names ModelMeta ${metaUrl} and it did not resolve within ${resolveTimeoutMs} ms. `
        + 'Its overlay heads and base shards are the inventory the allow-list is built from, and its '
        + '`staticBaseline` flag is half of the summary contract — a promotion cannot be completed, or '
        + 'even planned, without it. Repair the missing document first (npm run fsck names it).',
    })
  }

  // ── the plan (built even for a dry run — that IS the report) ──────────────
  if (root && rootHandle) {
    // A PLACEHOLDER write-head url for the dry run. The real one is minted in
    // step 1 of the apply path; the plan only needs its slot so the allow-list
    // SIZE and the kind assertion are the numbers an apply will produce.
    // Generated rather than a hand-typed literal so it is a valid Automerge url
    // like the real one. Nothing is ever created for it.
    const plannedWriteHeadUrl = generateAutomergeUrl()
    const { entries, unclassified } = buildPromotionAllowList({
      rootUrl,
      root,
      modelMeta,
      registries: materialized.slimRegistries,
      writeHeadUrl: plannedWriteHeadUrl,
      diagramDocUrls: readModelDiagrams,
      epochLateWriteSources: epochLateWriteSources ?? [],
    })
    const admitted = await readAdmittedIds(db, workspace)
    const listed = new Set(entries.map((entry) => entry.documentId))
    const plannedWriteHeadId = documentIdOf(plannedWriteHeadUrl)
    report.plan = {
      allowList: entries,
      unclassified,
      admittedButUnlisted: [...admitted].filter((id) => !listed.has(id)),
      listedButUnadmitted: [...listed].filter((id) => id !== plannedWriteHeadId && !admitted.has(id)),
      diagramCount: readModelDiagrams.size,
      frozenRegistryShards: registryUrls.length,
    }
    if (unclassified.length) {
      report.blockers.push({
        code: 'allow-list-unclassified',
        detail: `${unclassified.length} document(s) are reachable from the root but fit no allow-list kind `
          + `(${sample(unclassified)}). An unlisted document stops resolving durably the moment the static row `
          + 'lands, so this is an abort, never an omission.',
      })
    }
    if (report.plan.admittedButUnlisted.length || report.plan.listedButUnadmitted.length) {
      report.blockers.push({
        code: 'allow-list-incomplete',
        detail: `|allow-list| ≠ |automerge_document_workspace|: ${report.plan.admittedButUnlisted.length} admitted `
          + `document(s) are not in the allow-list (${sample(report.plan.admittedButUnlisted)}) and `
          + `${report.plan.listedButUnadmitted.length} listed document(s) are not admitted `
          + `(${sample(report.plan.listedButUnadmitted)})`,
      })
    }
  }

  // The ONE override, applied HERE and not inside the pure verdict: the
  // verdict must keep saying what it sees, and the operator's decision must be
  // visible as a decision — in the report, in the log and in the audit entry —
  // rather than as a precondition that quietly did not fire.
  if (allowConnectedPeers) {
    report.overridden = report.blockers.filter((blocker) => OVERRIDABLE_BLOCKERS.has(blocker.code))
    report.blockers = report.blockers.filter((blocker) => !OVERRIDABLE_BLOCKERS.has(blocker.code))
    for (const blocker of report.overridden) {
      console.warn(`[promote-summary] OVERRIDDEN by the operator (${blocker.code}): ${blocker.detail}`)
    }
  }

  if (!apply || report.blockers.length > 0 || !rootHandle || !metaHandle) {
    if (apply && report.blockers.length > 0) {
      say(`REFUSED: ${report.blockers.length} blocker(s)`)
    }
    return report
  }

  // ══════════════════════════════════════════════════════════════════════════
  // THE ORDERED TRANSACTION. Never a parent before its children.
  // ══════════════════════════════════════════════════════════════════════════

  // 0 — THE APPLY LOCK. Everything above is evidence-gathering, and at 10k
  //     diagrams it costs ~33 s of registry materialisation. Two POSTs (or a
  //     POST and the script) landing inside that window BOTH observed
  //     `staticSource = null`, so both would mint a write head — and the second
  //     `markStaticReadModelWorkspace` DELETEs the allow-list of the first
  //     before writing its own, leaving one workspace whose root names write
  //     head A while the only admitted, allow-listed head is B. Nothing
  //     downstream can repair that: A's diagrams are in an unlisted document.
  //     `pg_try_advisory_lock`, never the blocking form — a promotion that
  //     cannot get the door must SAY so (`promotion-in-flight`) rather than
  //     queue behind a 33-second neighbour on an HTTP request.
  const lockHolder = await acquireLifecycleApplyLock(lockDb ?? db, workspace)
  if (!lockHolder) {
    report.blockers.push({
      code: 'promotion-in-flight',
      detail: 'another promotion of this workspace holds the apply lock (pg_advisory_lock). '
        + 'Nothing was written. Re-run once it finishes — if it succeeds, this one would have been '
        + 'refused as `already-summary` anyway.',
    })
    say('REFUSED: another promotion holds the apply lock')
    return report
  }
  // 0d (below) — the `model-epoch:` key, held to the end of the apply.
  // Declared here so the `finally` releases whatever `acquire` left: a
  // connect that threw leaves no client (`release` is then a no-op), a
  // try-lock that threw or was refused leaves one that `release` gives back.
  let epochLock: RollLock | null = null
  let epochLockState: 'acquired' | 'refused' | 'unknown' = 'unknown'
  try {
    // 0b — RE-READ the witnesses that can move, now that the lock makes the
    //      answer stable. The verdict above was computed against facts up to
    //      ~33 s old; acting on it without re-reading is the TOCTOU the lock
    //      alone does not close, because the first promotion may have COMMITTED
    //      and released before this one ever asked for the door.
    const moved = await volatileWitnessesMoved({
      db,
      workspace,
      rootHandle,
      before: {
        staticSource,
        freshness: report.witnesses.freshness,
        registrySummaryOnly: root!.registrySummaryOnly === true,
        // Non-null: a null verdict fact is a blocker, and blockers return above.
        retirementIdentity: retirementFacts!.identity,
      },
      // A census that moved is only a reason to abort when the operator did not
      // already accept live peers.
      connectedPeers: allowConnectedPeers ? undefined : options.connectedPeers,
    })
    if (moved) {
      report.blockers.push({ code: 'witness-moved', detail: moved })
      say(`REFUSED: ${moved}`)
      return report
    }

    // 0d — the summary-workspace work: THE `model-epoch:` KEY, to the end of the apply.
    //      Every epoch forward pass and retirement walk holds it for its
    //      whole length (`forwardModelEpochLateWrites`, `modelEpochSweep.ts`),
    //      so under it no journal is being opened or replayed: one opened
    //      before the plane flips would name ordinary targets (a base shard)
    //      and its replay on the static plane would write into the frozen
    //      baseline. A roll is excluded by the lifecycle lock already held.
    //      Same order as the roll (lifecycle, then this key); a TRY-lock.
    //      Under it: no roll or open journal (re-read), then the superseded
    //      documents the allow-list must carry (re-read: retirement may have
    //      moved one since the verdict).
    epochLock = modelEpochLock(lockDb ?? db, workspace)
    epochLockState = await epochLock.acquire().catch(() => 'unknown' as const)
    if (epochLockState !== 'acquired') {
      report.blockers.push({
        code: 'model-epoch-late-writes',
        detail: `the model-epoch key of the workspace is ${epochLockState === 'refused' ? 'held (an epoch forward pass or '
          + 'retirement walk is running)' : 'unanswered (or the lifecycle pool is exhausted)'}. Nothing was written. Re-run.`,
      })
      say('REFUSED: the model-epoch key is busy')
      return report
    }
    const epochInFlight = await countModelEpochBlockers(db, workspace).catch(() => null)
    if (epochInFlight !== 0) {
      report.blockers.push({
        code: 'model-epoch-late-writes',
        detail: epochInFlight === null
          ? 'the model epoch tables could not be read under the model-epoch key. Nothing was written.'
          : `${epochInFlight} model epoch roll(s) or forward journal(s) are in flight. Nothing was written. Re-run.`,
      })
      say('REFUSED: a model epoch roll or forward journal is in flight')
      return report
    }
    const epochSourcesNow = await listStaticEpochLateWriteSources(db, workspace)

    // 0c — UNDER AN OVERRIDE, DRAIN FIRST. On the ordinary path there are no
    //      peers, so this is the post-flip belt at the bottom of the function
    //      and nothing more. Under `allowConnectedPeers` there ARE peers, and
    //      the belt at the bottom fires too late (after the fence wait): a
    //      diagram created by a classic tab between the commit and the root flip
    //      is acked while the fence is still arming and then lands in a document
    //      `static_allowed` does not list — accepted, durable, unreachable.
    //      Asking those peers to reconnect BEFORE the commit keeps the
    //      override's cost bounded.
    if (report.overridden.length > 0) {
      say(`draining ${report.witnesses.connectedPeers ?? '?'} overridden peer(s) BEFORE the commit`)
      hooks.drainPeers?.(workspace, 'workspace promotion in progress (quiesce overridden)')
    }

    // 1 — a FRESH, EMPTY write head, durable before anything names it. Never a
    //     recycled baseline shard: a full shard breaks the O(1) of diagram
    //     creation (the same invariant holds in performanceSeed/workspace.ts).
    say('1/6 minting the registry write head')
    const writeHead = repo.create<{ diagrams: Record<string, unknown> }>({ diagrams: {} })
    retain(writeHead)
    await repo.flush([writeHead.documentId])
    assertPromotionHandlesCached(repo, [writeHead])
    await hooks.onStep?.('write-head-durable')

    // 2 — the COMPLETE allow-list, now with the real write head.
    say('2/6 building the allow-list')
    const built = buildPromotionAllowList({
      rootUrl,
      root: root!,
      modelMeta,
      registries: materialized.slimRegistries,
      writeHeadUrl: writeHead.url,
      diagramDocUrls: readModelDiagrams,
      epochLateWriteSources: epochSourcesNow,
    })
    if (built.unclassified.length) {
      throw new Error(`promotion allow-list left ${built.unclassified.length} reachable document(s) unclassified`)
    }
    assertWriteHeadIsWritable(built.entries, writeHead.url)
    await hooks.onStep?.('allow-list-built')

    // 3 — ONE Postgres transaction: static row + the entire allow-list + the
    //     write head's claim. One transaction so the `static_allowed` filter is
    //     never armed over a partial list — there is no holed window to fall into.
    say('3/6 committing the static row, the allow-list and the write-head claim')
    // The `model-epoch:` key must still be HELD here (review lens M2): a
    // session that died since 0d gave the key back, an ordinary forward pass
    // could have opened a journal routed to a base shard, and this commit
    // would arm the static plane over it. `alive()` is the lock client's
    // CACHED `error`/`end` flag (`modelEpochLock`), not a round trip: a
    // session dying after this line is not seen (recorded in
    // an internal measurement record, notCovered). The registry head minted at step 1
    // is then referenced by nothing, the minted-orphan reaper's case.
    if (epochLock?.alive && !epochLock.alive()) {
      report.blockers.push({
        code: 'model-epoch-late-writes',
        detail: 'the model-epoch key\'s session was lost before the commit (the key may have been taken since). '
          + 'Nothing was committed. Re-run.',
      })
      say('REFUSED: the model-epoch key was lost before the commit')
      return report
    }
    const client: PoolClient = await db.connect()
    let rollbackFailure: Error | true | undefined
    let movedDuring: RotatedDuringPromotionError | AdmittedDuringPromotionError | undefined
    try {
      await client.query('BEGIN')
      // LOCK ORDER: this transaction is the ONE exception to the global one.
      //
      // The global order is `read_model_static_workspaces` (S) →
      // `automerge_document_workspace` (W) → `read_model_static_documents` (D)
      // → `read_model_projection_state` (P), and both projectors and the
      // demotion take it that way. The promotion takes **W → S → W → D → P**:
      // `claimWorkspaceDocuments` is first, and S is only reached inside
      // `markStaticReadModelWorkspace` below.
      //
      // It is safe HERE and nowhere else, for two reasons that are properties
      // of this door rather than of the order:
      //
      //  - the only transaction that would contend on S while wanting W is a
      //    static publish, and a promotion cannot overlap one on its own
      //    workspace: `already-summary` refuses when `staticSource !== null`,
      //    so by construction no static projector owns this plane yet;
      //  - the W it takes first is the claim on a write head minted seconds
      //    ago (`repo.create` at step 1), an id no other transaction has ever
      //    seen.
      //
      // If either stops being true — a promotion admitted on an already-static
      // workspace, or a write head that is not fresh — this needs a DESIGN, not
      // a reorder, and the obvious reorder is specifically wrong. Moving
      // `markStaticReadModelWorkspace` above this call does not work twice
      // over: `assertWriteHeadIsWritable` guarantees the allow-list NAMES the
      // write head, so writing it first names the head durably before the
      // `foreign` check has proved it unclaimed; and that call takes W after D
      // internally, which `staticWorkspace.ts` establishes must never happen.
      const claim = await claimWorkspaceDocuments(client, workspace, [String(writeHead.documentId)])
      if (claim.missingVersion) throw new Error(`no versions row for ${workspace.landscapeId}/${workspace.versionId}`)
      if (claim.foreign.length) {
        throw new Error(`the fresh write head ${writeHead.documentId} is already claimed by another workspace`)
      }
      // Overlay segments the projector already admitted, UNIONED back in (see
      // `mergePreservedOverlayEntries` for why a re-promotion needs them).
      // BOUNDED by the retention window, with the SAME predicate as the GC
      // reachability root and the `overlay-segment-retained` fsck check: an
      // unbounded union would grow monotonically, and a segment the GC is
      // entitled to sweep has no business in an allow-list.
      const { rows: admittedOverlays } = await client.query<{ document_id: string; kind: string }>(
        `SELECT document.document_id, document.kind
           FROM read_model_static_documents document
           JOIN read_model_overlay_segments segment
             ON segment.landscape_id = document.landscape_id
            AND segment.version_id = document.version_id
            AND segment.document_id = document.document_id
          WHERE document.landscape_id = $1 AND document.version_id = $2
            AND document.kind IN ('object-overlay', 'connection-overlay')
            AND (segment.is_current OR segment.retain_until IS NULL
                 OR segment.retain_until > now())`,
        [workspace.landscapeId, workspace.versionId],
      )
      await markStaticReadModelWorkspace(
        client, workspace, PROMOTED_STATIC_SOURCE,
        mergePreservedOverlayEntries(built.entries, admittedOverlays), null,
      )
      // the arrival-watermark work, MARK ONCE: every allow-listed document without a certificate
      // leaves the timestamp fallback for an exact one, from this statement's
      // snapshot and only where the `absenceProvable` clause covers it NOW
      // (`markStaticEntryWatermarks`). On this client, so it commits with the
      // allow-list or not at all.
      //
      // BEFORE the fence, as a lock order: an ordinary shard delta writes its
      // certificate and asserts the fence (`FOR UPDATE` on the state row) at
      // its END, i.e. watermark → state row. Marked after the fence, this
      // transaction would hold the state row while its insert waits on a
      // watermark row such a delta holds while it waits for the state row —
      // 40P01. Here both go watermark → state row, and the state row stays
      // terminal (see WHY LAST below). Pinned by no test: moving it after
      // the fence stays green.
      await markStaticEntryWatermarks(client, workspace)
      // every listed, non-current forwarding head is OWED one static
      // pass, so the static plane forwards whatever it holds past
      // `forwarded_heads ?? H_r` at attach. Not left to the head's next
      // change: a late write saved between the verdict and this commit is
      // carried by neither plane otherwise — the ordinary forwarder's commit
      // is fenced off below, and the storage enqueue only sees a document
      // once the static rows are visible. A pass that finds nothing
      // acknowledges (`forwardOrdinaryRetiredHead`). Here, with the other
      // static-plane rows, before the state row: the queue's writers take it
      // before the state row too (`acknowledgeOnly`).
      //
      // and every segment an ORDINARY clear left a scan
      // row for (`read_model_overlay_clear_scans`). An edit the ordinary pass
      // held under its grace before the promotion is repaired by the static
      // plane only on a pass over that segment (`staticClearRepair.ts`), and a
      // segment a never-rotated workspace cleared has no retirement row to put
      // it in `forwarding`: without this, nothing owes it a pass until its next
      // change, which may never come. A scan row saved after this read is NOT
      // fenced off (`overlayClearScanStore.save` is a plain write, and a first
      // sighting is saved outside the ownership guard, `compaction.ts`); it is
      // harmless, by argument and not by measurement: such a row is a first
      // sighting, which owes nothing yet, since a row that holds an edit
      // existed before and was read here — and a later write to its segment
      // enqueues the static pass by itself (correctness lens N1).
      // ONLY segments the allow-list names (written above, this transaction):
      // the ordinary pass keeps a scan row for a segment a fold took out of
      // ModelMeta, and the allow-list drops a segment past its retention. A
      // queue row for a document the projector does not list is never
      // consumed, and `awaitStaticProjection` then waits on it for good, so
      // every deep-draft merge into the workspace reports "not caught up"
      // (correctness lens, extended fix, B1).
      const scanned = await client.query<{ document_id: string }>(
        `SELECT DISTINCT scan.document_id
           FROM read_model_overlay_clear_scans scan
           JOIN read_model_static_documents document
             ON document.landscape_id = scan.landscape_id
            AND document.version_id = scan.version_id
            AND document.document_id = scan.document_id
            AND document.kind IN ('object-overlay', 'connection-overlay')
          WHERE scan.landscape_id = $1 AND scan.version_id = $2`,
        [workspace.landscapeId, workspace.versionId],
      )
      await enrolForwardingHeads(client, workspace, [...new Set([
        ...retirementFacts!.forwarding,
        ...scanned.rows.map((row) => row.document_id),
      ])])
      // THE WRITE FENCE, LAST — and both halves of that are load-bearing.
      //
      // WHY AT ALL. Everything above hands the `ro_*` plane to the static
      // projector, and nothing above can stop an ordinary cold build that is
      // ALREADY RUNNING from committing over it afterwards. Its own
      // `assertReadModelPlane` ran at the start of its transaction, before this
      // row existed; the plane check cannot be moved to its end either, because
      // ordinary authority is the ABSENCE of a row and absence is not lockable.
      // Without the fence such a build can silently erase most of the freshly
      // published rows; with it, that build fails its own end-of-transaction
      // assert and rolls back whole.
      //
      // The projection mutex is not an alternative: an ordinary cold build
      // holds it for ~7-9 s at 12 000 objects even on a repeat build (far
      // longer on a first one), against a 5 000 ms wait ceiling, so a promotion
      // of a large landscape would be refused essentially always. The fence
      // costs one UPDATE and no waiting, because the state row is locked only
      // from the projection's own claim onward, which is its tail rather than
      // its body.
      //
      // WHY LAST. `read_model_projection_state` is the terminal lock for both
      // projectors, so a resource that is always terminal cannot be in a cycle.
      // Taken before `markStaticReadModelWorkspace` it closes one at once: this
      // transaction would hold the state row and want
      // `read_model_static_documents`, while a static publish holds
      // `read_model_static_documents` and wants the state row. 40P01 on a
      // single workspace, no fan-out needed.
      //
      // And in THIS transaction, never a follow-up one: the gap between two
      // commits is a resurrection window, because a projector attaching inside
      // it reads the sentinel as its own `expectedPrevious` and its CAS then
      // succeeds.
      await claimLifecycleWriteFence(client, workspace)
      // THE RETIREMENT ROWS, RE-READ HERE — after the fence, on this client,
      // and compared with the verdict's (the rotated-workspace promotion: a settled rotated workspace
      // is promotable, so "any row" is no longer the test; "the same rows"
      // is).
      //
      // The verdict and `volatileWitnessesMoved` read them OUTSIDE this
      // transaction, so an ordinary rotation committing its row (and then
      // repointing ModelMeta) after those reads would be promoted: its child
      // absent from the allow-list just built (phase-3 review, both lenses).
      //
      // AFTER the fence, because the fence is what serializes the two: the
      // rotator's row transaction takes `read_model_projection_state` FOR
      // UPDATE (`assertReadModelWriteFence`, `health.ts`) before it inserts.
      // So a rotator transaction open now makes the UPDATE above WAIT for its
      // COMMIT, and this READ COMMITTED statement then sees its row; one that
      // begins after the UPDATE waits on OUR row lock and then finds the
      // lifecycle fence and throws. Counted before the fence, the first case
      // slips through. Both interleavings are pinned in
      // `promoteSummaryWorkspace.integration.test.ts`.
      const lateRetirements = ordinaryRetirementIdentity((await loadOrdinaryHeadRetirements(client, workspace)).values())
      if (!sameIdentity(lateRetirements, retirementFacts!.identity)) {
        throw new RotatedDuringPromotionError(retirementFacts!.identity.length, lateRetirements.length)
      }
      // AFTER the fence too: a compaction claims its new head, settles under this
      // fence, then has ModelMeta name it. Settled before us, its claim is seen
      // here; after us, the settle throws and nothing names the head. EXCEPT:
      // the list was filled in this transaction and has no statistics.
      const { rows: late } = await client.query<{ document_id: string }>(
        `SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2
         EXCEPT
         SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2`,
        [workspace.landscapeId, workspace.versionId],
      )
      if (late.length) throw new AdmittedDuringPromotionError(late.map((row) => row.document_id))
      await recordOverlaySnapshotsAtMark(client, workspace)
      await client.query('COMMIT')
    } catch (error) {
      // Release WITH the failure. This transaction holds FOUR row-lock sets by
      // the time it can throw — `automerge_document_workspace`,
      // `read_model_static_workspaces`, `read_model_static_documents` and now
      // `read_model_projection_state` — and a client returned to the pool still
      // inside its transaction hands every one of them to the next borrower,
      // including the state row that every projection's
      // `assertReadModelWriteFence` takes `FOR UPDATE`. A bare `release()`
      // does NOT end the session (pg-pool removes the client only for a truthy
      // argument), so a failed ROLLBACK would be a silent wedge, not a leak
      // that times out.
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        rollbackFailure = rollbackError instanceof Error ? rollbackError : true
      })
      // A REFUSAL, not a failure: reported as the blocker the verdict would
      // have raised. Nothing committed either way — a failed ROLLBACK destroys
      // the session below, which aborts the transaction server-side.
      if (!(error instanceof RotatedDuringPromotionError || error instanceof AdmittedDuringPromotionError)) throw error
      movedDuring = error
    } finally {
      client.release(rollbackFailure)
    }
    if (movedDuring) {
      report.blockers.push({
        code: movedDuring instanceof RotatedDuringPromotionError ? 'ordinary-head-retirements' : 'witness-moved',
        detail: movedDuring.message,
      })
      say(`REFUSED: ${movedDuring.message}`)
      return report
    }
    const committedAt = clock()
    await hooks.onStep?.('static-committed')
    try {
      await hooks.announceDocuments?.({ key: workspace, rootUrl, documentIds: [String(writeHead.documentId)] })
    } catch (error) {
      // The DURABLE claim is committed; this only feeds a process-local index.
      // Loud, never swallowed silently.
      console.warn('[promote-summary] doc-index announce failed (the durable claim is committed):', error)
    }

    // 4 — detach the ORDINARY projector. `ProjectorFleet.start` also refuses to
    //     attach a static workspace, so a concurrent `ensure()` cannot resurrect
    //     it; without both, the ordinary and the static projector would write
    //     ro_* concurrently with racing generations. Its stop also releases
    //     residency: our own leases must retain the control handles through
    //     the fence wait and their durable publication below.
    say('4/6 detaching the ordinary projector')
    hooks.releaseOrdinaryProjector?.(workspace, 'promoted')
    await hooks.onStep?.('projector-released')

    // 5 — WAIT OUT THE FENCE'S FULL ARMING BOUND. A server whose fence caches
    //     were refreshed just before the COMMIT keeps answering from pre-commit
    //     state for {@link BASELINE_FENCE_ARMING_BOUND_MS}, so a baseline write
    //     in that window would be applied and acked — and invisible to the
    //     summary world that begins at the root flip. The bound is NOT one TTL:
    //     two caches sit in series and the per-document one stamps its expiry
    //     at the SETTLEMENT of a query that has its own deadline. The derivation
    //     lives on the constant in docScope.ts, next to the caches, so
    //     shortening a TTL cannot leave this wait behind. The quiesce may not be
    //     lifted before this returns either.
    say(`5/6 waiting out the baseline write fence arming bound (${BASELINE_FENCE_ARMING_BOUND_MS} ms)`)
    let waited = clock() - committedAt
    while (waited < BASELINE_FENCE_ARMING_BOUND_MS) {
      await sleep(BASELINE_FENCE_ARMING_BOUND_MS - waited)
      const next = clock() - committedAt
      // A clock that does not advance would spin; treat a non-advancing sleep as
      // satisfied rather than hang the operator's terminal forever.
      if (next <= waited) { waited = BASELINE_FENCE_ARMING_BOUND_MS; break }
      waited = next
    }
    await hooks.onStep?.('fence-waited')

    // 5b — the static-plane ageing work: SEED the complete static baseline from the base
    //      documents. HERE, after the wait: only now is every server's fence
    //      armed, so no classic write can still land in a base document and
    //      the documents read are the frozen baseline of this mark. Before the
    //      flip, so the summary world starts seeded. NOT a blocker: the static
    //      row is committed, and an unseeded workspace keeps rows rather than
    //      delete them (`withStaticBaselineFallback`); the outcome is reported
    //      and a later seed completes it.
    //      Then what a classic tab wrote in a frozen document during 5, and was
    //      acknowledged, is brought to what the summary world reads.
    //      Shared with the door that finishes a crashed promotion
    //      ({@link settleFrozenDocuments}).
    say('5b/6 seeding the static baseline from the frozen base documents')
    const settled = await settleFrozenDocuments({
      db, repo, storage, workspace, rootHandle: rootHandle!, metaHandle, writeHead, door: 'promotion', resolveTimeoutMs, sleep,
    })
    // Flipped, nothing would settle them any more and a diagram would be lost
    // without a word. Stopped here, `repair-summary-flag` does it again.
    if (settled.baselineDiagrams.outcome !== 'settled') {
      throw new Error(`the diagrams of the frozen registries could not be settled (${settled.baselineDiagrams.reason}); `
        + 'the root is not flipped: run repair-summary-flag')
    }
    await hooks.onStep?.('baseline-seeded')

    // 6 — publish ModelMeta, then the root IN PLACE through the root-shape
    //     mapper. Every child is durable and admitted before the root names it.
    //     Await the explicit Meta flush before starting the explicit root save.
    //     This does not drain Repo's automatic saves: after a failure, one may
    //     still finish persisting Meta in the already-partial static workspace.
    say('6/6 flipping the root to the summary contract')
    // Forced ownership-loss eviction deliberately bypasses residency leases.
    // Refuse stale references; Repo.flush silently skips missing cache entries.
    assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
    metaHandle.change((doc) => { doc.staticBaseline = true })
    await repo.flush([metaHandle.documentId])
    assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
    // Read again: a classic tab may have added a registry shard meanwhile.
    const rootNow = rootHandle!.doc() ?? root!
    const nextRoot = copyRootShape(rootNow as Partial<WorkspaceRootShape>, {
      registrySummaryOnly: true,
      registryWriteUrl: writeHead.url,
      diagramCount: settled.baselineDiagrams.total,
      shardUrls: [...urlList(rootNow.shardUrls), writeHead.url],
    })
    applyRootShape(rootHandle, nextRoot)
    await repo.flush([rootHandle.documentId])
    assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
    await hooks.onStep?.('root-flipped')

    // Post-flip belt. On the ordinary path there are no peers (precondition 6);
    // on the overridden path the peers were already asked to reconnect at step
    // 0c, and this second call catches anything that reconnected in between.
    hooks.drainPeers?.(workspace, 'workspace promoted to the summary contract')

    report.applied = {
      writeHeadUrl: writeHead.url,
      allowListSize: built.entries.length,
      staticSource: PROMOTED_STATIC_SOURCE,
      fenceWaitMs: waited,
      diagramCount: settled.baselineDiagrams.total,
      ...settled,
    }
    say('promoted')
    return report
  } finally {
    // Mutating the returned object from `finally` is intentional: `return
    // report` evaluates the REFERENCE before this block runs, so a field
    // written here reaches the caller from every return path.
    // the `model-epoch:` key first (taken after the lifecycle lock).
    // A release that throws must not skip the lifecycle release below.
    if (epochLock) {
      await epochLock.release(epochLockState).catch((error: unknown) => {
        console.warn(`[promotion] releasing the model-epoch key of ${workspace.landscapeId}/${workspace.versionId} failed: `
          + `${error instanceof Error ? error.message : String(error)}`)
      })
    }
    report.exclusionProven = await releaseLifecycleApplyLock(lockHolder, workspace)
  }
}

// ============================================================================
// The de-promotion — the escape hatch, not an operating mode
// ============================================================================

export type DemotionBlockerCode =
  | 'no-such-workspace'
  | 'root-unresolved'
  | 'not-summary'
  | 'not-promoted'
  | 'sparse-child-active'
  | 'peers-connected'
  | 'quiesce-unproven'
  | 'diagram-tombstones-outstanding'
  /** a client registry inbox is not folded yet. */
  | 'registry-inbox-unfolded'
  /** Another lifecycle door holds the workspace's apply lock. */
  | 'lifecycle-in-flight'
  /** A witness the verdict rests on moved between the verdict and the lock. */
  | 'witness-moved'
  /** A static read-model publish held the workspace row past the ceiling. The
   * ONLY blocker on this door that is reported AFTER a durable act: the root
   * has already been reverted, so its detail says so and a re-run finishes. */
  | 'publish-in-flight'

export interface DemotionBlocker {
  code: DemotionBlockerCode
  detail: string
}

/**
 * The de-promotion's overridable blockers — the SAME two as the promotion's,
 * and for the same reason: a live session's in-flight writes are a bounded,
 * named loss; `not-promoted` and `sparse-child-active` are not.
 *
 * Exported so the unit suite can pin it AS A SET: `sparse-child-active`
 * slipping in here would silently make "delete the baseline a live draft is
 * reading" an operator checkbox.
 */
export const DEMOTION_OVERRIDABLE_BLOCKERS: ReadonlySet<DemotionBlockerCode> = new Set([
  'peers-connected',
  'quiesce-unproven',
])

/**
 * `diagram-tombstones-outstanding` is overridable, but NOT by
 * `allowConnectedPeers`. It has its own operator flag
 * (`allowDiagramResurrection`) because it is a different promise: the two
 * quiesce blockers cost a live session's in-flight writes, a bounded and named
 * loss, while this one RESURRECTS every diagram deleted since the promotion.
 * Folding it into the set above would make mass resurrection a side effect of
 * the checkbox for "there is a tab open".
 */
export const DEMOTION_RESURRECTION_BLOCKER: DemotionBlockerCode = 'diagram-tombstones-outstanding'

/** overridable by its own flag
 * (`allowUnfoldedRegistryInboxes`) and nothing else — not the quiesce
 * checkbox, not the resurrection one: it is a third promise (unfolded
 * creations stay behind). */
export const DEMOTION_UNFOLDED_INBOX_BLOCKER: DemotionBlockerCode = 'registry-inbox-unfolded'

/**
 * what the registry fold still owes a workspace — client inboxes
 * with an unacknowledged revision WHOSE DOCUMENT IS STORED here, plus head
 * rotations admitted and not published.
 *
 * Milestone C (I4): an inbox enrolled from its pointer whose document never
 * reached this server is NOT counted. "Reached" is a CONTENT chunk (snapshot
 * or incremental): a lone sync-state row (a peer that only announced it)
 * holds nothing. Nothing of it is here to lose (its
 * content lives in the browser that holds it), and counting it made one
 * synced pointer without its document block every demotion for ever.
 */
async function readUnfoldedRegistryWork(db: Queryable, workspace: WorkspaceKey): Promise<number> {
  const { rows } = await db.query<{ inboxes: string; rotations: string }>(
    `SELECT
       (SELECT count(*) FROM read_model_static_documents document
          JOIN read_model_static_document_queue queue
            ON queue.landscape_id = document.landscape_id AND queue.version_id = document.version_id
           AND queue.document_id = document.document_id
         WHERE document.landscape_id = $1 AND document.version_id = $2
           AND document.kind = 'registry-inbox' AND queue.revision > queue.projected_revision
           AND EXISTS (SELECT 1 FROM automerge_storage storage
                        WHERE split_part(storage.key, '/', 1) = document.document_id
                          AND ${documentContentChunkFilter('storage.key')}))::text AS inboxes,
       (SELECT count(*) FROM read_model_registry_head_rotations rotation
         WHERE rotation.landscape_id = $1 AND rotation.version_id = $2
           AND rotation.status = 'admitted')::text AS rotations`,
    [workspace.landscapeId, workspace.versionId],
  )
  return Number(rows[0]?.inboxes ?? 0) + Number(rows[0]?.rotations ?? 0)
}

export interface SummaryDemotionReport {
  workspace: WorkspaceKey
  rootUrl: string | null
  mode: 'report' | 'apply'
  /**
   * FALSE when this door could not prove, at release time, that its session
   * still held the workspace's apply lock.
   *
   * Absent on a run that never took the lock (a report, or a refusal before
   * the door) — so absence means "no critical section", never "it was fine".
   *
   * It is NOT a retry hint. It says some part of this run's writes happened
   * with nothing excluding the other three doors, because Postgres drops a
   * dead backend's advisory locks instantly and silently. The answer is fsck,
   * not another attempt.
   */
  exclusionProven?: boolean
  blockers: DemotionBlocker[]
  /** Same contract as the promotion's: quiesce blockers the operator overrode,
   * reported rather than dropped. */
  overridden: DemotionBlocker[]
  witnesses: {
    staticSource: string | null
    allowListSize: number
    activeSparseChildren: string[]
    connectedPeers: number | null
    quiesce: 'measured' | 'operator-asserted' | 'unknown'
    /** Outstanding `ModelMeta.deletedDiagramIds` entries; null when the
     * check does not apply or the ModelMeta did not resolve. */
    diagramTombstones: number | null
  }
  applied: { staticRowsDeleted: number; writeHeadKeptInShardUrls: boolean } | null
}

export interface DemotionFacts {
  rootUrl: string | null
  root: Record<string, unknown> | undefined
  staticSource: string | null
  activeSparseChildren: readonly string[]
  /** `null` = unmeasurable from this process. Never treated as zero. */
  connectedPeers: number | null
  quiesceAssertedByOperator: boolean
  /**
   * How many ids `ModelMeta.deletedDiagramIds` carries.
   *
   * `undefined` means the check does not APPLY (a monolith root names no
   * ModelMeta). `null` means it applies but could not be READ, which is a
   * blocker in its own right: same rule as `connectedPeers`, unmeasurable is
   * never zero.
   */
  diagramTombstones?: number | null
  /** registry inboxes with a revision the fold has not acknowledged. */
  unfoldedRegistryInboxes?: number
}

/**
 * De-promotion preconditions, pure.
 *
 * The sparse-child rule is the one that costs data if it is missed: a sparse
 * draft serves its BASELINE from the parent's read model through
 * `read_model_static_workspaces.base_version_id`. Delete the parent's rows
 * underneath it and every untouched entity in that draft resolves to nothing —
 * the draft renders empty and its merge would compute a diff against a void.
 */
export function evaluateDemotionPreconditions(facts: DemotionFacts): DemotionBlocker[] {
  const blockers: DemotionBlocker[] = []
  const block = (code: DemotionBlockerCode, detail: string) => blockers.push({ code, detail })

  if (!facts.rootUrl) {
    block('no-such-workspace', 'no versions row / root_url for this workspace')
    return blockers
  }
  if (!facts.root) {
    block('root-unresolved', `the root document ${facts.rootUrl} did not resolve`)
    return blockers
  }
  if (facts.root.registrySummaryOnly !== true && facts.staticSource === null) {
    block('not-summary', 'this workspace is not in the summary world; there is nothing to demote')
  }
  if (facts.staticSource !== null && facts.staticSource !== PROMOTED_STATIC_SOURCE) {
    block(
      'not-promoted',
      `read_model_static_workspaces.source is '${facts.staticSource}', not '${PROMOTED_STATIC_SOURCE}'. `
      + 'A performance fixture and a sparse draft were BORN summary — their baseline exists nowhere else, '
      + 'so demoting them does not restore an ordinary workspace, it destroys the only one they have.',
    )
  }
  if (facts.activeSparseChildren.length > 0) {
    block(
      'sparse-child-active',
      `${facts.activeSparseChildren.length} active sparse draft(s) read this workspace's read model as their `
      + `baseline (${sample([...facts.activeSparseChildren])}). Deleting the static rows underneath them leaves `
      + 'every untouched entity resolving to nothing. Merge or discard them first.',
    )
  }
  // The demotion strips `registrySummaryOnly` from the root and deletes the
  // static rows, so the client rebuilds a CLASSIC registry from the frozen
  // baseline shards — which still carry an entry for every tombstoned diagram,
  // because nothing ever rewrites a sealed shard. Every diagram deleted since
  // the promotion would come back, and the ordinary projector's `syncDiagrams`
  // would recreate their `ro_diagrams` rows.
  //
  // Refusing is the right answer: the demotion is a rare operator door, and
  // failing it loudly beats deleted diagrams silently reappearing. It clears
  // by itself once the tombstone folder has emptied the list.
  if (facts.diagramTombstones === null) {
    block(
      'diagram-tombstones-outstanding',
      'the ModelMeta could not be read, so the number of outstanding diagram tombstones is unknown. '
      + 'Unmeasurable is not zero: demoting blind would silently resurrect every diagram deleted since '
      + 'the promotion, since the frozen baseline registry shards still carry their entries.',
    )
  } else if (facts.diagramTombstones !== undefined && facts.diagramTombstones > 0) {
    block(
      'diagram-tombstones-outstanding',
      `ModelMeta.deletedDiagramIds holds ${facts.diagramTombstones} outstanding diagram tombstone(s). `
      + 'The demotion rebuilds the registry from the FROZEN baseline shards, which still carry an entry for '
      + 'each of them, so every one of those diagrams would come back — and the ordinary projector would '
      + 'recreate its ro_diagrams row. Fold the tombstones first, or re-run with --allow-diagram-resurrection '
      + 'to accept it explicitly.',
    )
  }
  if ((facts.unfoldedRegistryInboxes ?? 0) > 0) {
    block(
      'registry-inbox-unfolded',
      `${facts.unfoldedRegistryInboxes} stored client registry inbox(es) carry a revision the server has not `
      + 'folded into the registry head yet, or registry head rotation(s) are admitted and not published. '
      + 'After the demotion no ordinary reader looks at an inbox, nor at a head the root does not list, so '
      + 'those diagram creations would be lost. Wait for the fold (the projection queue drains it) and '
      + 're-run; for a fold that can never finish, allowUnfoldedRegistryInboxes accepts the loss.',
    )
  }
  if (facts.connectedPeers !== null && facts.connectedPeers > 0) {
    block(
      'peers-connected',
      `${facts.connectedPeers} peer(s) are connected. A live summary session would keep writing to the write `
      + 'head while the contract changes underneath it; the boot contract is only re-read at reload.',
    )
  } else if (facts.connectedPeers === null && !facts.quiesceAssertedByOperator) {
    block(
      'quiesce-unproven',
      'this process cannot see the workspace\'s live sockets, so the quiesce is unproven. Demote through the '
      + 'server route (which measures the census), or confirm no session is open and re-run with '
      + '--assume-quiesced.',
    )
  }
  return blockers
}

export interface DemoteSummaryOptions {
  db: Pool
  /**
   * The pool the lifecycle apply LOCK TOKEN is taken from. Defaults to `db`,
   * which is what tests want (an injected pool is usually an isolated schema).
   * Production passes `lifecycleApplyPool` so a long-held lock (tens of
   * seconds) does not pin a general-purpose connection; under concurrent
   * promotions that starved the primary pool.
   */
  lockDb?: Pool
  repo: Repo
  workspace: WorkspaceKey
  apply?: boolean
  connectedPeers?: () => number | null | Promise<number | null>
  assumeQuiesced?: boolean
  allowConnectedPeers?: boolean
  /** Accept that every tombstoned diagram comes back. Deliberately its own
   * flag: this is not the same promise as overriding a quiesce. */
  allowDiagramResurrection?: boolean
  /** the operator's escape from
   * `registry-inbox-unfolded` — a fold that can never finish (a head the
   * ledger names lost for good) would otherwise block the demotion for ever.
   * Its own flag: it accepts that the diagram creations still unfolded in
   * those inboxes are not carried into the ordinary registry. */
  allowUnfoldedRegistryInboxes?: boolean
  hooks?: {
    /** Re-attach the ordinary projector (`cold_build`, idempotent). */
    ensureOrdinaryProjector?: (key: WorkspaceKey) => Promise<unknown> | unknown
    drainPeers?: (key: WorkspaceKey, reason: string) => void
    onStep?: (step: 'root-reverted' | 'static-deleted' | 'meta-reverted') => Promise<void> | void
  }
  resolveTimeoutMs?: number
  onProgress?: (message: string) => void
}

async function readActiveSparseChildren(db: Queryable, key: WorkspaceKey): Promise<string[]> {
  // Two independent readings of "a child leans on this baseline", OR-ed: the
  // draft's own manifest, and the static row's `base_version_id`. Either alone
  // can be wrong — a draft whose manifest was rewritten, a static row posed by
  // a repair — and the union is the conservative side.
  const { rows } = await db.query<{ id: string }>(
    `SELECT v.id FROM versions v
      WHERE v.landscape_id = $1
        AND v.parent_version_id = $2
        AND v.kind = 'draft'
        AND v.status = 'active'
        AND (
          v.base_manifest->>'mode' = 'sparse-static'
          OR EXISTS (
            SELECT 1 FROM read_model_static_workspaces s
             WHERE s.landscape_id = $1 AND s.version_id = v.id AND s.base_version_id = $2
          )
        )
      ORDER BY v.id`,
    [key.landscapeId, key.versionId],
  )
  return rows.map((row) => row.id)
}

/**
 * Take a promoted workspace back out of the summary world.
 *
 * THE ORDER IS THE EXACT INVERSE of the promotion, for the same asymmetry: the
 * intermediate state must be the `degraded` one (static rows still present
 * under an ordinary root), never the `data-loss` one (a summary root with no
 * static row). So the root reverts FIRST.
 *
 * The write head STAYS in `root.shardUrls`. A classic client merges every shard
 * (`mergeShards`), so every diagram created since the promotion remains visible
 * — removing it would silently delete them from the registry.
 *
 * On a very large workspace this re-exposes the client-side registry costs the
 * promotion removed. It is the correction hatch, not a mode of operation.
 */
export async function demoteSummaryWorkspace(options: DemoteSummaryOptions): Promise<SummaryDemotionReport> {
  const {
    db, lockDb, repo, workspace, apply = false, assumeQuiesced = false,
    allowConnectedPeers = false, allowDiagramResurrection = false, allowUnfoldedRegistryInboxes = false, hooks = {},
    resolveTimeoutMs = 15_000, onProgress,
  } = options
  const overridable = DEMOTION_OVERRIDABLE_BLOCKERS
  const say = (message: string) => onProgress?.(message)

  const rootUrl = await readRootUrl(db, workspace)
  const rootHandle = rootUrl
    ? await findReadyDocument<Record<string, unknown>>(repo, rootUrl, resolveTimeoutMs).catch(() => null)
    : null
  const root = rootHandle?.doc()
  const staticSource = await readStaticSource(db, workspace)
  const activeSparseChildren = await readActiveSparseChildren(db, workspace)
  const connectedPeers = options.connectedPeers ? await options.connectedPeers() : null
  const { rows: allowRows } = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2`,
    [workspace.landscapeId, workspace.versionId],
  )

  // Read the tombstone list from the ModelMeta the root names. `undefined`
  // when the root names none (does not apply); `null` when it names one that
  // will not resolve (applies, unknown, and therefore a blocker).
  const tombstoneMetaUrl = typeof root?.modelMetaUrl === 'string' && root.modelMetaUrl ? root.modelMetaUrl : null
  let diagramTombstones: number | null | undefined
  if (tombstoneMetaUrl) {
    const metaHandle = await findReadyDocument<{ deletedDiagramIds?: string[] }>(
      repo, tombstoneMetaUrl, resolveTimeoutMs,
    ).catch(() => null)
    const deleted = metaHandle?.doc()?.deletedDiagramIds
    diagramTombstones = metaHandle ? new Set(deleted ?? []).size : null
  }

  // client inboxes whose last revision the fold has not acknowledged,
  // and registry head rotations not published yet. After the demotion no
  // ordinary reader looks at an inbox, nor at a head the root does not list.
  const unfoldedRegistryWork = await readUnfoldedRegistryWork(db, workspace)

  const verdict = evaluateDemotionPreconditions({
    rootUrl, root, staticSource, activeSparseChildren, connectedPeers,
    quiesceAssertedByOperator: assumeQuiesced,
    diagramTombstones,
    unfoldedRegistryInboxes: unfoldedRegistryWork,
  })
  const overridden = (blocker: DemotionBlocker) => (
    (allowConnectedPeers && overridable.has(blocker.code))
    || (allowDiagramResurrection && blocker.code === DEMOTION_RESURRECTION_BLOCKER)
    || (allowUnfoldedRegistryInboxes && blocker.code === DEMOTION_UNFOLDED_INBOX_BLOCKER)
  )
  const report: SummaryDemotionReport = {
    workspace,
    rootUrl,
    mode: apply ? 'apply' : 'report',
    blockers: verdict.filter((blocker) => !overridden(blocker)),
    overridden: verdict.filter(overridden),
    witnesses: {
      staticSource,
      allowListSize: Number(allowRows[0]?.n ?? '0'),
      activeSparseChildren,
      connectedPeers,
      quiesce: connectedPeers !== null ? 'measured' : assumeQuiesced ? 'operator-asserted' : 'unknown',
      diagramTombstones: diagramTombstones ?? null,
    },
    applied: null,
  }
  if (!apply || report.blockers.length > 0 || !rootHandle || !root) return report

  // 0 — THE LIFECYCLE APPLY LOCK, and it belongs HERE: before the root revert,
  //     which is the first irreversible act on this path. Without it a
  //     workspace could be promoted and demoted at once — see
  //     `lifecycleApplyLock.ts` for the window in which
  //     `evaluateDemotionPreconditions` admits a demotion of a half-promoted
  //     workspace, and why the outcome would be the `data-loss` side of
  //     `summary-static-coherence`.
  const lockHolder = await acquireLifecycleApplyLock(lockDb ?? db, workspace)
  if (!lockHolder) {
    report.blockers.push({
      code: 'lifecycle-in-flight',
      detail: 'another lifecycle operation on this workspace (a promotion, a demotion or a flag repair) '
        + 'holds the apply lock. Nothing was written. Re-run once it finishes — if it was a promotion, '
        + 'this demotion would have been reading a half-promoted workspace.',
    })
    say('REFUSED: another lifecycle operation holds the apply lock')
    return report
  }
  try {
    // 0b — RE-READ the witnesses that can MOVE, now that the lock makes the
    //      answer stable. The verdict above may be up to two document resolves
    //      (`resolveTimeoutMs` each) old, and the lock does not reach backwards:
    //      a promotion that COMMITTED and released before this demotion asked
    //      for the door leaves exactly the state the verdict was allowed to
    //      admit.
    const currentRoot = rootHandle.doc()
    const currentStaticSource = await readStaticSource(db, workspace)
    const currentSummaryOnly = currentRoot?.registrySummaryOnly === true
    // The sparse children are re-read too: deleting the parent's rows under a
    // sparse draft leaves every untouched entity in that draft resolving to
    // nothing. The apply lock CANNOT cover it: `createDraft` (`landscapes.ts`)
    // publishes a sparse child taking no lifecycle lock, and even if it did,
    // `lifecycleLockKey` is keyed on the CHILD's (landscapeId, versionId), so
    // it could never exclude a door on the parent. Re-reading is the only
    // defence.
    const currentSparseChildren = await readActiveSparseChildren(db, workspace)
    const sparseChildrenMoved = currentSparseChildren.length !== activeSparseChildren.length
      || currentSparseChildren.some((child, index) => child !== activeSparseChildren[index])
    // the unfolded-registry witness too. A client
    // inbox revision saved between the verdict and the lock (an offline
    // session reconnecting) would otherwise be demoted away unfolded.
    const currentUnfoldedRegistryWork = await readUnfoldedRegistryWork(db, workspace)
    const unfoldedRegistryMoved = currentUnfoldedRegistryWork > 0
      && currentUnfoldedRegistryWork !== unfoldedRegistryWork
      && !allowUnfoldedRegistryInboxes
    const movedWitness = unfoldedRegistryMoved
      ? `${currentUnfoldedRegistryWork} unfolded registry inbox revision(s) or unpublished head rotation(s) `
        + `appeared between the verdict (${unfoldedRegistryWork}) and the apply lock: their diagram creations `
        + 'would be lost. Wait for the fold and re-run.'
      : currentStaticSource !== staticSource
      ? `read_model_static_workspaces.source changed from ${staticSource ?? 'none'} to `
        + `${currentStaticSource ?? 'none'} between the verdict and the apply lock`
      : currentSummaryOnly !== (root.registrySummaryOnly === true)
        ? `the root's registrySummaryOnly changed from ${root.registrySummaryOnly === true} to `
          + `${currentSummaryOnly} between the verdict and the apply lock`
        : sparseChildrenMoved
          ? `the active sparse children changed from [${activeSparseChildren.join(', ')}] to `
            + `[${currentSparseChildren.join(', ')}] between the verdict and the apply lock. `
            + 'Deleting this workspace\'s static rows underneath a sparse draft leaves every untouched '
            + 'entity in it resolving to nothing.'
          : null
    if (movedWitness || !currentRoot) {
      report.blockers.push({
        code: 'witness-moved',
        detail: movedWitness ?? 'the root document stopped resolving between the verdict and the apply lock',
      })
      say(`REFUSED: ${movedWitness ?? 'the root stopped resolving'}`)
      return report
    }

    // 0c — UNDER AN OVERRIDE, DRAIN FIRST — the mirror of the promotion's step 0c.
    //      A live SUMMARY session is writing into the registry write head and
    //      reading its baseline from `ro_*`; the demotion is about to delete those
    //      rows. Asking it to reconnect BEFORE the rows go is the difference
    //      between one reload and a session serving a baseline that no longer
    //      exists. The belt at the bottom fires after the deletion and is kept for
    //      anything that reconnected in between.
    if (report.overridden.length > 0) {
      say(`draining ${report.witnesses.connectedPeers ?? '?'} overridden peer(s) BEFORE the static rows go`)
      hooks.drainPeers?.(workspace, 'workspace demotion in progress (quiesce overridden)')
    }

    // 1 — the ROOT first (the inverse order). The write head keeps its place in
    //     `shardUrls`; only the summary contract fields go.
    say('1/3 reverting the root to the ordinary contract')
    const nextRoot = copyRootShape(currentRoot as Partial<WorkspaceRootShape>, {
      registrySummaryOnly: undefined,
      diagramCount: undefined,
    })
    applyRootShape(rootHandle, nextRoot)
    await repo.flush([rootHandle.documentId as DocumentId])
    await hooks.onStep?.('root-reverted')

    // 2 — the static rows, in one transaction. The fence disarms within one TTL
    //     of this commit (its per-document lookup JOINs the workspace row, so a
    //     mid-delete state already reads as unfenced) — no wait is owed here:
    //     disarming LATE only refuses baseline writes for a few seconds longer,
    //     which is the safe direction.
    say('2/3 deleting the static workspace rows')
    const client: PoolClient = await db.connect()
    let deleted: number
    // A ROLLBACK that itself fails leaves this client inside its transaction,
    // holding every row lock it took; returning it to the pool hands the next
    // borrower a connection that can never commit. Release it WITH the failure
    // so the pool destroys it instead. Same remedy as
    // `withReadModelProjectionTransaction`, same reason.
    let rollbackFailure: Error | true | undefined
    try {
      await client.query('BEGIN')
      // A CEILING, because this transaction can now WAIT. A static publish
      // holds `read_model_static_workspaces` in key share for its whole
      // duration (`assertReadModelPlane`), and that duration includes an
      // `overlay-rotation:` acquisition whose own ceiling is deliberately
      // disarmed (a publish can wait 20 s or more behind a holder).
      // Parking here would park the LIFECYCLE APPLY LOCK with it, shutting all
      // three doors for the workspace behind a wait nobody can see. Failing
      // says so instead, and the operator re-runs.
      await client.query(`SET LOCAL lock_timeout = '${PROJECTION_MUTEX_WAIT_MS}ms'`)
      // THE WORKSPACE ROW FIRST — a lock order, not a preference.
      //
      // `assertReadModelPlane` takes `FOR KEY SHARE` on this row at the START
      // of every static publish, so the publish's start-of-transaction verdict
      // holds to its commit. That share lock is also what this DELETE must
      // wait for. Taking the documents first would make the demotion hold
      // `read_model_static_documents` and want the workspace row, while a
      // publish holds the workspace row and wants the documents: ABBA, on one
      // workspace.
      //
      // The global order is `read_model_static_workspaces` →
      // `automerge_document_workspace` → `read_model_static_documents` →
      // `read_model_projection_state`.
      //
      // `read_model_static_documents_workspace_fk` makes an allow-list write
      // take key share on the workspace row through an AFTER-ROW RI trigger —
      // at END of statement, after the allow-list rows are locked — so a writer
      // that does not take that row up front goes D → S, against this
      // transaction's S → D, and this transaction would be the deadlock victim
      // AFTER step 1 has reverted and flushed the root.
      // `registerStaticReadModelDocumentsInTransaction` therefore takes the
      // workspace row first; `isDeadlockVictim` below is the backstop.
      //
      // ONE STATEMENT, via a CTE: the foreign key cascades, so a separate
      // DELETE of the documents after the workspace row would always report 0
      // rows — and that count is the only number the demotion reports about
      // the allow-list. Both CTE arms read ONE snapshot, so the count is taken
      // from before the cascade, and the workspace row lock is taken first,
      // with the cascade reaching the documents from it.
      // A plain read, so it takes no lock and leaves the order below intact.
      const staticKinds = await client.query<{ document_id: string; kind: string }>(
        'SELECT document_id, kind FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2',
        [workspace.landscapeId, workspace.versionId],
      )
      const removal = await client.query<{ document_rows: number; workspace_rows: number }>(
        `WITH counted AS (
           SELECT count(*)::int AS rows
           FROM read_model_static_documents
           WHERE landscape_id = $1 AND version_id = $2
         ), removed AS (
           DELETE FROM read_model_static_workspaces
           WHERE landscape_id = $1 AND version_id = $2
           RETURNING 1
         )
         SELECT (SELECT rows FROM counted) AS document_rows,
                (SELECT count(*)::int FROM removed) AS workspace_rows`,
        [workspace.landscapeId, workspace.versionId],
      )
      // THE SWEEP IS NOT DEAD CODE under the cascade. `not-summary` (in
      // `evaluateDemotionPreconditions`) admits a demotion when the root is
      // `registrySummaryOnly` and the source is ALREADY null — the hybrid
      // half-state `summary-static-coherence` reports as `data-loss`. There is
      // no workspace row there, so the CTE deletes nothing and NOTHING
      // CASCADES; this statement is the only automatic reaper of such an
      // orphaned allow-list.
      //
      // AFTER the workspace delete, per the global lock order above. Nothing
      // observes the intermediate — both statements are in this transaction.
      const swept = await client.query(
        'DELETE FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2',
        [workspace.landscapeId, workspace.versionId],
      )
      // the certificates the STATIC plane wrote for documents the
      // ORDINARY plane never stamps (root, ModelMeta, registry, DiagramDocs,
      // the frozen non-shard baseline). Left behind, the first write to any
      // of them after the demotion would be an exact refusal no ordinary
      // handler ever lifts (`absenceProvable`'s doc comment) — a workspace
      // that could never prove absence again. Object and connection shard
      // documents keep theirs: the ordinary cold build and every shard delta
      // re-stamp them under the same protocol. The kinds come from the
      // allow-list as it stood before the cascade (`staticKinds`, read before
      // the workspace delete), and the statement runs after it, in the global
      // order (static row first).
      await client.query(
        `DELETE FROM read_model_document_watermarks
          WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
        [workspace.landscapeId, workspace.versionId, staticKinds.rows
          .filter((row) => !row.kind.startsWith('object-') && !row.kind.startsWith('connection-'))
          .map((row) => row.document_id)],
      )
      await client.query('COMMIT')
      // Two disjoint populations, both counted. `document_rows` counts what the
      // CASCADE removed — only when there WAS a workspace row to cascade from.
      // `swept.rowCount` counts what the cascade could not reach. On a healthy
      // demotion the second is 0; on the hybrid half-state the first is.
      const cascaded = removal.rows[0]?.workspace_rows ? removal.rows[0].document_rows : 0
      deleted = cascaded + (swept.rowCount ?? 0)
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        rollbackFailure = rollbackError instanceof Error ? rollbackError : true
      })
      // A BUSY MUTEX IS A VERDICT, NOT A CRASH — and this is the one path in
      // this function where something durable has ALREADY happened: the root
      // has been reverted AND flushed.
      //
      // Left as a throw, `55P03` (lock timeout) or `40P01` (deadlock victim)
      // would escape to the route's generic handler as a bare 500 with no
      // `SummaryDemotionReport` and no audit row (`appendAudit` is gated on
      // `report.applied`), hiding exactly what the operator needs to know.
      // Both mean "another static-plane writer won and nothing of ours was
      // written".
      //
      // Reported as a blocker instead, and the detail SAYS the root moved.
      // `applied` stays null because the demotion did not complete — a re-run
      // finishes it, and is admitted, because `not-summary` needs BOTH an
      // ordinary root and a null source and only the first is now true.
      //
      // The deadlock ordering is fixed at the writer
      // (`registerStaticReadModelDocumentsInTransaction` takes the workspace
      // row first), so this branch is a backstop. It is kept because the cost
      // of being wrong is a half-applied demotion nobody can see, and because a
      // deadlock fires FIRST when both are possible: `deadlock_timeout` is
      // 1 000 ms against this transaction's 5 000 ms ceiling.
      const mutexTimeout = isProjectionMutexTimeout(error)
      if (mutexTimeout || isDeadlockVictim(error)) {
        report.blockers.push({
          code: 'publish-in-flight',
          detail: (mutexTimeout
            ? 'a static read-model publish holds this workspace and did not release within '
              + `${PROJECTION_MUTEX_WAIT_MS} ms, so the static rows were NOT deleted.`
            : 'a concurrent static read-model write and this demotion deadlocked, and Postgres chose '
              + 'this transaction as the victim, so the static rows were NOT deleted.')
            + ' The root HAS already '
            + 'been reverted to the ordinary contract and flushed, so the workspace is now the hybrid '
            + 'state `summary-static-coherence` reports as `degraded`: documents outside the allow-list '
            + 'stop resolving durably after a restart. Re-run the demotion once the publish finishes — '
            + 'it will be admitted and will finish the job.',
        })
        say(mutexTimeout
          ? 'REFUSED mid-way: a static publish holds the workspace; the root is already reverted'
          : 'REFUSED mid-way: deadlocked against a static publish; the root is already reverted')
        return report
      }
      throw error
    } finally {
      client.release(rollbackFailure)
    }
    await hooks.onStep?.('static-deleted')

    // 3 — ModelMeta, then the ordinary projector comes back.
    say('3/3 clearing staticBaseline and re-attaching the ordinary projector')
    const metaUrl = oneUrl(currentRoot.modelMetaUrl)
    if (metaUrl) {
      const metaHandle = await findReadyDocument<Record<string, unknown>>(repo, metaUrl, resolveTimeoutMs).catch(() => null)
      if (metaHandle) {
        metaHandle.change((doc) => { doc.staticBaseline = false })
        await repo.flush([metaHandle.documentId as DocumentId])
      }
    }
    await hooks.onStep?.('meta-reverted')
    await hooks.ensureOrdinaryProjector?.(workspace)
    hooks.drainPeers?.(workspace, 'workspace demoted from the summary contract')

    report.applied = {
      staticRowsDeleted: deleted,
      writeHeadKeptInShardUrls: urlList(currentRoot.shardUrls).includes(String(currentRoot.registryWriteUrl ?? '')),
    }
    return report
  } finally {
    // Mutating the returned object from `finally` is intentional: `return
    // report` evaluates the REFERENCE before this block runs, so a field
    // written here reaches the caller from every return path.
    report.exclusionProven = await releaseLifecycleApplyLock(lockHolder, workspace)
  }
}

// ============================================================================
// The THIRD door — regularise a HYBRID workspace (the ROOT half)
// ============================================================================

export type SummaryFlagRepairBlockerCode =
  | 'no-such-workspace'
  | 'root-unresolved'
  | 'meta-unresolved'
  | 'monolith-workspace'
  /** Another lifecycle door holds the workspace's apply lock. This door's whole
   * precondition — a static row with an un-flipped root — is ALSO the state a
   * promotion is in during the fence wait between its step 3 and its step 6, so without
   * the lock it is not repairing a crash, it is racing a healthy promotion. */
  | 'lifecycle-in-flight'
  /** A witness this door's plan rests on moved between the plan and the lock. */
  | 'witness-moved'
  /** No static row, or the root is already summary-only: there is no half-open
   * state to close. */
  | 'not-hybrid'
  /** Neither the root nor the committed allow-list names a registry write head,
   * so there is nothing to point the summary contract at. */
  | 'write-head-missing'
  /** what the frozen registries gained or lost during the crashed
   * promotion's wait could not be settled; the root is left as it was. */
  | 'diagrams-unsettled'
  /** More than one candidate write head in the allow-list. Picking one would be
   * a guess, and the wrong guess strands every diagram created into the other. */
  | 'write-head-ambiguous'
  /** The write head's allow-list entry does not carry kind `registry-shard`.
   * Flipping the root over it would freeze the one document a summary client
   * must keep writing. */
  | 'write-head-not-writable'
  /** The committed allow-list and `automerge_document_workspace` disagree. */
  | 'allow-list-incomplete'

export interface SummaryFlagRepairReport {
  workspace: WorkspaceKey
  rootUrl: string | null
  mode: 'report' | 'apply'
  /**
   * FALSE when this door could not prove, at release time, that its session
   * still held the workspace's apply lock.
   *
   * Absent on a run that never took the lock (a report, or a refusal before
   * the door) — so absence means "no critical section", never "it was fine".
   *
   * It is NOT a retry hint. It says some part of this run's writes happened
   * with nothing excluding the other three doors, because Postgres drops a
   * dead backend's advisory locks instantly and silently. The answer is fsck,
   * not another attempt.
   */
  exclusionProven?: boolean
  blockers: { code: SummaryFlagRepairBlockerCode; detail: string }[]
  witnesses: {
    staticSource: string | null
    registrySummaryOnly: boolean
    /** The write head the ROOT names, when it names one. */
    rootWriteHeadUrl: string | null
    /** The allow-list kind of the ROOT's head; `registry` with a writable head
     * elsewhere in the list is a head a demotion left behind. */
    rootWriteHeadKind: string | null
    allowListSize: number
    admittedDocuments: number
    /** The allow-list kind of the write head this repair would use. */
    writeHeadKind: string | null
    diagramCount: number
  }
  plan: { writeHeadUrl: string; adoptedFromAllowList: boolean; diagramCount: number } | null
  applied: { writeHeadUrl: string; adoptedFromAllowList: boolean; diagramCount: number } | null
  /** the step the crashed promotion had not reached, or not finished
   * ({@link settleFrozenDocuments}); absent for a source it did not write. */
  settled?: Awaited<ReturnType<typeof settleFrozenDocuments>>
}

export interface RepairSummaryFlagOptions {
  /** Durable storage; the adapter of `db` by default. */
  storage?: StorageAdapterInterface
  /** Injectable for tests: the fence's arming bound. */
  sleep?: (ms: number) => Promise<void>
  db: Pool
  /**
   * The pool the lifecycle apply LOCK TOKEN is taken from. Defaults to `db`,
   * which is what tests want (an injected pool is usually an isolated schema).
   * Production passes `lifecycleApplyPool` so a long-held lock (tens of
   * seconds) does not pin a general-purpose connection; under concurrent
   * promotions that starved the primary pool.
   */
  lockDb?: Pool
  repo: Repo
  workspace: WorkspaceKey
  /** DEFAULT FALSE — report only, like the other two doors. */
  apply?: boolean
  hooks?: {
    drainPeers?: (key: WorkspaceKey, reason: string) => void
    onStep?: (step: 'root-flipped' | 'meta-flagged') => Promise<void> | void
  }
  resolveTimeoutMs?: number
  onProgress?: (message: string) => void
}

/**
 * The repair's four SQL facts, read in ONE statement so they share one
 * snapshot. They used to be four `pool.query` calls under `Promise.all`, i.e.
 * four snapshots on four clients in no fixed order: a demotion committing
 * between them (its DELETE of the static row CASCADEs to the allow-list) left a
 * plan with the static row present and the allow-list empty. That plan refused
 * as `write-head-not-writable` + `allow-list-incomplete` (or `write-head-missing`
 * when the root names no head) — blaming a defect the workspace never had, and
 * never reaching the under-lock re-read that names what actually happened
 * (`witness-moved`). Measured 2026-10-22: the integration test "a flag repair
 * whose static row vanishes…" went red that way once in a loaded `ci-local
 * --static` run, and 0 times in 58 local runs of the old shape (30 idle, 28
 * under 14 CPU hogs); with the test's proxy holding the other reads until the
 * row has moved, the old shape was red 5/5 and this one green 25/25 under load.
 * Still a refusal either way: a torn plan could not pass where a whole one
 * would block, because each mover commits the static row and the allow-list
 * together.
 */
async function readRepairFacts(db: Queryable, key: WorkspaceKey): Promise<{
  staticSource: string | null
  allowList: { documentId: string; kind: string }[]
  admitted: Set<string>
  admittedSinceMark: Set<string>
  diagramCount: number
}> {
  const { rows } = await db.query<{
    static_source: string | null
    allow_list: { documentId: string; kind: string }[]
    admitted: string[]
    since_mark: string[]
    diagram_count: string
  }>(
    `SELECT
       (SELECT source FROM read_model_static_workspaces
         WHERE landscape_id = $1 AND version_id = $2) AS static_source,
       (SELECT coalesce(json_agg(json_build_object('documentId', document_id, 'kind', kind)), '[]'::json)
          FROM read_model_static_documents
         WHERE landscape_id = $1 AND version_id = $2) AS allow_list,
       (SELECT coalesce(json_agg(document_id), '[]'::json)
          FROM automerge_document_workspace
         WHERE landscape_id = $1 AND version_id = $2) AS admitted,
       (SELECT coalesce(json_agg(claim.document_id), '[]'::json)
          FROM automerge_document_workspace claim
          JOIN read_model_static_workspaces mark USING (landscape_id, version_id)
         WHERE claim.landscape_id = $1 AND claim.version_id = $2 AND claim.registered_at >= mark.created_at) AS since_mark,
       (SELECT count(*)::text FROM ro_diagrams
         WHERE landscape_id = $1 AND version_id = $2) AS diagram_count`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  return {
    staticSource: row?.static_source ?? null,
    allowList: row?.allow_list ?? [],
    admitted: new Set(row?.admitted ?? []),
    admittedSinceMark: new Set(row?.since_mark ?? []),
    diagramCount: Number(row?.diagram_count ?? '0'),
  }
}

/**
 * Finish a HYBRID workspace — static rows committed, ordinary root — by writing
 * the ROOT half, after what an interrupted promotion had left to do.
 *
 * WHY IT HAS TO EXIST. The hybrid state is reachable two ways:
 *
 *  1. a crash (or a kill, or a failover) between the promotion's COMMIT and its
 *     root flip. The promotion is written so this is the survivable direction,
 *     but neither other door recovers it: `promote` answers `already-summary`
 *     because the static row exists, `demote` answers `not-promoted` for any
 *     source it did not write and would in any case throw away a correct,
 *     complete allow-list.
 *  2. a `registrySummaryOnly` flag stripped by hand from a static fixture
 *     (which is how the summary-migration test fixtures are built).
 *
 * Both leave a workspace whose baseline write fence is ARMED (the static row is
 * what arms it) under a root that still tells clients to write into the frozen
 * baseline registry. Every diagram creation and rename from a classic tab is
 * dropped at the wire until one half or the other moves.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *
 *  - it MINTS NOTHING. A second write head is the one irreversible mistake in
 *    this module's whole surface: the root would name A while the admitted,
 *    allow-listed head is B, and every diagram created into A is durable and
 *    unreachable. Where the root already names a head, that head is used; where
 *    it does not, the head the committed allow-list already carries is ADOPTED —
 *    it is durable and claimed, because the promotion's one transaction put it
 *    there.
 *  - on a workspace a promotion marked, it first does what that promotion had
 *    left to do ({@link settleFrozenDocuments}): without it, a classic
 *    write acknowledged before the crash is in a frozen document nobody reads.
 *    A fixture whose flag was stripped by hand has had no such window.
 *  - it waits out the fence's whole arming bound: a promotion that crashed
 *    inside its own wait, repaired at once, would otherwise read frozen
 *    documents a server still accepts writes for. Not the rest of it: the row
 *    of the mark carries the START of its transaction, the fence arms from its
 *    COMMIT.
 *  - it does NOT require a quiesce. A live classic tab on a hybrid workspace is
 *    already having its registry writes dropped; the flag flip is what finally
 *    TELLS it (the client's epoch guard banners and offers the reload). Refusing
 *    to repair while someone is connected would preserve the damage in order to
 *    avoid announcing it.
 */
export async function repairSummaryFlag(options: RepairSummaryFlagOptions): Promise<SummaryFlagRepairReport> {
  const { db, lockDb, repo, workspace, apply = false, hooks = {}, resolveTimeoutMs = 15_000, onProgress } = options
  const say = (message: string) => onProgress?.(message)
  const storage = options.storage ?? new PostgresStorageAdapter({ db })
  const blockers: SummaryFlagRepairReport['blockers'] = []
  const block = (code: SummaryFlagRepairBlockerCode, detail: string) => blockers.push({ code, detail })

  const rootUrl = await readRootUrl(db, workspace)
  const report: SummaryFlagRepairReport = {
    workspace,
    rootUrl,
    mode: apply ? 'apply' : 'report',
    blockers,
    witnesses: {
      staticSource: null, registrySummaryOnly: false, rootWriteHeadUrl: null, rootWriteHeadKind: null,
      allowListSize: 0, admittedDocuments: 0, writeHeadKind: null, diagramCount: 0,
    },
    plan: null,
    applied: null,
  }
  if (!rootUrl) {
    block('no-such-workspace', 'no versions row / root_url for this workspace')
    return report
  }

  const rootHandle = await findReadyDocument<Record<string, unknown>>(repo, rootUrl, resolveTimeoutMs)
    .catch(() => null)
  const root = rootHandle?.doc()
  if (!rootHandle || !root) {
    block('root-unresolved', `the root document ${rootUrl} did not resolve within ${resolveTimeoutMs} ms`)
    return report
  }

  const { staticSource, allowList, admitted, admittedSinceMark, diagramCount } = await readRepairFacts(db, workspace)
  const summaryOnly = root.registrySummaryOnly === true
  const rootWriteHeadUrl = oneUrl(root.registryWriteUrl)

  // The write head: the root's, or the unique `registry-shard` entry the
  // committed allow-list already carries. Never a fresh one. The allow-list's
  // head is ADOPTED in two cases:
  //
  //  - the root names none (a first promotion that crashed before its flip);
  //  - the summary-workspace work, that decision: on a PROMOTED workspace (source
  //    `PROMOTED_STATIC_SOURCE` — the supersession is about a re-promotion and no other
  //    static producer), the root names a head that the committed list
  //    carries as the baseline kind `registry`, AND that head is still in
  //    `root.shardUrls`, AND the list carries at least one `registry-shard`.
  //    That is the head an earlier DEMOTION left in the root
  //    (`writeHeadKeptInShardUrls`): the re-promotion listed it baseline because
  //    it sits in `shardUrls`, and minted the head it listed writable. The flip
  //    below keeps the old head in `shardUrls`, so it stays reachable as frozen
  //    baseline — the root a re-promotion that had not crashed would have
  //    written. With NO `registry-shard` the root's head is kept and refused
  //    below (`write-head-not-writable`: nothing durable to adopt); with
  //    several, the adoption is ambiguous and refused too.
  const registryShardEntries = allowList.filter((entry) => entry.kind === 'registry-shard')
  const rootWriteHeadId = rootWriteHeadUrl ? documentIdOf(rootWriteHeadUrl) : null
  const rootWriteHeadKind = rootWriteHeadId
    ? allowList.find((entry) => entry.documentId === rootWriteHeadId)?.kind ?? null
    : null
  const rootWriteHeadSuperseded = rootWriteHeadUrl !== null
    && staticSource === PROMOTED_STATIC_SOURCE
    && rootWriteHeadKind === 'registry'
    && urlList(root.shardUrls).some((url) => documentIdOf(url) === rootWriteHeadId)
    && registryShardEntries.length > 0
  const adoptFromAllowList = rootWriteHeadUrl === null || rootWriteHeadSuperseded
  const writeHeadUrl = !adoptFromAllowList
    ? rootWriteHeadUrl
    : registryShardEntries.length === 1 ? `automerge:${registryShardEntries[0].documentId}` : null
  const writeHeadId = writeHeadUrl ? documentIdOf(writeHeadUrl) : null
  const writeHeadEntry = writeHeadId ? allowList.find((entry) => entry.documentId === writeHeadId) : undefined

  report.witnesses = {
    staticSource,
    registrySummaryOnly: summaryOnly,
    rootWriteHeadUrl,
    rootWriteHeadKind,
    allowListSize: allowList.length,
    admittedDocuments: admitted.size,
    writeHeadKind: writeHeadEntry?.kind ?? null,
    diagramCount,
  }

  if (staticSource === null) {
    block(
      'not-hybrid',
      'this workspace has no read_model_static_workspaces row, so nothing has been committed for a root '
      + 'flip to complete. If you meant to move it into the summary world, that is `promote-summary` — '
      + 'this door only finishes a promotion whose durable half already landed.',
    )
  }
  if (summaryOnly) {
    block(
      'not-hybrid',
      'the root already carries registrySummaryOnly: there is no half-open state to close. '
      + '(To take the workspace back out, use `demote-summary`.)',
    )
  }
  if (!oneUrl(root.modelMetaUrl)) {
    block(
      'monolith-workspace',
      'the root names no ModelMeta. A monolith workspace has no `staticBaseline` to set and cannot be '
      + 'in the summary world at all — a static row on one is a defect this door cannot repair.',
    )
  }

  if (adoptFromAllowList && registryShardEntries.length > 1) {
    block(
      'write-head-ambiguous',
      `the allow-list carries ${registryShardEntries.length} documents of kind 'registry-shard' and the root `
      + (rootWriteHeadSuperseded
        ? `names ${rootWriteHeadUrl}, which the list carries as baseline 'registry'`
        : 'names none')
      + ', so the head to adopt cannot be determined. Picking one would strand every diagram '
      + 'created into the others.',
    )
  } else if (!writeHeadUrl) {
    block(
      'write-head-missing',
      `neither the root (registryWriteUrl) nor the committed allow-list (${registryShardEntries.length} `
      + "entries of kind 'registry-shard') names a registry write head. A summary root without one leaves "
      + 'every client unable to create a diagram, and minting one here would risk a SECOND head next to a '
      + 'first this repair cannot see. Investigate with `npm run fsck` before doing anything else.',
    )
  }
  if (writeHeadId && !writeHeadEntry) {
    block(
      'write-head-not-writable',
      `the write head ${writeHeadId} is absent from the committed allow-list: after the flip, `
      + "`resolveDurable`'s static_allowed filter would stop resolving the one document a summary client "
      + 'must keep writing.',
    )
  } else if (writeHeadEntry && (writeHeadEntry.kind !== 'registry-shard' || isBaselineDocumentKind(writeHeadEntry.kind))) {
    block(
      'write-head-not-writable',
      `the write head ${writeHeadId} is listed as '${writeHeadEntry.kind}': the baseline write fence would drop `
      + 'every diagram creation and rename on this workspace (the performance-fixture defect). '
      + "It is ALWAYS 'registry-shard'.",
    )
  }


  const metaUrl = oneUrl(root.modelMetaUrl)
  const metaHandle = metaUrl
    ? await findReadyDocument<Record<string, unknown>>(repo, metaUrl, resolveTimeoutMs).catch(() => null)
    : null
  if (metaUrl && !metaHandle) {
    block(
      'meta-unresolved',
      `the root names ModelMeta ${metaUrl} and it did not resolve within ${resolveTimeoutMs} ms; `
      + '`staticBaseline` is half of the summary contract and cannot be set without it.',
    )
  }

  // |allow-list| == |automerge_document_workspace|, BOTH directions. The set
  // comparison, not the counts: two disagreements of equal size cancel in a
  // count and leave a document that stops resolving the moment the root flips.
  const listed = new Set(allowList.map((entry) => entry.documentId))
  const unlisted = [...admitted].filter((id) => !listed.has(id))
  // what a classic tab created while the crashed promotion waited is
  // admitted and in no list. The settling below lists the diagrams and the
  // baseline shards; a document admitted since the mark that nothing names (a
  // diagram created then deleted) has no reader to lose it. Its content must be
  // stored: a `sync-state` chunk alone says it may still be on its way.
  const meanwhile = new Set<string>()
  const hasContent = async (id: string): Promise<boolean> => {
    for (const kind of DOCUMENT_CONTENT_CHUNK_TYPES) if ((await storage.loadRange([id, kind])).length > 0) return true
    return false
  }
  if (unlisted.length > 0 && staticSource === PROMOTED_STATIC_SOURCE) {
    const settled = new Set([
      ...[...(await materializeRegistryDiagrams(storage, urlList(root.shardUrls), { resolveTimeoutMs })).diagrams.values()].map(documentIdOf),
      ...(metaHandle && writeHeadUrl ? baselineOpenedMeanwhile(root, metaHandle.doc(), writeHeadUrl, listed) : []).map((entry) => entry.documentId),
    ])
    const named = new Set(collectReferencedUrls(root, metaHandle?.doc(), []).map(documentIdOf))
    for (const id of unlisted) {
      if (settled.has(id) || (admittedSinceMark.has(id) && metaHandle && !named.has(id) && await hasContent(id))) meanwhile.add(id)
    }
  }
  const admittedButUnlisted = unlisted.filter((id) => !meanwhile.has(id))
  const listedButUnadmitted = [...listed].filter((id) => !admitted.has(id))
  if (admittedButUnlisted.length || listedButUnadmitted.length) {
    block(
      'allow-list-incomplete',
      `|allow-list| ≠ |automerge_document_workspace|: ${admittedButUnlisted.length} admitted document(s) are `
      + `not in the allow-list (${sample(admittedButUnlisted)}) and ${listedButUnadmitted.length} listed `
      + `document(s) are not admitted (${sample(listedButUnadmitted)}). Flipping the root over a partial `
      + 'allow-list arms `static_allowed` over documents it does not list — they stop resolving durably and '
      + 'the content is stranded. This repair only completes a promotion whose durable half is COMPLETE.',
    )
  }

  if (writeHeadUrl) {
    report.plan = {
      writeHeadUrl,
      adoptedFromAllowList: adoptFromAllowList,
      diagramCount,
    }
  }
  if (!apply || blockers.length > 0 || !report.plan || !metaHandle) {
    if (apply && blockers.length > 0) say(`REFUSED: ${blockers.length} blocker(s)`)
    return report
  }

  // THE LIFECYCLE APPLY LOCK, before the root flip — the first irreversible act
  // here. This door's precondition (a static row under an un-flipped root) is
  // exactly the state a healthy promotion occupies between its step 3 and its
  // step 6, so unlocked it cannot tell a crashed promotion from a running one.
  const lockHolder = await acquireLifecycleApplyLock(lockDb ?? db, workspace)
  if (!lockHolder) {
    block(
      'lifecycle-in-flight',
      'another lifecycle operation on this workspace (a promotion, a demotion or a flag repair) holds the '
      + 'apply lock. Nothing was written. A promotion in its post-commit window looks EXACTLY like the '
      + 'half-open state this door repairs — so if that is what holds the lock, there was nothing to repair.',
    )
    say('REFUSED: another lifecycle operation holds the apply lock')
    return report
  }
  try {
    // RE-READ the two witnesses that can move, as the other two doors do: the
    // plan above was computed against facts up to one document
    // resolve old, and a promotion that completed in that window leaves a root
    // this door must not flip a second time.
    const currentRoot = rootHandle.doc()
    const currentStaticSource = await readStaticSource(db, workspace)
    const currentRootWriteHeadUrl = oneUrl(currentRoot?.registryWriteUrl)
    const movedWitness = currentStaticSource !== staticSource
      ? `read_model_static_workspaces.source changed from ${staticSource ?? 'none'} to `
        + `${currentStaticSource ?? 'none'} between the plan and the apply lock`
      : currentRoot?.registrySummaryOnly === true
        ? 'the root became summary-only between the plan and the apply lock; the promotion that owned this '
          + 'half-open state finished it, and there is nothing left to repair'
        // the summary-workspace work (review): the plan chose its head FROM the root's head —
        // kept it, or judged it superseded. A root head that moved since then
        // voids that judgement, so the flip must not overwrite it.
        : currentRoot && currentRootWriteHeadUrl !== rootWriteHeadUrl
          ? `root.registryWriteUrl changed from ${rootWriteHeadUrl ?? 'none'} to `
            + `${currentRootWriteHeadUrl ?? 'none'} between the plan and the apply lock`
          : null
    if (movedWitness || !currentRoot) {
      block('witness-moved', movedWitness ?? 'the root document stopped resolving between the plan and the apply lock')
      say(`REFUSED: ${movedWitness ?? 'the root stopped resolving'}`)
      return report
    }

    const head = report.plan.writeHeadUrl
    let settledCount = diagramCount
    if (staticSource === PROMOTED_STATIC_SOURCE) {
      say(`waiting out the baseline write fence arming bound (${BASELINE_FENCE_ARMING_BOUND_MS} ms)`)
      await (options.sleep ?? realSleep)(BASELINE_FENCE_ARMING_BOUND_MS)
      say('settling what the interrupted promotion had left')
      const writeHead = await findReadyDocument<{ diagrams: Record<string, unknown> }>(repo, head, resolveTimeoutMs)
      report.settled = await settleFrozenDocuments({
        db, repo, storage, workspace, rootHandle, metaHandle, writeHead,
        door: 'repair-summary-flag', resolveTimeoutMs, sleep: options.sleep ?? realSleep,
      })
      // Once the root is flipped nothing settles them any more. Refused, the
      // same command does it again; a promotion that crashed is not worse off.
      if (report.settled.baselineDiagrams.outcome !== 'settled') {
        block('diagrams-unsettled', `the diagrams of the frozen registries could not be settled: ${report.settled.baselineDiagrams.reason}. Re-run.`)
        say('REFUSED: the diagrams could not be settled')
        return report
      }
      assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
      settledCount = report.settled.baselineDiagrams.total
    }

    // The ModelMeta first, as the promotion does: this door refuses a root that
    // is already flipped, so the root is the last thing written.
    say('1/2 setting staticBaseline on the ModelMeta')
    metaHandle.change((doc) => { doc.staticBaseline = true })
    await repo.flush([metaHandle.documentId as DocumentId])
    assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
    await hooks.onStep?.('meta-flagged')

    // The ROOT half, through the ONE root-shape mapper — in place, same url.
    say('2/2 flipping the root to the summary contract')
    // Read again: the wait and the settling above take seconds.
    const rootNow = rootHandle.doc() ?? currentRoot
    const shardUrls = urlList(rootNow.shardUrls)
    const nextRoot = copyRootShape(rootNow as Partial<WorkspaceRootShape>, {
      registrySummaryOnly: true,
      registryWriteUrl: head,
      diagramCount: settledCount,
      shardUrls: shardUrls.includes(head) ? shardUrls : [...shardUrls, head],
    })
    applyRootShape(rootHandle, nextRoot)
    await repo.flush([rootHandle.documentId as DocumentId])
    assertPromotionHandlesCached(repo, [rootHandle, metaHandle])
    await hooks.onStep?.('root-flipped')

    hooks.drainPeers?.(workspace, 'workspace contract repaired to the summary contract')
    report.applied = { ...report.plan, diagramCount: settledCount }
    say('repaired')
    return report
  } finally {
    // Mutating the returned object from `finally` is intentional: `return
    // report` evaluates the REFERENCE before this block runs, so a field
    // written here reaches the caller from every return path.
    report.exclusionProven = await releaseLifecycleApplyLock(lockHolder, workspace)
  }
}
