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
 * The entities of one kind whose row may be missing because of a
 * ModelMeta tombstone (ordinary plane). A SUPERSET: an id is added before the
 * write that deletes its row or leaves it out, so a commit whose answer is lost
 * still leaves the debt; a useless entry costs one look when its tombstone goes.
 *
 * Held by the WORKSPACE, not by a shard: the write head an entity was restored
 * into can be retired, parked or folded before the tombstone is lifted.
 *
 * By INNER id, what a row is stored under. In memory: the next owner's cold
 * build, or B4 of an adopting attach, starts from the documents.
 */
export class OwedRows {
  private readonly entries = new Map<string, { stamp: number; asked: boolean }>()
  private stamp = 0

  get size(): number { return this.entries.size }

  add(id: string): void { this.entries.set(id, { stamp: ++this.stamp, asked: false }) }

  /** The ids no longer tombstoned. One still tombstoned is asked for anew once
   * lifted. */
  lifted(tombstoned: ReadonlySet<string>): string[] {
    const out: string[] = []
    for (const [id, entry] of this.entries) {
      if (tombstoned.has(id)) entry.asked = false
      else out.push(id)
    }
    return out
  }

  /** True the first time, and every time with `again`: a pass that ran without
   * writing the row must not start itself over at once. */
  ask(id: string, again: boolean): boolean {
    const entry = this.entries.get(id)
    if (!entry || (entry.asked && !again)) return false
    entry.asked = true
    return true
  }

  /** Those of `ids` that are owed, each with the stamp {@link settle} wants. */
  stampsOf(ids: Iterable<string>): Map<string, number> {
    const out = new Map<string, number>()
    if (this.entries.size) {
      for (const id of ids) {
        const entry = this.entries.get(id)
        if (entry) out.set(id, entry.stamp)
      }
    }
    return out
  }

  /** The rows are committed: no longer owed, except one added again since. */
  settle(stamps: ReadonlyMap<string, number>): void {
    for (const [id, stamp] of stamps) if (this.entries.get(id)?.stamp === stamp) this.entries.delete(id)
  }

  /** No listed shard holds it. */
  forget(id: string): void { this.entries.delete(id) }
}
