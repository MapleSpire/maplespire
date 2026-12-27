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

import type { Group } from '../../types'
import { advanceEditBase, rebaseDirtyOverRemote } from './dirtyFieldRebase'
import { deepEqualPlain } from './entityIntents'
import { stripUndefined } from './docSafe'

/**
 * Local-edit overlay for groups — the equivalent of the bridge's `editsObjects`
 * / `editsConnections` maps, which groups never had.
 *
 * Why it is needed. Every projection rewrites `state.groups` wholesale from the
 * ModelMeta (or server render) snapshot, and ModelMeta only advances when the
 * debounced `writeSmallCollections` flush runs. The 'normal' write debounce is
 * a pure trailing timer, so a continuous typing burst keeps postponing it: for
 * the whole burst the snapshot still holds the pre-edit name. Any projection
 * landing in that window — a live-sync refresh, an SSE invalidation, a model-doc
 * change — restored the old name, and because the right sidebar renders a
 * controlled input straight off the store, React reset the DOM value and the
 * characters vanished mid-word.
 *
 * Objects were never exposed to this, purely because `editsObjects` re-applies
 * the local value on every projection. That overlay is the entire difference
 * between renaming a shape (fine) and renaming a group (dropped letters).
 *
 * Lifetime is deliberately short: an entry is captured on the keystroke and
 * retired the moment that exact ref is durable in ModelMeta. Holding it any
 * longer would out-rank a genuine remote edit to the same group.
 */
export class GroupEditOverlay {
  private edits = new Map<string, Group>()
  private rendered = new Map<string, Group>()
  /** Per staged group, the projected value its edit started from (or
   * the last one it was rebased on) — what "changed here" is measured against. */
  private bases = new Map<string, Group>()
  /** Per group, this tab's view of it at its last sync point — the
   * last projection that carried it, or the last ModelMeta write of it
   * (`noteWritten`). A store value equal to it changed nothing here. */
  private known = new Map<string, Group>()

  /** Baseline: what the last projection actually rendered, pre-overlay. */
  rebaseline(projected: readonly Group[]): void {
    this.rendered = new Map(projected.map((group) => [group.id, group]))
    for (const group of projected) this.known.set(group.id, group)
  }

  /** The store's groups as just written to ModelMeta — the tab's view
   * at this sync point, NOT what ModelMeta holds after the merge: a
   * colleague's field the store has not received yet must keep reading as
   * "not changed here" at the next write. `rendered` too: left behind, a group
   * created here was staged again by every later gesture until a projection,
   * and a write then put it back after a colleague had deleted it. */
  noteWritten(groups: readonly Group[]): void {
    for (const group of groups) {
      this.known.set(group.id, group)
      this.rendered.set(group.id, group)
    }
  }

  /**
   * Capture any group in the store that differs by reference from both the
   * projected baseline and what is already staged. Immer gives an edited group
   * a fresh reference, so identity is the signal — the same test the object arm
   * uses.
   */
  captureLocalEdits(groups: readonly Group[]): void {
    for (const group of groups) {
      if (this.rendered.get(group.id) !== group && this.edits.get(group.id) !== group) {
        if (!this.edits.has(group.id)) {
          const base = this.known.get(group.id)
          if (base !== undefined) this.bases.set(group.id, base)
          else this.bases.delete(group.id)
        }
        this.edits.set(group.id, group)
      }
    }
  }

  /** Re-apply staged edits over a projected snapshot, keeping any staged group
   * the snapshot has not caught up to yet.
   *
   * A staged group takes, from a projection that moved since its base,
   * every field the edit did not change (a colleague's colour while the name
   * is being typed), and keeps the ones it did. Before, the whole staged group
   * went back over the projection, and the next ModelMeta write — the store's
   * full set — undid the colleague's field (browser: 7 of
   * 10 trials). The
   * rebased group is staged in place of the old one, so the store, which
   * receives it, holds the staged reference and nothing is captured again. */
  apply(projected: readonly Group[]): Group[] {
    if (this.edits.size === 0) return projected as Group[]
    const seen = new Set<string>()
    const merged = projected.map((group) => {
      seen.add(group.id)
      const staged = this.edits.get(group.id)
      if (staged === undefined) return group
      const base = this.bases.get(group.id)
      if (base !== undefined && base !== group) {
        const next = rebaseDirtyOverRemote(staged, base, group)
        // Not `group` whole: a render may be older than this tab's own write,
        // and a field the edit changed must keep reading as changed.
        this.bases.set(group.id, advanceEditBase(staged, base, group))
        if (next !== staged) this.edits.set(group.id, next)
        return next
      }
      return staged
    })
    for (const [id, group] of this.edits) if (!seen.has(id)) merged.push(group)
    return merged
  }

  /** What the store's value of group `id` is measured against at the
   * ModelMeta write — the base of its staged edit, else the tab's view at its
   * last sync point. Undefined: no base known, the write stays whole. */
  writeBase(id: string): Group | undefined {
    return this.bases.get(id) ?? this.known.get(id)
  }

  /** Drop entries whose value has been written to ModelMeta.
   *
   * By value, not only by reference. A projection can hand
   * the store an equal group on a new reference (measured: a group created
   * here, `bridgeRepointCarryQa.test.ts` « OUT-OF-ORDER »); by reference the
   * entry then outlived its write forever, `apply` kept it over every later
   * projection — a colleague's rename never reached the store — and the next
   * write put the old name back over it.
   * A key whose value is `undefined` counts as absent: ModelMeta cannot hold
   * one (the write strips it), so the store's copy back from ModelMeta lacks
   * the key the staged group carried (`domainId: undefined`, measured). At
   * EVERY depth, as the write strips: a pasted icon with no dark
   * artwork carries `iconAssignment.iconDarkPath: undefined` (`copyStyle.ts`
   * `asPastedIcon`), and a top-level-only comparison kept that group staged —
   * the same defect again (`bridgeRepointCarryQa.test.ts`). */
  retireDurable(groups: readonly Group[]): void {
    for (const group of groups) {
      const staged = this.edits.get(group.id)
      if (staged !== undefined && (staged === group || deepEqualPlain(stripUndefined(staged), stripUndefined(group)))) {
        this.edits.delete(group.id)
        this.bases.delete(group.id)
      }
    }
  }

  /** The user deleted the group: its staged edit goes with it. `apply` keeps a
   * staged group the projection lacks (that is how a new group survives until
   * its write), so one left here put the deleted group back on screen, and the
   * next write, then of the store's full set, put it back into ModelMeta
   * `known` stays:
   * a delete undone at once is still measured from the last sync point.
   * `rendered` goes: the undo can hand back the projected reference itself,
   * and it must be staged to be written again. */
  discard(id: string): void {
    this.edits.delete(id)
    this.bases.delete(id)
    this.rendered.delete(id)
  }

  /** Whether an edit made here still waits for its write. */
  isStaged(id: string): boolean {
    return this.edits.has(id)
  }

  /** Workspace/version switch: a group staged against the previous workspace
   * must never reappear over the new one's groups. */
  clear(): void {
    this.edits.clear()
    this.bases.clear()
    this.known.clear()
    this.rendered = new Map()
  }

  /** Staged count — for assertions and diagnostics only. */
  get size(): number {
    return this.edits.size
  }
}
