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

import type {
  CachedConnectionRecord,
  CachedConnectionInput,
  CachedDiagramRenderRecord,
  CachedDiagramManifestInput,
  ModelCacheEvictionResult,
  CachedModelEntityInput,
  CachedModelEntityRecord,
  ModelCacheOfflineDownloadCheckpoint,
  ModelCacheWorkspaceMeta,
  OfflineDownloadStatus,
  OfflineCoverage,
} from './idbSchema'

export interface ModelCachePage<T> {
  items: T[]
  nextCursor: string | null
  generation: number
  coverage: OfflineCoverage
  total?: number
}

export interface ModelCacheEntities {
  /** The active generation's coverage. A 'working-set' generation holds explorer
   *  PLACEHOLDER payloads (server.ts cacheExplorerWorkingSet: empty properties,
   *  zero size, grey groups) — never hand those to an editor. */
  coverage: OfflineCoverage
  entities: CachedModelEntityRecord['payload'][]
  connections: CachedConnectionRecord['connection'][]
}

export interface ModelCacheSearchItem extends CachedModelEntityRecord {
  matchKind: 'exact' | 'prefix' | 'contains'
}

export interface ModelCacheConnectionPage {
  items: CachedConnectionRecord[]
  nextCursor: string | null
  generation: number
  coverage: OfflineCoverage
  total: number
}

export interface ModelCacheDependencyPeer {
  peerId: string
  peer: CachedModelEntityRecord | null
  representativeConnection: CachedConnectionRecord
  connectionCount: number
  directCount: number
  lowerCount: number
}

export interface ModelCacheDependencyPage {
  items: ModelCacheDependencyPeer[]
  nextCursor: string | null
  totalPeers: number
  totalConnections: number
  generation: number
  coverage: OfflineCoverage
}

export interface ModelCacheViewerLevel {
  ancestors: CachedModelEntityRecord[]
  /** `childCount` here is an expand flag (0 or 1: has C4 children), not a
   * count — the server's is capped at 1 000 for the same reason. */
  objects: CachedModelEntityRecord[]
  connections: CachedConnectionRecord[]
  nextCursor: string | null
  totalObjects: number
  connectionsTruncated: boolean
  generation: number
  coverage: OfflineCoverage
}

/** one card of the Diagrams page, answered by the complete copy. */
export interface ModelCacheDiagramListItem {
  id: string
  name: string
  type: string
  domainId?: string
  parentObjectId?: string
  objectCount: number
  connectionCount: number
  groupCount: number
  previewObjectIds: string[]
  previewObjectTypes: string[]
}

/**
 * a page of the Diagrams page from the complete offline copy.
 * `listable` is the whole claim: the active generation is a COMPLETE copy
 * (`coverage 'full'`) whose every manifest carries its list metadata. When it
 * is false the page is empty and says nothing about the model — the caller
 * falls back to its partial window.
 */
export interface ModelCacheDiagramListPage {
  listable: boolean
  items: ModelCacheDiagramListItem[]
  nextCursor: string | null
  total: number
  generation: number
  coverage: OfflineCoverage
  /** When the copy was promoted (epoch ms), if known. */
  completedAt?: number
  /** The copy is known not to match the server any more. */
  outdated?: true
  /** Of the request's `probeIds`, those the copy holds (whatever the filter):
   * lets the page count the cards it has that the copy does not. */
  probePresent: string[]
}

/** one diagram's manifest from the complete copy (an offline open). */
export interface ModelCacheDiagramManifest {
  coverage: OfflineCoverage
  generation: number
  manifest: CachedDiagramManifestInput | null
}

export type ModelReadCacheRequest =
  | { id: number; op: 'activateGeneration'; workspaceKey: string; generation: number; serverGeneration: number; coverage: OfflineCoverage; pinned?: boolean; preserveFull?: boolean }
  | { id: number; op: 'beginOfflineDownload'; workspaceKey: string; serverGeneration: number; mark?: string; baseServerGeneration?: number; pinned: boolean; ownerId: string }
  | { id: number; op: 'upsertObjects'; workspaceKey: string; generation: number; items: CachedModelEntityInput[]; assumeAbsent?: boolean; downloadCheckpoint?: ModelCacheOfflineDownloadCheckpoint }
  | { id: number; op: 'upsertConnections'; workspaceKey: string; generation: number; items: CachedConnectionInput[]; assumeAbsent?: boolean; downloadCheckpoint?: ModelCacheOfflineDownloadCheckpoint }
  | { id: number; op: 'upsertDiagramManifests'; workspaceKey: string; generation: number; items: CachedDiagramManifestInput[]; downloadCheckpoint?: ModelCacheOfflineDownloadCheckpoint }
  | { id: number; op: 'queryChildren'; workspaceKey: string; parentId: string | null; limit: number; after?: string | null }
  | { id: number; op: 'searchObjects'; workspaceKey: string; query: string; limit: number; after?: string | null }
  | { id: number; op: 'queryConnections'; workspaceKey: string; query?: string; domainId?: string | null; sortBy?: 'name' | 'sender' | 'receiver' | 'diagrams' | 'flows'; sortAsc?: boolean; limit: number; after?: string | null }
  | { id: number; op: 'queryDependencyPeers'; workspaceKey: string; focusId: string; direction: 'incoming' | 'outgoing'; search?: string; globalSearch?: string; domainId?: string | null; limit: number; after?: string | null }
  | { id: number; op: 'queryViewerLevel'; workspaceKey: string; parentId?: string | null; query?: string; domainIds?: string[]; limit: number; connectionLimit: number; after?: string | null }
  | { id: number; op: 'queryDiagramList'; workspaceKey: string; query?: string; type?: string | null; domainId?: string | null; limit: number; after?: string | null; probeIds?: string[] }
  | { id: number; op: 'getDiagramManifest'; workspaceKey: string; diagramId: string }
  | { id: number; op: 'listDiagramManifestIds'; workspaceKey: string }
  | { id: number; op: 'deleteEntities'; workspaceKey: string; generation?: number; objectIds?: string[]; connectionIds?: string[]; diagramIds?: string[]; dropRenders?: boolean }
  | { id: number; op: 'commitServerGeneration'; workspaceKey: string; serverGeneration: number; activeGeneration: number }
  | { id: number; op: 'announceIncrement'; workspaceKey: string; activeGeneration: number; from: number; readMark: string | undefined; readUpTo: number; mark?: string }
  | { id: number; op: 'dropReplacedCopies'; workspaceKey: string }
  | { id: number; op: 'markCopyOutdated'; workspaceKey: string; activeGeneration: number }
  | { id: number; op: 'documentsPublished'; workspaceKey: string; stage: string }
  | { id: number; op: 'putDiagramRender'; record: CachedDiagramRenderRecord }
  | { id: number; op: 'getDiagramRender'; workspaceKey: string; diagramId: string; generation?: number; allowLatest?: boolean }
  | { id: number; op: 'buildDiagramRender'; workspaceKey: string; diagramId: string }
  | { id: number; op: 'getEntities'; workspaceKey: string; ids: string[]; connectionIds: string[] }
  | { id: number; op: 'setOfflineDownloadState'; workspaceKey: string; ownerId: string; status: Exclude<OfflineDownloadStatus, 'running'>; errorCode?: string; errorMessage?: string }
  | { id: number; op: 'completeOfflineDownload'; workspaceKey: string; ownerId: string; generation: number }
  | { id: number; op: 'discardOfflineDownload'; workspaceKey: string; keepJob?: true }
  | { id: number; op: 'setWorkspacePolicy'; workspaceKey: string; pinned: boolean }
  | { id: number; op: 'evictDerived'; bytesToFree: number; protectWorkspaceKey?: string; maxGenerations?: number }
  | { id: number; op: 'storageStatus'; workspaceKey?: string }
  | { id: number; op: 'clearWorkspace'; workspaceKey: string }
  | { id: number; op: 'cancel'; targetId: number }

export type ModelReadCacheCommand = Exclude<ModelReadCacheRequest, { op: 'cancel' }>
export type ModelReadCacheCommandInput = ModelReadCacheCommand extends infer Command
  ? Command extends { id: number }
    ? Omit<Command, 'id'>
    : never
  : never

export type ModelReadCacheResponse =
  | { id: number; ok: true; result: unknown; durationMs: number; rowsRead: number }
  | { id: number; ok: false; error: string; errorCode?: string; durationMs: number; rowsRead: number }

export interface ModelReadCacheApi {
  activateGeneration(input: Omit<Extract<ModelReadCacheCommand, { op: 'activateGeneration' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  /** The returned `offlineDownload.generation` is the key to write the rows
   * under, never the server's generation. */
  beginOfflineDownload(input: Omit<Extract<ModelReadCacheCommand, { op: 'beginOfflineDownload' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  upsertObjects(input: Omit<Extract<ModelReadCacheCommand, { op: 'upsertObjects' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ count: number }>
  upsertConnections(input: Omit<Extract<ModelReadCacheCommand, { op: 'upsertConnections' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ count: number }>
  upsertDiagramManifests(input: Omit<Extract<ModelReadCacheCommand, { op: 'upsertDiagramManifests' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ count: number }>
  queryChildren(input: Omit<Extract<ModelReadCacheCommand, { op: 'queryChildren' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCachePage<CachedModelEntityRecord>>
  searchObjects(input: Omit<Extract<ModelReadCacheCommand, { op: 'searchObjects' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCachePage<ModelCacheSearchItem>>
  queryConnections(input: Omit<Extract<ModelReadCacheCommand, { op: 'queryConnections' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheConnectionPage>
  queryDependencyPeers(input: Omit<Extract<ModelReadCacheCommand, { op: 'queryDependencyPeers' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheDependencyPage>
  queryViewerLevel(input: Omit<Extract<ModelReadCacheCommand, { op: 'queryViewerLevel' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheViewerLevel>
  queryDiagramList(input: Omit<Extract<ModelReadCacheCommand, { op: 'queryDiagramList' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheDiagramListPage>
  getDiagramManifest(input: Omit<Extract<ModelReadCacheCommand, { op: 'getDiagramManifest' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheDiagramManifest>
  /** The diagram ids of the ACTIVE generation's manifests (a static-plane
   * `reset scope 'diagrams'` refresh diffs against them). */
  listDiagramManifestIds(input: Omit<Extract<ModelReadCacheCommand, { op: 'listDiagramManifestIds' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ generation: number; ids: string[] }>
  deleteEntities(input: Omit<Extract<ModelReadCacheCommand, { op: 'deleteEntities' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ objectsDeleted: number; connectionsDeleted: number; diagramsDeleted: number }>
  commitServerGeneration(input: Omit<Extract<ModelReadCacheCommand, { op: 'commitServerGeneration' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  /** Before the rows of an increment are written, says which point of the
   * server's history they come from. `accepted: false` = the copy has been
   * replaced, flagged, advanced past `from`, or given another mark than
   * `readMark` since: nothing may be written. */
  announceIncrement(input: Omit<Extract<ModelReadCacheCommand, { op: 'announceIncrement' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ accepted: boolean }>
  /** Deletes every row of the workspace that belongs neither to the active
   * copy nor to the current download. */
  dropReplacedCopies(input: Omit<Extract<ModelReadCacheCommand, { op: 'dropReplacedCopies' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ dropped: number[] }>
  /** Flags the complete copy stored under `activeGeneration`, if it is still
   * the active one (`marked: false` = another tab has replaced it). */
  markCopyOutdated(input: Omit<Extract<ModelReadCacheCommand, { op: 'markCopyOutdated' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ marked: boolean }>
  /** The DiagramDocs of `stage` are in place. */
  documentsPublished(input: Omit<Extract<ModelReadCacheCommand, { op: 'documentsPublished' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  putDiagramRender(input: Omit<Extract<ModelReadCacheCommand, { op: 'putDiagramRender' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ stored: true }>
  getDiagramRender(input: Omit<Extract<ModelReadCacheCommand, { op: 'getDiagramRender' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<CachedDiagramRenderRecord | null>
  buildDiagramRender(input: Omit<Extract<ModelReadCacheCommand, { op: 'buildDiagramRender' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<CachedDiagramRenderRecord | null>
  /** Point read of the ACTIVE generation by id, with that generation's coverage (see
   *  ModelCacheEntities — a working set holds placeholders). Missing ids are simply absent. */
  getEntities(input: Omit<Extract<ModelReadCacheCommand, { op: 'getEntities' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheEntities>
  setOfflineDownloadState(input: Omit<Extract<ModelReadCacheCommand, { op: 'setOfflineDownloadState' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  completeOfflineDownload(input: Omit<Extract<ModelReadCacheCommand, { op: 'completeOfflineDownload' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  /** `keepJob`: only its rows go; it stays as a failure, to begin again from the first page. */
  discardOfflineDownload(input: Omit<Extract<ModelReadCacheCommand, { op: 'discardOfflineDownload' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ discarded: boolean }>
  setWorkspacePolicy(input: Omit<Extract<ModelReadCacheCommand, { op: 'setWorkspacePolicy' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta>
  evictDerived(input: Omit<Extract<ModelReadCacheCommand, { op: 'evictDerived' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheEvictionResult>
  storageStatus(input?: Omit<Extract<ModelReadCacheCommand, { op: 'storageStatus' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<ModelCacheWorkspaceMeta[]>
  clearWorkspace(input: Omit<Extract<ModelReadCacheCommand, { op: 'clearWorkspace' }>, 'id' | 'op'>, signal?: AbortSignal): Promise<{ cleared: true }>
}

export type { CachedConnectionRecord }
