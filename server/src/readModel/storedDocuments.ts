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
 * Reading Automerge documents from DURABLE storage without the live repo:
 * ephemeral repos a few documents at a time, on a storage that refuses every
 * write. Shared by the static cold build (`staticColdBuild.ts`) and the
 * promoted-workspace DiagramDoc catch-up (`staticDiagramCatchUp.ts`) — both
 * maintenance jobs; neither is imported by the projector's takeover or
 * recovery path (`staticColdBuild.test.ts`, `staticDiagramCatchUp.test.ts`).
 */

import { Repo, type StorageAdapterInterface } from '@automerge/automerge-repo'
import { findReadyDocument } from '../automergeRepoCompat.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const plain = <T>(value: unknown): T => JSON.parse(JSON.stringify(value ?? {})) as T

const urlOf = (documentId: string): string => `automerge:${documentId}`

/**
 * The storage the ephemeral repos are given: reads pass, every write THROWS.
 * Today a repo that only loads saves nothing (`StorageSubsystem` records the
 * stored heads, so no flush finds a change), but the adapter the wiring passes
 * is unfenced: this makes "read-only on Automerge" a mechanism rather than a
 * comment (durability review N6). Exported for its test.
 */
export function readOnlyStorage(
  storage: StorageAdapterInterface,
  /** Counts every refused write (round-2 review: a refusal inside a repo's
   * shutdown or autosave is swallowed there, so it is COUNTED here and a run
   * with any refusal is inconclusive — a regression that starts writing is
   * then seen, not only stopped). */
  refusals: { count: number } = { count: 0 },
): StorageAdapterInterface {
  const refuse = (operation: string) => async (): Promise<never> => {
    refusals.count += 1
    throw new Error(`static cold build: storage ${operation} refused — the witness never writes Automerge`)
  }
  return {
    load: (key) => storage.load(key),
    loadRange: (prefix) => storage.loadRange(prefix),
    save: refuse('save'),
    remove: refuse('remove'),
    removeRange: refuse('removeRange'),
  }
}

/**
 * Materialise documents from durable storage, `batch` at a time, each batch
 * on a fresh `Repo` shut down before the next opens. (Memory: one batch of
 * WASM documents, plus the plain JSON copies the caller keeps — for the
 * DiagramDoc phase, one page of `DIAGRAM_DOC_BATCH * 4` documents.) Yields in input order;
 * `doc` is a plain JSON copy (`null` when the document did not resolve in
 * time or is not in storage).
 */
export async function* readStoredDocuments(
  storage: StorageAdapterInterface,
  documentIds: readonly string[],
  batch: number,
  timeoutMs: number,
): AsyncGenerator<{ documentId: string; doc: Record<string, unknown> | null }> {
  for (let offset = 0; offset < documentIds.length; offset += batch) {
    const slice = documentIds.slice(offset, offset + batch)
    const repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    let read: Array<{ documentId: string; doc: Record<string, unknown> | null }>
    try {
      read = await Promise.all(slice.map(async (documentId) => {
        try {
          const handle = await findReadyDocument<Record<string, unknown>>(repo, urlOf(documentId), timeoutMs)
          const value = handle.doc()
          return { documentId, doc: isRecord(value) ? plain<Record<string, unknown>>(value) : null }
        } catch {
          return { documentId, doc: null }
        }
      }))
    } finally {
      // The batch's WASM documents go with the repo, before the next opens —
      // on a failure too.
      await repo.shutdown().catch(() => undefined)
    }
    for (const entry of read) yield entry
  }
}
