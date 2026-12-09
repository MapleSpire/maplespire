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

// An INDEPENDENT oracle for what the CRDT contains.
//
// A divergence detector that built its CRDT operand with
// `extractModelEntities` — the projector's own extractor — would compare the
// writer against itself: an empty shard or a stale tombstone would drop rows
// from BOTH operands and the detector would report `clean` with matching
// counts.
//
// So the rule for this file is simple and load-bearing: **it must not import
// anything from the projector.** It re-walks the document graph itself. Two
// implementations of the same traversal only agree when both are right; one
// implementation compared with itself always agrees.
//
// The second rule is that it FAILS where the projector's traversal shrugs.
// `extractModelEntities` does `Object.assign(map, shard?.objects ?? {})`, so a
// shard that resolves to something unexpected contributes nothing and raises
// nothing — invisible data loss. Here that throws. A detector that cannot read
// the truth must say so, not report a smaller truth.

export interface CrdtInventory {
  objects: string[]
  connections: string[]
  groups: string[]
  diagrams: string[]
  /** `${diagramId}:${flowId}` — flows live on diagram documents, not in the
   * model shards. */
  flows: string[]
  /**
   * Kinds this inventory did NOT take, each with the reason. The runner must
   * not compare them: an empty list here would read as "the CRDT holds none",
   * which is the false positive the static-plane checks and alerts removed from summary roots.
   */
  skipped?: Partial<Record<'objects' | 'connections' | 'groups' | 'diagrams' | 'flows', string>>
}

/** The named reason a summary root's flows are not inventoried. */
export const SUMMARY_FLOWS_SKIPPED_REASON = 'registry-summary-only root: flows live on one DiagramDoc per diagram, '
  + 'which the summary plane exists not to walk'

export type ResolveDoc = (url: string) => Promise<unknown>

class InventoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InventoryError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A ModelMeta base-shard list as the document RULES it: under
 * the marker `metaUrlFormat: 2` the list lives in `…Refs` and its elements
 * are `ImmutableString`s (`.val`), which the `typeof` filter below would drop
 * silently. Read here from the document's own shape, NOT through
 * `modelMetaUrls.ts`: an oracle that shares the writer's reader agrees with
 * it by construction (this file's first rule). */
function ruledShardList(meta: Record<string, unknown>, field: 'objectShardUrls' | 'connectionShardUrls'): unknown {
  const scalar = meta.metaUrlFormat === 2
  const raw = meta[scalar ? (field === 'objectShardUrls' ? 'objectShardRefs' : 'connectionShardRefs') : field]
  if (!Array.isArray(raw)) return raw
  return raw.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry
    const val = (entry as { val?: unknown }).val
    return typeof val === 'string' ? val : entry
  })
}

function stringArray(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new InventoryError(`${what} is not an array`)
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Read a document, refusing anything that is not a record.
 *
 * `resolve` rejecting propagates: an unreadable shard makes the whole inventory
 * fail. That is the point — a partial inventory compared against a complete
 * read model manufactures phantom divergence, and a partial inventory compared
 * against a partial read model hides real divergence.
 */
async function readDoc(resolve: ResolveDoc, url: string, what: string): Promise<Record<string, unknown>> {
  let doc: unknown
  try {
    doc = await resolve(url)
  } catch (error) {
    throw new InventoryError(`${what} ${url} could not be resolved: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(doc)) throw new InventoryError(`${what} ${url} did not resolve to a document`)
  return doc
}

function keysOfMap(container: Record<string, unknown>, field: string, what: string): string[] {
  const value = container[field]
  if (value === undefined) return []
  if (!isRecord(value)) throw new InventoryError(`${what}.${field} is not a map`)
  return Object.keys(value)
}

/** Walk root -> ModelMeta -> shards -> ids, and root -> registry -> diagrams ->
 * flows. Deliberately written from the document types rather than copied from
 * the projector. */
export async function collectCrdtInventory(rootDoc: unknown, resolve: ResolveDoc): Promise<CrdtInventory> {
  if (!isRecord(rootDoc)) throw new InventoryError('workspace root did not resolve to a document')

  const objects = new Set<string>()
  const connections = new Set<string>()
  const groups = new Set<string>()
  const diagrams: string[] = []
  const flows: string[] = []

  const modelMetaUrl = typeof rootDoc.modelMetaUrl === 'string' ? rootDoc.modelMetaUrl : null
  const modelUrl = typeof rootDoc.modelUrl === 'string' && rootDoc.modelUrl.length > 0 ? rootDoc.modelUrl : null
  let meta: Record<string, unknown> | null = null

  if (modelMetaUrl) {
    meta = await readDoc(resolve, modelMetaUrl, 'ModelMeta')
    for (const url of stringArray(ruledShardList(meta, 'objectShardUrls'), 'ModelMeta.objectShardUrls')) {
      const shard = await readDoc(resolve, url, 'object shard')
      for (const id of keysOfMap(shard, 'objects', 'object shard')) objects.add(id)
    }
    for (const url of stringArray(ruledShardList(meta, 'connectionShardUrls'), 'ModelMeta.connectionShardUrls')) {
      const shard = await readDoc(resolve, url, 'connection shard')
      for (const id of keysOfMap(shard, 'connections', 'connection shard')) connections.add(id)
    }
    for (const id of keysOfMap(meta, 'groups', 'ModelMeta')) groups.add(id)
    // Tombstones are applied LAST and only after the shards were read, so a
    // tombstone for an id no shard carries is visible as a no-op rather than
    // silently shaping the result.
    for (const id of stringArray(meta.deletedObjectIds, 'ModelMeta.deletedObjectIds')) objects.delete(id)
    for (const id of stringArray(meta.deletedConnectionIds, 'ModelMeta.deletedConnectionIds')) connections.delete(id)
  } else if (modelUrl) {
    // Pre-sharding workspaces keep one monolithic model document.
    const model = await readDoc(resolve, modelUrl, 'ModelDoc')
    const inner = isRecord(model.model) ? model.model : model
    for (const id of keysOfMap(inner, 'objects', 'ModelDoc')) objects.add(id)
    for (const id of keysOfMap(inner, 'connections', 'ModelDoc')) connections.add(id)
    for (const id of keysOfMap(inner, 'groups', 'ModelDoc')) groups.add(id)
  } else {
    throw new InventoryError('workspace root carries neither modelMetaUrl nor modelUrl')
  }

  // Diagrams and their flows.
  //
  // A `registrySummaryOnly` root: its diagrams are the UNION of the
  // frozen baseline registries and the server-owned heads — every shard the
  // root lists, plus `registryWriteUrl` when an older root names it outside
  // that list — less `ModelMeta.deletedDiagramIds`, because a frozen baseline
  // is never edited and a deletion there lives only as that tombstone. Before
  // the static-plane checks and alerts this branch returned NO diagram at all, and every `ro_diagrams`
  // row of the workspace read as `missing-in-crdt`. Its flows are NOT taken
  // (one DiagramDoc per diagram is the walk summary mode exists to avoid), and
  // say so, so the runner skips the kind instead of comparing it with [].
  const summaryOnly = rootDoc.registrySummaryOnly === true
  let skipped: CrdtInventory['skipped']
  if (summaryOnly) {
    const shardUrls = stringArray(rootDoc.shardUrls, 'root.shardUrls')
    const writeUrl = typeof rootDoc.registryWriteUrl === 'string' && rootDoc.registryWriteUrl.length > 0
      ? rootDoc.registryWriteUrl : null
    const registryUrls = writeUrl && !shardUrls.includes(writeUrl) ? [...shardUrls, writeUrl] : shardUrls
    const tombstoned = new Set(meta ? stringArray(meta.deletedDiagramIds, 'ModelMeta.deletedDiagramIds') : [])
    const seen = new Set<string>()
    for (const shardUrl of registryUrls) {
      const shard = await readDoc(resolve, shardUrl, 'registry shard')
      for (const diagramId of keysOfMap(shard, 'diagrams', 'registry shard')) {
        if (tombstoned.has(diagramId) || seen.has(diagramId)) continue
        seen.add(diagramId)
        diagrams.push(diagramId)
      }
    }
    skipped = { flows: SUMMARY_FLOWS_SKIPPED_REASON }
  } else {
    for (const shardUrl of stringArray(rootDoc.shardUrls, 'root.shardUrls')) {
      const shard = await readDoc(resolve, shardUrl, 'registry shard')
      const registry = isRecord(shard.diagrams) ? shard.diagrams : {}
      for (const [diagramId, meta] of Object.entries(registry)) {
        diagrams.push(diagramId)
        const docUrl = isRecord(meta) && typeof meta.docUrl === 'string' ? meta.docUrl : null
        if (!docUrl) continue
        const diagramDoc = await readDoc(resolve, docUrl, `diagram ${diagramId}`)
        for (const flowId of keysOfMap(diagramDoc, 'flows', `diagram ${diagramId}`)) {
          flows.push(`${diagramId}:${flowId}`)
        }
      }
    }
  }

  return {
    objects: [...objects],
    connections: [...connections],
    groups: [...groups],
    diagrams,
    flows,
    ...(skipped ? { skipped } : {}),
  }
}

export { InventoryError }
