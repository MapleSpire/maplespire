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
 * the summary version copy — THE ASYNCHRONOUS COPY OF A SUMMARY WORKSPACE (a version copy, or a
 * deep draft: the same copy with the draft flag), copy-on-write, consistent as
 * of the instant of the request.
 *
 * WHY NOT `forkRoot`. A summary workspace is a frozen baseline (base shards,
 * frozen registry shards, up to tens of thousands of DiagramDocs) plus a few
 * mutable documents. Walking all of it through the live repo is the cost the
 * summary mode exists to avoid, and reading it document by document while it is
 * edited gives a torn copy. And `pg_export_snapshot` cannot give a cut either:
 * `ro_*` lags Automerge.
 *
 * THE CUT — `requestVersionCopy`, one REPEATABLE READ transaction, no byte of
 * any document read:
 *  - the copy's `versions` row (status `preparing`) and its ledger row;
 *  - the source's documents (its static allow-list and its claims) and the
 *    KEYS of their stored chunks (`read_model_version_copy_pins`). Chunks are
 *    content-addressed and never rewritten, so the key set of a document at an
 *    instant is its durable state at that instant: the cut is taken by reading
 *    keys, in one snapshot, for every document at once;
 *  - the source's sealed digests and generation at that instant (what the
 *    copy's seal is compared with);
 *  - a static-plane row for the copy holding only its root id, so the GC marks
 *    the copy's claimed documents from the start (`gc.ts`, the static branch);
 *  - the job's due-work row (`maintenance/versionCopyQueue.ts`), durable with
 *    the request.
 * A chunk deleted after the cut (compaction, GC, the source deleted) is kept
 * for the copy by the copy-on-delete trigger (`versionCopySchema.ts`).
 *
 * THE JOB — `runVersionCopy`, queued maintenance under the per-workspace
 * exclusion of the COPY, never on the takeover path. Each run takes a
 * new `attempt` and every write transaction re-reads it under `FOR NO KEY UPDATE`
 * (the fencing token travels with the write, not before it):
 *  1. PLAN — a copy id for every document, minted once for the copy
 *     (`bootstrapMint.ts`: workspace-bound ids) and claimed for it in the same
 *     transaction, so a crash leaves claimed ids, never anonymous ones;
 *  2. BASE — the frozen base shards copied SQL-SIDE, chunk for chunk, under the
 *     copy's ids (no WASM, no URL inside them);
 *  3. CLONE — every other document (overlays, registry shards and heads,
 *     inboxes, the legacy monolith, then the ModelMeta, then the ROOT LAST)
 *     materialised from its pinned chunks — the request instant — and written
 *     by value with every `automerge:` URL rewritten to the copy's id. A URL
 *     the plan does not know is a defect and fails the copy: a copy must never
 *     name a document of its source. DiagramDocs are NOT cloned: their ids are
 *     remapped and they stay LAZY — forked on first open
 *     (`ensureVersionCopyDiagram`), reading as the source's pinned chunks
 *     until then (`versionCopyStorage.ts`);
 *  4. ROWS — the copy's `ro_*` rebuilt from those documents by the static cold
 *     build's writers (`buildStaticRows`, the static cold build), into the live tables of a
 *     workspace nobody serves yet, emptied first (a crash mid-build restarts
 *     from empty);
 *  5. PUBLISH — one transaction: the full allow-list, the projection state at
 *     generation 1, the seal of the rows just built, the entry watermarks,
 *     `versions.status = 'active'`. The root is durable before any of it, and
 *     the version row existed before the root: never a root without a row.
 *
 * WHILE PREPARING the copy is served by nothing: no cell owns a non-active
 * version (`OWNABLE_WORKSPACES_SQL`), the static read path answers 409
 * `preparing` (`staticWorkspace.ts`), the static projector and the cold-build
 * queue skip it, fsck reports it not applicable.
 *
 * Measured: an internal measurement record.
 */

import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import * as A from '@automerge/automerge'
import type { DocumentId, Repo, StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool, PoolClient } from 'pg'
import { claimWorkspaceDocuments } from '../rbac/documentClaims.js'
import { copyRootShape, type WorkspaceRootShape } from '../rootShape.js'
import { withMetaUrlView } from '../modelMetaUrls.js'
import { EPOCH_META_HINT_FIELDS } from '../modelEpochs.js'
import { DIGEST_KINDS, digestSql, parseDigestRow, type ContentDigest, type DigestKind } from './contentDigest.js'
import { sealContentDigestsAtGeneration } from './projectionIntegrity.js'
import { markStaticEntryWatermarks } from './arrivalWatermark.js'
import { markStaticReadModelWorkspace } from './staticWorkspace.js'
import { buildStaticRows, STATIC_COLD_BUILD_TABLES } from './staticColdBuild.js'
import { metaDocumentIdOf } from './projectorService.js'
import { summarizeModelDefects } from './modelDefects.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'
import { materializePinnedDocument, versionCopyAwareStorage } from './versionCopyStorage.js'
import { forkLazyCopyDocument } from './versionCopyFork.js'
import { seedAfterMark, type SeedAfterMarkResult } from './staticBaselineSeed.js'
import {
  mintCopyDocumentId,
  VERSION_COPY_FAILED_STATUS,
  VERSION_COPY_PREPARING_STATUS,
  VERSION_COPY_SOURCE,
  lostPins,
  type VersionCopyMode,
} from './versionCopyRequest.js'

export {
  VersionCopyCutError,
  isVersionCopySource,
  mintCopyDocumentId,
  requestVersionCopy,
  versionCopyPending,
  VERSION_COPY_FAILED_STATUS,
  VERSION_COPY_JOB,
  VERSION_COPY_PREPARING_STATUS,
  VERSION_COPY_SOURCE,
  type VersionCopyMode,
  type VersionCopyRequested,
  type VersionCopyRequestInput,
} from './versionCopyRequest.js'

const urlOf = (documentId: string): string => `automerge:${documentId}`


/** Documents per BASE page (one transaction each; measured). */
export const VERSION_COPY_BASE_PAGE = 32
/** Document ids minted and claimed per PLAN transaction. */
export const VERSION_COPY_PLAN_PAGE = 2_000

/** Kinds copied chunk for chunk: they hold entities, never a document URL. */
const BYTE_KINDS = new Set(['object-base', 'connection-base', 'decision-record-base'])
/** Kinds forked on first open. */
const LAZY_KINDS = new Set(['diagram'])
/**
 * Kinds the copy does not carry:
 *  - `claimed`: a document the source claims and does not allow-list. The
 *    copy takes only what its graph names; a registry entry naming one makes
 *    it a lazy DiagramDoc then (`cloneMutable`, the late path).
 *  - `registry-inbox`: a client's inbox. What the source's server
 *    has folded is in the heads the copy clones; the fold ledger that makes a
 *    re-fold harmless (contributions, progress heads) is the SOURCE's and does
 *    not describe a by-value clone, so a carried inbox would re-forward entries
 *    the source has since deleted or renamed. The copy starts with none —
 *    like a fresh promotion (`markStaticReadModelWorkspace` resets the
 *    ledger) — and an entry still unfolded at the request is not copied
 *   .
 */
// a superseded ModelMeta-epoch document (`model-epoch-source`) is
// a late-write SOURCE of this workspace only; the copy has no epoch rows and
// no forwarder, and nothing in it names the document, so a clone would be
// dead storage (architect lens).
const NOT_COPIED_KINDS = new Set(['claimed', 'registry-inbox', 'model-epoch-source'])
/** Kinds the cold build needs in the allow-list to find the base. */
const BASE_ALLOW_KINDS = ['object-base', 'connection-base', 'decision-record-base'] as const
/** Clone order: what names a document is written after it. */
const CLONE_ORDER: Record<string, number> = {
  'model-legacy': 0, 'object-overlay': 1, 'connection-overlay': 1,
  registry: 2, 'registry-shard': 2, 'registry-inbox': 2,
  'model-meta': 3, root: 4,
}

export class VersionCopyFencedError extends Error {
  constructor(readonly workspace: WorkspaceKey, readonly reason: string) {
    super(`version copy ${workspace.landscapeId}/${workspace.versionId}: ${reason}`)
    this.name = 'VersionCopyFencedError'
  }
}

/** Another run of the copy holds its rows lock (a superseded run still
 * building, or a session a dead cell left open until its TCP keepalive
 * expires): not this run's failure — handed back UNCOUNTED, so a stuck holder
 * cannot spend the copy's attempts and mark it failed (review round 2). */
export class VersionCopyBusyError extends Error {
  constructor(readonly workspace: WorkspaceKey, reason: string) {
    super(`version copy ${workspace.landscapeId}/${workspace.versionId}: ${reason}`)
    this.name = 'VersionCopyBusyError'
  }
}

/** A copy that cannot succeed by retrying: it is marked failed. */
export class VersionCopyDefectError extends Error {
  constructor(readonly workspace: WorkspaceKey, message: string) {
    super(`version copy ${workspace.landscapeId}/${workspace.versionId}: ${message}`)
    this.name = 'VersionCopyDefectError'
  }
}

// ---------------------------------------------------------------------------
// The job

/** `deferred`: the request is still taking (or re-taking) its cut — run
 * later, not an attempt. */
export type VersionCopyOutcome = 'published' | 'not-applicable' | 'deferred'

export interface VersionCopyReport {
  workspace: WorkspaceKey
  outcome: VersionCopyOutcome
  reason: string | null
  attempt: number
  documents: { planned: number; base: number; cloned: number; lazy: number; skipped: number; latePinned: number }
  transactions: number
  /** The longest write transaction of the run, wall clock, BEGIN to COMMIT
   * (the lock-hold bound, measured, not assumed). */
  maxTransactionMs: number
  /** Of which the rows phase's writer transactions (one per document). */
  maxRowsTransactionMs: number
  publishTransactionMs: number
  digests: Partial<Record<DigestKind, ContentDigest>>
  rows: { objects: number; connections: number; diagrams: number }
  defects: number
  /** the seed of the copy's static baseline, after its mark.
   * Absent on an outcome that did not publish. */
  baselineSeed?: SeedAfterMarkResult
  phasesMs: Record<string, number>
  peakRssBytes: number
  durationMs: number
}

export type VersionCopyPhase = 'planned' | 'base-copied' | 'cloned' | 'rows-built' | 'published'

export interface VersionCopyOptions {
  db: Pool
  storage: StorageAdapterInterface
  workspace: WorkspaceKey
  resolveTimeoutMs?: number
  /** Test seam: observe or interrupt the run between its phases. */
  onPhase?: (phase: VersionCopyPhase) => Promise<void> | void
  log?: (message: string) => void
}

interface CopyRow {
  sourceVersionId: string
  phase: string
  /** A `cutting` phase older than the request could take: the request died. */
  cutStale: boolean
  mode: VersionCopyMode
  state: string
  attempt: number
  rootDocumentId: string
  orgId: string | null
}

interface DocumentRow {
  sourceDocumentId: string
  kind: string
  entityId: string | null
  copyDocumentId: string | null
  state: string
}

class RunContext {
  transactions = 0
  maxTransactionMs = 0
  peakRss = process.memoryUsage().rss
  constructor(readonly db: Pool, readonly key: WorkspaceKey, readonly attempt: number) {}

  sample(): void {
    this.peakRss = Math.max(this.peakRss, process.memoryUsage().rss)
  }

  /** A rows-phase writer transaction's duration (BEGIN to COMMIT). */
  writer(ms: number): void {
    this.transactions += 1
    this.maxTransactionMs = Math.max(this.maxTransactionMs, ms)
    this.maxRowsTransactionMs = Math.max(this.maxRowsTransactionMs, ms)
  }

  maxRowsTransactionMs = 0

  /** One fenced write transaction: the copy row is re-read FOR NO KEY UPDATE
   * (not FOR UPDATE: that conflicts with the KEY SHARE a foreign key to this
   * row takes, and would make the source's chunk deletes wait) and the
   * run's attempt compared, inside the transaction that writes. */
  async fenced<T>(work: (client: PoolClient) => Promise<T>): Promise<{ value: T; ms: number }> {
    const client = await this.db.connect()
    let releaseWith: Error | undefined
    const started = performance.now()
    try {
      await client.query('BEGIN')
      try {
        const { rows } = await client.query<{ attempt: string; state: string }>(
          `SELECT attempt::text AS attempt, state FROM read_model_version_copies
            WHERE landscape_id = $1 AND version_id = $2 FOR NO KEY UPDATE`,
          [this.key.landscapeId, this.key.versionId],
        )
        const row = rows[0]
        if (!row) throw new VersionCopyFencedError(this.key, 'the copy no longer exists (deleted)')
        if (Number(row.attempt) !== this.attempt) {
          throw new VersionCopyFencedError(this.key, `attempt ${this.attempt} was superseded by attempt ${row.attempt}`)
        }
        if (row.state !== 'preparing') throw new VersionCopyFencedError(this.key, `the copy is ${row.state}`)
        const value = await work(client)
        await client.query('COMMIT')
        const ms = performance.now() - started
        this.transactions += 1
        this.maxTransactionMs = Math.max(this.maxTransactionMs, ms)
        return { value, ms }
      } catch (error) {
        await client.query('ROLLBACK').catch((rollbackError: unknown) => {
          releaseWith = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError))
        })
        throw error
      }
    } finally {
      client.release(releaseWith)
    }
  }
}

const rowsLockKey = (key: WorkspaceKey): string => `version-copy-rows:${key.landscapeId}:${key.versionId}`

/** `client`, with the wall clock of each BEGIN..COMMIT/ROLLBACK reported:
 * the rows phase's writer transactions are the run's longest, and
 * they run inside `buildStaticRows`. */
function timedTransactions(client: PoolClient, report: (ms: number) => void): PoolClient {
  let began: number | null = null
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property !== 'query') {
        const value = Reflect.get(target, property, receiver) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      }
      return async (...args: unknown[]) => {
        const text = typeof args[0] === 'string' ? args[0].trim().toUpperCase() : ''
        if (text.startsWith('BEGIN')) began = performance.now()
        try {
          return await (target.query as (...rest: unknown[]) => Promise<unknown>)(...args)
        } finally {
          if ((text === 'COMMIT' || text === 'ROLLBACK') && began !== null) {
            report(performance.now() - began)
            began = null
          }
        }
      }
    },
  })
}

async function readCopyRow(db: Queryable, key: WorkspaceKey): Promise<CopyRow | null> {
  const { rows } = await db.query<{
    source_version_id: string; mode: VersionCopyMode; state: string; attempt: string
    root_document_id: string; org_id: string | null; phase: string; cut_stale: boolean
  }>(
    `SELECT source_version_id, mode, state, attempt::text AS attempt, root_document_id, org_id, phase,
            requested_at < now() - interval '10 minutes' AS cut_stale
       FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  const row = rows[0]
  return row ? {
    sourceVersionId: row.source_version_id, phase: row.phase, cutStale: row.cut_stale,
    mode: row.mode, state: row.state, attempt: Number(row.attempt),
    rootDocumentId: row.root_document_id, orgId: row.org_id,
  } : null
}

async function readDocuments(db: Queryable, key: WorkspaceKey): Promise<DocumentRow[]> {
  const { rows } = await db.query<{
    source_document_id: string; kind: string; entity_id: string | null; copy_document_id: string | null; state: string
  }>(
    `SELECT source_document_id, kind, entity_id, copy_document_id, state
       FROM read_model_version_copy_documents WHERE landscape_id = $1 AND version_id = $2
      ORDER BY source_document_id`,
    [key.landscapeId, key.versionId],
  )
  return rows.map((row) => ({
    sourceDocumentId: row.source_document_id, kind: row.kind, entityId: row.entity_id,
    copyDocumentId: row.copy_document_id, state: row.state,
  }))
}

/** Claim ids for the copy in the transaction that records them; a foreign
 * claim on a freshly minted id is impossible short of a collision, and fails. */
async function claimForCopy(client: PoolClient, key: WorkspaceKey, ids: string[]): Promise<void> {
  const claim = await claimWorkspaceDocuments(client, key, ids)
  if (claim.missingVersion) throw new VersionCopyFencedError(key, 'the version row vanished')
  if (claim.foreign.length) {
    throw new VersionCopyDefectError(key, `minted id ${claim.foreign[0]!.documentId} is claimed by another workspace`)
  }
}

/** 1. PLAN: a copy id for every document without one. The root's id was
 * minted at the request (it is in `versions.root_url`). */
async function plan(context: RunContext, copyRow: CopyRow): Promise<void> {
  const documents = (await readDocuments(context.db, context.key))
    .filter((document) => !document.copyDocumentId && !NOT_COPIED_KINDS.has(document.kind))
  for (let offset = 0; offset < documents.length; offset += VERSION_COPY_PLAN_PAGE) {
    const page = documents.slice(offset, offset + VERSION_COPY_PLAN_PAGE)
    const ids = page.map((document) => document.kind === 'root' ? copyRow.rootDocumentId : mintCopyDocumentId(context.key))
    const states = page.map((document) => LAZY_KINDS.has(document.kind) ? 'lazy' : 'pending')
    await context.fenced(async (client) => {
      await claimForCopy(client, context.key, ids)
      await client.query(
        `UPDATE read_model_version_copy_documents document
            SET copy_document_id = item.copy_id, state = item.state
           FROM unnest($3::text[], $4::text[], $5::text[]) AS item(source_id, copy_id, state)
          WHERE document.landscape_id = $1 AND document.version_id = $2
            AND document.source_document_id = item.source_id AND document.copy_document_id IS NULL`,
        [context.key.landscapeId, context.key.versionId, page.map((document) => document.sourceDocumentId), ids, states],
      )
    })
    context.sample()
  }
}

/**
 * 1b. A document the cut listed as `claimed` (the source claims it, its
 * allow-list does not name it yet — a shard a client minted and published
 * in the ModelMeta or the root one projector pass ago) that the ROOT or the
 * MODELMETA names takes the kind that naming gives it, and is copied like
 * one (review, correctness lens I1: it was a defect that failed the copy).
 * Its chunks were pinned at the request like any other's.
 */
async function promoteClaimedReferences(context: RunContext): Promise<number> {
  const documents = await readDocuments(context.db, context.key)
  const claimed = new Set(documents.filter((document) => document.kind === 'claimed' && !document.copyDocumentId)
    .map((document) => document.sourceDocumentId))
  if (!claimed.size) return 0
  const kinds = new Map<string, string>()
  const name = (pointer: unknown, kind: string) => {
    const id = metaDocumentIdOf(pointer)
    if (id && claimed.has(id) && !kinds.has(id)) kinds.set(id, kind)
  }
  const root = documents.find((document) => document.kind === 'root')
  const rootDoc = root ? await materializePinnedDocument(context.db, context.key, root.sourceDocumentId) : null
  if (rootDoc) {
    name(rootDoc.modelMetaUrl, 'model-meta')
    name(rootDoc.modelUrl, 'model-legacy')
    name(rootDoc.registryWriteUrl, 'registry-shard')
    for (const pointer of Array.isArray(rootDoc.shardUrls) ? rootDoc.shardUrls : []) name(pointer, 'registry')
  }
  const metaId = metaDocumentIdOf(rootDoc?.modelMetaUrl)
  const metaRaw = metaId ? await materializePinnedDocument(context.db, context.key, metaId) : null
  if (metaRaw) {
    const meta = withMetaUrlView(metaRaw) as Record<string, unknown>
    const list = (field: string) => (Array.isArray(meta[field]) ? meta[field] as unknown[] : [])
    for (const pointer of [meta.editsObjectShardUrl, ...list('editsObjectShardUrls')]) name(pointer, 'object-overlay')
    for (const pointer of [meta.editsConnectionShardUrl, ...list('editsConnectionShardUrls')]) name(pointer, 'connection-overlay')
    for (const pointer of list('objectShardUrls')) name(pointer, 'object-base')
    for (const pointer of list('connectionShardUrls')) name(pointer, 'connection-base')
    for (const pointer of list('decisionRecordShardUrls')) name(pointer, 'decision-record-base')
  }
  if (!kinds.size) return 0
  const ids = [...kinds.keys()]
  const copyIds = ids.map(() => mintCopyDocumentId(context.key))
  await context.fenced(async (client) => {
    await claimForCopy(client, context.key, copyIds)
    await client.query(
      `UPDATE read_model_version_copy_documents document
          SET kind = item.kind, copy_document_id = item.copy_id, state = 'pending'
         FROM unnest($3::text[], $4::text[], $5::text[]) AS item(source_id, kind, copy_id)
        WHERE document.landscape_id = $1 AND document.version_id = $2
          AND document.source_document_id = item.source_id AND document.kind = 'claimed'
          AND document.copy_document_id IS NULL`,
      [context.key.landscapeId, context.key.versionId, ids, ids.map((id) => kinds.get(id)!), copyIds],
    )
  })
  return ids.length
}

/** 2. BASE: chunk-for-chunk SQL copies, `VERSION_COPY_BASE_PAGE` documents
 * per transaction; the document's state moves to `written` in the same
 * transaction as its chunks, so a crash re-copies a whole document or none. */
async function copyBase(context: RunContext): Promise<number> {
  const pending = (await readDocuments(context.db, context.key))
    .filter((document) => BYTE_KINDS.has(document.kind) && document.state === 'pending')
  for (let offset = 0; offset < pending.length; offset += VERSION_COPY_BASE_PAGE) {
    const page = pending.slice(offset, offset + VERSION_COPY_BASE_PAGE)
    await context.fenced(async (client) => {
      const sourceIds = page.map((document) => document.sourceDocumentId)
      const { rows: lost } = await client.query<{ key: string }>(
        `SELECT pin.key FROM read_model_version_copy_pins pin
          WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = ANY($3::text[])
            AND NOT EXISTS (SELECT 1 FROM automerge_storage stored WHERE stored.key = pin.key)
            AND NOT EXISTS (SELECT 1 FROM read_model_version_copy_chunks kept
                             WHERE kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id
                               AND kept.key = pin.key)
          LIMIT 3`,
        [context.key.landscapeId, context.key.versionId, sourceIds],
      )
      if (lost.length) throw new VersionCopyDefectError(context.key, `pinned chunk(s) lost: ${lost.map((row) => row.key).join(', ')}`)
      await client.query(
        `INSERT INTO automerge_storage (key, data)
         SELECT document.copy_document_id || substr(pin.key, length(pin.source_document_id) + 1),
                COALESCE(stored.data, kept.data)
           FROM read_model_version_copy_pins pin
           JOIN read_model_version_copy_documents document
             ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
            AND document.source_document_id = pin.source_document_id
           LEFT JOIN automerge_storage stored ON stored.key = pin.key
           LEFT JOIN read_model_version_copy_chunks kept
             ON kept.landscape_id = pin.landscape_id AND kept.version_id = pin.version_id AND kept.key = pin.key
          WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND pin.source_document_id = ANY($3::text[])
         ON CONFLICT (key) DO NOTHING`,
        [context.key.landscapeId, context.key.versionId, sourceIds],
      )
      await client.query(
        `UPDATE read_model_version_copy_documents SET state = 'written'
          WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = ANY($3::text[])`,
        [context.key.landscapeId, context.key.versionId, sourceIds],
      )
    })
    context.sample()
  }
  return pending.length
}

/**
 * Every `automerge:` URL in `value` rewritten through `map` (source id → copy
 * id). A URL the map does not hold is collected in `unknown`, left as it is —
 * the caller decides (a registry entry's `docUrl` may be pinned late; any
 * other is a defect). Exported for its unit test.
 */
export function remapDocumentUrls(
  value: unknown,
  map: ReadonlyMap<string, string>,
  unknown: Set<string> = new Set(),
): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith('automerge:')) return value
    const id = metaDocumentIdOf(value)
    const mapped = id ? map.get(id) : undefined
    if (mapped) return urlOf(mapped)
    unknown.add(value)
    return value
  }
  if (Array.isArray(value)) return value.map((entry) => remapDocumentUrls(entry, map, unknown))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [field, entry] of Object.entries(value as Record<string, unknown>)) {
      out[field] = remapDocumentUrls(entry, map, unknown)
    }
    return out
  }
  return value
}

/** The bytes of a new one-change document holding `value`, and its snapshot
 * key — the key `automerge-repo` would give it (`storage/keyHash.js`,
 * `headsHash`: sha256 of the concatenated hex heads). */
export function snapshotOf(documentId: string, value: Record<string, unknown>): { key: string; data: Uint8Array } {
  const doc = A.from(value)
  try {
    const heads = A.getHeads(doc)
    const hash = createHash('sha256').update(Buffer.from(heads.join(''), 'utf8')).digest('hex')
    return { key: `${documentId}/snapshot/${hash}`, data: A.save(doc) }
  } finally {
    A.free(doc)
  }
}

function transformForKind(kind: string, plain: Record<string, unknown>): Record<string, unknown> {
  if (kind === 'model-meta') {
    // the ruling URL values, no scalar copies, no marker (`remapModelMeta`
    // in `forkRoot.ts`): under a copied marker the copy would read unremapped
    // copies. And not an epoch of its source.
    const view = JSON.parse(JSON.stringify(withMetaUrlView(plain))) as Record<string, unknown>
    for (const field of EPOCH_META_HINT_FIELDS) delete view[field]
    view.staticBaseline = true
    // No inbox is carried (`NOT_COPIED_KINDS`): the copy's own clients
    // declare their own.
    view.registryInboxUrls = []
    return view
  }
  if (kind === 'root') {
    // Through the ONE root-shape mapper; the sparse-draft fields are a
    // sparse draft's, never a copy's.
    const root = copyRootShape(plain as Partial<WorkspaceRootShape>, {
      sparseDraftBaseVersionId: undefined,
      sparseDraftBaseRootUrl: undefined,
      registrySummaryOnly: true,
    }) as unknown as Record<string, unknown>
    return root
  }
  return plain
}

/** 3. CLONE (see the module header). Returns [cloned, skipped, latePinned]. */
async function cloneMutable(context: RunContext): Promise<[number, number, number]> {
  let cloned = 0
  let skipped = 0
  let latePinned = 0
  const documents = await readDocuments(context.db, context.key)
  const map = new Map(documents.filter((document) => document.copyDocumentId)
    .map((document) => [document.sourceDocumentId, document.copyDocumentId!]))
  const pending = documents
    .filter((document) => !BYTE_KINDS.has(document.kind) && !LAZY_KINDS.has(document.kind)
      && !NOT_COPIED_KINDS.has(document.kind) && document.state === 'pending')
    .sort((left, right) => (CLONE_ORDER[left.kind] ?? 2) - (CLONE_ORDER[right.kind] ?? 2)
      || left.sourceDocumentId.localeCompare(right.sourceDocumentId))
  for (const document of pending) {
    const plain = await materializePinnedDocument(context.db, context.key, document.sourceDocumentId)
    context.sample()
    if (!plain) {
      // Allow-listed and never stored at the request (an inbox that never
      // arrived): the copy names its id and holds nothing, as the source did.
      await context.fenced(async (client) => {
        await client.query(
          `UPDATE read_model_version_copy_documents SET state = 'skipped'
            WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
          [context.key.landscapeId, context.key.versionId, document.sourceDocumentId],
        )
      })
      skipped += 1
      continue
    }
    const unknown = new Set<string>()
    let remapped = remapDocumentUrls(transformForKind(document.kind, plain), map, unknown) as Record<string, unknown>
    if (unknown.size && (document.kind === 'registry' || document.kind === 'registry-shard' || document.kind === 'registry-inbox')) {
      // A registry entry naming a DiagramDoc the cut did not ALLOW-LIST: a
      // `claimed` row of the cut (pinned at the request) becomes the lazy
      // DiagramDoc it is; an id the cut did not know at all had no chunk the
      // cut could see and becomes a lazy DiagramDoc with NO pin, forked from
      // its registry row on first open. Never pinned now: a chunk read at job
      // time is a state after the request.
      const late = [...new Set([...unknown].map((url) => metaDocumentIdOf(url)).filter((id): id is string => Boolean(id)))]
      const lateIds = late.map(() => mintCopyDocumentId(context.key))
      await context.fenced(async (client) => {
        const { rows: landed } = await client.query<{ copy_document_id: string }>(
          `INSERT INTO read_model_version_copy_documents AS document
             (landscape_id, version_id, source_document_id, kind, entity_id, copy_document_id, state)
           SELECT $1, $2, item.source_id, 'diagram', NULL, item.copy_id, 'lazy'
             FROM unnest($3::text[], $4::text[]) AS item(source_id, copy_id)
           ON CONFLICT (landscape_id, version_id, source_document_id) DO UPDATE
             SET kind = 'diagram', copy_document_id = EXCLUDED.copy_document_id, state = 'lazy'
             WHERE document.kind = 'claimed' AND document.copy_document_id IS NULL
           RETURNING document.copy_document_id`,
          [context.key.landscapeId, context.key.versionId, late, lateIds],
        )
        await claimForCopy(client, context.key, landed.map((row) => row.copy_document_id))
      })
      // The ids that landed are the ledger's, not this array's.
      for (const row of await readDocuments(context.db, context.key)) {
        if (row.copyDocumentId) map.set(row.sourceDocumentId, row.copyDocumentId)
      }
      latePinned += late.length
      unknown.clear()
      remapped = remapDocumentUrls(transformForKind(document.kind, plain), map, unknown) as Record<string, unknown>
    }
    if (unknown.size) {
      throw new VersionCopyDefectError(context.key,
        `${document.kind} ${document.sourceDocumentId} names ${unknown.size} document(s) outside the copy (${[...unknown].slice(0, 3).join(', ')})`)
    }
    const snapshot = snapshotOf(document.copyDocumentId!, remapped)
    await context.fenced(async (client) => {
      await client.query(
        `INSERT INTO automerge_storage (key, data)
         SELECT $1, $2
          WHERE NOT EXISTS (
            SELECT 1 FROM automerge_storage WHERE split_part(key, '/', 1) = $3
               AND split_part(key, '/', 2) IN ('snapshot', 'incremental'))
         ON CONFLICT (key) DO NOTHING`,
        [snapshot.key, Buffer.from(snapshot.data), document.copyDocumentId],
      )
      await client.query(
        `UPDATE read_model_version_copy_documents SET state = 'written'
          WHERE landscape_id = $1 AND version_id = $2 AND source_document_id = $3`,
        [context.key.landscapeId, context.key.versionId, document.sourceDocumentId],
      )
    })
    cloned += 1
    context.sample()
  }
  return [cloned, skipped, latePinned]
}

async function clearCopyRows(client: PoolClient, key: WorkspaceKey): Promise<void> {
  for (const table of STATIC_COLD_BUILD_TABLES) {
    await client.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [key.landscapeId, key.versionId])
  }
}

async function digestsOf(db: Queryable, key: WorkspaceKey): Promise<Partial<Record<DigestKind, ContentDigest>>> {
  const out: Partial<Record<DigestKind, ContentDigest>> = {}
  for (const kind of DIGEST_KINDS) {
    const { rows } = await db.query<{ n: string; x: string }>(digestSql(kind), [key.landscapeId, key.versionId])
    const digest = parseDigestRow(rows[0])
    if (digest) out[kind] = digest
  }
  return out
}

/** The copy's allow-list: the source's kinds under the copy's ids. A
 * `claimed`-only source document the copy does not name stays out. */
function copyAllowList(documents: readonly DocumentRow[]): Array<{ documentId: string; kind: string; entityId?: string }> {
  return documents
    .filter((document) => document.copyDocumentId && !NOT_COPIED_KINDS.has(document.kind))
    .map((document) => ({
      documentId: document.copyDocumentId!,
      kind: document.kind,
      ...(document.entityId ? { entityId: document.entityId } : {}),
    }))
}

/**
 * THE JOB (see the module header). Throws on a transient failure (the queue
 * retries: every phase resumes from the ledger), `VersionCopyDefectError` on
 * one retrying cannot fix (the queue marks the copy failed), and
 * `VersionCopyFencedError` when another attempt or a delete overtook it.
 */
export async function runVersionCopy(options: VersionCopyOptions): Promise<VersionCopyReport> {
  const { db, workspace: key } = options
  const log = options.log ?? (() => undefined)
  const started = performance.now()
  const phasesMs: Record<string, number> = {}
  const timed = async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
    const at = performance.now()
    try {
      return await work()
    } finally {
      phasesMs[phase] = Math.round((performance.now() - at) * 10) / 10
    }
  }
  const copyRow0 = await readCopyRow(db, key)
  const empty = (reason: string, attempt = 0): VersionCopyReport => ({
    workspace: key, outcome: 'not-applicable', reason, attempt,
    documents: { planned: 0, base: 0, cloned: 0, lazy: 0, skipped: 0, latePinned: 0 },
    transactions: 0, maxTransactionMs: 0, maxRowsTransactionMs: 0, publishTransactionMs: 0, digests: {},
    rows: { objects: 0, connections: 0, diagrams: 0 }, defects: 0, phasesMs, peakRssBytes: process.memoryUsage().rss,
    durationMs: performance.now() - started,
  })
  if (!copyRow0) return empty('no such copy (deleted)')
  if (copyRow0.state !== 'preparing') return empty(`the copy is ${copyRow0.state}`)
  if (copyRow0.phase === 'cutting' && !copyRow0.cutStale) {
    return { ...empty('the request is still taking its cut'), outcome: 'deferred' }
  }
  // A new attempt: every write of this run is fenced on it.
  const { rows: attemptRows } = await db.query<{ attempt: string }>(
    `UPDATE read_model_version_copies SET attempt = attempt + 1, phase = 'started', last_error = NULL
      WHERE landscape_id = $1 AND version_id = $2 AND state = 'preparing'
      RETURNING attempt::text AS attempt`,
    [key.landscapeId, key.versionId],
  )
  if (!attemptRows[0]) return empty('the copy left preparing')
  const context = new RunContext(db, key, Number(attemptRows[0].attempt))
  const copyRow = { ...copyRow0, attempt: context.attempt }
  const setPhase = (phase: string) => db.query(
    `UPDATE read_model_version_copies SET phase = $3 WHERE landscape_id = $1 AND version_id = $2 AND attempt = $4`,
    [key.landscapeId, key.versionId, phase, context.attempt],
  )

  await timed('planMs', async () => {
    await plan(context, copyRow)
    await promoteClaimedReferences(context)
  })
  await setPhase('planned')
  await options.onPhase?.('planned')
  const base = await timed('baseMs', () => copyBase(context))
  await setPhase('base-copied')
  await options.onPhase?.('base-copied')
  const [cloned, skipped, latePinned] = await timed('cloneMs', () => cloneMutable(context))
  await setPhase('cloned')
  await options.onPhase?.('cloned')

  // 4. ROWS. One connection, not pooled back on failure (its transactions
  // are the writers' own; a session left mid-transaction is destroyed).
  const documents = await readDocuments(db, key)
  const allowList = new Map<string, string[]>()
  for (const kind of BASE_ALLOW_KINDS) {
    allowList.set(kind, documents.filter((document) => document.kind === kind && document.copyDocumentId)
      .map((document) => document.copyDocumentId!))
  }
  const build = await timed('rowsMs', async () => {
    const client = await db.connect()
    let releaseWith: Error | undefined = new Error('version copy: rows session ended')
    try {
      // THE ROWS LOCK. `buildStaticRows` commits one transaction per document
      // on this client, none of which re-reads the attempt; so the whole
      // build runs under a SESSION advisory lock on the copy, taken here and
      // checked against the attempt after it is held, and the publication
      // takes the same lock (`pg_try_advisory_xact_lock`) — a superseded
      // run still building blocks the newer one's build and publication,
      // and a run that lost its attempt never starts writing. A dead session
      // releases it.
      const { rows: locked } = await client.query<{ held: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [rowsLockKey(key)])
      if (!locked[0]?.held) throw new VersionCopyBusyError(key, 'another run holds the rows lock')
      const { rows: current } = await client.query<{ attempt: string; state: string }>(
        `SELECT attempt::text AS attempt, state FROM read_model_version_copies WHERE landscape_id = $1 AND version_id = $2`,
        [key.landscapeId, key.versionId])
      if (!current[0] || Number(current[0].attempt) !== context.attempt || current[0].state !== 'preparing') {
        throw new VersionCopyFencedError(key, `attempt ${context.attempt} lost the copy before its rows phase`)
      }
      await context.fenced(async (tx) => clearCopyRows(tx, key))
      const result = await buildStaticRows({
        client: timedTransactions(client, (ms) => context.writer(ms)),
        storage: versionCopyAwareStorage(db, options.storage),
        workspace: key,
        orgId: copyRow.orgId,
        rootUrl: urlOf(copyRow.rootDocumentId),
        allowList,
        resolveTimeoutMs: options.resolveTimeoutMs,
      })
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [rowsLockKey(key)])
      releaseWith = undefined
      return result
    } finally {
      client.release(releaseWith)
    }
  })
  context.sample()
  if (build.documents.unreadable > 0 || build.documents.read === 0 || build.refusals > 0) {
    // Transient by default (a document not yet resolvable); a lost pin throws
    // its own error from the storage view.
    throw new Error(`version copy ${key.landscapeId}/${key.versionId}: the build read ${build.documents.read} document(s), `
      + `${build.documents.unreadable} unreadable, ${build.refusals} storage write(s) refused`)
  }
  await setPhase('rows-built')
  await options.onPhase?.('rows-built')

  // 5. PUBLISH, one transaction.
  let digests: Partial<Record<DigestKind, ContentDigest>> = {}
  const publish = await context.fenced(async (client) => {
    const { rows: rowsLock } = await client.query<{ held: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS held', [rowsLockKey(key)])
    if (!rowsLock[0]?.held) throw new VersionCopyBusyError(key, 'a rows phase is running')
    // Every pin still resolves (a DiagramDoc the build could not read counts
    // only `diagramDocsUnreadable`, which a lazy one without any pin — its
    // source never stored it — legitimately is).
    const lost = await lostPins(client, key)
    if (lost.length) throw new VersionCopyDefectError(key, `pinned chunk(s) lost before publication: ${lost.join(', ')}`)
    digests = await digestsOf(client, key)
    await markStaticReadModelWorkspace(client, key, VERSION_COPY_SOURCE, copyAllowList(documents))
    await client.query(
      `INSERT INTO read_model_projection_state (
         landscape_id, version_id, org_id, observed_generation, projected_generation,
         last_projected_at, last_duration_ms, projector_attached, last_projection_kind
       ) VALUES ($1, $2, $3, 1, 1, now(), 0, false, 'cold_build')
       ON CONFLICT (landscape_id, version_id) DO UPDATE SET
         org_id = EXCLUDED.org_id, observed_generation = 1, projected_generation = 1,
         last_projected_at = now(), last_duration_ms = 0, last_error_at = NULL,
         last_error_generation = NULL, last_error_code = NULL, consecutive_failures = 0,
         degraded_since = NULL, degraded_kind = NULL, degraded_error_code = NULL,
         projector_attached = false, projector_instance_id = NULL, content_digest = NULL,
         last_projection_kind = 'cold_build', updated_at = now()`,
      [key.landscapeId, key.versionId, copyRow.orgId],
    )
    // The rows were built from the copy's own documents by the cold build's
    // writers: their id sets ARE the witness's, sealed at
    // generation 1 with the build's defects.
    const sealed = await sealContentDigestsAtGeneration(client, key, 1, digests, build.defects)
    if (!sealed) throw new Error('version copy: the projection state moved under the publication')
    await markStaticEntryWatermarks(client, key)
    const { rowCount } = await client.query(
      `UPDATE versions SET status = 'active'
        WHERE landscape_id = $1 AND id = $2 AND status = $3`,
      [key.landscapeId, key.versionId, VERSION_COPY_PREPARING_STATUS],
    )
    if (!rowCount) throw new VersionCopyFencedError(key, 'the version is no longer preparing')
    // a DEEP DRAFT's merge base for the collections that have no
    // `ro_*` row to capture (`draft/deepDraft.ts`): the source ModelMeta's
    // inline groups, domains and tags AT THE REQUEST, read from its pins
    // before this transaction releases them. Published with the status, so
    // an active deep draft always has it, and the self-capture of every other
    // collection (`captureSparseDraftEntityBases`) starts with it.
    if (copyRow.mode === 'draft') {
      const metaSource = documents.find((document) => document.kind === 'model-meta')
      const meta = metaSource ? await materializePinnedDocument(client, key, metaSource.sourceDocumentId) : null
      if (!meta) throw new VersionCopyDefectError(key, 'a deep draft needs its source ModelMeta at the request for its merge base')
      const view = withMetaUrlView(meta) as { groups?: unknown; domains?: unknown; tagSnapshots?: unknown }
      await client.query(
        `UPDATE versions SET base_manifest = COALESCE(base_manifest, '{}'::jsonb) || jsonb_build_object('baseInline', $3::jsonb)
          WHERE landscape_id = $1 AND id = $2 AND kind = 'draft'`,
        [key.landscapeId, key.versionId, JSON.stringify({
          groups: view.groups ?? {}, domains: view.domains ?? {}, tagSnapshots: view.tagSnapshots ?? {},
        })],
      )
    }
    // What the copy no longer needs pinned: everything but its lazy
    // DiagramDocs. The source chunks still stored locked (KEY SHARE) first,
    // as the fork does (review round 3): a source delete racing this release
    // would otherwise keep bytes for pins this transaction is removing.
    await client.query(
      `SELECT 1 FROM automerge_storage stored
         JOIN read_model_version_copy_pins pin ON pin.key = stored.key
         JOIN read_model_version_copy_documents document
           ON document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
          AND document.source_document_id = pin.source_document_id
        WHERE pin.landscape_id = $1 AND pin.version_id = $2 AND document.state <> 'lazy'
        ORDER BY stored.key
          FOR KEY SHARE OF stored`,
      [key.landscapeId, key.versionId],
    )
    await client.query(
      `DELETE FROM read_model_version_copy_chunks kept
        USING read_model_version_copy_pins pin, read_model_version_copy_documents document
        WHERE kept.landscape_id = $1 AND kept.version_id = $2
          AND pin.landscape_id = kept.landscape_id AND pin.version_id = kept.version_id AND pin.key = kept.key
          AND document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
          AND document.source_document_id = pin.source_document_id AND document.state <> 'lazy'`,
      [key.landscapeId, key.versionId],
    )
    await client.query(
      `DELETE FROM read_model_version_copy_pins pin
        USING read_model_version_copy_documents document
        WHERE pin.landscape_id = $1 AND pin.version_id = $2
          AND document.landscape_id = pin.landscape_id AND document.version_id = pin.version_id
          AND document.source_document_id = pin.source_document_id AND document.state <> 'lazy'`,
      [key.landscapeId, key.versionId],
    )
    const counts = await client.query<{ objects: string; connections: string; diagrams: string }>(
      `SELECT (SELECT count(*) FROM ro_objects WHERE landscape_id = $1 AND version_id = $2)::text AS objects,
              (SELECT count(*) FROM ro_connections WHERE landscape_id = $1 AND version_id = $2)::text AS connections,
              (SELECT count(*) FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2)::text AS diagrams`,
      [key.landscapeId, key.versionId],
    )
    const rows = {
      objects: Number(counts.rows[0]?.objects ?? 0),
      connections: Number(counts.rows[0]?.connections ?? 0),
      diagrams: Number(counts.rows[0]?.diagrams ?? 0),
    }
    const report = {
      attempt: context.attempt, phasesMs, base, cloned, skipped, latePinned, rows,
      defects: summarizeModelDefects(build.defects), maxTransactionMs: context.maxTransactionMs,
    }
    await client.query(
      `UPDATE read_model_version_copies
          SET state = 'published', phase = 'published', published_at = now(), report = $3::jsonb
        WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId, JSON.stringify(report)],
    )
    return rows
  })
  await options.onPhase?.('published')
  // the copy's complete static baseline, from ITS base
  // documents (the copies `copyBase` wrote), after the publication's mark —
  // a mark resets it. Reported, never thrown: the copy is published, and an
  // unseeded workspace keeps rows rather than delete them.
  const baselineSeed = await timed('baselineSeedMs', () => seedAfterMark(db, options.storage, key, 'version-copy', {
    resolveTimeoutMs: options.resolveTimeoutMs,
  }))
  context.sample()
  const lazy = documents.filter((document) => document.state === 'lazy').length
  log(`[version-copy] ${key.landscapeId}/${key.versionId}: published (attempt ${context.attempt}, `
    + `${base} base, ${cloned} cloned, ${lazy} lazy DiagramDocs, ${publish.value.objects} objects) in `
    + `${Math.round(performance.now() - started)} ms`)
  return {
    workspace: key,
    outcome: 'published',
    reason: null,
    attempt: context.attempt,
    documents: { planned: documents.length, base, cloned, lazy, skipped, latePinned },
    transactions: context.transactions,
    maxTransactionMs: context.maxTransactionMs,
    maxRowsTransactionMs: context.maxRowsTransactionMs,
    publishTransactionMs: publish.ms,
    digests,
    rows: publish.value,
    defects: build.defects.length,
    baselineSeed,
    phasesMs,
    peakRssBytes: context.peakRss,
    durationMs: performance.now() - started,
  }
}

/** Mark a copy that cannot succeed: its version leaves `preparing` for
 * `copy-failed` (still not servable — `OWNABLE_WORKSPACES_SQL` owns `active`
 * only), the error recorded. The user deletes it; nothing is reaped behind
 * their back. */
export async function markVersionCopyFailed(db: Queryable, key: WorkspaceKey, error: string): Promise<boolean> {
  // ONE statement (review round 2, I1): the pins and kept bytes go ONLY with
  // a copy that was still preparing — never a published copy's lazy
  // DiagramDocs' (a late hand-back past maxAttempts can reach a copy another
  // attempt has just published) — and never half: a failure between separate
  // statements left a preparing copy without pins.
  const { rowCount } = await db.query(
    `WITH copy AS (
       UPDATE read_model_version_copies SET state = 'failed', phase = 'failed', last_error = left($3, 2000)
        WHERE landscape_id = $1 AND version_id = $2 AND state = 'preparing'
        RETURNING landscape_id, version_id
     ), released_pins AS (
       DELETE FROM read_model_version_copy_pins pin USING copy
        WHERE pin.landscape_id = copy.landscape_id AND pin.version_id = copy.version_id
     ), released_chunks AS (
       DELETE FROM read_model_version_copy_chunks kept USING copy
        WHERE kept.landscape_id = copy.landscape_id AND kept.version_id = copy.version_id
     )
     UPDATE versions SET status = $4
       FROM copy WHERE versions.landscape_id = copy.landscape_id AND versions.id = copy.version_id
        AND versions.status = $5`,
    [key.landscapeId, key.versionId, error, VERSION_COPY_FAILED_STATUS, VERSION_COPY_PREPARING_STATUS],
  )
  return (rowCount ?? 0) > 0
}

/** The copies still owed work (the queue's enumeration). */
export async function preparingVersionCopies(db: Queryable): Promise<WorkspaceKey[]> {
  const { rows } = await db.query<{ landscape_id: string; version_id: string }>(
    `SELECT landscape_id, version_id FROM read_model_version_copies WHERE state = 'preparing'
      ORDER BY requested_at`,
  )
  return rows.map((row) => ({ landscapeId: row.landscape_id, versionId: row.version_id }))
}

// ---------------------------------------------------------------------------
// Fork on first open

/**
 * A copy's DiagramDoc, forked before its url is handed to an editor
 * (`/api/model/diagram-meta`). The fork itself is `forkLazyCopyDocument`
 * (`versionCopyFork.ts`), which the sync server's storage adapter also runs
 * for ANY reader that loads the document first; this call only makes it
 * happen before the client asks. Returns whether it forked now.
 */
export async function ensureVersionCopyDiagram(
  repo: Repo | null,
  db: Pool,
  key: WorkspaceKey,
  docUrl: unknown,
): Promise<boolean> {
  const documentId = metaDocumentIdOf(docUrl)
  if (!documentId) return false
  const { rows } = await db.query<{ state: string }>(
    `SELECT state FROM read_model_version_copy_documents
      WHERE landscape_id = $1 AND version_id = $2 AND copy_document_id = $3
        AND state IN ('lazy', 'materialized')`,
    [key.landscapeId, key.versionId, documentId],
  )
  if (!rows[0]) return false
  const wasLazy = rows[0].state === 'lazy'
  const outcome = wasLazy ? await forkLazyCopyDocument(db, documentId) : 'forked'
  if (outcome === 'lost') throw new VersionCopyDefectError(key, `lazy DiagramDoc ${documentId} has a lost pin`)
  // THE HEAL (review round 3). A load of this id that found nothing before
  // the fork committed — a fork that failed transiently, a load through a
  // storage that does not fork — left the repo's query `unavailable` (or
  // `failed`), and automerge-repo does not ask its storage again for a cached
  // query. Evicted HERE, where the rows are known to exist: the next find
  // loads them. A query holding a document (`ready`, `loading`) is never
  // touched — its handle may carry unsaved edits.
  if (repo && outcome === 'forked') {
    const held = repo.synchronizer.docSynchronizers[documentId as DocumentId]?.query.peek()
    if (held?.state === 'unavailable' || held?.state === 'failed') await repo.removeFromCache(documentId as DocumentId)
  }
  return wasLazy && outcome === 'forked'
}

export { diagramDocFromRow } from './versionCopyFork.js'

export const summarizeVersionCopy = (report: VersionCopyReport): string =>
  `${report.workspace.landscapeId}/${report.workspace.versionId}: ${report.outcome}`
  + `${report.reason ? ` (${report.reason})` : ''}, attempt ${report.attempt}, ${Math.round(report.durationMs)} ms, `
  + `max tx ${Math.round(report.maxTransactionMs)} ms, ${report.documents.lazy} lazy DiagramDocs`
