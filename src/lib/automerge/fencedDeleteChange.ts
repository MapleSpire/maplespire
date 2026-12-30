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
 * did everyone receive THIS delete?
 *
 * An entity on the server says nothing of it: the delete may never have
 * arrived, or it arrived and a colleague put the entity back. Written again in
 * the second case, it takes the colleague's work away. So the server is asked
 * about the change that made the delete (`durable-heads` answers for any
 * change, not only for the current heads).
 */

import { getChangesMetaSince, getObjectId, inspectChange, type Doc } from '@automerge/automerge'
import type { DurableHeadAcknowledgement } from './durableSync'

export interface DeleteChange { hash: string; /** Whole seconds, the clock of its author. */ time: number }

/** Key of `collection` → the changes that made its last delete: those with no
 * later put between them. Only changes after the heads `since` and not older
 * than `from` (seconds) are decoded. An entity put back since keeps its entry:
 * the caller compares the dates. */
export function deleteChanges(doc: Doc<unknown>, collection: string, { since = [], from = 0 }: { since?: readonly string[]; from?: number } = {}): Map<string, DeleteChange[]> {
  const map = (doc as Record<string, unknown>)[collection]
  const object = map && typeof map === 'object' ? getObjectId(map as never) : null
  const out = new Map<string, DeleteChange[]>()
  if (!object) return out
  const putBack = new Set<string>()
  for (const { hash, time } of getChangesMetaSince(doc, [...since])) {
    if (time < from) continue
    for (const op of (inspectChange(doc, hash)?.ops ?? []) as Array<{ action: string; obj: string; key?: string }>) {
      if (op.obj !== object || op.key === undefined) continue
      if (op.action !== 'del') { putBack.add(op.key); continue }
      const before = putBack.delete(op.key) ? [] : out.get(op.key) ?? []
      if (!before.some((change) => change.hash === hash)) before.push({ hash, time })
      out.set(op.key, before)
    }
  }
  return out
}

/** `received`: the delete is done, whatever the entity is now. `aside`: it
 * reached no document that serves anyone. `unknown`: nothing may be written, nor forgotten. */
export type DeleteVerdict = 'received' | 'aside' | 'unknown'

type Answer = DurableHeadAcknowledgement & { epochRetired?: boolean; overlayReaped?: boolean }

/** One answer per change that made the delete: one received is enough. `every`:
 * one per document noted after it, which of them held it being unknown. */
export function deleteVerdict(id: string, answers: ReadonlyArray<Answer | undefined>, every = false): DeleteVerdict | undefined {
  const named = (answer: DurableHeadAcknowledgement | undefined) => answer?.deletionsLeftAside?.includes(id) === true
  const nobodyHas = (answer: DurableHeadAcknowledgement | undefined) => named(answer) || answer?.missing || answer?.storedApart
  if (answers.length === 0) return 'unknown'
  if (every ? answers.every((answer) => answer?.durable) : answers.some((answer) => answer?.durable)) return 'received'
  // Retired for another epoch, or not a classic document: as before.
  if (answers.some((answer) => answer?.epochRetired || answer?.overlayReaped)) return undefined
  if (every ? answers.some(named) : answers.every(nobodyHas)) return 'aside'
  return 'unknown'
}
