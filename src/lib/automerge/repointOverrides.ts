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
import type { CarriedOverrideFinding, EntityIntentKind } from './entityIntents'
import { HELD_DELETE_REASON, MEMBER_PATH, MEMBER_REASON, MISSING_DIAGRAM_PATH, MISSING_DIAGRAM_REASON, PLACES_PATH, PLACES_REASON, placesOf, type OverrideRow } from './epochOverrides'

/**
 * the default-version carry work — the field-merge and re-apply rules on a change of DEFAULT VERSION.
 *
 * When a tab follows the new default, its unconfirmed work is carried into the
 * new version by the browser (`carryRepointedWork` in the bridge, replayed by
 * `planCarriedUpsert`). Where the new version holds a typed field otherwise,
 * the new version's value stays and the typed value is recorded HERE, then
 * offered back to its author in the same review as the epoch overrides
 * (`EpochOverridesPanel`): all checked by default, each uncheckable, with
 * « Show in diagram » on the live model.
 *
 * Unlike an epoch override, nothing of this lives on the server: the carry is
 * the browser's, and so is the record. It is kept in the ref's own store
 * (`workspaceKvStore()`, the TEXT of the ref, `L/current`), which a later move
 * of the default does not change, and written BEFORE the intent that carried
 * the field is acknowledged: a record lost after the acknowledgement would be
 * the silent loss this module exists to end.
 *
 * Every change is ONE atomic `update` of the record (two tabs of the profile
 * share it). A decided row (re-applied or discarded) leaves `rows` and its id
 * goes to `decided`, so a replay planned again from the same intent revision
 * never offers it twice.
 */

export const REPOINT_OVERRIDES_KEY = 'repoint-overrides:v1'
/** Decided ids kept, most recent last: past it the oldest fall off. The ids
 * carry this page's session, so an id that fell off can only be planned again
 * by this page, from an intent acknowledged long before. */
export const REPOINT_DECIDED_MAX = 512

/**
 * This page load, in every row id. Intent revisions restart at the highest
 * journaled one on each load and are counted per tab, so `kind:id|field|r<rev>`
 * named two different carries of two sessions or two tabs; the later one was
 * taken for the earlier, decided or pending, and acknowledged without a row
 * (correctness review B3, architect review, the default-version carry work). Within one page a revision
 * is never reused: the same carry recorded twice still makes the same id.
 */
export const PAGE_SESSION: string = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID().slice(0, 8)
  : Math.random().toString(36).slice(2, 10)

export interface RepointOverrideRow extends OverrideRow {
  source: 'repoint'
  /** `kind:id` of the carried intent, with its revision: the dedup key. */
  intentKey: string
  revision: number
}

interface Journal {
  rows: Record<string, RepointOverrideRow>
  /** id → when it was decided. */
  decided: Record<string, number>
}

const COLLECTION_OF: Record<EntityIntentKind, string> = {
  object: 'objects',
  connection: 'connections',
  group: 'groups',
  domain: 'domains',
  tagSnapshot: 'tagSnapshots',
  decisionRecord: 'decisionRecords',
  comment: 'comments',
  flow: 'flows',
  diagram: 'diagrams',
}

export function isRepointRow(row: OverrideRow): row is RepointOverrideRow {
  return (row as Partial<RepointOverrideRow>).source === 'repoint'
}

/** The rows a replay's findings make. `workspace` is the version the replay
 * wrote into (`landscapeId/versionId`), shown as the row's target. */
/**
 * A short fingerprint of what the user typed, in the row id. With the page
 * session ({@link PAGE_SESSION}) it keeps two values apart even if a revision
 * were reused. The same carry recorded twice (a retry) still makes the same id. FNV-1a over the
 * value's JSON, keys sorted.
 */
export function valueFingerprint(value: unknown): string {
  const json = JSON.stringify(value === undefined ? null : value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v)
  let hash = 0x811c9dc5
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export function rowsFromFindings(
  findings: readonly CarriedOverrideFinding[],
  workspace: string,
  now: Date = new Date(),
  session: string = PAGE_SESSION,
): RepointOverrideRow[] {
  const rows: RepointOverrideRow[] = []
  const createdAt = now.toISOString()
  for (const finding of findings) {
    const collection = COLLECTION_OF[finding.kind]
    if (!collection) continue
    const intentKey = `${finding.kind}:${finding.id}`
    const base = {
      source: 'repoint' as const, intentKey, revision: finding.revision, entityKind: finding.kind, entityId: finding.id,
      currentHeadsAtForward: [], targetDoc: workspace, state: 'pending', createdAt,
      ...(finding.diagramId ? { diagramId: finding.diagramId } : {}),
    }
    if (finding.heldDelete) {
      // The user's object DELETE, held back because the new
      // version holds connections to the object they never saw. Re-applied,
      // it deletes the object and those connections together.
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|-|r${finding.revision}|${valueFingerprint(finding.heldDelete)}|${session}`,
        path: [collection, finding.id], reason: HELD_DELETE_REASON,
        lateValue: finding.heldDelete, currentValueAtForward: null,
      })
      continue
    }
    if (finding.missingDiagram) {
      // One row per missing diagram, beside any row of the
      // entity's own fields.
      const { diagramId } = finding.missingDiagram
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|@${diagramId}|r${finding.revision}|${valueFingerprint(finding.missingDiagram)}|${session}`,
        path: [MISSING_DIAGRAM_PATH, finding.id, diagramId], reason: MISSING_DIAGRAM_REASON,
        lateValue: finding.missingDiagram, currentValueAtForward: null,
      })
      continue
    }
    if (finding.member) {
      // One row per member and diagram.
      const { diagramId, list } = finding.member
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|#${diagramId}|r${finding.revision}|${valueFingerprint(finding.member)}|${session}`,
        path: [MEMBER_PATH, finding.id, diagramId, list], reason: MEMBER_REASON,
        lateValue: finding.member, currentValueAtForward: null,
      })
      continue
    }
    if (finding.places) {
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|~places|r${finding.revision}|${valueFingerprint(finding.places)}|${session}`,
        path: [PLACES_PATH, finding.id], reason: PLACES_REASON, lateValue: finding.places, currentValueAtForward: null,
      })
      continue
    }
    if (finding.deleted) {
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|*|r${finding.revision}|${valueFingerprint(finding.deleted)}|${session}`,
        path: [collection, finding.id], reason: 'entity-deleted', lateValue: finding.deleted, currentValueAtForward: null,
      })
      continue
    }
    for (const field of finding.fields) {
      rows.push({
        ...base, id: `repoint|${workspace}|${intentKey}|${field.field}|r${finding.revision}|${valueFingerprint(field.mine)}|${session}`,
        path: [collection, finding.id, field.field], reason: 'leaf',
        // JSON has no `undefined`: a field the user REMOVED is offered as null.
        lateValue: field.mine === undefined ? null : field.mine,
        currentValueAtForward: field.theirs === undefined ? null : field.theirs,
      })
    }
  }
  return rows
}

function emptyJournal(): Journal {
  return { rows: {}, decided: {} }
}

function asJournal(value: unknown): Journal {
  if (!value || typeof value !== 'object') return emptyJournal()
  const v = value as Partial<Journal>
  const rows: Record<string, RepointOverrideRow> = {}
  for (const [id, row] of Object.entries(v.rows ?? {})) {
    if (row && typeof row === 'object' && row.id === id && row.source === 'repoint' && Array.isArray(row.path)) rows[id] = row
  }
  const decided: Record<string, number> = {}
  for (const [id, at] of Object.entries(v.decided ?? {})) if (typeof at === 'number') decided[id] = at
  return { rows, decided }
}

function bounded(decided: Record<string, number>): Record<string, number> {
  const entries = Object.entries(decided)
  if (entries.length <= REPOINT_DECIDED_MAX) return decided
  return Object.fromEntries(entries.sort((a, b) => a[1] - b[1]).slice(-REPOINT_DECIDED_MAX))
}

/** the places of a diagram are one row while it waits. A pending
 * one takes the shapes of the new one with it, each with its later place: a
 * shape can go back to one place only. Under an id of its
 * own, so that deciding the earlier row, already on screen, drops no shape. */
function withPendingPlaces(journal: Journal, row: RepointOverrideRow): RepointOverrideRow | null {
  const value = placesOf(row)
  if (!value) return row
  const pending = Object.values(journal.rows).find((other) => other.targetDoc === row.targetDoc && placesOf(other)?.diagramId === value.diagramId)
  if (!pending) return row
  const key = ({ id, space }: { id: string; space: string }) => `${space} ${id}`
  const before = placesOf(pending)!
  const latest = new Map(before.places.map((place) => [key(place), place]))
  for (const place of value.places) if (place.at >= (latest.get(key(place))?.at ?? 0)) latest.set(key(place), place)
  const places = [...latest.values()]
  const same = (list: typeof places) => valueFingerprint([...list].sort((a, b) => (key(a) < key(b) ? -1 : 1)))
  if (same(places) === same(before.places)) return null
  delete journal.rows[pending.id]
  const lateValue = { ...value, places }
  return { ...row, id: `${row.id}+${valueFingerprint(lateValue)}`, lateValue }
}

/**
 * Record `rows` (atomic). A row already decided, or already pending, is not
 * added again. Two values of the same field (two tabs, or two default moves)
 * are BOTH kept and offered: revisions are numbered per tab, so no row may
 * replace another on their strength (architect review, the default-version carry work) — dropping one
 * would lose what was typed. Rows are listed, and re-applied, in the order
 * they were recorded: the one recorded last is written last.
 * Resolves with the pending rows after the write; REJECTS when the write did
 * not commit — the caller must then not acknowledge the carried intents.
 */
export async function recordRepointOverrides(store: KvStore, rows: readonly RepointOverrideRow[]): Promise<RepointOverrideRow[]> {
  let after: Journal = emptyJournal()
  await store.update<Journal>(REPOINT_OVERRIDES_KEY, (stored) => {
    const journal = asJournal(stored)
    for (const row of rows) {
      if (journal.decided[row.id] !== undefined || journal.rows[row.id]) continue
      const kept = withPendingPlaces(journal, row)
      if (kept) journal.rows[kept.id] = kept
    }
    after = journal
    return journal
  })
  return Object.values(after.rows)
}

/** The pending rows; none when the store cannot be read. */
export async function loadRepointOverrides(store: KvStore): Promise<RepointOverrideRow[]> {
  return Object.values(asJournal(await store.get<Journal>(REPOINT_OVERRIDES_KEY)).rows)
}

/** Re-applied or discarded by the user: out of the review for good. Rejects
 * when the write did not commit (the rows then stay offered). */
export async function decideRepointOverrides(store: KvStore, ids: readonly string[], now: number = Date.now()): Promise<void> {
  if (ids.length === 0) return
  await store.update<Journal>(REPOINT_OVERRIDES_KEY, (stored) => {
    const journal = asJournal(stored)
    for (const id of ids) {
      delete journal.rows[id]
      journal.decided[id] = now
    }
    return { rows: journal.rows, decided: bounded(journal.decided) }
  })
}

/** Undo of a re-apply or of a discard: the rows are offered again. */
export async function revertRepointOverrides(store: KvStore, rows: readonly RepointOverrideRow[]): Promise<void> {
  if (rows.length === 0) return
  await store.update<Journal>(REPOINT_OVERRIDES_KEY, (stored) => {
    const journal = asJournal(stored)
    for (const row of rows) {
      delete journal.decided[row.id]
      journal.rows[row.id] = row
    }
    return journal
  })
}
