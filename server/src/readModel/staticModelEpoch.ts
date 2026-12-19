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

import type { DocumentId, Repo } from '@automerge/automerge-repo'
import { createClaimedDocumentFromBinary } from '../rbac/docScope.js'
import type { RollLock, RollPorts } from './modelEpochRoll.js'
import { epochDocumentIdOf, sqlEpochRowStore, storageDurableHeads, type FencedTransaction } from './modelEpochStore.js'
import { epochDue, epochRowsState } from './modelEpochStep.js'
import type { WorkspaceKey } from './projector.js'
import { registerStaticReadModelDocumentsInTransaction } from './staticWorkspace.js'
import type { Queryable } from './types.js'

/**
 * the static-plane epoch — the ModelMeta EPOCH on the STATIC plane.
 *
 * The roll itself is the ordinary plane's (`rollModelEpoch`, steps S1–S8 of
 * `the model-epoch design-epoques.md` §2.4). What the static plane adds, here:
 *
 *  - it runs INSIDE the static baseline compaction pass
 *    (`staticBaselineCompactionApply.ts`), which already holds both
 *    `overlay-rotation:` keys, `model-epoch:` and the seed's key on one
 *    session, and the lifecycle lock. The roll's lock port therefore takes
 *    nothing: it reports the held key, and its `alive` is that session's;
 *  - its rows go through the pass's STATIC fence (`modelEpochFence`), never the
 *    ordinary `fencedOn`;
 *  - the allow-list SWAP ({@link swapStaticModelMeta}) before the root names
 *    the new meta: on a static workspace `resolveDurable` refuses a document
 *    the allow-list does not name, so a peer told the new URL by the root
 *    would be denied it;
 *  - the projector follows the new meta when the epoch is published
 *    (`afterPublish`), instead of at its next descriptor reload.
 *
 * Kind `meta`: a born-summary ModelMeta names no base document
 * (`performanceSeed/controlMeta.ts`), so `full` would recreate nothing more;
 * and the fold of the same pass has just rewritten the bases it touched
 * without history.
 */

/** What the compaction pass needs to know to roll (or only recover). */
export interface StaticEpochOptions {
  /** `AM_MODEL_EPOCHS=on`. Off: a roll a dead attempt left in flight is still
   * recovered (rolled forward or abandoned); nothing new is rolled. */
  enabled: boolean
  /** The period of `modelEpochConfig` (30 days by default). */
  periodDays: number
  instanceId: string
  now?: () => Date
  /** The static projector follows the repoint now
   * (`StaticDeltaProjector.followModelMetaRepoint`). A failure is logged and
   * does not undo a published epoch: the projector's own descriptor reload
   * follows it within `descriptorReloadMs`. */
  follow?: (key: WorkspaceKey) => Promise<void>
  hooks?: RollPorts['hooks']
  /** Tests only: after the allow-list swap commits, before the root changes
   * (the window the crash battery must reach). */
  afterSwap?: () => void | Promise<void>
  buildBudgetMs?: number
  log?: (event: Record<string, unknown>) => void
}

/**
 * What the pass owes the epoch: a recovery and/or a new roll (due). ONE
 * statement when the workspace has no epoch row.
 *
 * A recovery is owed for a row IN FLIGHT, or for a published epoch whose S8
 * never recorded its change hash (S8 records the hash BEFORE it writes the
 * hint, `writeSuccessorHint`). NOT, as the ordinary step does, for every
 * published epoch on every pass: `ensureSuccessorHint` resolves the
 * PREDECESSOR meta to look for its hint, and on a static workspace that
 * document is the 3-year meta this epoch exists to stop replaying. Left out: a crash
 * between the hash's record and the hint's write — the hash is recorded, the
 * hint is not (not covered by its measurement).
 */
/**
 * The static workspaces the 10-minute epoch sweep must visit (architect lens,
 * the static-plane epoch): every one with an epoch of its own (any row but the legacy one). The
 * sweep's list was the compaction allow-list and the meta-only workspaces; a
 * born-summary workspace that rolls is on neither, and nothing else forwards
 * a stale tab's late write to its superseded meta or retires it.
 * `inFlight`: a roll a dead pass left (`preparing`, `prepared`,
 * `repointing`), which the caller recovers without waiting for the daily
 * compaction slot: between the allow-list swap and the root change, the
 * projector serves the new meta while the root still names the old one.
 */
export async function staticEpochSweepWorkspaces(db: Queryable): Promise<Array<{ key: WorkspaceKey; inFlight: boolean }>> {
  const { rows } = await db.query<{ landscape_id: string; version_id: string; in_flight: boolean }>(
    `SELECT epoch.landscape_id, epoch.version_id,
            bool_or(epoch.state IN ('preparing', 'prepared', 'repointing')) AS in_flight
       FROM read_model_model_epochs epoch
       JOIN read_model_static_workspaces statik
         ON statik.landscape_id = epoch.landscape_id AND statik.version_id = epoch.version_id
      WHERE epoch.kind <> 'legacy'
      GROUP BY epoch.landscape_id, epoch.version_id
      ORDER BY epoch.landscape_id, epoch.version_id`)
  return rows.map((row) => ({ key: { landscapeId: row.landscape_id, versionId: row.version_id }, inFlight: row.in_flight === true }))
}

export async function staticEpochWork(
  db: Queryable, key: WorkspaceKey, options: StaticEpochOptions | undefined,
): Promise<{ recover: boolean; roll: boolean }> {
  if (!options) return { recover: false, roll: false }
  const rows = await epochRowsState(db, key)
  let hintOwed = false
  if (rows.published && rows.published.kind !== 'legacy') {
    const { rows: published } = await db.query<{ owed: boolean }>(
      `SELECT COALESCE(cardinality(server_change_hashes), 0) = 0 AS owed FROM read_model_model_epochs
        WHERE landscape_id = $1 AND version_id = $2 AND state = 'published'`,
      [key.landscapeId, key.versionId])
    hintOwed = published[0]?.owed === true
  }
  const recover = rows.inFlight || hintOwed
  if (!options.enabled) return { recover, roll: false }
  return { recover, roll: epochDue(key, rows, options.periodDays, (options.now ?? (() => new Date()))()).due }
}

/**
 * THE SWAP, inside the caller's fenced transaction: the new meta becomes the
 * workspace's `model-meta`, the old one `model-epoch-source` (a baseline kind
 * that stays WRITABLE, so a stale tab's late write reaches it and the epoch
 * forwarder carries it). Exactly one `model-meta` row afterwards — every reader
 * of the allow-list picks "the" meta by that kind — or the transaction throws.
 *
 * The new meta gets its projection queue row here: the storage adapter
 * enqueues a save only for a document that is ALREADY allow-listed
 * (`automergeStorage.ts`, `readModelQueueCte`), and the roll saved it before.
 * The old meta's row goes: `model-epoch-source` is not a queue kind
 * (`staticQueueKinds.ts`), and the recovery tick must not project it as a meta.
 *
 * Idempotent: the recovery of a `repointing` row runs it again.
 */
export async function swapStaticModelMeta(
  tx: Queryable, key: WorkspaceKey, oldMetaId: string, newMetaId: string,
): Promise<void> {
  if (oldMetaId === newMetaId) throw new Error(`static model epoch: the old and the new meta are the same document (${newMetaId})`)
  await registerStaticReadModelDocumentsInTransaction(tx, key, [
    { documentId: newMetaId, kind: 'model-meta' },
    { documentId: oldMetaId, kind: 'model-epoch-source' },
  ])
  await tx.query(
    `INSERT INTO read_model_static_document_queue (
       landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
     ) VALUES ($1, $2, $3, 1, 0, now())
     ON CONFLICT (landscape_id, version_id, document_id) DO NOTHING`,
    [key.landscapeId, key.versionId, newMetaId])
  await tx.query(
    `DELETE FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
    [key.landscapeId, key.versionId, oldMetaId])
  const { rows } = await tx.query<{ document_id: string }>(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
    [key.landscapeId, key.versionId])
  if (rows.length !== 1 || rows[0]!.document_id !== newMetaId) {
    throw new Error(`static model epoch: after the swap the allow-list names ${rows.length} model-meta document(s) `
      + `(${rows.map((row) => row.document_id).join(', ') || 'none'}), not exactly ${newMetaId}`)
  }
}

const sameHeads = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((head, i) => head === [...b].sort()[i])

/**
 * The roll's ports on the static plane, for a caller that HOLDS the
 * `model-epoch:` key on `sessionAlive`'s session and the lifecycle lock.
 */
export function staticEpochRollPorts(args: {
  repo: Repo
  db: Queryable
  key: WorkspaceKey
  rootUrl: string
  fenced: FencedTransaction
  /** The pass's write authority: its lock session alive and the static fence
   * still held. Checked synchronously before every document change. */
  mayWrite: () => boolean
  /** The lock session that holds `model-epoch:` (the roll's `alive`). */
  sessionAlive: () => boolean
  options: StaticEpochOptions
  /** Hands the follow to the caller, to run AFTER it gives back its
   * `overlay-rotation:` keys — never awaited under them (CI 2026-12-14,
   * measured: the follow projects the new ModelMeta, whose publish takes the
   * rotation key with a BLOCKING `pg_advisory_xact_lock`
   * (`synchronizeOverlaySegments`); awaited under the keys it waited out the
   * projector's whole 30 s ceiling, `follow` false after 30 002 ms, and a
   * compaction meanwhile was `contended`). REQUIRED (architect lens): a
   * caller holding the keys could not omit it and reintroduce the cycle. */
  deferFollow: (follow: () => Promise<void>) => void
}): RollPorts {
  const { repo, db, key, rootUrl, fenced, options } = args
  // The key is held by the caller for the whole roll: nothing to take, nothing
  // to give back. `acquired` only while that session is alive.
  const lock: RollLock = {
    acquire: async () => (args.sessionAlive() ? 'acquired' : 'unknown'),
    release: async () => undefined,
    alive: args.sessionAlive,
  }
  return {
    repo: repo as RollPorts['repo'],
    key,
    rootUrl,
    instanceId: options.instanceId,
    rows: sqlEpochRowStore(fenced, key),
    lock,
    createFromBinary: (binary) => createClaimedDocumentFromBinary(repo, key, rootUrl, binary),
    verifyDurable: async (expected) => {
      for (const { documentId, heads } of expected) {
        const durable = await storageDurableHeads(db, String(documentId as DocumentId))
        if (!durable || !sameHeads(durable, heads)) return false
      }
      return true
    },
    mayWrite: args.mayWrite,
    beforeRepoint: async ({ oldMetaUrl, newMetaUrl }) => {
      await fenced((tx) => swapStaticModelMeta(tx, key, epochDocumentIdOf(oldMetaUrl), epochDocumentIdOf(newMetaUrl)))
      await options.afterSwap?.()
    },
    afterPublish: async ({ epochNo, newMetaUrl }) => {
      const follow = options.follow
      if (!follow) return
      const run = async () => {
        try {
          await follow(key)
        } catch (error) {
          options.log?.({ event: 'model_epoch.static.follow_failed', alert: true, epochNo, metaUrl: newMetaUrl,
            landscapeId: key.landscapeId, versionId: key.versionId, error: error instanceof Error ? error.message : String(error) })
        }
      }
      args.deferFollow(run)
    },
    successorHintRecorded: async (epochNo) => {
      const { rows } = await db.query<{ recorded: boolean }>(
        `SELECT COALESCE(cardinality(server_change_hashes), 0) > 0 AS recorded FROM read_model_model_epochs
          WHERE landscape_id = $1 AND version_id = $2 AND epoch_no = $3`,
        [key.landscapeId, key.versionId, epochNo])
      return rows[0]?.recorded === true
    },
    hooks: options.hooks,
    log: options.log,
    buildBudgetMs: options.buildBudgetMs,
  }
}
