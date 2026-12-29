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

import type { Diagram } from '../../types'

/**
 * the SCALAR diagram fields (name, description, domain, view
 * settings…) a local edit changed and that the diagram's DiagramDoc does not
 * hold yet.
 *
 * The bridge writes a diagram's scalar fields into its DiagramDoc only while
 * that document is the ATTACHED active one (flushWrite step 3). An edit made
 * while it is not — the window between the switch to a new diagram and the
 * attach of its document, or a diagram left before the attach — reached the
 * store and the registry meta (the summary inbox, a registry shard) but never
 * the document, and the document is what the server projects the row from
 * (`mergeDiagramDocOverRow`, the document wins over the row). And the open's
 * own projection (`projectActiveFromServer`) rebuilt the store from a registry
 * meta the debounced flush had not rewritten yet, putting the default name
 * back on screen. Measured (41 misnamed ids of one instrumented run: 10 never attached, 31
 * reverted by the open's projection).
 *
 * So a local edit is held here, field by field — the value the user gave
 * last, the value the first held edit replaced (`from`) and the time of the
 * last edit (`at`) — until it is written into that diagram's DiagramDoc;
 * meanwhile every projection lays it over what it projects (`overlay`), so no
 * registry meta older than the edit can put an older value back. A write made
 * late (the document resolved after the edit) honours edit recency
 * (`planLateWrite`): a value another writer put in the document AFTER this
 * edit wins over it. Only USER edits are noted (the bridge calls `note` from
 * its store subscriber, never under a remote projection). Composition,
 * layouts, routing and scope overrides are NOT scalar and keep their own
 * carriers (the active-doc write, the placement and collection journals,
 * `setObjectScopesForReconcile`).
 */
export type OwedScalar = string | number | boolean | null | undefined

export interface OwedField {
  /** The value the user gave last (`undefined`: the field was cleared). */
  value: OwedScalar
  /** The value the first still-owed edit replaced. */
  from: OwedScalar
  /** When the user gave `value` (this client's clock, ms). */
  at: number
  /** when the debt was taken over, if later: its age counts from there. */
  owedAt?: number
}

/** The persisted form (`undefined` has no JSON form: `cleared` / `fromCleared`). */
export interface StoredOwedField {
  value?: OwedScalar
  cleared?: true
  from?: OwedScalar
  fromCleared?: true
  at: number
  owedAt?: number
}
export type StoredOwedEdits = Record<string, Record<string, StoredOwedField>>
/** A field this tab stopped owing, at the edit time it held then. */
export interface OwedRemoval { id: string; key: string; at: number }

function isScalar(value: unknown): value is OwedScalar {
  return value === undefined || value === null || typeof value === 'string'
    || typeof value === 'number' || typeof value === 'boolean'
}

function holds(record: Readonly<Record<string, unknown>>, key: string, value: OwedScalar): boolean {
  return value === undefined ? !(key in record) || record[key] === undefined : record[key] === value
}

function toStored(field: OwedField): StoredOwedField {
  return {
    ...(field.value === undefined ? { cleared: true as const } : { value: field.value }),
    ...(field.from === undefined ? { fromCleared: true as const } : { from: field.from }),
    at: field.at,
    ...(field.owedAt === undefined ? {} : { owedAt: field.owedAt }),
  }
}

function fromStored(field: unknown): OwedField | null {
  if (!field || typeof field !== 'object') return null
  const stored = field as StoredOwedField
  if (typeof stored.at !== 'number' || !Number.isFinite(stored.at)) return null
  const value = stored.cleared ? undefined : stored.value
  const from = stored.fromCleared ? undefined : stored.from
  if (!isScalar(value) || !isScalar(from)) return null
  return { value, from, at: stored.at, ...(typeof stored.owedAt === 'number' && Number.isFinite(stored.owedAt) ? { owedAt: stored.owedAt } : {}) }
}

/**
 * The persisted debt after one tab's changes: its fields added (a field
 * stored with a NEWER edit time — another tab's later edit — is kept), the
 * fields it stopped owing removed unless the stored one is newer than what it
 * retired. Never this tab's memory written over the key (another tab, or the
 * previous session, may owe more).
 */
export function mergeStoredOwedEdits(
  stored: unknown,
  upserts: StoredOwedEdits,
  removals: readonly OwedRemoval[],
): StoredOwedEdits {
  const out: StoredOwedEdits = {}
  const put = (id: string, key: string, field: StoredOwedField) => {
    if (!out[id]) out[id] = {}
    out[id][key] = field
  }
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [id, fields] of Object.entries(stored as Record<string, unknown>)) {
      if (!fields || typeof fields !== 'object') continue
      for (const [key, field] of Object.entries(fields as Record<string, unknown>)) {
        const parsed = fromStored(field)
        if (parsed) put(id, key, toStored(parsed))
      }
    }
  }
  for (const [id, fields] of Object.entries(upserts)) {
    for (const [key, field] of Object.entries(fields)) {
      const current = out[id]?.[key]
      if (!current || current.at <= field.at) put(id, key, field)
    }
  }
  for (const removal of removals) {
    const current = out[removal.id]?.[removal.key]
    if (!current || current.at > removal.at) continue
    delete out[removal.id][removal.key]
    if (Object.keys(out[removal.id]).length === 0) delete out[removal.id]
  }
  return out
}

/** What a late write of one diagram's owed fields does to its document. */
export interface LateWritePlan {
  /** Written: the document still holds what the user replaced, or nothing
   * newer than the edit changed it. */
  write: string[]
  /** Dropped: another writer changed the field in the document after the
   * edit (`changedSince` says so) — the newer edit wins. */
  yield: string[]
}

export class OwedDiagramDocEdits {
  private readonly owed = new Map<string, Map<string, OwedField>>()
  private readonly upserted = new Set<string>()
  private removed: OwedRemoval[] = []

  get size(): number {
    return this.owed.size
  }

  ids(): string[] {
    return [...this.owed.keys()]
  }

  has(id: string): boolean {
    return this.owed.has(id)
  }

  /** The owed values of `id`, as a plain record (`undefined` = removed). */
  fields(id: string): Record<string, OwedScalar> | undefined {
    const fields = this.owed.get(id)
    return fields ? Object.fromEntries([...fields].map(([key, field]) => [key, field.value])) : undefined
  }

  /** Record every scalar field a local edit changed between two store
   * slices. A diagram absent from `previous` is a creation: its document is
   * built from the store, nothing is owed. */
  note(previous: readonly Diagram[], next: readonly Diagram[], now = Date.now()): void {
    if (previous === next) return
    const aligned = previous.length === next.length
    let before: Map<string, Diagram> | null = null
    for (let index = 0; index < next.length; index += 1) {
      const diagram = next[index]
      let prior: Diagram | undefined
      if (aligned && previous[index]?.id === diagram.id) {
        prior = previous[index]
      } else {
        before ??= new Map(previous.map((candidate) => [candidate.id, candidate]))
        prior = before.get(diagram.id)
      }
      if (!prior || prior === diagram) continue
      const was = prior as unknown as Record<string, unknown>
      const after = diagram as unknown as Record<string, unknown>
      for (const key of new Set([...Object.keys(was), ...Object.keys(after)])) {
        if (key === 'id') continue
        const from = was[key]
        const to = after[key]
        if (from === to || !isScalar(from) || !isScalar(to)) continue
        let fields = this.owed.get(diagram.id)
        if (!fields) {
          fields = new Map()
          this.owed.set(diagram.id, fields)
        }
        const held = fields.get(key)
        fields.set(key, { value: to, from: held ? held.from : from, at: now })
        this.upserted.add(diagram.id)
      }
    }
  }

  /** one field another carrier took and the server never confirmed,
   * unless a later edit of it is owed already. */
  owe(id: string, key: string, value: OwedScalar, from: OwedScalar, at: number, now = Date.now()): void {
    const fields = this.owed.get(id) ?? new Map<string, OwedField>()
    const held = fields.get(key)
    if (held && held.at >= at) return
    this.owed.set(id, fields.set(key, { value, from: held ? held.from : from, at, owedAt: now }))
    this.upserted.add(id)
  }

  /** Whether `doc` lacks any owed value of `id`. */
  differs(id: string, doc: Readonly<Record<string, unknown>>): boolean {
    const fields = this.owed.get(id)
    if (!fields) return false
    for (const [key, field] of fields) if (!holds(doc, key, field.value)) return true
    return false
  }

  /**
   * The late write of `id` into `doc`: a field the document already holds is
   * nothing to write; one that still holds what the edit replaced is written;
   * one holding a THIRD value is written only if `changedSince(key, at)` says
   * no other change to it is newer than the edit — else the newer edit wins
   * (milestone C's per-field recency, owner-confirmed 2026-11-27).
   */
  planLateWrite(
    id: string,
    doc: Readonly<Record<string, unknown>>,
    changedSince: (key: string, at: number) => boolean,
  ): LateWritePlan {
    const plan: LateWritePlan = { write: [], yield: [] }
    for (const [key, field] of this.owed.get(id) ?? []) {
      if (holds(doc, key, field.value)) continue
      if (holds(doc, key, field.from) || !changedSince(key, field.at)) plan.write.push(key)
      else plan.yield.push(key)
    }
    return plan
  }

  /** Write the owed values of `id` into a DiagramDoc change draft (an
   * Automerge proxy: an `undefined` value is a deletion, never assigned).
   * `only`: these fields alone. */
  applyTo(id: string, draft: Record<string, unknown>, only?: readonly string[]): void {
    const fields = this.owed.get(id)
    if (!fields) return
    for (const [key, field] of fields) {
      if (only && !only.includes(key)) continue
      if (field.value === undefined) {
        if (key in draft) delete draft[key]
      } else if (draft[key] !== field.value) {
        draft[key] = field.value
      }
    }
  }

  /**
   * Stop owing what the DiagramDoc (`doc`) now holds. The bridge calls it at
   * the END of a write pass: the same pass wrote the registry meta this
   * client keeps for the id (the summary window and inbox, or the registry
   * shard), so from then on neither carrier a projection reads predates the
   * edit. Until then the overlay keeps it on screen.
   */
  retire(id: string, doc: Readonly<Record<string, unknown>> | undefined): void {
    const fields = this.owed.get(id)
    if (!fields || !doc) return
    for (const [key, field] of [...fields]) {
      if (holds(doc, key, field.value)) this.dropField(id, key)
    }
  }

  /** Give up the fields of `id` edited before `before` (ms); whether any was. */
  dropOlderThan(id: string, before: number): boolean {
    let dropped = false
    for (const [key, field] of [...(this.owed.get(id) ?? [])]) {
      if (Math.max(field.at, field.owedAt ?? 0) >= before) continue
      this.dropField(id, key)
      dropped = true
    }
    return dropped
  }

  /** Stop owing one field (written, or yielded to a newer edit). */
  dropField(id: string, key: string): void {
    const fields = this.owed.get(id)
    const field = fields?.get(key)
    if (!fields || !field) return
    fields.delete(key)
    this.removed.push({ id, key, at: field.at })
    if (fields.size === 0) this.owed.delete(id)
  }

  /** The projection's guard: a diagram with owed fields shows them. */
  overlay(diagrams: Diagram[]): Diagram[] {
    if (this.owed.size === 0) return diagrams
    let changed = false
    const out = diagrams.map((diagram) => {
      const fields = this.owed.get(diagram.id)
      if (!fields) return diagram
      const record = diagram as unknown as Record<string, unknown>
      let next: Record<string, unknown> | null = null
      for (const [key, field] of fields) {
        if (field.value === undefined ? !(key in record) : record[key] === field.value) continue
        next ??= { ...record }
        if (field.value === undefined) delete next[key]
        else next[key] = field.value
      }
      if (!next) return diagram
      changed = true
      return next as unknown as Diagram
    })
    return changed ? out : diagrams
  }

  /** Forget `id` entirely (the diagram is gone: nothing can carry it). */
  forget(id: string): void {
    for (const key of [...(this.owed.get(id)?.keys() ?? [])]) this.dropField(id, key)
  }

  /** Adopt a debt read back from storage (an earlier session, another tab):
   * a field this memory holds with a newer edit keeps the newer one. */
  adopt(stored: unknown): void {
    for (const [id, fields] of Object.entries(mergeStoredOwedEdits(stored, {}, []))) {
      for (const [key, raw] of Object.entries(fields)) {
        const field = fromStored(raw)
        if (!field) continue
        const held = this.owed.get(id)?.get(key)
        if (held && held.at >= field.at) continue
        let map = this.owed.get(id)
        if (!map) {
          map = new Map()
          this.owed.set(id, map)
        }
        map.set(key, field)
      }
    }
  }

  /** What changed since the last call, for the persisted mirror. */
  takePersistence(): { upserts: StoredOwedEdits; removals: OwedRemoval[] } {
    const upserts: StoredOwedEdits = {}
    for (const id of this.upserted) {
      const fields = this.owed.get(id)
      if (!fields) continue
      upserts[id] = Object.fromEntries([...fields].map(([key, field]) => [key, toStored(field)]))
    }
    this.upserted.clear()
    const removals = this.removed
    this.removed = []
    return { upserts, removals }
  }

  /** Session end: memory only; the persisted mirror stays for the next boot. */
  clear(): void {
    this.owed.clear()
    this.upserted.clear()
    this.removed = []
  }
}
