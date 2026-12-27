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
 * the DiagramDocs of a complete offline copy.
 *
 * The copy's `diagrams` phase asks the server for each diagram's DiagramDoc
 * (`/api/model/cache/diagrams?include=docs`) and hands them here; each one is
 * written into this browser's Automerge store (`storeCopiedDocumentBytes`),
 * where an offline open of a diagram never visited here finds it.
 *
 * The read cache never holds them: the Automerge store is where a document
 * lives in this browser, and the one place `repo.find` reads.
 */

export interface CopiedDiagramDoc {
  docUrl?: string
  /** The DiagramDoc's stored bytes, base64. Absent when the server holds none. */
  doc?: string
}

export interface CopiedDiagramDocsOutcome {
  /** Documents written to the local Automerge store. */
  stored: number
  /** Manifests the server sent without a document (nothing stored for it). */
  missing: number
  /** Documents refused: an unreadable URL, or bytes that do not decode. */
  rejected: number
}

/** Where the documents of a copy that replaces another one wait until
 * that copy is complete. Until then the copy they replace must not change. */
export interface DocumentStage { workspaceKey: string; stage: string }

type DocumentStore = (documentId: string, bytes: Uint8Array, staged?: DocumentStage) => Promise<boolean>

const AUTOMERGE_URL = /^automerge:([1-9A-HJ-NP-Za-km-z]+)$/
const STORE_CONCURRENCY = 16

/** Lazily imported: the repo module opens the Automerge store at load, and
 * nothing on the read-cache path should pull it in before a copy needs it. */
let repoModule: Promise<typeof import('../automerge/repo')> | null = null
const loadRepo = () => (repoModule ??= import('../automerge/repo'))
const defaultStore: DocumentStore = async (documentId, bytes, staged) => {
  const repo = await loadRepo()
  return staged
    ? repo.stageCopiedDocumentBytes(staged.workspaceKey, staged.stage, documentId, bytes)
    : repo.storeCopiedDocumentBytes(documentId, bytes)
}

/** Put a completed copy's documents in place. Safe to run again. */
export async function publishStagedDiagramDocs({ workspaceKey, stage }: DocumentStage): Promise<void> {
  await (await loadRepo()).publishStagedDocuments(workspaceKey, stage)
}

/** Forget the documents of replacements that will never complete. */
export async function discardStagedDiagramDocs(
  workspaceKey: string, abandoned: (stage: string) => boolean,
): Promise<void> {
  await (await loadRepo()).discardStagedDocuments(workspaceKey, abandoned)
}

let documentStore: DocumentStore = defaultStore

/** Test seam: replace the Automerge store (null restores it). */
export function __setCopiedDocumentStoreForTest(store: DocumentStore | null): void {
  documentStore = store ?? defaultStore
}

export function documentIdOfAutomergeUrl(url: string | undefined): string | null {
  return url ? AUTOMERGE_URL.exec(url)?.[1] ?? null : null
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

/**
 * Write every DiagramDoc of a page into the local Automerge store. A store
 * FAILURE (quota, a closed database) rejects, so the page is not checkpointed
 * and the download resumes it; a document the server did not send, or one
 * that is refused, is counted, never silently dropped.
 */
export async function storeCopiedDiagramDocs(
  items: readonly CopiedDiagramDoc[],
  staged?: DocumentStage,
): Promise<CopiedDiagramDocsOutcome> {
  const outcome: CopiedDiagramDocsOutcome = { stored: 0, missing: 0, rejected: 0 }
  const work: Array<{ documentId: string; bytes: Uint8Array }> = []
  for (const item of items) {
    if (!item.doc) {
      outcome.missing += 1
      continue
    }
    const documentId = documentIdOfAutomergeUrl(item.docUrl)
    const bytes = documentId ? decodeBase64(item.doc) : null
    if (!documentId || !bytes || bytes.byteLength === 0) {
      outcome.rejected += 1
      continue
    }
    work.push({ documentId, bytes })
  }
  for (let start = 0; start < work.length; start += STORE_CONCURRENCY) {
    const results = await Promise.all(work.slice(start, start + STORE_CONCURRENCY)
      .map(({ documentId, bytes }) => documentStore(documentId, bytes, staged)))
    for (const stored of results) {
      if (stored) outcome.stored += 1
      else outcome.rejected += 1
    }
  }
  return outcome
}
