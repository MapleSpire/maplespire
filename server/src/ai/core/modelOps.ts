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

import { isDeepStrictEqual } from 'node:util'
import { randomBytes } from 'node:crypto'
import { isValidAutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { materializeFullModel, type FullModel } from '../../draft/materialize.js'
import { setRoute } from '../../routeFields.js'
import {
  deleteOverlayEntities,
  overlaySegmentUrls,
  writeOverlayEntities,
  type OverlayMetaLike,
  type OverlaySegmentClaim,
} from '../../overlaySegments.js'
import { createClaimedDocument, type WorkspaceKey } from '../../rbac/docScope.js'
import type { SealedRepo } from '../../rbac/sealedRepo.js'
import { findReadyDocument } from '../../automergeRepoCompat.js'
import { assertMayChange, changeNoted, changeStoredFirst } from '../../durableWrites.js'
import { writeStaticOverlayHead } from '../../readModel/staticHeadWrite.js'
import { syncStubObjectScopes } from './stubObjectScopes.js'

/**
 * Server-side reads + writes on a workspace root for the AI tools — the same
 * doc topology the draft merge writes (draft/applyMerge.ts):
 *
 *  - sharded model: ModelMeta holds inline collections (groups/domains/tags/
 *    decisionRecords) + object/connection shard urls; entity upserts land in
 *    the PERSISTENT edits-overlay shard (kept LAST in the shard list so the
 *    read model overlays it last-wins), deletes append id tombstones;
 *  - monolithic model: everything lives on the root's modelUrl doc;
 *  - diagrams: a registry stub (denormalized) in a root registry shard + one
 *    DiagramDoc per diagram (settings + composition + layouts/flows/comments).
 *
 * Every write goes through `clonePlain` — Automerge REJECTS `undefined`
 * property values (workspace-isolation fix), and a JSON round-trip strips them.
 */

const SHARD_SIZE = Number(process.env.AM_SHARD_SIZE ?? 200)

export type EntityColl = 'objects' | 'connections'
export type InlineColl = 'groups' | 'domains' | 'tagSnapshots' | 'decisionRecords'

interface RootLike {
  modelUrl?: string
  modelMetaUrl?: string
  shardUrls?: string[]
  registrySummaryOnly?: boolean
}
interface MetaLike extends OverlayMetaLike {
  objectShardUrls?: string[]
  connectionShardUrls?: string[]
  editsObjectShardUrl?: string
  editsConnectionShardUrl?: string
  deletedObjectIds?: string[]
  deletedConnectionIds?: string[]
  groups?: Record<string, unknown>
  domains?: Record<string, unknown>
  tagSnapshots?: Record<string, unknown>
  decisionRecords?: Record<string, unknown>
  [k: string]: unknown
}
type ModelDocLike = Record<string, Record<string, unknown>>
interface RegistryShardDoc {
  diagrams: Record<string, Record<string, unknown>>
}
export interface DiagramDocLike {
  objectIds?: string[]
  connectionIds?: string[]
  groupIds?: string[]
  layouts?: Record<string, unknown>
  flows?: Record<string, unknown>
  comments?: Record<string, unknown>
  checkpoints?: unknown[]
  [k: string]: unknown
}

/** Deep plain copy; strips Automerge proxies AND `undefined` values. */
export function clonePlain<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

/** New entity id — same base36 alphabet as the client's `generateId()`, a
 * couple of chars longer (server-minted ids should never collide with a
 * 7-char client id space). */
export function newEntityId(): string {
  return randomBytes(8).toString('hex').slice(0, 10)
}

async function find<T>(repo: SealedRepo, url: string): Promise<DocHandle<T>> {
  if (!isValidAutomergeUrl(url)) throw new Error(`invalid automerge url: ${url}`)
  const h = await findReadyDocument<T>(repo, url)
  return h
}

async function rootHandle(repo: SealedRepo, rootUrl: string): Promise<DocHandle<RootLike>> {
  return find<RootLike>(repo, rootUrl)
}

// ---------------------------------------------------------------------------
// Model entity writes (objects / connections)
// ---------------------------------------------------------------------------

/** Write NEW entities, whole (id-keyed). An existing one is changed by
 * `updateEntity` (`entityUpdates.ts`) and never here: a whole write erases what
 * a colleague changed since the read. */
export async function createModelEntities(
  repo: SealedRepo,
  rootUrl: string,
  coll: EntityColl,
  entities: Record<string, unknown>,
  workspace: WorkspaceKey,
): Promise<void> {
  const ids = Object.keys(entities)
  if (ids.length === 0) return
  const values = clonePlain(entities)
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)

  if (!sharded) {
    if (!root.modelUrl || !isValidAutomergeUrl(root.modelUrl)) throw new Error('workspace has no model document')
    const model = await find<ModelDocLike>(repo, root.modelUrl)
    changeNoted(model, (m) => {
      // Assign, then RE-READ: `m[coll] ?? (m[coll] = {})` yields the plain `{}`,
      // not the proxy the document now holds, and every write into it is lost.
      if (!m[coll]) m[coll] = {}
      const c = m[coll]
      for (const id of ids) c[id] = values[id] as Record<string, unknown>
    })
    return
  }

  const meta = await find<MetaLike>(repo, root.modelMetaUrl!)
  const overlayMeta = meta as unknown as DocHandle<OverlayMetaLike>
  // The static plane, told by the root as the draft merge and the import do.
  const written = root.registrySummaryOnly === true && await writeStaticOverlayHead({
    repo, meta: overlayMeta, collection: coll, entities: values,
  })
  if (!written) {
    // E4-F: a full overlay head makes this write CREATE a fresh segment, which
    // must carry its claim before ModelMeta points at it.
    const claim: OverlaySegmentClaim = { workspace, rootUrl }
    await writeOverlayEntities(repo, overlayMeta, coll, values, undefined, undefined, claim)
  }
  // Un-tombstone re-created ids or the read model's tombstone pass
  // (applied last) would delete the value we just wrote.
  const tombField = coll === 'objects' ? 'deletedObjectIds' : 'deletedConnectionIds'
  const idSet = new Set(ids)
  changeNoted(meta, (m) => {
    const arr = m[tombField] as string[] | undefined
    if (!arr) return
    for (let i = arr.length - 1; i >= 0; i--) if (idSet.has(arr[i])) arr.splice(i, 1)
  })
}

export async function deleteModelEntities(
  repo: SealedRepo,
  rootUrl: string,
  coll: EntityColl,
  ids: string[]
): Promise<void> {
  if (ids.length === 0) return
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)

  if (!sharded) {
    if (!root.modelUrl || !isValidAutomergeUrl(root.modelUrl)) return
    const model = await find<ModelDocLike>(repo, root.modelUrl)
    changeNoted(model, (m) => {
      const c = m[coll]
      if (c) for (const id of ids) delete c[id]
    })
    return
  }

  const meta = await find<MetaLike>(repo, root.modelMetaUrl!)
  const tombField = coll === 'objects' ? 'deletedObjectIds' : 'deletedConnectionIds'
  changeNoted(meta, (m) => {
    if (!m[tombField]) m[tombField] = []
    const arr = m[tombField] as string[]
    const have = new Set(arr)
    for (const id of ids) if (!have.has(id)) { arr.push(id); have.add(id) }
  })
  await deleteOverlayEntities(
    repo,
    meta as unknown as DocHandle<OverlayMetaLike>,
    coll,
    ids,
  )
}

// ---------------------------------------------------------------------------
// Inline collections (groups / domains / tags / decisionRecords)
// ---------------------------------------------------------------------------

/** Write whole values: NEW entities, and tag snapshots, which are copies of the
 * catalog. An existing group, domain or decision record is changed by
 * `updateEntity` (`entityUpdates.ts`), for the reason on `createModelEntities`. */
export async function writeInlineEntities(
  repo: SealedRepo,
  rootUrl: string,
  coll: InlineColl,
  entities: Record<string, unknown>
): Promise<void> {
  const ids = Object.keys(entities)
  if (ids.length === 0) return
  const values = clonePlain(entities)
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)
  const target = sharded ? root.modelMetaUrl! : root.modelUrl
  if (!target || !isValidAutomergeUrl(target)) throw new Error('workspace has no model document')
  const handle = await find<MetaLike>(repo, target)
  changeNoted(handle, (m) => {
    if (!m[coll]) m[coll] = {}
    const c = m[coll] as Record<string, unknown>
    for (const id of ids) c[id] = values[id]
  })
}

/** Take deleted objects out of every group that has them NOW, in place. */
export async function stripIdsFromGroups(repo: SealedRepo, rootUrl: string, ids: string[]): Promise<void> {
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)
  const target = sharded ? root.modelMetaUrl! : root.modelUrl
  if (!target || !isValidAutomergeUrl(target)) return
  const drop = new Set(ids)
  changeNoted(await find<MetaLike>(repo, target), (m) => {
    for (const group of Object.values((m.groups ?? {}) as Record<string, { objectIds?: string[] }>)) {
      if (group.objectIds?.some((id) => drop.has(id))) removeAll(group.objectIds, ids)
    }
  })
}

export async function deleteInlineEntities(
  repo: SealedRepo,
  rootUrl: string,
  coll: InlineColl,
  ids: string[]
): Promise<void> {
  if (ids.length === 0) return
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const sharded = !!root.modelMetaUrl && isValidAutomergeUrl(root.modelMetaUrl)
  const target = sharded ? root.modelMetaUrl! : root.modelUrl
  if (!target || !isValidAutomergeUrl(target)) return
  const handle = await find<MetaLike>(repo, target)
  changeNoted(handle, (m) => {
    const c = m[coll] as Record<string, unknown> | undefined
    if (c) for (const id of ids) delete c[id]
  })
}

export type HeldCollection = EntityColl | Exclude<InlineColl, 'tagSnapshots'> | 'diagrams'

/**
 * Which of `ids` the workspace already has, for a creation that is repeated
 * (`operations.ts`). The documents that hold them join the running operation's
 * ledger: found in memory does not mean stored. `deleted` is known only where
 * a deletion leaves a tombstone: objects and connections of a sharded model.
 */
export async function holdEntities(
  repo: SealedRepo, rootUrl: string, coll: HeldCollection, ids: string[],
): Promise<{ present: Set<string>; deleted: Set<string> }> {
  const present = new Set<string>()
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) throw new Error('workspace root unavailable')
  const look = async (url: string | undefined): Promise<MetaLike | undefined> => {
    if (!url || !isValidAutomergeUrl(url)) return undefined
    const handle = await find<MetaLike>(repo, url)
    const held = (handle.doc()?.[coll] ?? {}) as Record<string, unknown>
    const found = ids.filter((id) => held[id])
    if (found.length) changeNoted(handle, () => {})
    for (const id of found) present.add(id)
    return handle.doc()
  }
  if (coll === 'diagrams') {
    for (const url of root.shardUrls ?? []) await look(url)
    return { present, deleted: new Set() }
  }
  if (!root.modelMetaUrl || !isValidAutomergeUrl(root.modelMetaUrl)) {
    await look(root.modelUrl)
    return { present, deleted: new Set() }
  }
  const meta = await look(root.modelMetaUrl)
  if (coll !== 'objects' && coll !== 'connections') return { present, deleted: new Set() }
  const base = coll === 'objects' ? meta?.objectShardUrls : meta?.connectionShardUrls
  for (const url of new Set([...overlaySegmentUrls(meta, coll), ...(base ?? [])])) await look(url)
  // The segment is found through ModelMeta, so that link must be stored too.
  if (present.size) changeNoted(await find<MetaLike>(repo, root.modelMetaUrl), () => {})
  const tombstones = new Set(coll === 'objects' ? meta?.deletedObjectIds : meta?.deletedConnectionIds)
  return { present, deleted: new Set(ids.filter((id) => tombstones.has(id))) }
}

// ---------------------------------------------------------------------------
// Diagrams (registry stub + DiagramDoc)
// ---------------------------------------------------------------------------

async function findRegistryShardWithDiagram(
  repo: SealedRepo,
  shardUrls: string[],
  id: string
): Promise<DocHandle<RegistryShardDoc> | null> {
  for (const u of shardUrls) {
    if (!isValidAutomergeUrl(u)) continue
    const h = await find<RegistryShardDoc>(repo, u)
    if (h.doc()?.diagrams?.[id]) return h
  }
  return null
}

async function findOrCreateRegistryShard(
  repo: SealedRepo,
  root: DocHandle<RootLike>,
  workspace: WorkspaceKey,
): Promise<DocHandle<RegistryShardDoc>> {
  const shardUrls = root.doc()?.shardUrls ?? []
  for (const u of shardUrls) {
    if (!isValidAutomergeUrl(u)) continue
    const h = await find<RegistryShardDoc>(repo, u)
    if (Object.keys(h.doc()?.diagrams ?? {}).length < SHARD_SIZE) return h
  }
  // A root must never publish a registry-shard URL before that shard can be
  // loaded by a cold peer (the save debounce is intentionally long in some
  // deployments, so `whenReady()` alone is not a durability boundary) — nor
  // (E4-F) before it is claimed: the wrapper does created -> flushed ->
  // claimed, and a claim throw aborts before `root.shardUrls` ever changes.
  const fresh = await createClaimedDocument<RegistryShardDoc>(
    repo, workspace, root.url, { diagrams: {} },
  )
  // Stored before the live root names it: a refused push must not come back
  // next to the registry another cell has made meanwhile.
  await changeStoredFirst(repo, root, (r) => {
    if (!r.shardUrls) r.shardUrls = []
    r.shardUrls.push(fresh.url)
  })
  return fresh
}

/** Resolve a diagram id → its registry stub + DiagramDoc handle (or null). */
export async function findDiagram(
  repo: SealedRepo,
  rootUrl: string,
  id: string
): Promise<{ stub: Record<string, unknown>; doc: DocHandle<DiagramDocLike>; shard: DocHandle<RegistryShardDoc> } | null> {
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) return null
  const shard = await findRegistryShardWithDiagram(repo, root.shardUrls ?? [], id)
  if (!shard) return null
  const stub = shard.doc()?.diagrams?.[id]
  const docUrl = stub?.docUrl as string | undefined
  if (!stub || !docUrl || !isValidAutomergeUrl(docUrl)) return null
  const doc = await find<DiagramDocLike>(repo, docUrl)
  return { stub: clonePlain(stub), doc, shard }
}

/** A diagram is deleted by its registry entry: a document opened meanwhile can
 * still be changed, and nobody would see it. To be asked with no await before
 * the change. */
const stillListed = ({ stub, shard }: NonNullable<Awaited<ReturnType<typeof findDiagram>>>, id: string): boolean =>
  !!stub.docUrl && shard.doc()?.diagrams?.[id]?.docUrl === stub.docUrl

export interface CreateDiagramInput {
  id?: string
  name: string
  type: 'context' | 'container' | 'component'
  description?: string
  parentObjectId?: string
  domainId?: string
  objectIds?: string[]
  connectionIds?: string[]
  groupIds?: string[]
  /** Initial per-entity {position,size} overrides, keyed by entity id. */
  layouts?: Record<string, unknown>
}

export async function createDiagramDoc(
  repo: SealedRepo,
  rootUrl: string,
  input: CreateDiagramInput,
  workspace: WorkspaceKey,
): Promise<string> {
  const id = input.id ?? newEntityId()
  const root = await rootHandle(repo, rootUrl)
  if (!root.doc()) throw new Error('workspace root unavailable')

  const body: DiagramDocLike = clonePlain({
    name: input.name,
    type: input.type,
    ...(input.description ? { description: input.description } : {}),
    ...(input.parentObjectId ? { parentObjectId: input.parentObjectId } : {}),
    ...(input.domainId ? { domainId: input.domainId } : {}),
    objectIds: input.objectIds ?? [],
    connectionIds: input.connectionIds ?? [],
    groupIds: input.groupIds ?? [],
    layouts: input.layouts ?? {},
    // Created with the diagram so no two peers ever create it concurrently.
    objectScopes: {},
    flows: {},
    comments: {},
    checkpoints: [],
  })
  // Publish child-before-parent: created -> flushed -> claimed, and only then
  // does the registry stub below advertise the URL. Without the flush the
  // registry can advertise the new DiagramDoc while its debounced save is
  // still pending (a newly connected browser then receives `doc-unavailable`);
  // without the claim-before-stub a restart between the two would leave a
  // published link the route gate has to constat. This site was the one
  // creator that already had the order right — createClaimedDocument is its
  // generalization, behaviour-identical.
  assertMayChange()
  const docHandle = await createClaimedDocument<DiagramDocLike>(repo, workspace, rootUrl, body)

  const stub: Record<string, unknown> = clonePlain({
    id,
    name: input.name,
    type: input.type,
    docUrl: docHandle.url,
    ...(input.parentObjectId ? { parentObjectId: input.parentObjectId } : {}),
    objectIds: input.objectIds ?? [],
    connectionIds: input.connectionIds ?? [],
    groupIds: input.groupIds ?? [],
  })
  const shard = await findOrCreateRegistryShard(repo, root, workspace)
  changeNoted(shard, (s) => {
    // The same operation running twice at once (`operations.ts`): the first one stays.
    if (!s.diagrams[id]) s.diagrams[id] = stub
  })
  await repo.flush([shard.documentId])
  return id
}

export interface UpdateDiagramInput {
  /** Scalar settings to set on the DiagramDoc (name, description, domainId…). */
  settings?: Record<string, unknown>
  addObjectIds?: string[]
  removeObjectIds?: string[]
  addConnectionIds?: string[]
  removeConnectionIds?: string[]
  addGroupIds?: string[]
  removeGroupIds?: string[]
  /** Per-entity {position,size} overrides on this diagram, keyed by entity id. */
  layoutUpserts?: Record<string, unknown>
  /** Leave the layouts the diagram already has: `layoutUpserts` only adds. */
  keepLayouts?: boolean
  /** Move entities: `size` is for one that has no layout yet. */
  placements?: Record<string, { position: { x: number; y: number }; size: unknown }>
  layoutDeletes?: string[]
  /** Whose AI it is: the places laid or dropped here are its own, not a colleague's. */
  session?: ModelSession
  /** Per-diagram internal/external overrides (`objectScopes`), keyed by object
   * id; `null` clears the override so the object resolves from the C4 boundary
   * rule and then its default scope. */
  scopeUpserts?: Record<string, 'internal' | 'external' | null>
}

function addUnique(arr: string[], ids: string[]): void {
  const have = new Set(arr)
  for (const id of ids) if (!have.has(id)) { arr.push(id); have.add(id) }
}
function removeAll(arr: string[], ids: string[]): void {
  const drop = new Set(ids)
  for (let i = arr.length - 1; i >= 0; i--) if (drop.has(arr[i])) arr.splice(i, 1)
}

export async function updateDiagramDoc(
  repo: SealedRepo,
  rootUrl: string,
  id: string,
  patch: UpdateDiagramInput,
  /** Asked with the live diagram, in the same step as the change: what it
   * throws refuses the update with nothing written. */
  check?: (live: DiagramDocLike) => void,
): Promise<boolean> {
  const found = await findDiagram(repo, rootUrl, id)
  if (!found || !stillListed(found, id)) return false
  const placements = patch.placements ? clonePlain(patch.placements) : {}
  const settings = patch.settings ? clonePlain(patch.settings) : undefined
  const layoutUpserts = patch.layoutUpserts ? clonePlain(patch.layoutUpserts) : undefined

  check?.(found.doc.doc() ?? {})
  const laid: Record<string, unknown> = {}
  changeNoted(found.doc, (d) => {
    if (settings) {
      for (const [k, v] of Object.entries(settings)) {
        if (v === null) delete d[k]
        else d[k] = v
      }
    }
    // Assign, then RE-READ (see createModelEntities): the assignment's value is
    // the plain array, not the document's list.
    if (!d.objectIds) d.objectIds = []
    const objectIds = d.objectIds
    if (patch.addObjectIds?.length) addUnique(objectIds, patch.addObjectIds)
    if (patch.removeObjectIds?.length) removeAll(objectIds, patch.removeObjectIds)
    if (!d.connectionIds) d.connectionIds = []
    const connectionIds = d.connectionIds
    if (patch.addConnectionIds?.length) addUnique(connectionIds, patch.addConnectionIds)
    if (patch.removeConnectionIds?.length) removeAll(connectionIds, patch.removeConnectionIds)
    if (!d.groupIds) d.groupIds = []
    const groupIds = d.groupIds
    if (patch.addGroupIds?.length) addUnique(groupIds, patch.addGroupIds)
    if (patch.removeGroupIds?.length) removeAll(groupIds, patch.removeGroupIds)
    if (layoutUpserts || patch.placements || patch.layoutDeletes?.length) {
      if (!d.layouts) d.layouts = {}
      const layouts = d.layouts
      for (const [k, v] of Object.entries(placements)) {
        const layout = layouts[k] as Record<string, unknown> | undefined
        if (layout) layout.position = v.position
        else layouts[k] = v
      }
      for (const [k, v] of Object.entries(layoutUpserts ?? {})) {
        if (patch.keepLayouts && layouts[k]) continue
        layouts[k] = v
        laid[k] = (v as { position?: unknown }).position
      }
      for (const k of patch.layoutDeletes ?? []) {
        delete layouts[k]
        laid[k] = undefined
      }
    }
    const scopeEntries = Object.entries(patch.scopeUpserts ?? {})
    // Only a write that SETS an override may create the map on an older
    // diagram; a clear on a map-less diagram has nothing to do (creating `{}`
    // there would race a peer's concurrent first override and could hide it).
    if (scopeEntries.some(([, v]) => v !== null) || (scopeEntries.length && d.objectScopes)) {
      // Assign THEN re-read: the value of `d.x = {}` is the plain object, not the
      // Automerge proxy, and writes into it are silently dropped.
      if (!d.objectScopes) d.objectScopes = {}
      const scopes = d.objectScopes as Record<string, unknown>
      for (const [k, v] of scopeEntries) {
        if (v === null) delete scopes[k]
        else scopes[k] = v
      }
      // Never delete the emptied map: a peer's concurrent write into it would
      // be lost with it.
    }
  })

  patch.session?.laid(id, laid)

  // Keep the denormalized registry stub in sync (name/type/composition/parent).
  const doc = found.doc.doc()
  changeNoted(found.shard, (s) => {
    const stub = s.diagrams[id]
    if (!stub || !doc) return
    stub.name = doc.name
    stub.type = doc.type
    stub.objectIds = clonePlain((doc.objectIds ?? []) as string[])
    stub.connectionIds = clonePlain((doc.connectionIds ?? []) as string[])
    stub.groupIds = clonePlain((doc.groupIds ?? []) as string[])
    if (doc.parentObjectId !== undefined) stub.parentObjectId = doc.parentObjectId
    else if ('parentObjectId' in stub) delete stub.parentObjectId
    syncStubObjectScopes(stub as unknown as Record<string, unknown>, doc.objectScopes)
  })
  return true
}

export async function deleteDiagramDoc(
  repo: SealedRepo, rootUrl: string, id: string,
): Promise<boolean> {
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) return false
  const shard = await findRegistryShardWithDiagram(repo, root.shardUrls ?? [], id)
  if (!shard) return false
  changeNoted(shard, (s) => {
    delete s.diagrams[id]
  })
  return true
}

/** Remove ids from every diagram's composition + layouts (object/connection
 * delete cascade). Touches only diagrams that actually reference the ids. */
export async function stripIdsFromAllDiagrams(
  repo: SealedRepo,
  rootUrl: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  const drop = new Set(ids)
  const root = (await rootHandle(repo, rootUrl)).doc()
  if (!root) return
  for (const shardUrl of root.shardUrls ?? []) {
    if (!isValidAutomergeUrl(shardUrl)) continue
    const shard = await find<RegistryShardDoc>(repo, shardUrl)
    const diagrams = shard.doc()?.diagrams ?? {}
    for (const [diagId, stub] of Object.entries(diagrams)) {
      const touches =
        ((stub.objectIds as string[] | undefined) ?? []).some((i) => drop.has(i)) ||
        ((stub.connectionIds as string[] | undefined) ?? []).some((i) => drop.has(i)) ||
        ((stub.groupIds as string[] | undefined) ?? []).some((i) => drop.has(i))
      if (!touches) continue
      const docUrl = stub.docUrl as string | undefined
      if (docUrl && isValidAutomergeUrl(docUrl)) {
        const doc = await find<DiagramDocLike>(repo, docUrl)
        changeNoted(doc, (d) => {
          for (const field of ['objectIds', 'connectionIds', 'groupIds'] as const) {
            const arr = d[field] as string[] | undefined
            if (arr) removeAll(arr, ids)
          }
          const layouts = d.layouts as Record<string, unknown> | undefined
          if (layouts) for (const dropId of ids) delete layouts[dropId]
          // Per-diagram scope overrides: drop the keys, keep the map.
          const objectScopes = d.objectScopes as Record<string, unknown> | undefined
          if (objectScopes) for (const dropId of ids) delete objectScopes[dropId]
          for (const dropId of ids) setRoute(d as Record<string, unknown>, dropId, undefined)
        })
      }
      changeNoted(shard, (s) => {
        const st = s.diagrams[diagId]
        if (!st) return
        for (const field of ['objectIds', 'connectionIds', 'groupIds'] as const) {
          const arr = st[field] as string[] | undefined
          if (arr) removeAll(arr, ids)
        }
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Comments (live on the DiagramDoc)
// ---------------------------------------------------------------------------

export interface CommentMutation {
  resolve?: boolean
  /** `authorId` is the writer's `AuthUser.id` — the identity the SPA compares
   *  against to render "You"; `author` is only a display label. */
  reply?: { text: string; author: string; authorId?: string | null; id?: string }
}

export async function mutateComment(
  repo: SealedRepo,
  rootUrl: string,
  diagramId: string,
  commentId: string,
  mutation: CommentMutation
): Promise<boolean> {
  const found = await findDiagram(repo, rootUrl, diagramId)
  if (!found || !stillListed(found, diagramId)) return false
  let ok = false
  changeNoted(found.doc, (d) => {
    const comments = d.comments as Record<string, Record<string, unknown>> | undefined
    const comment = comments?.[commentId]
    if (!comment) return
    ok = true
    if (mutation.resolve !== undefined) comment.resolved = mutation.resolve
    if (mutation.reply) {
      if (!comment.replies) comment.replies = []
      const id = mutation.reply.id ?? newEntityId()
      const replies = comment.replies as Array<{ id?: string }>
      if (!replies.some((reply) => reply.id === id)) replies.push(
        clonePlain({
          id,
          text: mutation.reply.text,
          author: mutation.reply.author,
          ...(mutation.reply.authorId ? { authorId: mutation.reply.authorId } : {}),
          createdAt: new Date().toISOString(),
        })
      )
    }
  })
  return ok
}

// ---------------------------------------------------------------------------
// Session — one materialized snapshot per AI request, invalidated on writes
// ---------------------------------------------------------------------------

/** Marks a map the AI knows only in part: what it does not hold was not shown,
 * and is not known to be absent. */
export const PARTIAL = '(partial)'

const SHOWN_COLLECTIONS = ['objects', 'connections', 'groups', 'domains', 'decisionRecords', 'diagrams'] as const
export type ShownCollection = (typeof SHOWN_COLLECTIONS)[number]

/** What an update may change of a diagram, in one shape for its document and for the model. */
export function diagramFields(
  settings: Record<string, unknown> | undefined, layouts: Record<string, unknown> | undefined, ids = Object.keys(layouts ?? {}),
) {
  const positions = ids.map((id) => [id, (layouts?.[id] as { position?: unknown } | undefined)?.position])
  return clonePlain({
    name: settings?.name, description: settings?.description,
    ...(layouts ? { position: Object.fromEntries(positions) as Record<string, unknown> } : {}),
    scope: (settings?.objectScopes ?? {}) as Record<string, unknown>,
  })
}

function fieldsOf(model: FullModel, coll: ShownCollection, id: string): Record<string, unknown> | undefined {
  if (!Object.hasOwn(model[coll], id)) return undefined
  if (coll !== 'diagrams') return model[coll][id] as Record<string, unknown>
  const { detail } = model.diagrams[id]!
  return detail && diagramFields(detail.settings, detail.layouts)
}

/**
 * Caches ONE `materializeFullModel` per request so an agent loop with many
 * read tools materializes once; any write invalidates it. Also caches
 * diagram-doc bodies (comments/flows) by diagram id.
 */
export class ModelSession {
  private model: Promise<FullModel> | null = null
  private diagramDocs = new Map<string, DiagramDocLike | null>()
  private first: FullModel | null = null
  private inConversation = false
  /** By element, in order: how each thing the AI learned changes what it knew. */
  private readonly learned = new Map<string, Array<{ from: number; apply: (known: unknown) => unknown }>>()
  /** Moves each time the AI is shown or told something. */
  clock = 0
  /** Moves at each invalidation: something was written, or the documents are
   * known to have moved past the cached snapshot. */
  epoch = 0

  constructor(
    private readonly repo: SealedRepo,
    readonly rootUrl: string
  ) {}

  async snapshot(): Promise<FullModel> {
    if (!this.model) this.model = materializeFullModel(this.repo, this.rootUrl)
    const model = await this.model
    this.first ??= model
    return model
  }

  /**
   * One message of a conversation is answered with this session. What the AI
   * read while answering an earlier one is still in front of it, and may have
   * changed since: it knows nothing here until shown it again. Without this,
   * the snapshot taken now would pass for what it had read.
   */
  startMessage(): void {
    this.inConversation = true
  }

  /** The documents as they are now. For a deletion: what it takes along and
   * what forbids it must include what a colleague did since the AI's read. */
  current(): Promise<FullModel> {
    this.invalidate()
    return this.snapshot()
  }

  /**
   * An element as the AI knew it when a call that began at `begun` was made:
   * what "changed since you read it" is measured against. Not the
   * last snapshot: a write tool takes a new one after each write, and nobody
   * showed that one to the AI. In a conversation it starts from nothing; for a
   * caller whose reads are not known, from the first snapshot (`read` when that
   * one did not have the element). Then, in order, what the AI wrote and what it
   * was shown or told. What a call of the same step is shown or told does not
   * count: this one was made before the AI saw it.
   */
  knownOf(coll: ShownCollection, id: string, begun: number, read: unknown): unknown {
    return (this.learned.get(`${coll}:${id}`) ?? [])
      .reduce((known, { from, apply }) => (from <= begun ? apply(known) : known),
        this.inConversation ? { [PARTIAL]: true } : (this.first && fieldsOf(this.first, coll, id)) ?? read)
  }

  /**
   * A read tool that began at `epoch` gave `answer`. Only the fields it really
   * returned are known as they are now: an answer that names an element, or
   * cuts its description, does not show the rest. A field returned under
   * another shape stays as it was known: at worst the AI is told its current
   * value once more. If something was written meanwhile, what the tool showed
   * may be older than that: nothing moves.
   */
  async noteShown(epoch: number, answer: unknown): Promise<void> {
    if (epoch !== this.epoch || !this.model) return
    const model = await this.model
    if (epoch !== this.epoch || (model === this.first && !this.inConversation)) return
    this.clock += 1
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      const { id, settings } = value as { id?: unknown; settings?: Record<string, unknown> }
      for (const coll of typeof id === 'string' ? SHOWN_COLLECTIONS : []) {
        const now = fieldsOf(model, coll, id as string)
        // `get_diagram` returns the settings (name, description, scopes), never the
        // positions; the other tools at most the name.
        const returned = coll === 'diagrams' && settings ? { ...diagramFields(settings, undefined), description: settings.description } : value
        if (now) this.noteRecord(coll, id as string, now, returned as Record<string, unknown>)
      }
      Object.values(value).forEach(visit)
    }
    visit(answer)
  }

  private noteRecord(coll: ShownCollection, id: string, now: Record<string, unknown>, returned: Record<string, unknown>): void {
    const whole = isDeepStrictEqual(returned, now)
    // A field the answer gives as absent counts too, and the lists show an empty
    // text as absent.
    const fields = Object.fromEntries(Object.keys(returned)
      .filter((field) => isDeepStrictEqual(returned[field], now[field]) || (returned[field] === undefined && now[field] === '')).map((field) => [field, now[field]]))
    const tags = Object.keys((now.tagAssignments ?? {}) as object)
    if (Array.isArray(returned.tagIds) && isDeepStrictEqual([...returned.tagIds].sort(), tags.sort())) fields.tagAssignments = now.tagAssignments
    this.learn(coll, id, this.clock, (known) => (whole ? now : { ...known as object, ...fields }))
  }

  /** The prompt gave the AI these fields of an element, as `model` has them. */
  noteInPrompt(coll: ShownCollection, id: string, model: FullModel, fields: Record<string, unknown>): void {
    const now = fieldsOf(model, coll, id)
    if (now) this.noteRecord(coll, id, now, fields)
  }

  /** The AI creates these: it knows them whole. */
  created<T extends Record<string, unknown>>(coll: ShownCollection, entities: T): T {
    for (const [id, entity] of Object.entries(clonePlain(entities))) this.learn(coll, id, 0, () => entity)
    return entities
  }

  /** The AI placed these on a diagram without choosing where, or took them off it. */
  laid(id: string, positions: Record<string, unknown>): void {
    this.learn('diagrams', id, 0, (known) => {
      const { position } = (known ?? {}) as { position?: Record<string, unknown> }
      return { ...known as object, position: { ...(position ?? { [PARTIAL]: true }), ...positions } }
    })
  }

  /** The AI wrote this. The cached snapshot is older than that. */
  learnWritten(coll: ShownCollection, id: string, apply: (known: unknown) => unknown): void {
    this.invalidate()
    this.learn(coll, id, 0, apply)
  }

  /** A refusal gave the AI this. */
  learnTold(coll: ShownCollection, id: string, apply: (known: unknown) => unknown): void {
    this.invalidate()
    this.learn(coll, id, this.clock += 1, apply)
  }

  private learn(coll: ShownCollection, id: string, from: number, apply: (known: unknown) => unknown): void {
    const key = `${coll}:${id}`
    this.learned.set(key, [...(this.learned.get(key) ?? []), { from, apply }])
  }

  /** Full DiagramDoc body (incl. comments) — cached per session. */
  async diagramDoc(id: string): Promise<DiagramDocLike | null> {
    if (this.diagramDocs.has(id)) return this.diagramDocs.get(id) ?? null
    const found = await findDiagram(this.repo, this.rootUrl, id)
    const doc = found ? (clonePlain(found.doc.doc()) as DiagramDocLike) : null
    this.diagramDocs.set(id, doc)
    return doc
  }

  invalidate(): void {
    this.epoch += 1
    this.model = null
    this.diagramDocs.clear()
  }
}
