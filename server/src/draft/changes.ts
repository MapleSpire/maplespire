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

import type { SealedRepo } from '../rbac/sealedRepo.js'
import { pool } from '../db.js'
import { materializeFullModel, type HeadsMap, type FullModel } from './materialize.js'
import { diffModels, type DiffResult, type DraftChange } from './merge.js'
import { isSparseDraftManifest, type DraftBaseManifest, type RootManifest, DeepDraftNotMergeableError, isDeepStaticDraftManifest } from './manifest.js'
import { materializeSparseDraftModels } from './sparse.js'
import { awaitStaticProjection, materializeDeepDraftModels } from './deepDraft.js'

/** How long a deep draft's REVIEW waits for its own saved revisions to be
 * projected before showing what is projected. */
const DEEP_DRAFT_REVIEW_WAIT_MS = 5_000
import { DRAFT_MODEL_COLLECTION_NAMES } from '../modelCollections.js'

/** The draft collections counted as MODEL changes (`modelCollections.ts`). */
export const MODEL_COLLECTIONS: ReadonlySet<string> = new Set(DRAFT_MODEL_COLLECTION_NAMES)

/**
 * Simplify the diff FOR DISPLAY (the merge still applies the full changeset — applyMerge
 * re-diffs). Drops layout created/deleted rows that are implied by an object/group
 * create/delete, and route rows implied by a connection's (the user sees those as one
 * change), relabels remaining layout, route + connection rows to friendly entity names
 * instead of raw ids, and recomputes the counts to match.
 */
export function presentForDisplay(diff: DiffResult, theirs: FullModel, ours: FullModel): DiffResult {
  const nameOf = (id: string): string | undefined => {
    const o = (theirs.objects[id] ?? ours.objects[id]) as { name?: string } | undefined
    const g = (theirs.groups[id] ?? ours.groups[id]) as { name?: string } | undefined
    return o?.name ?? g?.name
  }
  const endsName = (fromId: string, toId: string): string => `${nameOf(fromId) ?? fromId} → ${nameOf(toId) ?? toId}`
  // A route is keyed by its connection's id, or by the pair of ends of a derived one.
  const routeName = (key: string): string => {
    const conn = (theirs.connections[key] ?? ours.connections[key]) as { label?: string; fromId?: string; toId?: string } | undefined
    if (conn?.label) return conn.label
    if (conn?.fromId && conn.toId) return endsName(conn.fromId, conn.toId)
    const at = key.indexOf('→')
    return at < 0 ? key : endsName(key.slice(0, at), key.slice(at + 1))
  }
  // An object/group created or deleted implies its diagram layout was too — redundant to show.
  const impliedLayout = new Set<string>()
  const impliedRoute = new Set<string>()
  for (const c of diff.changes) {
    if (c.collection === 'connection' && (c.kind === 'created' || c.kind === 'deleted')) impliedRoute.add(`${c.id}:${c.kind}`)
    if ((c.collection === 'object' || c.collection === 'group') && (c.kind === 'created' || c.kind === 'deleted')) {
      impliedLayout.add(`${c.id}:${c.kind}`)
    }
  }
  const changes: DraftChange[] = []
  for (const c of diff.changes) {
    if (c.collection === 'layout') {
      if (impliedLayout.has(`${c.id}:${c.kind}`)) continue // redundant with the object/group row
      changes.push({ ...c, label: nameOf(c.id) ?? c.label }) // a move — show the entity name
      continue
    }
    if (c.collection === 'route') {
      if (impliedRoute.has(`${c.id}:${c.kind}`)) continue // redundant with the connection row
      changes.push({ ...c, label: routeName(c.id) })
      continue
    }
    if (c.collection === 'connection') {
      const conn = (theirs.connections[c.id] ?? ours.connections[c.id]) as { label?: string; fromId?: string; toId?: string } | undefined
      if (conn && !conn.label && conn.fromId && conn.toId) {
        changes.push({ ...c, label: endsName(conn.fromId, conn.toId) })
        continue
      }
    }
    changes.push(c)
  }
  const touched = new Set<string>()
  for (const c of changes) {
    if (c.collection === 'diagram') touched.add(c.id)
    else if (c.diagramId) touched.add(c.diagramId)
  }
  return {
    changes,
    conflicts: diff.conflicts.map((c) => (c.collection === 'route' ? { ...c, label: routeName(c.id) } : c)),
    counts: {
      model: changes.filter((c) => MODEL_COLLECTIONS.has(c.collection)).length,
      diagrams: touched.size,
      conflicts: diff.conflicts.length,
    },
  }
}

/**
 * Compute a draft's changes: the 3-way diff of the draft against its parent.
 *   base   = parent @ fork  (the stored base_manifest, materialized at those heads)
 *   ours   = parent @ now   (the live default version, possibly advanced since the fork)
 *   theirs = draft  @ now
 *
 * Returns null when the draft (or its base/parent) can't be resolved; throws (→ 500)
 * if a model-level doc is unreadable, since a partial model would yield a wrong diff.
 */
export async function computeDraftChanges(
  repo: SealedRepo,
  landscapeId: string,
  draftId: string
): Promise<DiffResult | null> {
  const { rows } = await pool.query<{ root_url: string; parent_version_id: string | null; base_manifest: DraftBaseManifest | null }>(
    `SELECT root_url, parent_version_id, base_manifest
     FROM versions WHERE id = $1 AND landscape_id = $2 AND kind = 'draft'`,
    [draftId, landscapeId]
  )
  if (rows.length === 0) return null
  const { root_url: draftRootUrl, parent_version_id: parentVersionId, base_manifest: baseManifest } = rows[0]
  if (!baseManifest || !parentVersionId) return null // a draft with no captured base can't be diffed

  const { rows: prow } = await pool.query<{ root_url: string }>(
    'SELECT root_url FROM versions WHERE id = $1',
    [parentVersionId]
  )
  const parentRootUrl = prow[0]?.root_url
  if (!parentRootUrl) return null

  // a deep draft's manifest names no per-document heads (it is a
  // copy-on-write copy, consistent at its request): its base is what its
  // own projector captured (`deepDraft.ts`). One published before that
  // capture existed has no base — refused, typed, never guessed.
  if (isDeepStaticDraftManifest(baseManifest)) {
    if (!baseManifest.baseInline) throw new DeepDraftNotMergeableError()
    // Best effort for a DISPLAY: what was saved before this read is shown
    // once projected; the merge itself waits, bounded, and re-diffs.
    await awaitStaticProjection(pool, { landscapeId, versionId: draftId }, DEEP_DRAFT_REVIEW_WAIT_MS)
    const { base, ours, theirs } = await materializeDeepDraftModels(repo, pool, {
      landscapeId, draftId, draftRootUrl, parentVersionId, parentRootUrl, manifest: baseManifest,
    })
    return presentForDisplay(diffModels(base, ours, theirs), theirs, ours)
  }

  if (isSparseDraftManifest(baseManifest)) {
    const { base, ours, theirs } = await materializeSparseDraftModels(
      repo,
      pool,
      landscapeId,
      draftId,
      draftRootUrl,
      parentVersionId,
      baseManifest,
    )
    return presentForDisplay(diffModels(base, ours, theirs), theirs, ours)
  }

  const atHeads: HeadsMap = {}
  for (const d of (baseManifest as RootManifest).docs) atHeads[d.url] = d.heads

  const base = await materializeFullModel(repo, baseManifest.rootUrl, atHeads)
  const ours = await materializeFullModel(repo, parentRootUrl)
  const theirs = await materializeFullModel(repo, draftRootUrl)
  return presentForDisplay(diffModels(base, ours, theirs), theirs, ours)
}
