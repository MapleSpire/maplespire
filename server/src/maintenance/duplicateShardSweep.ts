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
 * The repair of the elements held twice for the workspaces that no nightly
 * fold takes, and sooner for the others. Every {@link DUPLICATE_SHARD_SWEEP_INTERVAL_MS},
 * for each workspace this cell owns and projects, on either plane.
 *
 * It never decides that a fold may run: each fold repairs first, itself
 * (`repairBeforeFold`). So it takes no `overlay-rotation:` key, which would hold
 * back the publishes while shards are loaded; the plane's fence, and
 * `mayWrite` at each change, are enough for what it writes.
 *
 * In the usual order, two documents already in memory are read. Otherwise the
 * shards are opened, and those that were not in memory given back; then not
 * again before one of them, or the ModelMeta, has something new in storage.
 */

import type { DocHandle, DocumentId, Repo } from '@automerge/automerge-repo'
import { isDeepStrictEqual } from 'node:util'
import { cachedHandles, findReadyDocument } from '../automergeRepoCompat.js'
import { documentContentChunkFilter } from '../documentContent.js'
import { modelShardReadOrder, readMetaUrls } from '../modelMetaUrls.js'
import { fencedOn } from '../readModel/modelEpochStep.js'
import type { FencedTransaction } from '../readModel/modelEpochStore.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import { metaDocumentIdOf } from '../readModel/projectorService.js'
import type { ReleasableQueryable } from '../readModel/queryableShape.js'
import type { Queryable } from '../readModel/types.js'
import { type RepairReport, repairDuplicateShardCopies } from './duplicateShardRepair.js'
import type { ProcessExclusion } from './processExclusion.js'

export const DUPLICATE_SHARD_SWEEP_INTERVAL_MS = 10 * 60_000
/** The epoch sweep has the same period and starts with this one: it is waited for. */
const EXCLUSION_WAIT_MS = 30_000

export interface DuplicateShardSweepDeps {
  repo: Repo
  db: Queryable
  connect: () => Promise<ReleasableQueryable>
  /** The resident projector instance of the workspace, or null. */
  residentProjectorInstanceId: (key: WorkspaceKey) => string | null
  /** The static plane's fence, asked first: an ordinary projector can stay
   * resident on a workspace promoted since. */
  staticFence: (key: WorkspaceKey) => ((client: Queryable) => FencedTransaction) | null
  owns: (key: WorkspaceKey) => boolean
  isShuttingDown: () => boolean
  /** Gives back a document that the sweep brought into memory. */
  release: (documentId: string, handle: DocHandle<unknown>) => Promise<boolean>
  /** Taken for a repair only, not to see that there is none to do. */
  exclusion?: ProcessExclusion
  exclusionWaitMs?: number
  log?: (event: Record<string, unknown>) => void
}

/** What `index.ts` calls on its timer: every workspace held here, one after the
 * other; a turn that finds the previous one still running does nothing. One
 * workspace that fails does not stop the others: it is tried again next time. */
export function createDuplicateShardSweepTick(deps: DuplicateShardSweepDeps): () => Promise<void> {
  const sweep = createDuplicateShardSweep(deps)
  const failed = (error: unknown, key?: WorkspaceKey) => deps.log?.({ event: 'duplicate_shards.failed', ...key, error: String(error) })
  let running = false
  return async () => {
    if (running || deps.isShuttingDown()) return
    running = true
    try {
      const { rows } = await deps.db.query<{ landscape_id: string; id: string }>(
        'SELECT landscape_id, id FROM versions WHERE root_url IS NOT NULL ORDER BY landscape_id, id')
      for (const row of rows) {
        const key = { landscapeId: row.landscape_id, versionId: row.id }
        if (!holds(deps, key)) continue
        await sweep(key).catch((error: unknown) => failed(error, key))
      }
    } catch (error) {
      failed(error)
    } finally {
      running = false
    }
  }
}

const holds = (deps: DuplicateShardSweepDeps, key: WorkspaceKey): boolean =>
  !deps.isShuttingDown() && deps.owns(key) && (deps.residentProjectorInstanceId(key) !== null || deps.staticFence(key) !== null)

export type DuplicateShardSweepOutcome =
  | { outcome: 'not_owned' | 'not_resident' | 'busy' | 'usual_order' | 'unchanged' }
  | { outcome: 'swept'; report: RepairReport }

/** One per process: it remembers what each workspace held when it was last repaired. */
export function createDuplicateShardSweep(deps: DuplicateShardSweepDeps): (key: WorkspaceKey) => Promise<DuplicateShardSweepOutcome> {
  const repaired = new Map<string, string>()

  async function sweep(key: WorkspaceKey, opened: Set<string>): Promise<DuplicateShardSweepOutcome> {
    const mayWrite = () => !deps.isShuttingDown() && deps.owns(key)
    if (!mayWrite()) return { outcome: 'not_owned' }
    const holder = deps.residentProjectorInstanceId(key)
    const fence = deps.staticFence(key) ?? (holder ? (client: Queryable) => fencedOn(client, key, holder) : null)
    if (!fence) return { outcome: 'not_resident' }

    const { rows: [version] } = await deps.db.query<{ root_url: string }>(
      'SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2', [key.landscapeId, key.versionId])
    if (!version) return { outcome: 'not_resident' }
    const read = async (url: string) => {
      const handle = await findReadyDocument<Record<string, unknown>>(deps.repo, url)
      opened.add(handle.documentId)
      return handle.doc()
    }
    const metaUrl = (await read(version.root_url))?.modelMetaUrl
    const meta = typeof metaUrl === 'string' ? await read(metaUrl) : undefined
    const lists = [
      [readMetaUrls(meta, 'objectShardUrls') ?? [], modelShardReadOrder(meta, 'objects')],
      [readMetaUrls(meta, 'connectionShardUrls') ?? [], modelShardReadOrder(meta, 'connections')],
    ] as const
    const name = `${key.landscapeId}/${key.versionId}`
    if (lists.every(([listed, ranked]) => isDeepStrictEqual([...new Set(listed)], ranked))) {
      repaired.delete(name)
      return { outcome: 'usual_order' }
    }

    const segments = (['editsObjectShardUrls', 'editsConnectionShardUrls'] as const).flatMap((field) => readMetaUrls(meta, field) ?? [])
    const ids = [metaUrl, ...segments, ...lists.flatMap(([listed]) => listed)].map((url) => metaDocumentIdOf(url)).filter((id) => id !== null)
    // Read BEFORE the repair: what is written during it is for the next sweep.
    const { rows: arrivals } = await deps.db.query<{ id: string; last: string }>(
      `SELECT split_part(key, '/', 1) AS id, max(arrival_seq)::text AS last FROM automerge_storage
        WHERE split_part(key, '/', 1) = ANY($1::text[]) AND ${documentContentChunkFilter()} GROUP BY 1 ORDER BY 1`, [ids])
    const held = JSON.stringify(arrivals)
    if (repaired.get(name) === held) return { outcome: 'unchanged' }

    const repair = () => runRepair(key, version.root_url, fence, mayWrite, opened)
    const ran = deps.exclusion ? await deps.exclusion.runWithin(repair, deps.exclusionWaitMs ?? EXCLUSION_WAIT_MS) : { ran: true as const, value: await repair() }
    if (!ran.ran) {
      deps.log?.({ event: 'duplicate_shards.busy', ...key })
      return { outcome: 'busy' }
    }
    const report = ran.value
    if (report.moved === 0) repaired.set(name, held)
    if (report.merged + report.offered + report.unread.length > 0) deps.log?.({ event: 'duplicate_shards.repaired', ...key, ...report })
    return { outcome: 'swept', report }
  }

  async function runRepair(
    key: WorkspaceKey, rootUrl: string, fence: (client: Queryable) => FencedTransaction, mayWrite: () => boolean, opened: Set<string>,
  ): Promise<RepairReport> {
    const client = await deps.connect()
    let broken: Error | undefined
    try {
      return await repairDuplicateShardCopies({
        repo: deps.repo, rootUrl, workspace: key, db: deps.db, fenced: fence(client), mayWrite, opened,
      })
    } catch (error) {
      // Perhaps still in its transaction: destroyed, not given back.
      broken = error instanceof Error ? error : new Error(String(error))
      throw error
    } finally {
      client.release(broken)
    }
  }

  return async (key) => {
    const resident = new Set(Object.keys(cachedHandles(deps.repo)))
    const opened = new Set<string>()
    try {
      return await sweep(key, opened)
    } finally {
      const handles = cachedHandles(deps.repo)
      for (const id of opened) {
        const handle = handles[id as DocumentId]
        if (handle && !resident.has(id)) await deps.release(id, handle).catch((error: unknown) => deps.log?.({ event: 'duplicate_shards.release_failed', documentId: id, error: String(error) }))
      }
    }
  }
}
