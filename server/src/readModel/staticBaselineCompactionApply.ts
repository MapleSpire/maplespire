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

// FIRST, on purpose: the callers gate (`lifecycleApplyLockCallers.test.ts`)
// reads a statement as up to 400 characters back to the nearest occurrence of
// the keyword, so placed after the Automerge namespace line this one read as
// a namespace binding of the lock module (measured 2026-12-11, step 4, with
// a probe of the gate's own pattern). This comment must not spell that
// keyword either. The wrapper only, never the raw pair.
import { LifecycleApplyRefusedError, withLifecycleApplyLock } from '../maintenance/lifecycleApplyLock.js'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import * as A from '@automerge/automerge'
import { Repo, type DocumentId, type StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { ADVISORY_LOCK_RELEASE_CEILING_MS, withCeiling } from '../db/sessionAdvisoryLock.js'
import { buildEpochDocument, copyTypedValue } from '../modelEpochs.js'
import { readMetaUrls, withMetaUrlView, writeMetaUrls } from '../modelMetaUrls.js'
import { createClaimedDocumentFromBinary } from '../rbac/docScope.js'
import { modelEpochLockKey } from './modelEpochRoll.js'
import { storageDurableHeads, type FencedTransaction } from './modelEpochStore.js'
import type { OverlayCollection } from './overlayHistoryProtocol.js'
import { OVERLAY_RETENTION_DAYS } from './overlayHistoryStore.js'
import { acquireOverlayRotationLock, overlayRotationLockKey } from './overlayRotationLock.js'
import { lastOccurrenceById, type WorkspaceKey } from './projector.js'
import { metaDocumentIdOf } from './projectorService.js'
import { recordStaticCompactionRun, reportStaticBaselineCompaction, type StaticCompactionReport } from './staticBaselineCompaction.js'
import { seedLockKey } from './staticBaselineSeed.js'
import { orderedBaseDocumentIds, orderedOverlayDocumentIds } from './staticColdBuild.js'
import { registerStaticReadModelDocumentsInTransaction } from './staticWorkspace.js'
import { readOnlyStorage } from './storedDocuments.js'
import { versionCopyAwareStorage } from './versionCopyStorage.js'
import type { Queryable } from './types.js'

/**
 * the static-plane ageing work, step 4 — the compaction pass that APPLIES.
 *
 * It folds P — the oldest prefix of sealed overlay products the planner
 * (`staticBaselineCompaction.ts`) takes — into the BASE documents, so P can
 * leave the ModelMeta's lists and the projector's memory, and NOTHING a user
 * is served moves:
 *
 *  - every entity of P goes into the base document that wins it today (the
 *    last holder in the seed's composition order) and leaves every other base
 *    that holds it; an entity no base holds goes into new base documents,
 *    appended, {@link NEW_BASE_ENTRIES} at most each;
 *  - the rewritten set is CLOSED under sharing: a base holding an entity some
 *    rewritten base also holds is rewritten too, and each entity is kept by
 *    its current winner only. A born-summary workspace orders its bases by
 *    document id, and a rewrite mints a new id; closed, every entity of the
 *    rewritten set has ONE holder, so its new position cannot change which
 *    copy wins — and an entity outside it keeps its holders and their order;
 *  - a rewritten base is rebuilt without history (`buildEpochDocument`: every
 *    root key with its stored datatype), its entity map rewritten with typed
 *    values (`copyTypedValue`). Tombstones are NOT applied — the bases are
 *    content, every reader filters by the ModelMeta's tombstones;
 *  - a replaced base becomes `superseded-<collection>-base`, still a
 *    baseline kind, so still FENCED: a stale tab's write is recorded and
 *    forwarded into the write head against the served value (the table), and
 *    a late whole-entity delete is a `$fenced-deletion` conflict. And it
 *    is kept — allow-listed, so the GC marks it — for at least
 *    `OVERLAY_RETENTION_DAYS`; nothing in this pass releases it;
 *  - P's segments keep their kind, row and projected snapshot, and are
 *    retained (`retain_until`): `forwardHistoricalOverlay` carries a late
 *    write into them, merged against the SEED's value where the snapshot has
 *    none (`seed_data`, architect lens B1).
 *
 * ORDER:
 *  1. no lock: the plan is `planned`, the current seed's verdict `complete`;
 *  2. every exclusion as a TRY, or `contended` and nothing written: both
 *     `overlay-rotation:` keys, `model-epoch:` and the seed's key on ONE
 *     session, then the lifecycle lock;
 *  3. a `committed` fold is finished (step 7) — in `report` mode too;
 *  4. re-planned under the locks: the same digest (it names the seed and the
 *     prefix), still `complete`, or `plan-moved`;
 *  5. the documents built — P's values read from what is SERVED for it, each
 *     segment's `last_projected_snapshot`, never from the segment document
 *     (architect lens BA1, `fold`) — created, claimed, witnessed durable. A
 *     crash here leaves claimed documents nothing names: the GC keeps every
 *     claim of a static workspace (`gc.ts`), so they stay until a sweep;
 *     `fsck` reports them (`document-orphaned`);
 *  6. ONE fenced transaction: allow-list (new bases, replaced ones
 *     superseded), the table's rows for P (the seed value kept in
 *     `seed_data`), a new seed id for the same mark, P retained, and the
 *     journal row `committed` (`read_model_static_baseline_folds`);
 *  7. ONE change of the same ModelMeta — P out of both lists; on a promoted
 *     workspace, whose lists name its bases, replaced bases swapped in place
 *     and new ones appended — its flush, then the row `done`.
 * Between 6 and 7 every composition reads, for each entity, the value P
 * gives it: the replaced bases are no longer `*-base`, and a promoted meta
 * that still names them gets the new bases appended after them. The
 * projector still serves P from the listed chain, which agrees. A crash
 * between 6 and 7 is stable: the next pass finishes it; meanwhile the served
 * value is the same and fenced writes are forwarded against it.
 */

/** New base documents created for entities no base holds: at most this many
 * entries each (the performance seed's shards hold 512). */
export const NEW_BASE_ENTRIES = 512

export const SUPERSEDED_BASE_KIND = { object: 'superseded-object-base', connection: 'superseded-connection-base' } as const

export type StaticCompactionApplyPhase = 'planned' | 'locked' | 'built' | 'created' | 'committed' | 'meta-changed'

export type StaticCompactionApplyOutcome =
  | 'applied' | 'recovered' | 'contended' | 'plan-moved' | 'not-owned'
  | 'not-ready' | 'blocked' | 'nothing-to-compact' | 'not-applicable' | 'inconclusive'

export interface StaticCompactionApplyReport {
  workspace: WorkspaceKey
  outcome: StaticCompactionApplyOutcome
  reason: string | null
  /** An interrupted fold was finished first (its journal row was `committed`). */
  recovered: boolean
  plan: StaticCompactionReport | null
  foldId: string | null
  /** Folded overlay segments, per collection. */
  folded: { object: string[]; connection: string[] }
  /** Replaced base document id → its rewrite; new base documents. */
  rewritten: Array<{ from: string; to: string }>
  added: string[]
  seedId: string | null
  /** The lifecycle lock's exit witness (`withLifecycleApplyLock`): `false`
   * when this session could not prove it still held the apply key at the
   * end — run fsck on the workspace. `null` when the lock was not granted,
   * OR when the work under it threw (a refusal after the commit included):
   * the wrapper then logs a lost exclusion itself. */
  exclusionProven: boolean | null
  durationMs: number
}

export interface StaticCompactionApplyOptions {
  db: Pool
  /** The pool the lifecycle lock is taken on (`lifecycleApplyPool` in the
   * wiring, as the other doors); `db` when absent. */
  lockDb?: Pool
  storage: StorageAdapterInterface
  repo: Repo
  workspace: WorkspaceKey
  /** The static projector's fence for this workspace (`modelEpochFence`), or
   * null when this cell does not hold it. Read at each transaction. */
  staticFence: () => ((client: Queryable) => FencedTransaction) | null
  /** `true`: only finish a `committed` fold, plan nothing (the `report` mode,
   * architect lens B3). */
  recoverOnly?: boolean
  sealedAt?: number
  minSealed?: number
  entryBudget?: number
  resolveTimeoutMs?: number
  /** Test seam: a throw here interrupts the pass at that point. */
  onPhase?: (phase: StaticCompactionApplyPhase) => Promise<void> | void
  log?: (line: string) => void
}

/** The fold's journal (`read_model_static_baseline_folds.journal`). */
interface FoldJournal {
  metaUrl: string
  folded: Record<OverlayCollection, string[]>
  rewritten: Array<{ collection: OverlayCollection; from: string; to: string }>
  added: Array<{ collection: OverlayCollection; id: string }>
  /** Whether the ModelMeta's base list NAMES base documents (a promoted
   * workspace) or not (born summary: they are allow-listed only). */
  listsBases: Record<OverlayCollection, boolean>
  seedId: string
  plan: StaticCompactionReport
}

class Refused extends Error {
  constructor(readonly outcome: StaticCompactionApplyOutcome, message: string) {
    super(message)
  }
}

const COLLECTIONS: readonly OverlayCollection[] = ['object', 'connection']
const FIELDS = {
  object: { map: 'objects', shards: 'objectShardUrls', overlays: 'editsObjectShardUrls', head: 'editsObjectShardUrl', base: 'object-base' },
  connection: { map: 'connections', shards: 'connectionShardUrls', overlays: 'editsConnectionShardUrls', head: 'editsConnectionShardUrl', base: 'connection-base' },
} as const

const urlOf = (documentId: string) => `automerge:${documentId}`
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
/** One segment's served snapshot and its revision, as one comparable string. */
const SNAPSHOT_DIGEST = `md5(last_projected_snapshot::text) || ':' || last_projected_revision::text`
/** JSON equality with key order ignored (a jsonb column reorders keys). */
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]))
  return value
}
const sameJson = (a: unknown, b: unknown) =>
  a !== undefined && JSON.stringify(canonical(JSON.parse(JSON.stringify(a)))) === JSON.stringify(canonical(b))
const sameHeads = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((head, i) => head === [...b].sort()[i])

/** Inner id → map key in one entity map, the last occurrence winning (the
 * seed's rule, `lastOccurrenceById` over the map's entries in order). */
function entityKeys(collection: OverlayCollection, map: unknown): Map<string, string> {
  if (!isRecord(map)) return new Map()
  const entries = Object.entries(map).filter(([, value]) => isRecord(value)) as Array<[string, Record<string, unknown>]>
  const { kept, ids } = lastOccurrenceById(collection,
    entries.map(([mapKey, value]) => ({ id: value.id ?? mapKey, mapKey })))
  const out = new Map<string, string>()
  kept.forEach((entry, index) => {
    const id = ids[index]
    if (id !== null && id !== undefined) out.set(id, entry.mapKey)
  })
  return out
}

export async function applyStaticBaselineCompaction(options: StaticCompactionApplyOptions): Promise<StaticCompactionApplyReport> {
  const { db, workspace: key } = options
  const log = options.log ?? (() => undefined)
  const started = performance.now()
  const result: StaticCompactionApplyReport = {
    workspace: key, outcome: 'not-applicable', reason: null, recovered: false, plan: null, foldId: null,
    folded: { object: [], connection: [] }, rewritten: [], added: [], seedId: null, exclusionProven: null, durationMs: 0,
  }
  const done = (outcome: StaticCompactionApplyOutcome, reason: string | null = null) => {
    Object.assign(result, { outcome, reason, durationMs: Math.round(performance.now() - started) })
    return result
  }
  const planOptions = {
    db, storage: options.storage, workspace: key, sealedAt: options.sealedAt, minSealed: options.minSealed,
    entryBudget: options.entryBudget, resolveTimeoutMs: options.resolveTimeoutMs,
  }

  if (!options.staticFence()) return done('not-owned', 'this cell does not hold the workspace on the static plane')
  const owed = async () => (await db.query<{ fold_id: string }>(
    `SELECT fold_id FROM read_model_static_baseline_folds
      WHERE landscape_id = $1 AND version_id = $2 AND state = 'committed'`,
    [key.landscapeId, key.versionId])).rows[0]?.fold_id ?? null
  let pre: StaticCompactionReport | null = null
  if (!(await owed())) {
    if (options.recoverOnly) return done('nothing-to-compact', 'no interrupted fold to finish')
    pre = await reportStaticBaselineCompaction(planOptions)
    result.plan = pre
    if (pre.outcome !== 'planned') return done(pre.outcome, pre.reason)
    if (pre.baselineVerdict !== 'complete') {
      return done('not-ready', 'the current seed has no `complete` verdict: the cold build queue witnesses it')
    }
  }
  await options.onPhase?.('planned')

  // The fence of each transaction, read at each one: a takeover fails the next.
  const fenced: FencedTransaction = async (fn) => {
    const fence = options.staticFence()
    if (!fence) throw new Refused('not-owned', 'the static plane fence is gone')
    const client = await db.connect()
    let destroy: Error | undefined
    try {
      return await fence(client)(fn)
    } catch (error) {
      // A failed fenced transaction rolled back; its session is not trusted.
      destroy = error instanceof Error ? error : new Error(String(error))
      throw error
    } finally {
      client.release(destroy)
    }
  }

  // The four keys' session, lost (a terminated backend, a failover): every
  // key went with it. Checked before each write (correctness lens, round 2):
  // the seed's compare-and-swap and the snapshot re-check cover part of what
  // the keys exclude, nothing covers an epoch roll.
  let sessionLost: () => Error | undefined = () => undefined
  const assertKeysHeld = (step: string) => {
    const lost = sessionLost()
    if (lost) throw new Refused('inconclusive', `the lock session was lost before ${step}: ${lost.message}`)
  }

  try {
    return await withTryKeys(db, [
      overlayRotationLockKey(key.landscapeId, key.versionId, 'object'),
      overlayRotationLockKey(key.landscapeId, key.versionId, 'connection'),
      modelEpochLockKey(key.landscapeId, key.versionId),
      seedLockKey(key),
    ], async (session) => {
      sessionLost = session.lost
      // The wrapper, not the raw pair (`lifecycleApplyLockCallers.test.ts`):
      // its exit witness logs an exclusion it cannot prove, and the report
      // carries it.
      const outcome = await withLifecycleApplyLock(options.lockDb ?? db, key, async () => {
        await options.onPhase?.('locked')
        return underLocks()
      })
      if (!outcome.granted) throw new Refused('contended', 'a lifecycle operation (promotion, demotion, flag repair) holds the apply lock')
      result.exclusionProven = outcome.exclusionProven
      return outcome.value
    })
  } catch (error) {
    if (error instanceof Refused) return done(error.outcome, error.message)
    if (error instanceof LifecycleApplyRefusedError) return done('contended', error.message)
    throw error
  }

  async function underLocks(): Promise<StaticCompactionApplyReport> {
    const interrupted = await owed()
    if (interrupted) {
      await finishFold(interrupted, 'finished an interrupted fold')
      result.recovered = true
      if (options.recoverOnly || !pre) return done('recovered', 'finished an interrupted fold')
    } else if (options.recoverOnly || !pre) {
      return done('nothing-to-compact', 'no interrupted fold to finish')
    }
    const plan = await reportStaticBaselineCompaction(planOptions)
    result.plan = plan
    if (plan.outcome !== 'planned' || plan.digest !== pre!.digest || plan.baselineVerdict !== 'complete') {
      return done('plan-moved', `under the locks: ${plan.outcome}${plan.reason ? ` (${plan.reason})` : ''}, `
        + `digest ${plan.digest === pre!.digest ? 'unchanged' : 'moved'}, verdict ${plan.baselineVerdict ?? 'none'}`)
    }
    const foldId = await fold(plan)
    await finishFold(foldId, null)
    return done('applied')
  }

  /** Steps 5 and 6. Returns the fold left `committed`. */
  async function fold(plan: StaticCompactionReport): Promise<string> {
    const facts = (await db.query<{ seed_id: string | null; root_url: string | null }>(
      `SELECT seeds.seed_id, (SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2) AS root_url
         FROM read_model_static_workspaces workspace
         LEFT JOIN read_model_static_baseline_seeds seeds
           ON seeds.landscape_id = workspace.landscape_id AND seeds.version_id = workspace.version_id
          AND seeds.mark = workspace.created_at
        WHERE workspace.landscape_id = $1 AND workspace.version_id = $2`,
      [key.landscapeId, key.versionId])).rows[0]
    if (!facts?.seed_id || !facts.root_url) throw new Refused('plan-moved', 'the workspace lost its seed or its root')
    const oldSeedId = facts.seed_id
    const rootUrl = facts.root_url
    const { rows: allowed } = await db.query<{ document_id: string; kind: string }>(
      `SELECT document_id, kind FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('object-base', 'connection-base')`,
      [key.landscapeId, key.versionId])
    // P is read from what the projector SERVES for it — each segment's
    // `last_projected_snapshot`, the column the planner's digest pins and the
    // projector's chain is rebuilt from (`overlaySegmentSnapshots`) — never
    // from the segment document (architect lens BA1). A late write into a
    // retired segment is forwarded and only ACKNOWLEDGED, so the document can
    // differ from the snapshot: it holds the loser of a resolved conflict, or
    // nothing at all when a degenerate peer republished the segment empty
    // (the regression `forwardHistoricalOverlay` documents).
    const folding = [...(plan.object?.prefix ?? []), ...(plan.connection?.prefix ?? [])]
    const { rows: snapshotRows } = await db.query<{ document_id: string; snapshot: Record<string, unknown>; digest: string; never_projected: boolean }>(
      `SELECT document_id, last_projected_snapshot AS snapshot, ${SNAPSHOT_DIGEST} AS digest,
              (last_projected_revision = 0 AND last_projected_snapshot = '{}'::jsonb) AS never_projected
         FROM read_model_overlay_segments
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
      [key.landscapeId, key.versionId, folding])
    const snapshots = new Map(snapshotRows.map((row) => [row.document_id, row.snapshot ?? {}]))
    const snapshotDigests = new Map(snapshotRows.map((row) => [row.document_id, row.digest]))
    // A row never projected (revision 0, `{}`) is served from its DOCUMENT
    // (`overlaySegmentSnapshots` skips it); the planner takes it only while
    // that document is empty. Checked again below, once it is loaded.
    const neverProjected = new Set(snapshotRows.filter((row) => row.never_projected).map((row) => row.document_id))
    const missing = folding.filter((id) => !snapshots.has(id))
    if (missing.length) throw new Refused('plan-moved', `no projected snapshot for ${missing.join(', ')}`)

    // A read-only Repo of its own: the documents it loads go with it.
    const reader = new Repo({ storage: readOnlyStorage(versionCopyAwareStorage(db, options.storage)), network: [], saveDebounceRate: 0 })
    const timeoutMs = options.resolveTimeoutMs ?? 60_000
    const loaded = new Map<string, A.Doc<Record<string, unknown>>>()
    const load = async (documentId: string): Promise<A.Doc<Record<string, unknown>>> => {
      const cached = loaded.get(documentId)
      if (cached) return cached
      const handle = await findReadyDocument<Record<string, unknown>>(reader, urlOf(documentId), timeoutMs)
      const doc = handle.doc() as A.Doc<Record<string, unknown>>
      loaded.set(documentId, doc)
      return doc
    }
    // `copyTypedValue`'s contract: the caller reports a -0 written as 0.
    const noteCopy = (outcome: ReturnType<typeof copyTypedValue>, id: string) => {
      if (outcome === 'negative-zero-as-zero') log(`[static-baseline-compaction] ${id}: a -0 was written as 0`)
      if (outcome === 'absent') throw new Error(`entity ${id} vanished from its source while the fold copied it`)
    }
    try {
      const root = await load(metaDocumentIdOf(rootUrl)!)
      const metaId = metaDocumentIdOf(root.modelMetaUrl)
      if (!metaId) throw new Refused('plan-moved', 'the root names no ModelMeta')
      const meta = withMetaUrlView(A.toJS(await load(metaId))) as Record<string, unknown>

      const journal: FoldJournal = {
        metaUrl: urlOf(metaId),
        folded: { object: plan.object?.prefix ?? [], connection: plan.connection?.prefix ?? [] },
        rewritten: [], added: [], listsBases: { object: false, connection: false },
        seedId: `fold:${randomUUID()}`, plan,
      }
      const built: Array<{ collection: OverlayCollection; replaces: string | null; doc: A.Doc<unknown> }> = []
      const tableRows: Array<{ collection: OverlayCollection; entityId: string; data: Record<string, unknown> }> = []

      for (const collection of COLLECTIONS) {
        const field = FIELDS[collection]
        const shardList = (meta[field.shards] as unknown[] | undefined) ?? []
        const named = new Set(shardList.map((url) => metaDocumentIdOf(url)).filter(Boolean) as string[])
        const overlays = new Set(orderedOverlayDocumentIds(meta[field.overlays] as unknown[] | undefined, meta[field.head]))
        const bases = orderedBaseDocumentIds(shardList, overlays,
          allowed.filter((row) => row.kind === field.base).map((row) => row.document_id))
        journal.listsBases[collection] = bases.some((id) => named.has(id))
        const prefix = journal.folded[collection]
        if (!prefix.length) continue

        // P's winners, in list order: inner id → (segment, map key, the
        // SERVED value). `typed`: the segment document holds that same value,
        // so the base keeps its datatypes; otherwise the snapshot's JSON is
        // written (BA1, above).
        const winners = new Map<string, { segment: string; mapKey: string; value: Record<string, unknown>; typed: boolean }>()
        for (const segmentId of prefix) {
          const snapshot = snapshots.get(segmentId)!
          const documentMap = A.toJS(await load(segmentId))[field.map]
          // Any key at all, as the planner counts it (`no-snapshot`): the
          // projector serves any truthy value of such a document.
          if (neverProjected.has(segmentId) && isRecord(documentMap) && Object.keys(documentMap).length) {
            throw new Refused('plan-moved', `${segmentId} was never projected and its document is no longer empty`)
          }
          for (const [id, mapKey] of entityKeys(collection, snapshot)) {
            const value = snapshot[mapKey] as Record<string, unknown>
            const documentValue = isRecord(documentMap) ? documentMap[mapKey] : undefined
            winners.set(id, { segment: segmentId, mapKey, value, typed: sameJson(documentValue, value) })
          }
        }
        // Every base's entities; each entity's holders and its winning base.
        const keysOf = new Map<string, Map<string, string>>()
        const holders = new Map<string, string[]>()
        for (const baseId of bases) {
          const keys = entityKeys(collection, (await load(baseId))[field.map])
          keysOf.set(baseId, keys)
          for (const id of keys.keys()) holders.set(id, [...(holders.get(id) ?? []), baseId])
        }
        const winnerOf = (id: string) => holders.get(id)!.at(-1)!
        // The rewritten set: every base holding an entity of P, closed under
        // sharing an entity (module header).
        const touched = new Set<string>()
        const pending: string[] = []
        const touch = (baseId: string) => {
          if (touched.has(baseId)) return
          touched.add(baseId)
          pending.push(baseId)
        }
        for (const id of winners.keys()) for (const baseId of holders.get(id) ?? []) touch(baseId)
        while (pending.length) {
          const baseId = pending.pop()!
          for (const id of keysOf.get(baseId)!.keys()) {
            const shared = holders.get(id)!
            if (shared.length > 1) for (const other of shared) touch(other)
          }
        }

        const copyWinner = (draft: Record<string, unknown>, id: string, mapKey: string) => {
          const winner = winners.get(id)!
          if (!winner.typed) {
            draft[mapKey] = JSON.parse(JSON.stringify(winner.value))
            return
          }
          const source = loaded.get(winner.segment)!
          noteCopy(copyTypedValue(source as A.Doc<unknown>, A.getHeads(source), [field.map, winner.mapKey], draft, mapKey), id)
        }
        for (const baseId of bases) {
          if (!touched.has(baseId)) continue
          const doc = await load(baseId)
          const heads = A.getHeads(doc)
          const keys = keysOf.get(baseId)!
          const next = buildEpochDocument<unknown>(doc as A.Doc<unknown>, heads, {
            omitRootKeys: new Set([field.map]),
            extra: (rootDraft) => {
              rootDraft[field.map] = {}
              const map = rootDraft[field.map] as Record<string, unknown>
              for (const [id, mapKey] of keys) {
                if (winnerOf(id) !== baseId) continue // another holder keeps it
                if (map[mapKey] !== undefined) throw new Refused('blocked', `map key ${mapKey} is held twice in the rewrite of ${baseId}`)
                if (winners.has(id)) copyWinner(map, id, mapKey)
                else noteCopy(copyTypedValue(doc as A.Doc<unknown>, heads, [field.map, mapKey], map, mapKey), id)
              }
            },
          })
          built.push({ collection, replaces: baseId, doc: next })
        }
        const unheld = [...winners.keys()].filter((id) => !holders.has(id))
        for (let start = 0; start < unheld.length; start += NEW_BASE_ENTRIES) {
          const slice = unheld.slice(start, start + NEW_BASE_ENTRIES)
          const next = A.change(A.init<Record<string, unknown>>(), (draft) => {
            draft[field.map] = {}
            const map = draft[field.map] as Record<string, unknown>
            for (const id of slice) {
              const mapKey = winners.get(id)!.mapKey
              // Two entities of P misfiled under one map key in different
              // segments: refused and reported, not retried for ever.
              if (map[mapKey] !== undefined) throw new Refused('blocked', `map key ${mapKey} is held twice in a new base`)
              copyWinner(map, id, mapKey)
            }
          })
          built.push({ collection, replaces: null, doc: next as A.Doc<unknown> })
        }
        for (const [id, winner] of winners) tableRows.push({ collection, entityId: id, data: winner.value })
      }
      await options.onPhase?.('built')

      // 5 — the documents, claimed, durable at their built heads.
      const created: Array<{ collection: OverlayCollection; replaces: string | null; id: string; heads: string[] }> = []
      for (const entry of built) {
        const handle = await createClaimedDocumentFromBinary(options.repo, key, rootUrl, A.save(entry.doc))
        created.push({ collection: entry.collection, replaces: entry.replaces, id: String(handle.documentId), heads: A.getHeads(entry.doc) })
      }
      await options.onPhase?.('created')
      for (const doc of created) {
        const durable = await storageDurableHeads(db, doc.id)
        if (!durable || !sameHeads(durable, doc.heads)) throw new Error(`base document ${doc.id} is not durable at its built heads`)
      }
      journal.rewritten = created.filter((doc) => doc.replaces).map((doc) => ({ collection: doc.collection, from: doc.replaces!, to: doc.id }))
      journal.added = created.filter((doc) => !doc.replaces).map((doc) => ({ collection: doc.collection, id: doc.id }))

      // 6 — ONE fenced transaction.
      const foldId = randomUUID()
      assertKeysHeld('the commit')
      await fenced(async (tx) => {
        // Again inside, after `connect`, and as the LAST statement below: a
        // loss seen there rolls the transaction back (correctness lens, round
        // 3). What is left is the COMMIT's own round trip.
        assertKeysHeld('the commit')
        // The snapshots the fold read are still what is served (FOR SHARE: a
        // re-projection waits for this commit). A retired segment's row is
        // not expected to move — its late writes are acknowledged only — so
        // this refusal is a guard, not a path.
        const { rows: still } = await tx.query<{ document_id: string; digest: string }>(
          `SELECT document_id, ${SNAPSHOT_DIGEST} AS digest FROM read_model_overlay_segments
            WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[]) FOR SHARE`,
          [key.landscapeId, key.versionId, folding])
        if (still.length !== snapshotDigests.size || still.some((row) => snapshotDigests.get(row.document_id) !== row.digest)) {
          throw new Refused('plan-moved', 'a folded segment was re-projected before the fold could commit')
        }
        await registerStaticReadModelDocumentsInTransaction(tx, key, [
          ...journal.rewritten.map((doc) => ({ documentId: doc.to, kind: FIELDS[doc.collection].base })),
          ...journal.added.map((doc) => ({ documentId: doc.id, kind: FIELDS[doc.collection].base })),
          ...journal.rewritten.map((doc) => ({ documentId: doc.from, kind: SUPERSEDED_BASE_KIND[doc.collection] })),
        ])
        for (const collection of COLLECTIONS) {
          const rows = tableRows.filter((row) => row.collection === collection)
          if (!rows.length) continue
          // The served value moves; the SEED value stays the merge base
          // (`seed_data`, schema.ts): kept on the first rewrite, JSON null for
          // an entity the seed did not hold.
          await tx.query(
            `INSERT INTO read_model_static_baseline_entities (landscape_id, version_id, collection, entity_id, data, compaction_id, seed_data)
             SELECT $1, $2, $3, entry.entity_id, entry.data, $4, 'null'::jsonb
               FROM jsonb_to_recordset($5::jsonb) AS entry(entity_id TEXT, data JSONB)
             ON CONFLICT (landscape_id, version_id, collection, entity_id) DO UPDATE SET
               seed_data = COALESCE(read_model_static_baseline_entities.seed_data, read_model_static_baseline_entities.data),
               data = EXCLUDED.data, compaction_id = EXCLUDED.compaction_id, written_at = now()`,
            [key.landscapeId, key.versionId, collection, journal.seedId,
              JSON.stringify(rows.map((row) => ({ entity_id: row.entityId, data: row.data })))])
        }
        const moved = await tx.query(
          `UPDATE read_model_static_baseline_seeds SET seed_id = $4, seeded_at = now()
            WHERE landscape_id = $1 AND version_id = $2 AND seed_id = $3`,
          [key.landscapeId, key.versionId, oldSeedId, journal.seedId])
        if (moved.rowCount !== 1) throw new Refused('plan-moved', 'the seed moved before the fold could commit')
        await tx.query(
          `UPDATE read_model_overlay_segments
              SET retain_until = GREATEST(COALESCE(retain_until, now()), now() + make_interval(days => $4))
            WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
          [key.landscapeId, key.versionId, [...journal.folded.object, ...journal.folded.connection], OVERLAY_RETENTION_DAYS])
        await tx.query(
          `INSERT INTO read_model_static_baseline_folds (landscape_id, version_id, fold_id, state, journal)
           VALUES ($1, $2, $3, 'committed', $4::jsonb)`,
          [key.landscapeId, key.versionId, foldId, JSON.stringify(journal)])
        assertKeysHeld('the commit')
      })
      await options.onPhase?.('committed')
      return foldId
    } finally {
      await reader.shutdown().catch(() => undefined)
    }
  }

  /** Step 7, also the resume of a `committed` fold: idempotent by value. */
  async function finishFold(foldId: string, reason: string | null): Promise<void> {
    const row = (await db.query<{ journal: FoldJournal }>(
      `SELECT journal FROM read_model_static_baseline_folds
        WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3 AND state = 'committed'`,
      [key.landscapeId, key.versionId, foldId])).rows[0]
    if (!row) throw new Error(`fold ${foldId} is not committed`)
    const journal = row.journal
    assertKeysHeld('the ModelMeta change')
    if (!options.staticFence()) throw new Refused('not-owned', 'the static plane fence is gone')
    const meta = await findReadyDocument<Record<string, unknown>>(options.repo, journal.metaUrl, options.resolveTimeoutMs ?? 60_000)
    // Again after the resolution (up to its timeout), synchronously before
    // the change: no await between this check and `meta.change`.
    assertKeysHeld('the ModelMeta change')
    meta.change((doc) => {
      for (const collection of COLLECTIONS) {
        const field = FIELDS[collection]
        const folded = new Set(journal.folded[collection].map(urlOf))
        const replaced = new Map(journal.rewritten.filter((entry) => entry.collection === collection)
          .map((entry) => [urlOf(entry.from), urlOf(entry.to)]))
        const overlays = readMetaUrls(doc, field.overlays) ?? []
        if (overlays.some((url) => folded.has(url))) writeMetaUrls(doc, field.overlays, overlays.filter((url) => !folded.has(url)))
        const shards = readMetaUrls(doc, field.shards)
        if (shards === undefined) continue
        let next = shards.filter((url) => !folded.has(url)).map((url) => replaced.get(url) ?? url)
        // A born-summary ModelMeta names no base document, by design
        // (architect lens N2): its bases are allow-listed only.
        if (journal.listsBases[collection]) {
          for (const added of journal.added.filter((entry) => entry.collection === collection)) {
            if (!next.includes(urlOf(added.id))) next = [...next, urlOf(added.id)]
          }
        }
        if (next.length !== shards.length || next.some((url, i) => url !== shards[i])) writeMetaUrls(doc, field.shards, next)
      }
    })
    await options.repo.flush([meta.documentId as DocumentId])
    await options.onPhase?.('meta-changed')
    await fenced(async (tx) => {
      await tx.query(
        `UPDATE read_model_static_baseline_folds SET state = 'done', done_at = now()
          WHERE landscape_id = $1 AND version_id = $2 AND fold_id = $3 AND state = 'committed'`,
        [key.landscapeId, key.versionId, foldId])
      await recordStaticCompactionRun(tx, journal.plan, {
        mode: 'apply', outcome: 'applied', reason,
      })
    })
    Object.assign(result, {
      foldId, seedId: journal.seedId, folded: journal.folded,
      rewritten: journal.rewritten.map(({ from, to }) => ({ from, to })),
      added: journal.added.map((entry) => entry.id),
    })
    log(`[static-baseline-compaction] ${key.landscapeId}/${key.versionId}: fold ${foldId} moved `
      + `${journal.folded.object.length + journal.folded.connection.length} segment(s) into ${journal.rewritten.length} rewritten `
      + `and ${journal.added.length} new base document(s)`)
  }
}

/** One line for the queue's log. */
export function summarizeStaticCompactionApply(report: StaticCompactionApplyReport): string {
  return `${report.workspace.landscapeId}/${report.workspace.versionId}: apply ${report.outcome}`
    + `${report.reason ? ` (${report.reason})` : ''}`
    + (report.foldId
      ? `; fold ${report.foldId}: ${report.folded.object.length} object and ${report.folded.connection.length} connection segment(s), `
        + `${report.rewritten.length} base(s) rewritten, ${report.added.length} added`
      : '')
    + (report.exclusionProven === false ? '; EXCLUSION NOT PROVEN at the end: run fsck on this workspace' : '')
    + `; ${report.durationMs} ms`
}

/**
 * `keys`, each as a TRY (`acquireOverlayRotationLock`: under a ceiling), on
 * ONE dedicated session, in order; `work` runs only when all are held. A key
 * refused gives `contended` with nothing written.
 *
 * The session goes back to the pool only after every unlock it issued
 * answered `true`, or when nothing was ever taken on it after a definite
 * refusal. It is DESTROYED — which ends the session and returns every key —
 * when ANY acquisition threw or answered nothing (`unknown`), whatever was
 * held before it: a ceiling that rejects does not cancel its query, so the
 * try-lock can still be granted on this session after the rejection, behind
 * the unlocks, and an all-`true` unlock list would then hand a session that
 * holds a key back to the pool. Also destroyed when an
 * unlock threw, timed out or answered `false`, or when the session emitted an
 * error. Awaits between `connect` and the hand-back: each acquisition (its
 * throw marks the session uncertain), `work` (its throw still unlocks), each
 * unlock (its throw sets the destroy). `connect` itself holds nothing.
 */
async function withTryKeys<T>(
  db: Pool,
  keys: readonly string[],
  work: (session: { lost: () => Error | undefined }) => Promise<T>,
): Promise<T> {
  const client: PoolClient = await db.connect()
  const held: string[] = []
  let uncertain = false
  let lost: Error | undefined
  // A checked-out client has no pool listener: without this one an error
  // event on the session would be unhandled, and its loss unrecorded.
  const onError = (error: Error) => { lost = error }
  client.on('error', onError)
  try {
    for (const lockKey of keys) {
      let state: Awaited<ReturnType<typeof acquireOverlayRotationLock>>
      try {
        state = await acquireOverlayRotationLock(client, lockKey)
      } catch (error) {
        uncertain = true
        throw error
      }
      if (state === 'acquired') {
        held.push(lockKey)
        continue
      }
      if (state !== 'refused') uncertain = true
      // A key refused is held by another; a key that answered nothing is not
      // known to be (correctness lens, round 2).
      throw new Refused(state === 'refused' ? 'contended' : 'inconclusive', `${lockKey}: ${state}`)
    }
    return await work({ lost: () => lost })
  } finally {
    let destroy: Error | undefined = uncertain
      ? new Error('static baseline compaction: an acquisition threw or answered nothing; ending the session')
      : lost
    if (held.length && !destroy) {
      try {
        let clean = true
        for (const lockKey of [...held].reverse()) {
          const { rows } = await withCeiling(
            client.query<{ unlocked: boolean }>('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [lockKey]),
            ADVISORY_LOCK_RELEASE_CEILING_MS,
            `pg_advisory_unlock did not answer within ${ADVISORY_LOCK_RELEASE_CEILING_MS} ms`,
          )
          if (rows[0]?.unlocked !== true) clean = false
        }
        destroy = clean ? undefined : new Error('static baseline compaction: an unlock answered false; ending the session')
      } catch (error) {
        destroy = error instanceof Error ? error : new Error(String(error))
      }
    }
    client.off('error', onError)
    client.release(destroy ?? lost)
  }
}
