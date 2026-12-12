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

import type { StorageAdapterInterface } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import type { WorkspaceKey } from '../readModel/projector.js'
import { withAtomicStatements } from '../readModel/queryableShape.js'
import { seedAfterMark, type SeedAfterMarkResult } from '../readModel/staticBaselineSeed.js'
import { markStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'

/**
 * (Re-)mark an already materialized performance workspace static and seed its
 * baseline (`scripts/finalize-performance-static.ts`, owner decision of
 * 2026-12-10). Throws when the seed does not seal.
 *
 * A mark REPLACES the allow-list, and the performance seed names its base
 * documents ONLY there (its ModelMeta lists the overlay heads): marking with
 * the caller's documents alone lost them for good, so no later seed could find
 * a baseline to read.
 * What the workspace already lists is therefore kept, except the root and the
 * ModelMeta, of which there is one; a document the caller names takes the
 * caller's kind. Read and replaced in ONE transaction, under the lock a
 * registration (`registerStaticReadModelDocuments`) waits for: an overlay
 * rotated in between would otherwise be dropped from the list.
 */
export async function finalizePerformanceStatic(
  db: Pool,
  storage: StorageAdapterInterface,
  key: WorkspaceKey,
  documents: readonly { documentId: string; kind: string; entityId?: string }[],
): Promise<SeedAfterMarkResult> {
  await withAtomicStatements(db, async (tx) => {
    await tx.query(
      `SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2 FOR UPDATE`,
      [key.landscapeId, key.versionId],
    )
    const { rows } = await tx.query<{ document_id: string; kind: string; entity_id: string | null }>(
      `SELECT document_id, kind, entity_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2`,
      [key.landscapeId, key.versionId],
    )
    const replaced = new Set<string>(documents.map((document) => document.kind).filter((kind) => kind === 'root' || kind === 'model-meta'))
    const kept = new Map<string, { documentId: string; kind: string; entityId?: string }>(rows
      .filter((row) => !replaced.has(row.kind))
      .map((row) => [
        row.document_id,
        { documentId: row.document_id, kind: row.kind, ...(row.entity_id ? { entityId: row.entity_id } : {}) },
      ]))
    for (const document of documents) kept.set(document.documentId, { ...kept.get(document.documentId), ...document })
    await markStaticReadModelWorkspace(tx, key, 'performance-seed-editable', [...kept.values()])
  })
  const seed = await seedAfterMark(db, storage, key, 'performance-finalize', { reseed: true })
  if (seed.outcome !== 'seeded') {
    throw new Error(`the static baseline was not seeded: ${seed.outcome} (${seed.reason}). `
      + 'If its base documents are no longer listed (an older finalize or repair dropped them), reseed the fixture.')
  }
  return seed
}
