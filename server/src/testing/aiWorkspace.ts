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

import {
  Repo, type Chunk, type DocHandle, type DocumentId, type StorageAdapterInterface, type StorageKey,
} from '@automerge/automerge-repo'
import type { Doc } from '@automerge/automerge'
import * as A from '@automerge/automerge'
import type { Pool } from 'pg'
import { ModelSession } from '../ai/core/modelOps.js'
import type { AiToolCtx } from '../ai/core/toolContext.js'
import { holdsHeads } from '../automergeHeads.js'
import { cachedHandles } from '../automergeRepoCompat.js'
import { StaleSyncCellWriteError } from '../automergeStorageErrors.js'
import { evictWorkspaceDocumentCache } from '../syncCells/repoFreshness.js'

/** A small workspace over a storage that can refuse, for the AI write tools. */

export const workspace = { landscapeId: 'landscape', versionId: 'version' }

/** Shared durable storage. `held`: does this cell still hold the workspace? */
export class FencedMemoryStorage implements StorageAdapterInterface {
  readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()
  held = true
  refused = 0
  beforeLoad: ((documentId: string) => Promise<void>) | null = null

  async load(key: StorageKey) { return this.entries.get(key.join('/'))?.data.slice() }
  async save(key: StorageKey, data: Uint8Array) {
    if (!this.held) {
      this.refused += 1
      throw new StaleSyncCellWriteError('content', 'ownership-unavailable', key[0]!)
    }
    this.entries.set(key.join('/'), { key: [...key], data: data.slice() })
  }
  async remove(key: StorageKey) { this.entries.delete(key.join('/')) }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    await this.beforeLoad?.(prefix[0]!)
    return [...this.entries.values()].filter(({ key }) => prefix.every((part, i) => key[i] === part))
      .map(({ key, data }) => ({ key: [...key], data: data.slice() }))
  }
  async removeRange(prefix: StorageKey) {
    for (const [text, { key }] of this.entries) if (prefix.every((part, i) => key[i] === part)) this.entries.delete(text)
  }
}

const entity = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'system', name, tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  position: { x: 0, y: 0 }, size: { width: 160, height: 100 }, ...extra,
})

export type Shape = 'monolith' | 'sharded'

export async function openAiWorkspace(shape: Shape, saveDebounceRate = 60_000) {
  const storage = new FencedMemoryStorage()
  const repo = new Repo({ storage, network: [], saveDebounceRate })
  const model = {
    objects: {
      s1: entity('s1', 'Payments', { tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'] }),
      s2: entity('s2', 'CRM'), s3: entity('s3', 'Ledger'),
    },
    connections: { c1: { id: 'c1', fromId: 's1', toId: 's2', label: 'syncs', type: 'solid', kind: 'direct',
      technologyUsages: { u1: { id: 'u1', technologyId: 'tech-1', catalogRevision: 1, snapshot: { schemaVersion: 1, name: 'REST' } } } } },
  }
  const inline = {
    groups: { g1: { id: 'g1', name: 'Core', color: '#111111', objectIds: ['s1'], tagAssignments: {}, tagOrder: [], autoSize: true } },
    domains: { m1: { id: 'm1', name: 'Commerce', color: '#f59e0b' } },
    tagSnapshots: {},
    decisionRecords: { a1: { id: 'a1', number: 1, title: 'Use events', summary: '', status: 'approved', author: 'x',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', content: '', related: [], history: [] },
      a2: { id: 'a2', number: 2, title: 'Use cron', summary: '', status: 'proposed', author: 'x',
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', content: '', related: [], history: [] } },
  }
  const diagram = (name: string, objectIds: string[]) => repo.create<Record<string, unknown>>({
    name, type: 'context', objectIds, connectionIds: ['c1'], groupIds: ['g1'], layouts: {}, objectScopes: {}, flows: {}, checkpoints: [],
    comments: { k1: { id: 'k1', diagramId: 'D1', type: 'question', text: '?', position: { x: 0, y: 0 }, author: 'b',
      createdAt: '2026-01-01T00:00:00Z', resolved: false, pinned: false, replies: [] } },
  })
  const [d1, d2] = [diagram('One', ['s1', 's2']), diagram('Two', ['s1', 's2'])]
  const stub = (id: string, name: string, doc: DocHandle<unknown>) => ({
    id, name, type: 'context', docUrl: doc.url, objectIds: ['s1', 's2'], connectionIds: ['c1'], groupIds: ['g1'],
  })
  const registry = repo.create({ diagrams: { D1: stub('D1', 'One', d1), D2: stub('D2', 'Two', d2) } })
  const pointers = shape === 'monolith'
    ? { modelUrl: repo.create({ ...model, ...inline }).url }
    : { modelMetaUrl: repo.create({
        objectShardUrls: [repo.create({ objects: model.objects }).url],
        connectionShardUrls: [repo.create({ connections: model.connections }).url],
        deletedObjectIds: [], deletedConnectionIds: [], ...inline,
      }).url }
  const root = repo.create({ ...pointers, shardUrls: [registry.url] })
  await repo.flush()

  const rootUrl = root.url
  const ctx = (over: Partial<AiToolCtx> = {}): AiToolCtx => ({
    repo, db: null as unknown as Pool, identity: null, workspace, rootUrl, canWrite: true, orgId: 'org', userId: null,
    userLabel: 'AI', session: new ModelSession(repo, rootUrl), ...over,
  })
  const heads = () => new Map(Object.values(cachedHandles(repo)).map((h) => [h.documentId, A.getHeads(h.doc() as Doc<unknown>)]))
  const cold = () => new Repo({ storage, network: [], saveDebounceRate: 60_000 })
  /** The documents whose newest state here is not in storage. */
  async function notStored(): Promise<DocumentId[]> {
    const reader = cold()
    const missing: DocumentId[] = []
    for (const [id, wanted] of heads()) {
      const stored = await reader.find<unknown>(id, { signal: AbortSignal.timeout(2_000) }).catch(() => null)
      if (!stored || !holdsHeads(stored.doc() as Doc<unknown>, wanted)) missing.push(id)
    }
    return missing
  }
  /** What a cell does when it takes the workspace back (`index.ts`, `onOwnershipAcquired`). */
  const refresh = () => evictWorkspaceDocumentCache(repo, {
    query: async (_sql: string, params: unknown[]) => ({
      rows: (params[2] as string[]).filter((id) => id !== root.documentId).map((document_id) => ({ document_id, root_url: rootUrl })),
    }),
  } as never, workspace)
  return { storage, repo, ctx, heads, notStored, refresh, d1, d2, rootUrl }
}
