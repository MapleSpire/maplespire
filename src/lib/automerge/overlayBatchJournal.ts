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

import type { KvStore } from '../modelQuery/kvStore'
import { PINNED_WORKSPACE_FIELD, isStaleDurabilityStore, rekeyJournalEntries } from './durabilityNamespace'

export type OverlayBatchCollection = 'object' | 'connection'
export type OverlayBatchTerminalStatus = 'projected' | 'forwarded' | 'conflict'

export interface OverlayBatchJournalEntry {
  batchId: string
  workspaceKey: string
  collection: OverlayBatchCollection
  documentId: string
  createdAt: number
}

const STORAGE_KEY = 'overlay-write-batches:v2'
/** What a namespace move (`durabilityJournalMove.ts`) must carry. */
export const OVERLAY_BATCH_JOURNAL_KEY = STORAGE_KEY

export function createOverlayBatchId(collection: OverlayBatchCollection): string {
  const token = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `overlay-${collection}-${token}`
}

export class OverlayBatchJournal {
  private readonly entries = new Map<string, OverlayBatchJournalEntry>()
  /** Batches this journal held and saw end: a persist removes them from the
   * key, and only them (`persistOverlayBatchJournal`). */
  private readonly ended = new Set<string>()

  record(entry: OverlayBatchJournalEntry): void {
    this.entries.set(entry.batchId, { ...entry })
  }

  terminal(batchIds: readonly string[]): void {
    for (const batchId of batchIds) {
      if (this.entries.delete(batchId)) this.ended.add(batchId)
    }
  }

  hasEnded(batchId: string): boolean {
    return this.ended.has(batchId)
  }

  pending(workspaceKey: string): OverlayBatchJournalEntry[] {
    return [...this.entries.values()]
      .filter((entry) => entry.workspaceKey === workspaceKey)
      .sort((left, right) => left.createdAt - right.createdAt || left.batchId.localeCompare(right.batchId))
      .map((entry) => ({ ...entry }))
  }

  hasPendingDocument(workspaceKey: string, documentId: string): boolean {
    return this.pending(workspaceKey).some((entry) => entry.documentId === documentId)
  }

  hydrate(workspaceKey: string, entries: readonly OverlayBatchJournalEntry[] | undefined): void {
    for (const entry of entries ?? []) {
      if (entry.workspaceKey === workspaceKey) this.record(entry)
    }
  }

  /** drop from memory the batches a `current` session adopted
   * from a deep link of a version other than `workspace` (pinned). Their copy
   * stays in that version's key: a persist keeps what it does not hold.
   * Returns how many. */
  forgetPinnedElsewhere(workspaceKey: string, workspace: string): number {
    let dropped = 0
    for (const [batchId, entry] of [...this.entries]) {
      const pin = (entry as unknown as Record<string, unknown>)[PINNED_WORKSPACE_FIELD]
      if (entry.workspaceKey === workspaceKey && typeof pin === 'string' && pin !== workspace) {
        this.entries.delete(batchId)
        dropped++
      }
    }
    return dropped
  }
}

export const overlayBatchJournal = new OverlayBatchJournal()

export async function hydrateOverlayBatchJournal(store: KvStore, workspaceKey: string): Promise<void> {
  // a sibling ref's batches of the same namespace are ours.
  overlayBatchJournal.hydrate(workspaceKey, rekeyJournalEntries(await store.get<OverlayBatchJournalEntry[]>(STORAGE_KEY), workspaceKey, store.namespace))
}

/**
 * Write this tab's pending batches into the key, by MERGE: a deep-link tab and a `current` tab of the same
 * version now share the namespace, and a plain `set` of one tab's batches —
 * or a `del` when it had none — erased the other tab's. A batch leaves the key
 * only once THIS journal saw it end; a batch it never held stays.
 */
export async function persistOverlayBatchJournal(store: KvStore, workspaceKey: string): Promise<void> {
  // the durability-journal namespace fix (architect R3-1): a write armed by an earlier session of the
  // active ref, into a namespace it is no longer bound to, is dropped.
  if (isStaleDurabilityStore(store, workspaceKey)) return
  const entries = overlayBatchJournal.pending(workspaceKey)
  const mine = new Set(entries.map((entry) => entry.batchId))
  await store.update<OverlayBatchJournalEntry[] | undefined>(STORAGE_KEY, (persisted) => {
    const kept = (Array.isArray(persisted) ? persisted : []).filter((entry) =>
      !!entry && typeof entry.batchId === 'string' && !mine.has(entry.batchId) && !overlayBatchJournal.hasEnded(entry.batchId))
    const next = [...kept, ...entries]
    return next.length > 0 ? next : undefined
  })
}
