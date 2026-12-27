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
 * the Diagrams page from the complete offline copy.
 *
 * Its own module, not a section of `diagrams.ts`, so that it calls
 * `fetchDiagramListPage` THROUGH the module boundary: the server rung is then
 * the same function every caller and every test seam of `diagrams.ts` sees.
 */

import { currentWorkspaceRef, workspaceRefKey } from '../automerge/workspace'
import {
  fetchDiagramListPage,
  isDiagramListServerUnreachable,
  normalizeDiagramListItem,
  type DiagramListPageOptions,
  type DiagramListPageResult,
} from './diagrams'
import type { ModelReadCacheApi } from './modelReadCacheProtocol'
import { getModelReadCacheWorker } from './workerClient'

/** What the offline banner states: the copy's generation and its date. */
export interface OfflineCopyStamp {
  generation: number
  /** When the copy was promoted (epoch ms); absent on an older copy. */
  completedAt?: number
  /** The copy is known not to match the server any more. */
  outdated?: true
}

export interface DiagramListPageAnswer extends DiagramListPageResult {
  /** `offline-copy` only when the SERVER did not respond and the COMPLETE
   * copy answered; the page is then the model at `offlineCopy.generation`. */
  source: 'server' | 'offline-copy'
  offlineCopy?: OfflineCopyStamp
  /** On the copy: which of `probeIds` the copy holds. */
  probePresent?: string[]
}

export type DiagramListPageRequest = DiagramListPageOptions & {
  /** Ids the caller holds locally (its window): the copy answers which of
   * them it has, so the page can count the cards the copy lacks. */
  probeIds?: readonly string[]
}

/** The worker's keyset cursors carry this prefix; the server's never do. */
export const OFFLINE_COPY_CURSOR_PREFIX = 'offline-copy:'
/** A worker that does not answer (IndexedDB blocked by another tab's upgrade)
 * must not leave the page loading for ever. */
const OFFLINE_COPY_DEADLINE_MS = 10_000

type DiagramListCopy = Pick<ModelReadCacheApi, 'queryDiagramList'>
let diagramListCopy = (): DiagramListCopy => getModelReadCacheWorker()

export function __setDiagramListCopyForTest(copy: DiagramListCopy | null): void {
  diagramListCopy = copy ? () => copy : () => getModelReadCacheWorker()
}

/** A page of the complete copy, or null when the copy cannot list the model
 * (no copy, a partial working set, manifests from before the complete offline copy). */
async function diagramListPageFromCopy(
  options: DiagramListPageRequest,
  signal?: AbortSignal,
): Promise<DiagramListPageAnswer | null> {
  const deadline = AbortSignal.timeout(OFFLINE_COPY_DEADLINE_MS)
  const limit = Math.max(1, Math.min(200, options.limit ?? 60))
  const page = await diagramListCopy().queryDiagramList({
    workspaceKey: workspaceRefKey(currentWorkspaceRef()),
    limit,
    ...(options.query?.trim() ? { query: options.query.trim() } : {}),
    ...(options.type ? { type: options.type } : {}),
    ...(options.domainId ? { domainId: options.domainId } : {}),
    after: options.after?.startsWith(OFFLINE_COPY_CURSOR_PREFIX) ? options.after : null,
    ...(options.probeIds?.length ? { probeIds: [...options.probeIds] } : {}),
  }, signal ? AbortSignal.any([signal, deadline]) : deadline)
  if (!page.listable || page.coverage !== 'full') return null
  return {
    total: page.total,
    limit,
    nextCursor: page.nextCursor,
    nextOffset: null,
    projectionGeneration: page.generation,
    items: page.items
      .map((item) => normalizeDiagramListItem(item as unknown as Parameters<typeof normalizeDiagramListItem>[0]))
      .filter((item) => item.id),
    source: 'offline-copy',
    offlineCopy: {
      generation: page.generation,
      ...(page.completedAt !== undefined ? { completedAt: page.completedAt } : {}),
      ...(page.outdated ? { outdated: true as const } : {}),
    },
    probePresent: page.probePresent ?? [],
  }
}

/**
 * The Diagrams page's reader (exit (1) of the complete offline copy): the server first, ALWAYS;
 * the complete offline copy only when the server does not respond
 * (`isDiagramListServerUnreachable`) — never over an answer the server gave.
 * Without a complete copy the original failure is rethrown, so the caller
 * keeps its partial window and its "partial" banner. A page reached through
 * an offline-copy cursor stays in the copy: the server cannot read it.
 */
export async function fetchDiagramListPageOrOfflineCopy(
  options: DiagramListPageRequest = {},
  signal?: AbortSignal,
): Promise<DiagramListPageAnswer> {
  if (options.after?.startsWith(OFFLINE_COPY_CURSOR_PREFIX)) {
    const page = await diagramListPageFromCopy(options, signal)
    if (!page) throw new Error('the offline copy can no longer list this workspace')
    return page
  }
  try {
    return { ...(await fetchDiagramListPage(options, signal)), source: 'server' }
  } catch (error) {
    if (!isDiagramListServerUnreachable(error) || signal?.aborted) throw error
    // "Load more" of a SERVER listing: the copy has no page at that cursor, and
    // answering with its first page would splice two orders together (review
    // N5). The failure stands; the next fresh listing comes from the copy.
    if (options.after) throw error
    let page: DiagramListPageAnswer | null = null
    try {
      page = await diagramListPageFromCopy(options, signal)
    } catch (copyError) {
      if (signal?.aborted) throw copyError
      console.warn('diagram list: the offline copy could not answer', copyError)
    }
    if (page) return page
    throw error
  }
}
