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
 * The ledgers (`entityIntentLedger.ts`) of every object and
 * connection of one workspace key, as `PendingEntityIntents` holds them. It
 * also FOLDS a ledger into the one record per entity the rest of the app
 * reads (`pending()`, the badge, the resident replay).
 */

import type { SentCarrier, SentMark, SerializedEntityIntent } from './entityIntents'
import { EntityLedger, type DocumentView, type LedgerHost } from './entityIntentLedger'
import {
  copyRecord, isJournalRecord, printIn, recordIdentity, recordsFromV4, uniteCopies, type JournalRecord, type Output, type TextRecord,
} from './entityIntentRecords'

type Fields = Record<string, unknown>
export type LedgerKind = 'object' | 'connection'

/** One ledger, as one v4-shaped record. SENT: every text and act is saved on
 * this device in the version shown, and only waits for the server. */
export interface FoldedLedger { stage: 'pending' | 'sent'; intent: SerializedEntityIntent }

const NOTHING_READ: DocumentView = { current: undefined, holds: () => false, upToDate: false }
/** Equal to no text a user can type. */
const NOT_WRITTEN = { notWritten: true }
const keyOf = (kind: string, id: string): string => `${kind}:${id}`

export class LedgerSet implements LedgerHost {
  here: string | null = null
  holding: string | null = null
  private lastAt = 0
  private lastWrite = 0
  private readonly ledgers = new Map<string, EntityLedger>()
  /** Records of a form this build does not know: kept, counted, not planned. */
  private parked: JournalRecord[] = []
  /** The records of the other tabs' journals, as last read. */
  private others = new Map<string, JournalRecord[]>()
  private sequenceOf = new WeakMap<Output, number>()
  private folded = new WeakMap<EntityLedger, { version: string; value: FoldedLedger | null }>()

  readonly tabId: string
  private readonly workspaceKey: string
  private readonly counters: { nextRevision(): number; nextSequence(): number; atLeast(revision: number): void }
  constructor(tabId: string, workspaceKey: string, counters: LedgerSet['counters']) {
    this.tabId = tabId
    this.workspaceKey = workspaceKey
    this.counters = counters
  }

  nextRevision(): number { return this.counters.nextRevision() }
  nextAt(): number { return (this.lastAt = Math.max(Date.now(), this.lastAt + 1)) }
  /** Two writes in one millisecond stay in order (a double still tells a
   * thousandth of one apart at today's dates). */
  writeTime(): number { return (this.lastWrite = Math.max(Date.now(), this.lastWrite + 0.001)) }
  stamp(out: Output, from?: Output): void {
    this.sequenceOf.set(out, (from && this.sequenceOf.get(from)) ?? this.counters.nextSequence())
  }

  ledger(kind: LedgerKind, id: string): EntityLedger | undefined { return this.ledgers.get(keyOf(kind, id)) }
  all(): EntityLedger[] { return [...this.ledgers.values()] }
  open(kind: LedgerKind, id: string): EntityLedger {
    const key = keyOf(kind, id)
    let ledger = this.ledgers.get(key)
    if (!ledger) {
      ledger = new EntityLedger(this, this.workspaceKey, kind, id)
      ledger.olderUndo = (at) => this.othersOf(kind, id).some((record) => (record.op === 'undo' || record.op === 'exists') && record.at < at)
      this.ledgers.set(key, ledger)
    }
    return ledger
  }
  othersOf(kind: LedgerKind, id: string): JournalRecord[] { return this.others.get(keyOf(kind, id)) ?? [] }
  setOthers(records: readonly unknown[]): void {
    this.others = new Map()
    for (const record of records) {
      if (!isJournalRecord(record) || record.workspaceKey !== this.workspaceKey) continue
      const key = keyOf(record.kind, record.id)
      this.others.set(key, [...this.others.get(key) ?? [], record])
    }
  }

  // ── the disk ───────────────────────────────────────────────────────────────

  serialize(): JournalRecord[] {
    return [...this.all().flatMap((ledger) => ledger.records().map(copyRecord)), ...structuredClone(this.parked)]
  }

  /** Entries of either form; `sourceKey` names the storage key of v4 ones. */
  hydrate(entries: readonly unknown[], sourceKey: string): void {
    const byEntity = new Map<string, JournalRecord[]>()
    for (const entry of entries) {
      const records = (entry as { v?: unknown } | null)?.v === undefined ? recordsFromV4([entry], sourceKey) : [entry as JournalRecord]
      for (const read of records) {
        if (!isJournalRecord(read)) {
          if (!this.parked.some((known) => JSON.stringify(known) === JSON.stringify(read))) this.parked.push(structuredClone(read))
          continue
        }
        const record = copyRecord(read)
        const key = keyOf(record.kind, record.id)
        const known = byEntity.get(key)
        if (known) known.push(record)
        else byEntity.set(key, [record])
        this.counters.atLeast(record.revision)
        this.lastAt = Math.max(this.lastAt, ...(record.op === 'upsert' ? Object.values(record.texts).map(({ at }) => at) : [record.at]))
      }
    }
    for (const records of byEntity.values()) this.open(records[0].kind, records[0].id).hydrate(records)
    this.reorder()
  }

  /** The SENT sequence again, in the order of the writes: read from the disk,
   * the outputs come in the order of the entities, and the server would be
   * asked about an old write in the place of the last (`sentCarriers`). */
  private reorder(): void {
    const order = this.all().flatMap((ledger) => ledger.records()).flatMap((record) => record.outs.map((out) => ({
      out, at: out.wroteAt ?? 0, revision: Math.max(-1, ...Object.values(out.fields).map((field) => field.revision)),
    }))).sort((a, b) => a.at - b.at || a.revision - b.revision)
    for (const { out } of order) this.stamp(out)
    this.lastWrite = Math.max(this.lastWrite, order.at(-1)?.at ?? 0)
  }

  /** Drop the records `drop` chooses. Returns how many. */
  discard(drop: (record: JournalRecord) => boolean): number {
    let dropped = 0
    for (const [key, ledger] of [...this.ledgers]) {
      const before = ledger.records().length
      ledger.texts = ledger.texts.filter((record) => !drop(record))
      ledger.acts = ledger.acts.filter((record) => !drop(record))
      dropped += before - ledger.records().length
      if (ledger.empty) this.ledgers.delete(key)
    }
    const kept = this.parked.filter((record) => !drop(record))
    dropped += this.parked.length - kept.length
    this.parked = kept
    return dropped
  }

  // ── the bridge's operations ────────────────────────────────────────────────

  type(kind: LedgerKind, id: string, snapshot: Fields, before: Fields | undefined, bases: { baseline?: Fields; carryBaseline?: Fields }, passed?: Record<string, unknown[]>): number {
    const ledger = this.open(kind, id)
    const from = before ?? bases.baseline
    // On screen before and the same after: nobody typed, the delete stands.
    if (before && ledger.deletion() && changedFields(before, snapshot).length === 0) return this.revisionOf(ledger)
    // Typed in an entity they had deleted, back on screen by a new page or
    // another version: they want it. This screen never showed the texts typed
    // before the delete: where it differs from them, nothing was typed.
    if (ledger.deletion()) ledger.undo(snapshot, NOTHING_READ, ledger.exists()?.created === true)
    // Made by the user: on no screen before, and no server known to have it.
    if (from === undefined && ledger.empty) ledger.create(snapshot)
    ledger.type(snapshot, from, changedFields(from, snapshot), {
      ...(bases.baseline ? { baseline: bases.baseline } : {}), ...(bases.baseline && bases.carryBaseline ? { carryBaseline: bases.carryBaseline } : {}),
    }, passed && Object.fromEntries(Object.entries(passed).map(([field, values]) => [field, values.map((value) => printIn(field, value))])))
    return this.revisionOf(ledger)
  }

  remove(kind: LedgerKind, id: string, seen: Fields | undefined, goesWith?: string[]): number {
    const ledger = this.open(kind, id)
    ledger.remove(seen ?? ledger.deletion()?.seen ?? this.lastKnown(ledger), goesWith?.length ? { goesWith } : {})
    return this.revisionOf(ledger)
  }

  /** Returns the entity to show and to write (`EntityLedger.undo`). */
  private lastKnown(ledger: EntityLedger): Fields | undefined {
    const intent = this.fold(ledger)?.intent
    return intent?.op === 'upsert' ? intent.snapshot as unknown as Fields : undefined
  }
  undo(kind: LedgerKind, id: string, value: Fields, view: DocumentView = NOTHING_READ): Fields {
    const ledger = this.open(kind, id)
    const seen = ledger.deletion()?.seen
    const back = ledger.undo(value, view, ledger.exists()?.created === true)
    // Pasted or imported under the same id: not the entity that was deleted.
    const other = seen ? changedFields(seen, value) : []
    if (other.length === 0) return back
    ledger.type(value, seen, other)
    const next = { ...back }
    for (const field of other) { if (value[field] === undefined) delete next[field]; else next[field] = value[field] }
    return next
  }

  /** Written, with only the revision and the batch known: every text typed
   * through `through`, and the entity itself or its delete. */
  markWritten(kind: LedgerKind, id: string, through: number, at: { batch?: string }): void {
    const ledger = this.ledger(kind, id)
    if (!ledger) return
    const fold = this.fold(ledger)
    if (!fold) return
    const current = fold.intent.op === 'delete' ? undefined : { ...fold.intent.snapshot } as unknown as Fields
    const late = ledger.typedFields().filter((field) => ledger.wanted(field)!.texts[field].revision > through)
    // A text typed after the change is not in it.
    if (current) for (const field of late) current[field] = NOT_WRITTEN
    ledger.written({ current, holds: () => false, upToDate: false }, { carriers: [], ...at }, new Set(ledger.typedFields()))
  }

  /** The record a pending edit is rebased in (`advanceCarryBaseline`). */
  lastText(kind: LedgerKind, id: string): TextRecord | undefined {
    const ledger = this.ledger(kind, id)
    return ledger && this.fold(ledger)?.stage === 'pending' && !ledger.deletion() ? ledger.texts.at(-1) : undefined
  }

  /** The copies `lastText` was edited from moved under it. */
  rebase(kind: LedgerKind, id: string, copies: Pick<TextRecord, 'snapshot' | 'baseline' | 'carryBaseline'>): void {
    const ledger = this.ledger(kind, id)
    const record = this.lastText(kind, id)
    if (!ledger || !record) return
    Object.assign(record, copies)
    this.folded.delete(ledger)
  }

  /** What the user last saw of an entity no document here holds and no server
   * answers for: typed in this version, with a text not written yet. The ones
   * already written are in it: they are not to be written over what comes. */
  lastSeen(ledger: EntityLedger): Fields | undefined {
    const { here } = this
    const elsewhere = (workspace: string | null) => workspace !== null && workspace !== here
    if (ledger.exists() || ledger.records().some((record) => elsewhere(record.origin) || record.outs.some((out) => elsewhere(out.workspace) || out.reaped || out.erased))) return undefined
    const baseline = ledger.texts[0]?.baseline
    if (!baseline) return undefined
    const written = ledger.typedFields().filter((field) => {
      const record = ledger.wanted(field)!
      return record.outs.some((out) => (out.fields[field]?.revision ?? -1) >= record.texts[field].revision)
    })
    if (written.length > 0 && written.length === ledger.typedFields().length) return undefined
    const seen: Fields = { ...baseline }
    for (const field of written) {
      const { value } = ledger.wanted(field)!.texts[field]
      if (value === null) delete seen[field]
      else seen[field] = value
    }
    return seen
  }

  /** Saved on this device (after the flush): what was written through
   * `through` in `mark.workspace`. An output keeps the heads read at its write,
   * and a text is saved only with the document that took it. `assert`: also
   * what no write of this page expressed, because the caller read it in the
   * documents. `holds`: these outputs only (a replay: a page killed before its
   * flush left outputs that no document has). */
  markSent(kind: LedgerKind, id: string, through: number, mark: SentMark, assert: boolean, holds?: (out: Output) => boolean): boolean {
    const ledger = this.ledger(kind, id)
    if (!ledger) return false
    let any = false
    const sentMark = (out: Output) => {
      out.state = 'sent'
      out.carriers = mark.carriers.map(({ documentId, heads }) => ({ documentId, heads: [...heads] }))
      out.wroteAt = this.writeTime()
      this.stamp(out)
      any = true
    }
    const saved = new Set(mark.carriers.map(({ documentId }) => documentId))
    for (const record of ledger.records()) {
      const within = record.outs.filter((out) => out.state === 'written' && out.workspace === mark.workspace && !out.reaped
        && (record.op === 'upsert' ? Object.values(out.fields).every(({ revision }) => revision <= through) : record.revision <= through))
      for (const out of within) {
        if (holds && !holds(out)) continue
        // From an older form, its document not named: only a replay finds its batch.
        if (!holds && !assert && record.op === 'upsert' && out.carriers.length === 0 && out.batch) continue
        if (out.carriers.length === 0 || (assert && record.op !== 'exists')) { sentMark(out); continue }
        // An « exists » lives in two documents (the entity, the tombstones).
        if (record.op === 'upsert' && !out.carriers.every(({ documentId }) => saved.has(documentId))) continue
        out.state = 'sent'
        any = true
      }
      if (!assert || record.outs.some((out) => out.workspace === mark.workspace && out.state !== 'written' && !out.reaped)) continue
      const fields: Output['fields'] = {}
      if (record.op === 'upsert') {
        for (const [field, text] of Object.entries(record.texts)) {
          if (text.revision <= through && ledger.wanted(field) === record) fields[field] = { revision: text.revision, print: printIn(field, text.value) }
        }
        if (Object.keys(fields).length === 0) continue
      } else if (record.revision > through || (record.op === 'exists') === (ledger.deletion() !== undefined)) continue
      const out: Output = { workspace: mark.workspace, carriers: [], fields, state: 'sent' }
      record.outs.push(out)
      sentMark(out)
    }
    if (any) ledger.leave()
    this.forgetIfEmpty(ledger)
    return any
  }

  /** The caller settled it for good, whatever the server says. A delete taken
   * back this way leaves the texts typed before it. */
  acknowledge(kind: LedgerKind, id: string, through: number): void {
    const ledger = this.ledger(kind, id)
    if (!ledger) return
    const deleted = ledger.deletion() !== undefined
    ledger.acts = ledger.acts.filter((act) => act.revision > through)
    if (!deleted) ledger.texts = ledger.texts.filter((record) => record.revision > through)
    this.forgetIfEmpty(ledger)
  }

  // ── the server ─────────────────────────────────────────────────────────────

  /** Outputs only the server can still settle, asked in `workspace`. */
  unproved(workspace: string | null, through = Number.POSITIVE_INFINITY): Output[] {
    return this.all().flatMap((ledger) => ledger.outputs())
      .filter((out) => out.state !== 'confirmed' && !out.reaped && (out.workspace === workspace || out.workspace === null)
        && (this.sequenceOf.get(out) ?? 0) <= through)
  }
  sequence(out: Output): number { return this.sequenceOf.get(out) ?? 0 }
  sentWorkspaces(): string[] {
    return [...new Set(this.all().flatMap((ledger) => ledger.outputs())
      .flatMap((out) => (out.state !== 'confirmed' && out.workspace !== null ? [out.workspace] : [])))]
  }
  /** `durable`: the server has the heads asked for that document.
   * `had`: this output is in what was asked. */
  confirm(workspace: string | null, durable: (carrier: SentCarrier) => boolean, through: number, had: (out: Output) => boolean = () => true): number {
    const asked = new Set(this.unproved(workspace, through))
    let changed = 0
    for (const ledger of this.all()) {
      // No carrier: saved here, nothing to ask (a document that could not be read).
      if (ledger.confirm((out) => asked.has(out) && (out.carriers.length > 0 ? out.carriers.every(durable) && had(out) : out.state === 'sent'))) changed += 1
      this.forgetIfEmpty(ledger)
    }
    return changed
  }
  keptFor(workspace: string): number {
    return this.all().flatMap((ledger) => ledger.outputs()).filter((out) => out.workspace === workspace && out.heldBy !== undefined).length
  }
  /** Not counted: one with work to bring along, which is pending. */
  heldCount(): number { return this.all().filter((ledger) => ledger.outputs().some((out) => out.heldBy !== undefined) && this.fold(ledger)?.stage !== 'pending').length }
  forgetHeldIn(workspace: string): number {
    let changed = 0
    for (const ledger of this.all()) { if (ledger.forgetHeldIn(workspace)) changed += 1; ledger.leave(); this.forgetIfEmpty(ledger) }
    return changed
  }
  reap(documentIds: ReadonlySet<string>): string[] {
    return this.all().filter((ledger) => ledger.reap(documentIds)).map((ledger) => keyOf(ledger.kind, ledger.id))
  }
  /** The session shows `workspace` from now on; `left`: the version a follow
   * comes from, where what names no version was made. Returns the keys of the
   * entities with work to bring along. */
  arrive(workspace: string, left: string | null): string[] {
    // Another version can rightly hold a text replaced in the one left.
    if (this.here !== null && this.here !== workspace) for (const ledger of this.all()) ledger.past = {}
    this.here = workspace
    if (left !== null && left !== workspace) {
      for (const ledger of this.all()) for (const record of ledger.records()) record.origin ??= record.outs[0]?.workspace ?? left
    }
    // Back in a version whose server had confirmed it all.
    for (const ledger of this.all()) { ledger.leave(); this.forgetIfEmpty(ledger) }
    return this.folds().flatMap(({ stage, intent }) => (stage === 'pending' && intent.carried ? [keyOf(intent.kind, intent.id)] : []))
  }

  private forgetIfEmpty(ledger: EntityLedger): void {
    // An emptied ledger still knows what an undo in this page may wake up.
    if (ledger.empty && !ledger.remembers) this.ledgers.delete(keyOf(ledger.kind, ledger.id))
  }

  // ── the folded view ────────────────────────────────────────────────────────

  get parkedCount(): number { return this.parked.length }
  folds(): FoldedLedger[] { return this.all().flatMap((ledger) => this.fold(ledger) ?? []) }
  private revisionOf(ledger: EntityLedger): number { return Math.max(0, ...ledger.records().map((record) => record.revision)) }

  fold(ledger: EntityLedger): FoldedLedger | null {
    if (ledger.empty) return null
    const { here } = this
    let version = String(here)
    for (const record of ledger.records()) {
      version += `|${record.op},${record.origin},${record.revision},${record.op === 'upsert' ? Object.keys(record.offered).length : 0}`
      for (const out of record.outs) version += `;${out.workspace},${out.state},${out.heldBy},${out.reaped},${out.erased},${out.batch},${out.wroteAt}`
    }
    const known = this.folded.get(ledger)
    if (known?.version === version) return known.value
    const value = this.foldNow(ledger)
    this.folded.set(ledger, { version, value })
    return value
  }

  private foldNow(ledger: EntityLedger): FoldedLedger | null {
    const { here } = this
    const inHere = (out: Output) => here === null || out.workspace === null || out.workspace === here
    const saved = (out: Output | undefined) => out !== undefined && out.state !== 'written' && !out.reaped && !out.erased
    const place = (record: JournalRecord, out: Output | undefined, whole = true) => {
      // A delete another version took since: what its author saw is there too.
      const landed = record.op === 'delete' ? record.outs.filter((item) => !inHere(item) && saved(item)).at(-1)?.workspace : undefined
      const from = landed ?? (record.origin !== null && record.origin !== here ? record.origin
        : record.outs.find((item) => !inHere(item))?.workspace ?? (out?.reaped ? out.workspace : null))
      const carried = here !== null && from !== null && !saved(out)
      return {
        ...(carried ? { carried: true as const, carriedFrom: from } : {}),
        ...(whole && out && !out.reaped && out.batch ? { writtenInBatchId: out.batch } : {}),
        // A delete is written by the next model write, with no batch.
        ...(out?.workspace && out.state === 'written' ? { writtenInWorkspace: out.workspace }
          : record.op === 'delete' && !out && !carried && record.origin ? { writtenInWorkspace: record.origin } : {}),
        ...(out?.heldBy !== undefined ? { heldIn: out.workspace } : {}),
        ...(saved(out) ? { sent: { workspace: out!.workspace, carriers: out!.carriers } } : {}),
      }
    }
    const common = (record: JournalRecord) => ({ workspaceKey: this.workspaceKey, kind: ledger.kind, id: ledger.id, revision: this.revisionOf(ledger), recordedAt: record.recordedAt })
    const deletion = ledger.deletion()
    if (deletion) {
      const out = deletion.outs.filter(inHere).at(-1)
      return { stage: saved(out) ? 'sent' : 'pending', intent: { ...common(deletion), op: 'delete', ...place(deletion, out) } as SerializedEntityIntent }
    }
    const owed = ledger.owedTexts()
    const fields = Object.keys(owed).filter((field) => !ledger.settled(field))
    const exists = ledger.exists()
    if (fields.length === 0 && !exists) return null
    const records = [...new Set(fields.map((field) => ledger.wanted(field)!))]
    const last = [...ledger.texts].sort((a, b) => a.recordedAt - b.recordedAt || a.revision - b.revision).at(-1)
    const outOf = (field: string) => {
      const record = ledger.wanted(field)!
      return record.outs.filter((out) => inHere(out) && (out.fields[field]?.revision ?? -1) >= record.texts[field].revision).at(-1)
    }
    const existsOut = exists?.outs.filter(inHere).at(-1)
    const allSaved = fields.every((field) => saved(outOf(field))) && (!exists || saved(existsOut))
    const owner = records.find((record) => !saved(outOf(Object.keys(record.texts).find((field) => fields.includes(field))!))) ?? records[0] ?? last ?? exists!
    const ownerOut = owner.op === 'upsert' ? owner.outs.filter(inHere).at(-1) : existsOut
    const shown: Fields = last?.snapshot ?? exists?.seen ?? {}
    let snapshot = shown
    for (const [field, text] of Object.entries(owed)) {
      if (text === (shown[field] ?? null)) continue
      if (snapshot === shown) snapshot = { ...shown }
      if (text === null) delete snapshot[field]
      else snapshot[field] = text
    }
    const oldest = ledger.texts[0]
    const baseline = exists?.created ? undefined : oldest?.baseline
    const placed = place(owner, ownerOut, fields.every((field) => outOf(field) !== undefined))
    return {
      stage: allSaved ? 'sent' : 'pending',
      intent: {
        ...common(last ?? exists!), op: 'upsert', snapshot, typed: fields,
        ...(baseline ? { baseline, carryBaseline: oldest?.carryBaseline ?? baseline } : {}),
        ...(exists && !exists.created ? { reAdded: true } : {}), ...placed, ...('carried' in placed ? { carriedTyped: fields } : {}),
      } as unknown as SerializedEntityIntent,
    }
  }
}

export function changedFields(before: Fields | undefined, after: Fields): string[] {
  return [...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])]
    .filter((field) => field !== 'id' && before?.[field] !== after[field] && printIn(field, before?.[field]) !== printIn(field, after[field]))
}

/** Copies of one record, whichever journal they come from, are one. */
export function uniteJournals(left: readonly unknown[], right: readonly unknown[]): unknown[] {
  const out: unknown[] = []
  const at = new Map<string, number>()
  for (const record of [...left, ...right]) {
    if (record === undefined) continue
    const key = isJournalRecord(record) ? recordIdentity(record) : JSON.stringify(record)
    const index = at.get(key)
    if (index === undefined) { at.set(key, out.length); out.push(record) }
    else if (isJournalRecord(record)) out[index] = uniteCopies(out[index] as JournalRecord, record)
  }
  return out
}
