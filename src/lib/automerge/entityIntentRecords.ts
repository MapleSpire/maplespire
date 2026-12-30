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
 * The v5 form of the entity journal, for objects and connections.
 *
 * Until v4 the journal held one record per entity and stage, and every loss
 * it lost came from one record taking another's place. Here a text typed
 * in another version, in another tab or after a restart is a record of its
 * own; a delete, an undo and « it exists » are records too. Nothing merges but
 * two copies of the SAME record ({@link recordIdentity}). What the records say
 * together is `entityIntentLedger.ts`'s business.
 *
 * The other families keep their v4 records, under the same storage key.
 */

import { stripUndefined } from './docSafe'
import type { SentCarrier } from './entityIntents'

/** A value, to compare only: its canonical JSON when short, else two hashes
 * and its length. An absent value and null are the same (JSON has no
 * `undefined`, and a removed field is written as null). */
export type Print = string
const PRINT_MAX = 80

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v) ?? 'null'
}

/** `reconcileTags` gives every entity on screen these, empty, and nobody typed
 * them. Elsewhere empty is a value: `waypoints3d: []` is a line without bends. */
const EMPTY_IS_ABSENT = new Set(['tagAssignments', 'tagOrder'])

/** The print of a field's value, to compare with others of the same field. */
export function printIn(field: string, value: unknown): Print {
  const empty = typeof value === 'object' && value !== null && Object.keys(value).length === 0
  return empty && EMPTY_IS_ABSENT.has(field) ? 'null' : printOf(value)
}

export function printOf(value: unknown): Print {
  const json = canonicalJson(value)
  if (json.length <= PRINT_MAX) return json
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul((b << 5 | b >>> 27) ^ code, 0x85ebca6b)
  }
  return `#${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}.${json.length}`
}

/** One field the user typed in this record. */
export interface FieldText {
  /** Null: the user removed the field. */
  value: unknown
  /** The text before the first keystroke of this record, then before each. */
  base: Print
  over: Print[]
  revision: number
  at: number
}

export type OutputState = 'written' | 'sent' | 'confirmed'

/** The work, seen in the documents of one version at the moment of a write. */
export interface Output {
  /** The concrete version (`landscapeId/versionId`); null: not known. */
  workspace: string | null
  carriers: SentCarrier[]
  batch?: string
  /** What of each field was there. Empty on a delete, an undo, an « exists ». */
  fields: Record<string, { revision: number; print: Print }>
  state: OutputState
  /** When the documents took it: the order in which one document's heads grew
   * (`sentCarriers`). Absent on one read from an older form. */
  wroteAt?: number
  /** Confirmed while a change of version was under way: the tab that holds it. */
  heldBy?: string
  /** The server threw the document away before it had this. */
  reaped?: true
  /** A delete of the user's was written over it. */
  erased?: true
}

interface RecordBase {
  v: 5
  workspaceKey: string
  kind: 'object' | 'connection'
  id: string
  /** The version shown when it was made; null: not known. */
  origin: string | null
  /** The page it was made in. */
  tab: string
  revision: number
  recordedAt: number
  outs: Output[]
  /** `PINNED_WORKSPACE_FIELD` and whatever else travels with a record. */
  [extra: string]: unknown
}

export interface TextRecord extends RecordBase {
  op: 'upsert'
  episode: number
  /** The whole entity as last shown, and as the server had it before. */
  snapshot: Record<string, unknown>
  baseline?: Record<string, unknown>
  carryBaseline?: Record<string, unknown>
  texts: Record<string, FieldText>
  offered: Record<string, { revision: number; row: string }>
  /** Of the fields not typed here: texts the one in `snapshot` replaced. A
   * server copy still showing one is behind ({@link EntityLedger.caughtUp}). */
  passed?: Record<string, Print[]>
}

export interface ActRecord extends RecordBase {
  op: 'delete' | 'undo' | 'exists'
  /** Later than every act or text this page knew of the entity. */
  at: number
  /** Delete, exists: the entity as the user saw it. */
  seen?: Record<string, unknown>
  /** Delete: the pages whose records its page held. */
  saw?: string[]
  /** Delete of a connection: its ends deleted by the same gesture. */
  goesWith?: string[]
  /** Exists: the versions where the user's own delete had been written. */
  undid?: string[]
  /** Exists: the user made the entity; no version is expected to have it. */
  created?: true
}

export type JournalRecord = TextRecord | ActRecord

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** A record this code can read. Anything else is kept as it is, counted by the
 * badge and replayed by nobody. */
export function isJournalRecord(value: unknown): value is JournalRecord {
  if (!isObject(value) || value.v !== 5 || (value.kind !== 'object' && value.kind !== 'connection')) return false
  if (typeof value.id !== 'string' || typeof value.tab !== 'string' || typeof value.revision !== 'number' || !Array.isArray(value.outs)) return false
  if (!value.outs.every((out) => isObject(out) && Array.isArray(out.carriers) && isObject(out.fields))) return false
  if (value.op === 'upsert') return typeof value.episode === 'number' && isObject(value.snapshot) && isObject(value.texts) && isObject(value.offered)
  return (value.op === 'delete' || value.op === 'undo' || value.op === 'exists') && typeof value.at === 'number'
}

const settled = new WeakMap<object, Record<string, unknown>>()
/** An entity as the disk takes it, with no undefined in it. It is never changed
 * in place, so the same object serves every copy, and is looked at once. */
function entityForDisk(value: Record<string, unknown>): Record<string, unknown> {
  let kept = settled.get(value)
  if (!kept) {
    kept = holdsUndefined(value) ? stripUndefined(value) : value
    settled.set(value, kept)
  }
  return kept
}
function holdsUndefined(value: unknown): boolean {
  if (value === undefined) return true
  if (value === null || typeof value !== 'object') return false
  return (Array.isArray(value) ? value : Object.values(value)).some(holdsUndefined)
}

/** A copy that shares only what is never changed in place. The whole journal is
 * copied at every keystroke. */
export function copyRecord(record: JournalRecord): JournalRecord {
  const copy: JournalRecord = { ...record, outs: record.outs.map((out) => ({ ...out })) }
  if (copy.op !== 'upsert') { if (copy.seen) copy.seen = entityForDisk(copy.seen); return copy }
  copy.texts = { ...copy.texts }
  copy.offered = { ...copy.offered }
  copy.snapshot = entityForDisk(copy.snapshot)
  if (copy.baseline) copy.baseline = entityForDisk(copy.baseline)
  if (copy.carryBaseline) copy.carryBaseline = entityForDisk(copy.carryBaseline)
  return copy
}

/** Two entries with the same identity are two copies of one record. */
export function recordIdentity(record: JournalRecord): string {
  return JSON.stringify([record.workspaceKey, record.kind, record.id, record.op, record.origin, record.tab, record.op === 'upsert' ? record.episode : record.at])
}

const STATE_RANK: Record<OutputState, number> = { written: 0, sent: 1, confirmed: 2 }
const outputIdentity = (out: Output): string => JSON.stringify([
  out.workspace, out.batch ?? out.carriers.map(({ documentId, heads }) => [documentId, [...heads].sort()]), Object.entries(out.fields).sort(([a], [b]) => (a < b ? -1 : 1)),
])

export function uniteOutputs(left: readonly Output[], right: readonly Output[]): Output[] {
  const out = left.map((item) => ({ ...item }))
  const at = new Map(out.map((item, index) => [outputIdentity(item), index]))
  for (const item of right) {
    const index = at.get(outputIdentity(item))
    if (index === undefined) { at.set(outputIdentity(item), out.length); out.push({ ...item }); continue }
    const twin = out[index]
    const further = STATE_RANK[item.state] > STATE_RANK[twin.state] ? item : twin
    out[index] = {
      ...further,
      ...(twin.heldBy ?? item.heldBy ? { heldBy: twin.heldBy ?? item.heldBy } : {}),
      ...(twin.reaped || item.reaped ? { reaped: true as const } : {}),
      ...(twin.erased || item.erased ? { erased: true as const } : {}),
    }
  }
  return out
}

/** Two copies of one record: the texts of the greatest revision, everything
 * that happened to either. */
export function uniteCopies<T extends JournalRecord>(left: T, right: T): T {
  const newer = right.revision > left.revision ? right : left
  const united = { ...newer, outs: uniteOutputs(left.outs, right.outs) }
  if (united.op === 'upsert' && left.op === 'upsert' && right.op === 'upsert') {
    const offered = { ...left.offered }
    for (const [field, offer] of Object.entries(right.offered)) {
      if (offer.revision > (offered[field]?.revision ?? -1)) offered[field] = offer
    }
    united.offered = offered
  }
  return united
}

/** `left` then `right`, one of each identity. */
export function uniteRecords(left: readonly JournalRecord[], right: readonly JournalRecord[]): JournalRecord[] {
  if (left.length === 0 && right.length === 1) return [...right]
  const out: JournalRecord[] = []
  const at = new Map<string, number>()
  for (const record of [...left, ...right]) {
    const identity = isJournalRecord(record) ? recordIdentity(record) : JSON.stringify(record)
    const index = at.get(identity)
    if (index === undefined) { at.set(identity, out.length); out.push(record) }
    else if (isJournalRecord(record)) out[index] = uniteCopies(out[index], record)
  }
  return out
}

/** The stage a v4 record was in: it names the record's computed tab. */
function v4Stage(entry: Record<string, unknown>): string {
  if (entry.apart === true) return 'apart'
  if (typeof entry.heldIn === 'string') return 'held'
  return isObject(entry.sent) ? 'sent' : 'pending'
}

/** The origin of work carried from a version its record does not name. */
export const UNNAMED_VERSION = ''

const areCarriers = (value: unknown): value is SentCarrier[] => Array.isArray(value) && value.every((carrier) => isObject(carrier)
  && typeof carrier.documentId === 'string' && Array.isArray(carrier.heads) && carrier.heads.every((head) => typeof head === 'string'))

const V4_ONLY = new Set(['sent', 'heldIn', 'keptBy', 'keptByHold', 'carried', 'carriedFrom', 'typed', 'fieldMarks', 'typedOffline', 'undelivered',
  'carriedTyped', 'writtenInWorkspace', 'writtenInBatchId', 'createIfAbsent', 'reAdded', 'apart', 'snapshot', 'baseline', 'carryBaseline'])

/**
 * The v4 entries of one storage key, as v5 records (objects and connections).
 * Each becomes a record of its OWN, whose tab is computed from the key, the
 * stage and the revision: read twice, it is the same record twice, and nothing
 * typed since can fall into it. An entry of a form this code does not know is
 * returned as it is.
 */
export function recordsFromV4(entries: readonly unknown[], sourceKey: string): JournalRecord[] {
  return entries.flatMap((entry): JournalRecord[] => {
    if (!isObject(entry) || (entry.op !== 'upsert' && entry.op !== 'delete') || (entry.kind !== 'object' && entry.kind !== 'connection')
      || typeof entry.id !== 'string' || typeof entry.revision !== 'number' || (entry.op === 'upsert' && !isObject(entry.snapshot))) {
      return [entry as unknown as JournalRecord]
    }
    const revision = entry.revision
    const at = typeof entry.recordedAt === 'number' ? entry.recordedAt : 0
    const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : [])
    const snapshot = isObject(entry.snapshot) ? entry.snapshot : undefined
    const baseline = isObject(entry.baseline) ? entry.baseline : undefined
    const carryBaseline = isObject(entry.carryBaseline) ? entry.carryBaseline : undefined
    const before = carryBaseline ?? baseline
    const marks = isObject(entry.fieldMarks) ? entry.fieldMarks as Record<string, { revision?: number; carriers?: unknown }> : {}
    let typed = [...new Set([...names(entry.typed), ...names(entry.carriedTyped), ...names(entry.undelivered)])].sort()
    // A record older than the typed names: what differs from its baseline.
    if (snapshot && typed.length === 0) {
      typed = [...new Set([...Object.keys(snapshot), ...Object.keys(baseline ?? {})])]
        .filter((name) => name !== 'id' && printIn(name, snapshot[name]) !== printIn(name, baseline?.[name])).sort()
    }
    const texts: Record<string, FieldText> = {}
    for (const name of typed) {
      const now = snapshot?.[name] === undefined ? null : snapshot[name]
      // Already written once, the carry baseline is this very text: the one it
      // replaced is the other baseline's. Taken for its own base, it would
      // read as « typed, then erased », and be owed to nobody.
      const bases = [printIn(name, before?.[name]), printIn(name, baseline?.[name])]
      const base = bases.find((print) => print !== printIn(name, now)) ?? bases[0]
      const mark = marks[name]?.revision
      texts[name] = {
        value: now, base, over: [...new Set(bases)],
        revision: typeof mark === 'number' ? mark : revision, at,
      }
    }
    const all = Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, { revision: text.revision, print: printIn(name, text.value) }]))
    const outs: Output[] = []
    const sent = entry.sent as { workspace?: unknown; carriers?: unknown } | undefined
    if (isObject(sent) && areCarriers(sent.carriers)) {
      const held = typeof entry.heldIn === 'string'
      outs.push({
        workspace: typeof sent.workspace === 'string' ? sent.workspace : null, carriers: sent.carriers as SentCarrier[], fields: all,
        ...(typeof entry.writtenInBatchId === 'string' ? { batch: entry.writtenInBatchId } : {}), state: held ? 'confirmed' : 'sent',
        ...(held || entry.keptByHold === true ? { heldBy: typeof entry.keptBy === 'string' ? entry.keptBy : '' } : {}),
      })
    } else if (typeof entry.writtenInWorkspace === 'string' || typeof entry.writtenInBatchId === 'string') {
      outs.push({
        workspace: typeof entry.writtenInWorkspace === 'string' ? entry.writtenInWorkspace : null, carriers: [], fields: all,
        ...(typeof entry.writtenInBatchId === 'string' ? { batch: entry.writtenInBatchId } : {}), state: 'written',
      })
    } else if (entry.carried !== true) {
      // Written once, beside a field typed since: the carry baseline has it.
      for (const [name, text] of Object.entries(texts)) {
        const carriers = marks[name]?.carriers
        if (!baseline || printIn(name, carryBaseline?.[name]) !== printIn(name, text.value) || printIn(name, baseline[name]) === printIn(name, text.value)) continue
        outs.push({ workspace: null, carriers: areCarriers(carriers) ? carriers : [], fields: { [name]: all[name] }, state: areCarriers(carriers) ? 'sent' : 'written' })
      }
    }
    // Carried, from a version older builds did not name: not the one shown.
    const origin = typeof entry.carriedFrom === 'string' ? entry.carriedFrom : entry.carried === true ? UNNAMED_VERSION : outs[0]?.workspace ?? null
    const base = {
      ...Object.fromEntries(Object.entries(entry).filter(([name]) => !V4_ONLY.has(name))),
      v: 5 as const, workspaceKey: String(entry.workspaceKey), kind: entry.kind as 'object' | 'connection', id: entry.id, origin,
      tab: `v4:${sourceKey}:${v4Stage(entry)}:${revision}`, revision, recordedAt: at, outs,
    }
    if (entry.op === 'delete') return [{ ...base, op: 'delete', at }]
    const text: TextRecord = {
      ...base, op: 'upsert', episode: 0, snapshot: snapshot!, texts, offered: {},
      ...(baseline ? { baseline } : {}), ...(carryBaseline ? { carryBaseline } : {}),
    }
    // Not typed here, and moved on since the first copy: that one is behind.
    const passed = Object.keys(baseline ? { ...snapshot, ...baseline } : {}).filter((name) => name !== 'id' && !texts[name] && printIn(name, snapshot![name]) !== printIn(name, baseline![name]))
    if (passed.length > 0) text.passed = Object.fromEntries(passed.map((name) => [name, [printIn(name, baseline![name])]]))
    // A creation, or an entity the user put back over their own delete.
    const created = baseline === undefined || entry.createIfAbsent === true
    if (!created && entry.reAdded !== true) return [text]
    return [text, {
      ...base, op: 'exists', at, seen: snapshot!, outs: outs.map((out) => ({ ...out, fields: {} })),
      undid: origin === null ? [] : [origin], ...(created ? { created: true as const } : {}),
    }]
  })
}
