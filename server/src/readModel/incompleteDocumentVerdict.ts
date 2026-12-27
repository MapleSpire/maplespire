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
 * What storage holds of a document, judged against what was seen lost
 * and what an administrator accepted. Pure: the reading is `durableHeadsWorker`'s,
 * the rows are `read_model_incomplete_documents`'.
 *
 * Two facts shape the rules. Automerge names only the NEAREST missing changes:
 * when one comes back, the one behind it is named next. And a loss can hide a
 * loss: with the last orphan gone too, nothing is missing any more, and the
 * document reads as complete, older, with nobody told.
 */

/** What storage holds of one document. */
export interface StoredDocumentState {
  heads: readonly string[]
  /** Changes a stored change depends on and storage does not have. */
  missing: readonly string[]
  /** For each missing change and each that waits for one, the stored changes
   * that depend on it. */
  neededBy: ReadonlyMap<string, readonly string[]>
  /** Stored changes that cannot apply. */
  orphans: readonly string[]
  /** Damaged rows whose content is not back (`lostRowName`), an earlier
   * reading's included: the ones an incident names never just vanish. */
  unreadable: readonly string[]
  /** Is this change stored, applied or not? */
  holds(hash: string): boolean
}

/** The open incident of a document. */
export interface DocumentIncident {
  /** Everything ever seen in it: these only grow. */
  missing: readonly string[]
  orphans: readonly string[]
  heads: readonly string[]
  accepted: null | {
    /** Includes what was already gone when it was accepted. */
    missing: readonly string[]
    orphans: readonly string[]
    heads: readonly string[]
    unreadable: readonly string[]
  }
}

export type DocumentVerdict =
  /** Whole. `resolves`: an open incident ends here. */
  | { kind: 'complete'; resolves: boolean }
  /** Served without a certificate. `alsoMissing`: named only now, behind an
   * accepted change that came back; to be kept with the acceptance. */
  | { kind: 'accepted'; alsoMissing: readonly string[] }
  | { kind: 'refused'; reason: RefusalReason }

export type RefusalReason = 'missing' | 'unreadable' | 'lost_since' | 'undecodable'

/** What the incident saw and storage no longer holds. */
export function goneSince(state: Pick<StoredDocumentState, 'holds'>, open: DocumentIncident | null): string[] {
  if (!open) return []
  return [...new Set([...open.missing, ...open.orphans, ...open.heads])].filter((hash) => !state.holds(hash)).sort()
}

/** Is all that needs this change accepted, directly or through changes that
 * came back with it? A loop: a history can be long. */
function behindAccepted(neededBy: StoredDocumentState['neededBy'], known: ReadonlySet<string>): (hash: string) => boolean {
  const waits = new Map([...neededBy].map(([hash, by]) => [hash, by.length]))
  const needs = new Map<string, string[]>()
  for (const [hash, by] of neededBy) for (const needing of by) {
    const list = needs.get(needing)
    if (list) list.push(hash)
    else needs.set(needing, [hash])
  }
  const behind = new Set<string>()
  const queue = [...known]
  for (let at = 0; at < queue.length; at += 1) {
    for (const hash of needs.get(queue[at]!) ?? []) {
      waits.set(hash, waits.get(hash)! - 1)
      if (waits.get(hash) === 0 && !behind.has(hash)) {
        behind.add(hash)
        if (!known.has(hash)) queue.push(hash)
      }
    }
  }
  return (hash) => behind.has(hash)
}

/** An accepted document stays accepted, without a certificate, until what it
 * lost is back: damaged bytes included, so that no maintenance deletes them. */
export function judgeStoredDocument(state: StoredDocumentState, open: DocumentIncident | null): DocumentVerdict {
  if (!state.missing.length && !state.unreadable.length) {
    if (!open) return { kind: 'complete', resolves: false }
    if (!goneSince(state, open).length) return { kind: 'complete', resolves: true }
    if (!open.accepted) return { kind: 'refused', reason: 'lost_since' }
  }
  const accepted = open?.accepted
  if (!accepted) return { kind: 'refused', reason: state.missing.length ? 'missing' : 'unreadable' }
  if (state.unreadable.some((sha) => !accepted.unreadable.includes(sha))) return { kind: 'refused', reason: 'unreadable' }
  const known = new Set(accepted.missing)
  // Lost again since: what was accepted, and what was seen after it.
  if (goneSince(state, open).some((hash) => !known.has(hash) && !state.missing.includes(hash))) return { kind: 'refused', reason: 'lost_since' }
  const alsoMissing = state.missing.filter((hash) => !known.has(hash))
  return alsoMissing.every(behindAccepted(state.neededBy, known))
    ? { kind: 'accepted', alsoMissing }
    : { kind: 'refused', reason: 'missing' }
}
