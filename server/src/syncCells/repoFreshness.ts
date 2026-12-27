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

import * as A from '@automerge/automerge'
import {
  isValidAutomergeUrl,
  type DocHandle,
  type DocumentId,
  type Repo,
} from '@automerge/automerge-repo'
import { cachedHandles, findReadyDocument } from '../automergeRepoCompat.js'
import type { AutomergeResidencyLeases } from '../automergeResidency.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { Queryable } from '../readModel/types.js'
import { readMetaUrl } from '../modelMetaUrls.js'

/** Bound on reading ONE root again: workspaces are admitted in small batches,
 * so a read that never ends would hold back the others of its batch. Past it
 * this workspace is refused, and the next reconcile pass tries again. */
const ROOT_READ_TIMEOUT_MS = 10_000

/** The primary pool sets no statement timeout, so a read may never end, and it
 * keeps its client. While one is pending, another is not asked for: the
 * workspace is refused at once. Past this age it is given up for lost, and the
 * root is asked for once more. Never a third: lost reads would take the pool's
 * clients one by one. The workspace is then refused until one of the two ends. */
const ROOT_READ_LOST_MS = 60_000
const ROOT_READS_MAX = 2

/** The pending reads of each resident root, by when they began. */
const rootReads = new WeakMap<DocHandle<unknown>, Set<{ since: number }>>()

/** A save the fence refuses is not tried again by the Repo or the adapter, and
 * the lease is published only after this refresh. What storage lacks is
 * therefore flushed on this schedule: until one flush is accepted, or the
 * schedule ends, which is logged. */
const ROOT_CATCH_UP_DELAYS_MS = [250, 1_000, 2_000, 5_000, 15_000, 30_000, 30_000, 30_000]
const rootCatchUps = new WeakMap<DocHandle<unknown>, NodeJS.Timeout>()

function saveWhatStorageLacks(repo: Repo, handle: DocHandle<unknown>, attempt = 0): void {
  clearTimeout(rootCatchUps.get(handle))
  const delay = ROOT_CATCH_UP_DELAYS_MS[attempt]
  if (delay === undefined) {
    console.warn(`[sync-cell] root ${handle.documentId}: changes held here are still not saved`)
    return
  }
  const timer = setTimeout(() => {
    repo.flush([handle.documentId]).catch(() => {
      // Unless a later refresh of this root has started its own.
      if (rootCatchUps.get(handle) === timer) saveWhatStorageLacks(repo, handle, attempt + 1)
    })
  }, delay)
  timer.unref()
  rootCatchUps.set(handle, timer)
}

/**
 * Bring what is durable into a RESIDENT root, in place. A cell keeps
 * a root while another one changes it — a registry shard added, a summary
 * promotion, a head rotation — and serving, copying, merging or garbage
 * collecting from the old one loses what it does not name.
 *
 * IN PLACE and not evicted like the children: `startAutomergeSync` keeps the
 * boot root's handle, and a listener on it, for the life of the process.
 *
 * MERGED and not replaced. A change that is only in this memory may still become
 * durable, or be answered for: a save in flight, one the adapter tries again
 * after a ceiling, one a server operation has yet to flush. Replaced, it would
 * be missing here once durable; or the flush would find nothing to save and
 * resolve. The other side of it: a change the fence refused stays, as it did
 * before, and goes to storage once the lease is published.
 *
 * `loadDoc` records the heads of STORAGE, so a root that held nothing more is
 * not saved again, and one that did is. A read that ends past its bound is
 * merged too: an older root adds nothing.
 */
async function refreshResidentRoot(repo: Repo, handle: DocHandle<unknown>, timeoutMs: number): Promise<void> {
  const storage = repo.storageSubsystem
  if (!storage) return
  const now = Date.now()
  const pending = rootReads.get(handle) ?? new Set()
  const ages = [...pending].map(({ since }) => now - since)
  if (ages.length >= ROOT_READS_MAX || ages.some((age) => age < ROOT_READ_LOST_MS)) {
    throw new Error(`still being read after ${Math.max(...ages)} ms (${ages.length} pending)`)
  }
  const mine = { since: now }
  rootReads.set(handle, pending.add(mine))
  const read = storage.loadDoc<unknown>(handle.documentId).then((durable) => {
    // Nothing stored: nothing is newer than what this process holds.
    if (!durable) return
    const stored = A.getHeads(durable)
    handle.update((held) => (A.getHeads(held).length ? A.merge(held, durable) : durable))
    if (A.getHeads(handle.fullDoc()).join() !== stored.join()) saveWhatStorageLacks(repo, handle)
  })
  const settled = () => { pending.delete(mine) }
  read.then(settled, settled)
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([read, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`not read within ${timeoutMs} ms`)), timeoutMs)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** Forget what a former/standby generation holds of a workspace: its cached
 * documents are dropped, and the next access reloads them from shared durable
 * storage; its root, when resident, is read again in place. Throws when that
 * read fails or does not end: the caller must not admit the workspace. A root
 * read in part adds what was read; one that storage does not have stays as is. */
export async function evictWorkspaceDocumentCache(
  repo: Repo,
  db: Queryable,
  workspace: WorkspaceKey,
  /** Optional, but pass it whenever one exists. This is the second eviction
   * path in the process, and components that track document residency —
   * `WorkspaceDocIndex` above all — learn a watcher was orphaned only through
   * these listeners. An eviction nobody announces is one nobody can repair. */
  residency?: Pick<AutomergeResidencyLeases, 'notifyBeforeEvict' | 'forgetAmbientListener'> | null,
  options: { rootReadTimeoutMs?: number } = {},
): Promise<number> {
  // ONE read of the O(n) getter, then indexed locally. The cache is the
  // required authority here: this key list is what the SQL below filters the
  // durable mapping by, so a document missing from it is a document this
  // failover silently declines to evict.
  const handles = cachedHandles(repo)
  const cachedDocumentIds = Object.keys(handles)
  if (cachedDocumentIds.length === 0) return 0

  // A performance workspace can own tens of thousands of diagrams while a
  // standby normally retains only a handful of handles. Filter the durable
  // mapping by the process-local cache instead of transferring every workspace
  // document id just to discard almost all of them in JavaScript. The version's
  // root comes along, on every row, and alone when nothing else is cached: a
  // takeover asks the shared pool for as few clients as it can.
  const { rows } = await db.query<{ root_url: string; document_id: string | null }>(
    `SELECT version.root_url, mapping.document_id
     FROM versions version
     LEFT JOIN automerge_document_workspace mapping
       ON mapping.landscape_id = version.landscape_id
      AND mapping.version_id = version.id
      AND mapping.document_id = ANY($3::text[])
      AND mapping.document_id <> regexp_replace(version.root_url, '^automerge:', '')
     WHERE version.landscape_id = $1 AND version.id = $2`,
    [workspace.landscapeId, workspace.versionId, cachedDocumentIds],
  )
  let evicted = 0
  for (const { document_id: documentId } of rows) {
    const handle = documentId ? handles[documentId as DocumentId] : undefined
    if (!documentId || !handle) continue
    // Ownership admission must not wait for a speculative standby handle to
    // finish its 60s Repo load timeout. It has no authority to persist, and a
    // later load completion is irrelevant once it is detached from the cache.
    // Detaching the persistence listener also prevents DocHandle.unload() from
    // saving A.init() over the durable document (automerge-repo 2.5.6).
    handle.removeAllListeners('heads-changed')
    // Before the handle goes, not after: a listener's whole job is to react
    // while the document it was watching still exists.
    residency?.notifyBeforeEvict(documentId, handle)
    // This path drops the handle without running the census, so the sweep's
    // ambient marker has to go with it.
    residency?.forgetAmbientListener(documentId)
    // Unconditionally — do not branch on `handle.state`: it is `ready` or
    // `deleted` and nothing else (a document that has not received a byte still
    // reads `ready`). Detaching instead of removing would leave the document
    // CACHED but unregistered from the sync layer, invisible to every later
    // `find()`, which is the one state that makes `syncedHandle` lie.
    await repo.removeFromCache(documentId as DocumentId)
    evicted += 1
  }
  // LAST: a changed root makes its listeners walk the workspace again, and that
  // walk must not find the children dropped above.
  const rootUrl = rows[0]?.root_url
  const root = rootUrl ? handles[documentIdOf(rootUrl) as DocumentId] : undefined
  if (root) {
    await refreshResidentRoot(repo, root, options.rootReadTimeoutMs ?? ROOT_READ_TIMEOUT_MS).catch((cause: unknown) => {
      throw new Error(`root of ${workspace.landscapeId}/${workspace.versionId}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    })
  }
  return evicted
}

interface RootLike {
  modelUrl?: string
  modelMetaUrl?: string
  registrySummaryOnly?: boolean
}

interface ModelMetaLike {
  editsObjectShardUrl?: string
  editsConnectionShardUrl?: string
}

export interface WorkspaceFailoverPrewarmResult {
  rootUrl: string | null
  documentIds: string[]
  modelKind: 'static-sharded' | 'non-static-deferred' | 'sharded-deferred' | 'monolith-deferred' | 'empty'
}

type ResolveDocument = (url: string) => Promise<unknown>

const documentIdOf = (url: string): string => url.replace(/^automerge:/, '').split('?')[0]

async function mappedWorkspaceDocumentIds(
  db: Queryable,
  workspace: WorkspaceKey,
  urls: string[],
): Promise<Set<string>> {
  const documentIds = [...new Set(urls.map(documentIdOf))]
  if (documentIds.length === 0) return new Set()
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT document_id
     FROM automerge_document_workspace
     WHERE landscape_id = $1 AND version_id = $2
       AND document_id = ANY($3::text[])`,
    [workspace.landscapeId, workspace.versionId, documentIds],
  )
  return new Set(rows.map(({ document_id: documentId }) => documentId))
}

/**
 * Materialize the small mutable control chain a transferred workspace will
 * immediately synchronize: root -> ModelMeta -> current object/connection
 * overlays. The ownership coordinator awaits this hook before publishing the
 * lease locally, so a reconnect storm never becomes the operation that cold
 * loads and merges those write heads.
 *
 * Child references are checked against the durable workspace scope before
 * loading. A corrupt/cross-workspace pointer therefore fails admission instead
 * of warming data that this cell is not authorized to serve.
 */
export async function prewarmWorkspaceFailoverDocuments(
  repo: Repo,
  db: Queryable,
  workspace: WorkspaceKey,
  resolveDocument: ResolveDocument = async (url) => {
    const handle = await findReadyDocument(repo, url)
    return handle.doc()
  },
): Promise<WorkspaceFailoverPrewarmResult> {
  // Consult the cheap relational registry first. Opening even a small root can
  // decode years of Automerge history; doing that for every ordinary workspace
  // made partition readiness depend on unrelated cold data.
  const { rows } = await db.query<{ root_url: string }>(
    `SELECT version.root_url
     FROM versions version
     JOIN read_model_static_workspaces static_workspace
       ON static_workspace.landscape_id = version.landscape_id
      AND static_workspace.version_id = version.id
     WHERE version.id = $1 AND version.landscape_id = $2`,
    [workspace.versionId, workspace.landscapeId],
  )
  if (rows.length === 0) {
    return { rootUrl: null, documentIds: [], modelKind: 'non-static-deferred' }
  }
  const rootUrl = rows[0]?.root_url
  if (!rootUrl || !isValidAutomergeUrl(rootUrl)) {
    throw new Error('workspace has no valid root document to prewarm')
  }

  const loaded = [documentIdOf(rootUrl)]
  const root = (await resolveDocument(rootUrl)) as RootLike | undefined
  if (!root) throw new Error('workspace root was unavailable during failover prewarm')

  if (root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)) {
    // The static/server-rendered enterprise format has bounded overlay heads.
    // A regular sharded workspace can still carry a large client-side model
    // history, so treating every sharded root as bounded caused unrelated
    // workspaces to introduce >100 ms decode stalls during partition takeover.
    if (root.registrySummaryOnly !== true) {
      return { rootUrl, documentIds: loaded, modelKind: 'sharded-deferred' }
    }
    const metaUrl = root.modelMetaUrl
    const mappedMeta = await mappedWorkspaceDocumentIds(db, workspace, [metaUrl])
    if (!mappedMeta.has(documentIdOf(metaUrl))) {
      throw new Error('workspace ModelMeta is outside its durable document scope')
    }
    const meta = (await resolveDocument(metaUrl)) as ModelMetaLike | undefined
    if (!meta) throw new Error('workspace ModelMeta was unavailable during failover prewarm')
    loaded.push(documentIdOf(metaUrl))

    const writeHeadUrls = [readMetaUrl(meta, 'editsObjectShardUrl'), readMetaUrl(meta, 'editsConnectionShardUrl')]
      .filter((url): url is string => typeof url === 'string' && isValidAutomergeUrl(url))
    const mappedHeads = await mappedWorkspaceDocumentIds(db, workspace, writeHeadUrls)
    for (const url of writeHeadUrls) {
      if (!mappedHeads.has(documentIdOf(url))) {
        throw new Error('workspace write head is outside its durable document scope')
      }
    }
    // Sequential resolution deliberately bounds load/Automerge decode work in
    // one event-loop turn during multi-workspace partition admission.
    for (const url of writeHeadUrls) {
      await resolveDocument(url)
      loaded.push(documentIdOf(url))
    }
    return { rootUrl, documentIds: loaded, modelKind: 'static-sharded' }
  }

  // A legacy monolith can be arbitrarily large. Eagerly decoding every cold
  // monolith assigned to a partition made an unrelated hot workspace wait for
  // seconds during takeover. The scalable sharded path above is bounded; keep
  // legacy data on-demand after its per-workspace lease is exposed.
  if (root.modelUrl && isValidAutomergeUrl(root.modelUrl)) {
    return { rootUrl, documentIds: loaded, modelKind: 'monolith-deferred' }
  }

  return { rootUrl, documentIds: loaded, modelKind: 'empty' }
}
