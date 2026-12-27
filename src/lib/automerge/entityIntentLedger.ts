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
 * « Rule A »: what the records of ONE object or connection say
 * together, and what a replay does with them. No I/O and no bridge here: the
 * caller describes the documents ({@link DocumentView}) and applies the
 * {@link Decision}. `entityIntentsProperties.test.ts` plays it at random.
 *
 * Per field: `wanted` is the text typed last, over every record. It is settled
 * when the server of the version SHOWN confirmed an output of it, or once it
 * was offered back in a review row. Until then it is compared with the
 * document, always, a plain restart included: a text the user knew is
 * replaced, anyone else's stays and hers becomes a row. In doubt, a deleted
 * entity stays and the delete becomes a row.
 */

import type { SentCarrier } from './entityIntents'
import { printIn, uniteRecords, type ActRecord, type JournalRecord, type Output, type Print, type TextRecord } from './entityIntentRecords'

type Fields = Record<string, unknown>

/** What the ledgers of one page share. */
export interface LedgerHost {
  tabId: string
  /** The concrete version shown; null while the session cannot name it. */
  here: string | null
  /** The version whose confirmations are kept for the next one. */
  holding: string | null
  nextRevision(): number
  /** Later than every date this page has seen. */
  nextAt(): number
  /** Later than every output this page knows. */
  writeTime(): number
  /** Called with every new output (its place in the SENT sequence), and with
   * a copy and the output it copies. */
  stamp(out: Output, from?: Output): void
}

/** The documents of the version shown, for one entity. */
export interface DocumentView {
  /** The entity; undefined when it is not there. */
  current: Fields | undefined
  /** What the document still holds under a delete, when it can be read. */
  under?: Fields
  /** The documents of this page contain the output. */
  holds(out: Output): boolean
  /** The server is known to contain it; undefined: nobody could ask. */
  serverHolds?(out: Output): boolean
  /** The documents contain everything the server has. */
  upToDate: boolean
  /** `current` was read elsewhere: the documents of this page lack it. */
  elsewhere?: boolean
}

export interface ReplayView extends DocumentView {
  /** The records of the same entity in the journals of the other tabs. */
  others: readonly JournalRecord[]
  /** The page is open, in this browser. */
  live(tabId: string): boolean
  /** An edit, a delete or a put back not written yet. */
  edit?: Fields
  editBase?: Fields
  deleting?: boolean
  puttingBack?: boolean
  /** A colleague deleted it here, for good. */
  tombstoned?: boolean
}

export interface LedgerRow {
  /** Stable: the same finding planned again has the same key. */
  key: string
  revision: number
  /** The delete to confirm; the entity gone from this version; one field. */
  kind: 'delete' | 'gone' | 'field'
  value?: Fields
  field?: string
  mine?: unknown
  theirs?: unknown
}

export interface Decision {
  rows: LedgerRow[]
  /** Nothing may be decided before the documents are up to date. */
  waits?: true
  /** Fields to write over `current`; null removes one. */
  write?: Fields
  /** Write the delete. */
  remove?: true
  /** Put the entity back, whole. */
  putBack?: Fields
  /** The ledger after it, for {@link EntityLedger.commit}. */
  next: LedgerState
}

export interface LedgerState { texts: TextRecord[]; acts: ActRecord[]; asleep: TextRecord[]; past: Record<string, Print[]> }

/** As many as `SupersededValues` keeps. */
const PASSED_PER_FIELD = 16

const plain = (value: unknown): unknown => (value === undefined ? null : value)
const lastBy = <T,>(items: readonly T[], at: (item: T) => number): T | undefined =>
  items.reduce<T | undefined>((best, item) => (best === undefined || at(item) >= at(best) ? item : best), undefined)

export class EntityLedger implements LedgerState {
  /** What the user typed, still owed or needed to recognise their own texts. */
  texts: TextRecord[] = []
  /** Deletes, undos, « it exists ». */
  acts: ActRecord[] = []
  /** Typed before a confirmed delete: an undo in this page wakes them up. */
  asleep: TextRecord[] = []
  /** The versions where this page wrote a delete of it. */
  private goneIn: string[] = []
  /** Settled fields of the version shown: the texts each one replaced. */
  past: Record<string, Print[]> = {}
  /** The server of the version shown is known not to have it. */
  absent = false
  /** The texts a replay put in the edit about to be written, by the
   * revision they had then: one typed again since is not a replayed one. */
  private replayed: Record<string, number> = {}
  /** Someone else's texts seen since where a replay's are not written
   * yet, each for the revision of hers it met, in the version `here`: another
   * version can rightly hold what they replaced. */
  private met: { here: string | null; texts: Record<string, { revision: number; text: unknown }> } | null = null
  /** Another tab's undo older than this date still waits in its journal. */
  olderUndo: (at: number) => boolean = () => false

  private readonly host: LedgerHost
  readonly workspaceKey: string
  readonly kind: 'object' | 'connection'
  readonly id: string
  constructor(host: LedgerHost, workspaceKey: string, kind: 'object' | 'connection', id: string) {
    this.host = host
    this.workspaceKey = workspaceKey
    this.kind = kind
    this.id = id
  }

  /** What an undo made in this page could still need. */
  get remembers(): boolean { return this.asleep.length > 0 || this.goneIn.length > 0 || Object.keys(this.past).length > 0 }
  get empty(): boolean { return this.texts.length === 0 && this.acts.length === 0 }
  records(): JournalRecord[] { return [...this.texts, ...this.acts] }
  outputs(): Output[] { return this.records().flatMap((record) => record.outs) }

  hydrate(records: readonly JournalRecord[]): void {
    const all = uniteRecords(this.records(), records)
    for (const out of all.flatMap((record) => record.outs)) this.host.stamp(out)
    this.texts = all.filter((record): record is TextRecord => record.op === 'upsert')
    this.acts = all.filter((record): record is ActRecord => record.op !== 'upsert')
  }

  // ── what the records say together ──────────────────────────────────────────

  /** The record that holds the text typed last in this field. */
  wanted(field: string): TextRecord | undefined {
    let last: TextRecord | undefined
    for (const record of this.texts) {
      if (!record.texts[field]) continue
      if (!last || record.texts[field].at > last.texts[field].at || (record.texts[field].at === last.texts[field].at && record.revision >= last.revision)) last = record
    }
    return last
  }
  typedFields(): string[] { return [...new Set(this.texts.flatMap((record) => Object.keys(record.texts)))] }
  private offered(record: TextRecord, field: string): boolean {
    return (record.offered[field]?.revision ?? -1) >= record.texts[field].revision
  }
  /** Typed last, and not offered back: field → text. */
  owedTexts(): Fields {
    const out: Fields = {}
    for (const field of this.typedFields()) {
      const record = this.wanted(field)!
      if (!this.offered(record, field)) out[field] = record.texts[field].value
    }
    return out
  }
  private first(field: string): TextRecord {
    return this.texts.filter((record) => record.texts[field]).sort((a, b) => a.texts[field].at - b.texts[field].at)[0]
  }
  /** The texts of this field that are the user's, or that they typed over. */
  private known(field: string, view: Pick<DocumentView, 'holds'> | null): Set<Print> {
    const known = new Set<Print>()
    for (const record of this.texts) {
      const text = record.texts[field]
      if (!text) continue
      known.add(text.base)
      for (const print of text.over) known.add(print)
      for (const out of record.outs) if (out.fields[field] && (out.state === 'confirmed' || view?.holds(out))) known.add(out.fields[field].print)
    }
    return known
  }
  /** Someone else's text, which hers does not replace. */
  private isTheirs(record: TextRecord, field: string, now: Print, view: Pick<DocumentView, 'holds'>): boolean {
    if (!this.known(field, view).has(now)) return true
    // The original typed back over a text the user never typed: a colleague's.
    return record.texts[field].base === now && this.first(field).texts[field].base === printIn(field, record.texts[field].value)
      && !this.texts.some((item) => item.texts[field] && (printIn(field, item.texts[field].value) === now || item.outs.some((out) => out.fields[field]?.print === now)))
  }

  /** The fields a replay put in `edit` (made over `base`, not written
   * yet) where the documents now hold someone else's text (`theirs`), by the
   * replay's own rule. What the user typed since is not one of them. */
  contradicted(edit: Fields, base: Fields, theirs: Fields, view: Pick<DocumentView, 'holds'>): string[] {
    return Object.entries(this.replayed).flatMap(([field, revision]) => {
      const record = this.wanted(field)
      if (record?.texts[field].revision !== revision) return []
      const value = printIn(field, record.texts[field].value)
      const now = printIn(field, theirs[field])
      return now !== value && printIn(field, edit[field]) === value && printIn(field, base[field]) !== value && this.isTheirs(record, field, now, view) ? [field] : []
    })
  }

  /** `theirs`, a copy of the version shown, was read while `edit` waits: note
   * where it contradicts it, for {@link giveWay} and the next plan. */
  meet(edit: Fields, base: Fields, theirs: Fields, view: Pick<DocumentView, 'holds'>): void {
    const { here } = this.host
    for (const field of this.contradicted(edit, base, theirs, view)) {
      if (this.met?.here !== here) this.met = { here, texts: {} }
      // A copy: `theirs` can be a live document's.
      this.met!.texts[field] = { revision: this.replayed[field], text: theirs[field] === undefined ? undefined : structuredClone(theirs[field]) }
    }
  }

  /** `copy`, where it shows a text this user knew, with the one {@link meet}
   * noted. A copy where a colleague put a known text back since is not told
   * apart: the text noted is taken for the current one. */
  withMet(copy: Fields): Fields {
    if (!this.met || this.met.here !== this.host.here) return copy
    const out = { ...copy }
    for (const [field, { revision, text }] of Object.entries(this.met.texts)) {
      if (this.wanted(field)?.texts[field].revision !== revision || !this.known(field, null).has(printIn(field, copy[field]))) continue
      if (text === undefined) delete out[field]
      else out[field] = text
    }
    return out
  }

  /** `edit` (made over `base`) is about to be written where the document holds
   * `inDocument`: without the texts someone else's contradict, back at `base`.
   * They stay owed, and the next plan makes their rows. `theirs`: the entity
   * without the edit. Null when nothing contradicts it. */
  giveWay(edit: Fields, base: Fields, inDocument: Fields | undefined, view: Pick<DocumentView, 'holds'>): { kept: Fields; theirs: Fields } | null {
    if (inDocument) this.meet(edit, base, inDocument, view)
    // An entry goes before a copy noted: a seed reads no other where there is one.
    const theirs = inDocument ?? this.withMet(base)
    const fields = this.contradicted(edit, base, theirs, view)
    if (fields.length === 0) return null
    const kept = { ...edit }
    for (const field of fields) {
      if (base[field] === undefined) delete kept[field]
      else kept[field] = base[field]
    }
    return { kept, theirs }
  }

  /** Of two copies of the entity, this tab's document and the server's
   * projection (caught up), the text of each field that came last. The
   * document is ahead with the user's own work, not sent yet; anywhere else it
   * can be behind. A text the user never typed over is never passed over. */
  newest(document: Fields, server: Fields): Fields {
    const out: Fields = { ...server }
    for (const field of new Set([...Object.keys(document), ...Object.keys(server)])) {
      const [mine, theirs] = [printIn(field, document[field]), printIn(field, server[field])]
      if (mine === theirs) continue
      const known = this.known(field, null)
      // Written over since by the user (`seenIn` keeps the last one saved): the
      // server may have had it, and a colleague's text over it. Only a server
      // text the user knows is older than the document's.
      const unsent = this.texts.some((record) => record.outs.filter((item) => item.fields[field]).some((item, i, outs) =>
        item.state !== 'confirmed' && item.fields[field].print === mine && (i === outs.length - 1 || known.has(theirs))))
      if (!unsent && (!known.has(theirs) || known.has(mine) || known.size === 0)) continue
      if (document[field] === undefined) delete out[field]
      else out[field] = document[field]
    }
    return out
  }
  settled(field: string): boolean {
    const record = this.wanted(field)
    if (!record || this.offered(record, field)) return true
    const text = record.texts[field]
    const out = record.outs.filter((item) => item.fields[field] && (this.host.here === null || item.workspace === this.host.here)).at(-1)
    if (out && out.fields[field].revision >= text.revision && out.state === 'confirmed' && out.heldBy === undefined && !out.erased) return true
    // Typed, then erased, nothing written, and never over someone else's text.
    const value = printIn(field, text.value)
    if (this.first(field).texts[field].base !== value) return false
    const all = this.texts.filter((item) => item.texts[field])
    if (all.some((item) => item.texts[field].base !== value && !all.some((other) => printIn(field, other.texts[field].value) === item.texts[field].base))) return false
    return !this.exists() && all.every((item) => !item.outs.some((each) => each.fields[field]))
  }
  deletion(): ActRecord | undefined { return lastBy(this.acts.filter((act) => act.op === 'delete'), (act) => act.at) }
  exists(): ActRecord | undefined { return lastBy(this.acts.filter((act) => act.op === 'exists'), (act) => act.at) }
  private drop(op: ActRecord['op']): void { this.acts = this.acts.filter((act) => act.op !== op) }
  private done(act: ActRecord): boolean {
    const out = act.outs.at(-1)
    return out !== undefined && out.state === 'confirmed' && out.heldBy === undefined
  }

  /** Forget what the server settled, the records of the entity together. */
  leave(): void {
    const deletion = this.deletion()
    if (deletion) {
      if (!this.done(deletion) || this.olderUndo(deletion.at)) return
      this.asleep = [...this.asleep, ...this.texts]
      this.texts = []
      this.drop('delete')
      this.drop('exists')
      return
    }
    const exists = this.exists()
    if (exists && (!this.done(exists) || this.absent)) return
    if (exists) this.drop('exists')
    // A text is never settled by a server that no longer has the entity.
    if (this.absent && Object.keys(this.owedTexts()).length > 0) return
    if (!this.typedFields().every((field) => this.settled(field))) return
    this.past = this.replaced()
    this.texts = []
  }

  /** Per field, the texts this page knows were replaced in the version shown. */
  private replaced(): Record<string, Print[]> {
    const here = this.texts.filter((record) => record.origin === this.host.here)
    const out: Record<string, Print[]> = {}
    const add = (field: string, prints: readonly Print[]) => { out[field] = [...new Set([...out[field] ?? [], ...prints])].slice(-PASSED_PER_FIELD) }
    for (const [field, prints] of Object.entries(this.past)) add(field, prints)
    for (const record of here) {
      for (const [field, prints] of Object.entries(record.passed ?? {})) add(field, prints)
      for (const [field, text] of Object.entries(record.texts)) add(field, [...text.over, printIn(field, text.value)])
    }
    for (const field of Object.keys(out)) {
      const record = this.wanted(field)
      if (record) out[field] = out[field].filter((print) => print !== printIn(field, record.texts[field].value))
    }
    return out
  }

  /** `copy`, read from the server and not from the documents: where it shows
   * a text the user's screen had seen replaced, the text that replaced it.
   * `base`: the copy a pending edit was made over, when there is one; a text of
   * the user's it already holds is not one the edit will write. `received`: the
   * documents as last received in this page; a text they show is not behind.
   * NOT told apart: a colleague putting that text back. */
  caughtUp(copy: Fields, base?: Fields, received?: Fields): Fields {
    const records = this.texts.filter((record) => record.origin === this.host.here || record.origin === null)
      .sort((a, b) => b.recordedAt - a.recordedAt)
    const behind = (field: string) => !received || printIn(field, received[field]) !== printIn(field, copy[field])
    let out = copy
    const show = (field: string, text: unknown) => {
      if (out === copy) out = { ...copy }
      if (text === undefined || text === null) delete out[field]
      else out[field] = text
    }
    // What one closed tab saw replaced counts for the others.
    for (const field of new Set(records.flatMap((record) => Object.keys(record.passed ?? {})))) {
      const now = printIn(field, copy[field])
      if (this.wanted(field) || !behind(field) || printIn(field, records[0].snapshot[field]) === now) continue
      const passed = new Set(records.flatMap((record) => record.passed?.[field] ?? []))
      const newer = passed.has(now) && records.find((record) => !passed.has(printIn(field, record.snapshot[field])))
      if (newer) show(field, newer.snapshot[field])
    }
    // Confirmed, or in the documents already, beside a field that is not.
    for (const field of this.typedFields()) {
      const record = this.wanted(field)!
      const { value } = record.texts[field]
      const now = printIn(field, copy[field])
      if (behind(field) && now !== printIn(field, value) && !this.offered(record, field) && (this.settled(field) || (base && printIn(field, base[field]) === printIn(field, value))) && this.known(field, null).has(now)) show(field, value)
    }
    return out
  }

  // ── what the user does ─────────────────────────────────────────────────────

  private act(op: ActRecord['op'], more: Partial<ActRecord> = {}): ActRecord {
    const act: ActRecord = {
      v: 5, workspaceKey: this.workspaceKey, kind: this.kind, id: this.id, op, origin: this.host.here, tab: this.host.tabId,
      revision: this.host.nextRevision(), recordedAt: Date.now(), at: this.host.nextAt(), outs: [], ...more,
    }
    this.acts.push(act)
    return act
  }

  /** Fields changed by the user, `before` as it was on screen. */
  type(snapshot: Fields, before: Fields | undefined, fields: readonly string[], more: Partial<TextRecord> = {}, passed: Record<string, Print[]> = {}): void {
    if (fields.length === 0) return
    const { here, tabId } = this.host
    const mine = lastBy(this.texts.filter((record) => record.origin === here && record.tab === tabId), (record) => record.episode)
    let record = mine
    if (!record || Object.keys(record.offered).length > 0 || record.outs.some((out) => out.workspace !== here)
      || Object.keys(record.texts).some((field) => record!.outs.filter((out) => out.fields[field]).at(-1)?.reaped)) {
      record = {
        v: 5, workspaceKey: this.workspaceKey, kind: this.kind, id: this.id, op: 'upsert', origin: here, tab: tabId, episode: (mine?.episode ?? 0) + 1,
        revision: 0, recordedAt: 0, snapshot, texts: {}, outs: [], offered: {},
      }
      this.texts.push(record)
    }
    Object.assign(record, more, { snapshot, revision: this.host.nextRevision(), recordedAt: Date.now() })
    const at = this.host.nextAt()
    for (const field of fields) {
      const old = record.texts[field]
      const over = printIn(field, before?.[field])
      // Their own previous keystroke, written nowhere: no document can hold it,
      // unless a put-back writes the entity as it was when they made it.
      const nowhere = old !== undefined && printIn(field, old.value) === over && !record.outs.some((out) => out.fields[field]?.print === over)
        && printIn(field, this.exists()?.seen?.[field]) !== over
      const seen = nowhere ? old.over : [...new Set([...(old?.over ?? []), over])]
      record.texts[field] = {
        value: plain(snapshot[field]), base: old?.base ?? over, over: seen,
        revision: record.revision, at,
      }
    }
    const behind: Record<string, Print[]> = {}
    for (const source of [this.past, record.passed ?? {}, passed]) {
      for (const [field, prints] of Object.entries(source)) {
        const kept = [...new Set([...behind[field] ?? [], ...prints])].filter((print) => print !== printIn(field, snapshot[field])).slice(-PASSED_PER_FIELD)
        if (kept.length > 0) behind[field] = kept
        else delete behind[field]
      }
    }
    if (Object.keys(behind).length > 0) record.passed = behind
    else delete record.passed
  }

  /** The user made it: no version is expected to have it. */
  create(value: Fields): void {
    this.drop('exists')
    this.act('exists', { seen: value, created: true, undid: [] })
  }

  remove(seen: Fields | undefined, more: Partial<ActRecord> = {}): void {
    this.acts = this.acts.filter((act) => !(act.op === 'delete' && act.tab === this.host.tabId))
    this.act('delete', { ...more, ...(seen ? { seen } : {}), saw: [...new Set([...this.texts, ...this.asleep].map((record) => record.tab))] })
  }

  /** Back on screen after a delete of the user's. Returns the entity to show
   * and to write: their old screen must not write over what came since. */
  undo(value: Fields, view: DocumentView, created = false): Fields {
    const undid = [...new Set([...this.acts.filter((act) => act.op === 'delete').flatMap((act) => act.outs.flatMap((out) => out.workspace ?? [])), ...this.goneIn])]
    this.drop('delete')
    this.drop('exists')
    this.act('undo', { undid })
    this.texts = [...this.asleep, ...this.texts]
    this.asleep = []
    this.act('exists', { seen: value, undid, ...(created ? { created: true as const } : {}) })
    return view.current === undefined ? this.putBack(value, view) : value
  }

  /** `seenAt`: when `seen` was on screen; a text typed later is not in it. */
  private putBack(seen: Fields, view: DocumentView, seenAt = Number.POSITIVE_INFINITY): Fields {
    const { under } = view
    const back: Fields = { ...seen, ...under }
    if (under) for (const field of Object.keys(seen)) if (under[field] === undefined) delete back[field]
    for (const field of this.typedFields()) {
      const record = this.wanted(field)!
      if (this.offered(record, field)) continue
      const text = record.texts[field]
      const there = printIn(field, (under ?? seen)[field])
      if (there !== printIn(field, text.value)) {
        const untouched = there === this.first(field).texts[field].base
        // The user saw this text already replaced.
        if (under && !untouched && text.at < seenAt && there === printIn(field, seen[field])) continue
        // Something they have not seen is there: the next replay compares.
        if (!untouched && !this.known(field, view).has(there)) continue
      }
      if (text.value === null) delete back[field]
      else back[field] = text.value
    }
    return back
  }

  // ── what the documents and the server say ──────────────────────────────────

  private output(at: { carriers: SentCarrier[]; batch?: string }, fields: Output['fields'] = {}): Output {
    const out: Output = { workspace: this.host.here, carriers: at.carriers, ...(at.batch ? { batch: at.batch } : {}), fields, state: 'written', wroteAt: this.host.writeTime() }
    this.host.stamp(out)
    return out
  }

  /** The state of the wanted text's output in the version shown. */
  private proof(record: TextRecord, field: string, view: DocumentView): 'yes' | 'coming' | 'no' {
    const out = record.outs.filter((item) => item.workspace === this.host.here && !item.erased && !item.reaped
      && (item.fields[field]?.revision ?? -1) >= record.texts[field].revision).at(-1)
    if (out && out.state !== 'confirmed' && view.serverHolds?.(out)) return 'coming'
    return out?.state === 'confirmed' ? 'yes' : 'no'
  }

  /** Note that the documents hold the wanted text of these fields. */
  private seenIn(view: DocumentView, at: { carriers: SentCarrier[]; batch?: string }, fields: readonly string[]): void {
    const byRecord = new Map<TextRecord, Output['fields']>()
    for (const field of fields) {
      const record = this.wanted(field)!
      const last = record.outs.filter((out) => out.fields[field]).at(-1)
      if (last && last.workspace === this.host.here && last.fields[field].revision === record.texts[field].revision && !last.erased && !last.reaped && view.holds(last)) continue
      const text = record.texts[field]
      byRecord.set(record, { ...byRecord.get(record), [field]: { revision: text.revision, print: printIn(field, text.value) } })
    }
    for (const [record, texts] of byRecord) {
      // One not confirmed that this one replaces field for field says nothing
      // more: `over` keeps its texts (`type`). But the last one SAVED here
      // stays: if this page dies before its next save, that text is the one the
      // disk holds, and `newest` needs to know it was the user's.
      const saved = new Set(Object.keys(texts).map((field) => record.outs.filter((out) => out.state === 'sent' && out.workspace === this.host.here && out.fields[field]).at(-1)))
      record.outs = record.outs.filter((out) => out.state === 'confirmed' || out.workspace !== this.host.here || saved.has(out)
        || !Object.entries(out.fields).every(([field, { print }]) => texts[field] && (texts[field].print === print || record.texts[field].over.includes(print))))
      record.outs.push(this.output(at, texts))
    }
  }

  /** The document's text is the wanted one: ours, or nobody can still change
   * it unseen. */
  private isOurs(record: TextRecord, field: string, view: DocumentView, wrote?: ReadonlySet<string>): boolean {
    if (view.upToDate || wrote?.has(field)) return true
    const print = printIn(field, record.texts[field].value)
    return record.outs.some((out) => out.fields[field]?.print === print && !out.erased && view.holds(out))
  }

  /** The documents just took this page's work; `wrote`: the fields the write
   * itself changed. In the same task as the write. */
  written(view: DocumentView, at: { carriers: SentCarrier[]; batch?: string }, wrote: ReadonlySet<string>, part: 'all' | 'texts' | 'life' = 'all'): void {
    const { here } = this.host
    const deletion = this.deletion()
    const exists = this.exists()
    const has = (act: ActRecord) => act.outs.some((out) => out.workspace === here && view.holds(out))
    if (part !== 'texts' && deletion && view.current === undefined && !has(deletion)) {
      deletion.outs.push(this.output(at))
      if (here !== null) this.goneIn.push(here)
      for (const record of this.texts) for (const out of record.outs) if (out.workspace === here) out.erased = true
    }
    if (part !== 'texts' && exists && !deletion && view.current !== undefined && !has(exists)) exists.outs.push(this.output(at))
    if (part !== 'life' && view.current !== undefined) {
      this.seenIn(view, at, this.typedFields().filter((field) => {
        const record = this.wanted(field)!
        return printIn(field, view.current![field]) === printIn(field, record.texts[field].value) && !this.offered(record, field)
          && this.isOurs(record, field, view, wrote) && this.proof(record, field, view) !== 'yes'
      }))
    }
    this.leave()
  }

  /** The server holds these outputs. */
  confirm(proved: (out: Output) => boolean): boolean {
    let any = false
    for (const out of this.outputs()) {
      if (out.state === 'confirmed' || !proved(out)) continue
      out.state = 'confirmed'
      // The version left, asked by the carry, or one a hold keeps this tab on.
      const { here, holding } = this.host
      if (out.workspace !== null && ((here !== null && out.workspace !== here) || holding === out.workspace)) out.heldBy = this.host.tabId
      any = true
    }
    if (any) this.leave()
    return any
  }

  /** The server names `workspace` the default: what was held there is settled. */
  forgetHeldIn(workspace: string): boolean {
    let any = false
    for (const out of this.outputs()) if (out.workspace === workspace && out.heldBy !== undefined) { delete out.heldBy; any = true }
    if (any) this.leave()
    return any
  }

  /** The server threw these documents away before it had what they carried. */
  reap(documentIds: ReadonlySet<string>): boolean {
    let any = false
    for (const out of this.outputs()) {
      if (out.state !== 'confirmed' && !out.reaped && out.carriers.some(({ documentId }) => documentIds.has(documentId))) { out.reaped = true; any = true }
    }
    return any
  }

  // ── the replay ─────────────────────────────────────────────────────────────

  private copy(): EntityLedger {
    const copy = new EntityLedger(this.host, this.workspaceKey, this.kind, this.id)
    const outs = <T extends JournalRecord>(record: T): T => ({ ...record, outs: record.outs.map((out) => { const next = { ...out }; this.host.stamp(next, out); return next }) })
    copy.texts = this.texts.map((record) => ({ ...outs(record), offered: { ...record.offered } }))
    copy.acts = this.acts.map(outs)
    copy.asleep = [...this.asleep]
    copy.goneIn = this.goneIn
    copy.past = this.past
    copy.absent = this.absent
    copy.olderUndo = this.olderUndo
    return copy
  }

  /** What to do now. Changes nothing: the caller records the rows, applies the
   * decision, then {@link commit}s it, or plans again. */
  plan(view: ReplayView, at: { carriers: SentCarrier[] }): Decision {
    const next = this.copy()
    const rows: LedgerRow[] = []
    const act = next.replay(view, at, rows)
    return { ...act, rows, next: { texts: next.texts, acts: next.acts, asleep: next.asleep, past: next.past } }
  }

  commit(decision: Decision): void {
    this.texts = decision.next.texts
    this.acts = decision.next.acts
    this.asleep = decision.next.asleep
    this.past = decision.next.past
    for (const field of Object.keys(decision.write ?? {})) {
      const text = this.wanted(field)?.texts[field]
      if (text) this.replayed[field] = text.revision
    }
  }

  private replay(view: ReplayView, at: { carriers: SentCarrier[] }, rows: LedgerRow[]): Pick<Decision, 'waits' | 'write' | 'remove' | 'putBack'> {
    const { here, tabId } = this.host
    const { current, others } = view
    if (this.deletion() && !view.deleting && !view.upToDate) return { waits: true }
    // An output neither the documents nor the server hold is void.
    if (view.upToDate) for (const act of this.acts) act.outs = act.outs.filter((out) => out.workspace !== here || out.state === 'confirmed' || view.holds(out))
    // The last « delete » or « undo », all tabs together, wins.
    const deletes = () => [...others, ...this.acts].filter((record): record is ActRecord => record.op === 'delete')
    const lastDelete = Math.max(0, ...deletes().map((act) => act.at))
    this.acts = this.acts.filter((act) => act.op === 'delete' || act.at > lastDelete)
    const putBack = (seen: Fields): Pick<Decision, 'putBack'> => {
      this.act('exists', { seen, undid: here === null ? [] : [here] })
      return { putBack: this.putBack(seen, current ? { ...view, under: current } : view, lastDelete) }
    }
    const textsOf = (seen: Fields): Fields => {
      const value = { ...seen }
      for (const [field, text] of Object.entries(this.owedTexts())) { if (text === null) delete value[field]; else value[field] = text }
      return value
    }

    let deletion = this.deletion()
    if (deletion) {
      const { at: when, tab: author, seen = {}, saw = [] } = deletion
      // Not a tab open beside this one: a closed page, or this one after it.
      const dead = (tab: string) => tab === tabId || !view.live(tab)
      const undoneSince = [...others, ...this.acts].some((record) => record.op === 'undo' && record.at > when && !deletes().some((act) => act.at > record.at))
      const typedSince = (record: JournalRecord) => record.op === 'upsert' && Object.values(record.texts).some((text) => text.at > when)
      const taken = undoneSince || [...others, ...this.texts].some((record) => typedSince(record) && (record.tab === author || (dead(author) && dead(record.tab))))
      const texts = [...others, ...this.texts, ...this.asleep].filter((record): record is TextRecord => record.op === 'upsert')
      const unseen = !taken && [...new Set(texts.flatMap((record) => Object.keys(record.texts)))].some((field) => {
        const last = lastBy(texts.filter((record) => record.texts[field]), (record) => record.texts[field].at)!
        const text = last.texts[field]
        return last.tab !== author && !saw.includes(last.tab) && printIn(field, text.value) !== printIn(field, seen[field])
          && !deletes().some((act) => act.tab === last.tab && act.at > text.at)
      })
      if (unseen || taken || [...others, ...this.texts].some(typedSince)) {
        // Another tab holds a text its author had not seen: ask.
        if (unseen) rows.push({ key: `doubt|${author}|${when}`, revision: deletion.revision, kind: 'delete', value: seen })
        this.drop('delete')
        this.texts = [...this.asleep, ...this.texts]
        this.asleep = []
        deletion = undefined
        // Already written, or about to be: the entity comes back, with what is
        // still owed. (A delete of an older build did not keep what was on screen.)
        if (current === undefined || view.deleting) return Object.keys(seen).length > 0 ? putBack(seen) : {}
        if (unseen) return {}
      }
    }
    if (deletes().length === 0) this.drop('undo')

    if (deletion) {
      // One the server threw away proves nothing any more: noted again.
      const out = deletion.outs.filter((item) => item.workspace === here && !item.reaped).at(-1)
      if (out && (out.state === 'confirmed' || view.holds(out))) {
        // Back in a version that has it: that output is the one that counts.
        deletion.outs = [...deletion.outs.filter((item) => item !== out), out]
        this.leave()
        return {}
      }
      if (view.deleting) return {}
      if (current === undefined) { deletion.outs.push(this.output(at)); return {} }
      const seen = deletion.seen
      if (seen && [...new Set([...Object.keys(current), ...Object.keys(seen)])].some((field) => {
        const print = printIn(field, current[field])
        return print !== printIn(field, seen[field]) && !this.known(field, view).has(print) && !this.texts.some((record) => record.texts[field] && printIn(field, record.texts[field].value) === print)
      })) {
        rows.push({ key: `delete|${deletion.tab}|${deletion.at}|${here}`, revision: deletion.revision, kind: 'delete', value: textsOf(seen) })
        this.drop('delete')
        // The entity stays: what the user typed in it before is owed again.
      } else return { remove: true }
    }

    const revisions = () => this.texts.map((record) => `${record.tab}/${record.episode}/${record.revision}`).join()
    const exists = this.exists()
    if (exists) {
      const out = exists.outs.filter((item) => item.workspace === here && !item.reaped).at(-1)
      if (current === undefined && !view.puttingBack) {
        const settledHere = out?.state === 'confirmed' && out.heldBy === undefined
        const mayPutBack = exists.created ? !view.tombstoned
          : (exists.origin === here && exists.outs.every((item) => item.workspace === here)) || (here !== null && exists.undid?.includes(here))
        if (!settledHere && mayPutBack) return { putBack: this.putBack(exists.seen ?? {}, view, exists.at) }
        rows.push({ key: `gone|${exists.tab}|${exists.at}|${here}|${revisions()}`, revision: exists.revision, kind: 'gone', value: textsOf(exists.seen ?? {}) })
        this.drop('exists')
        this.texts = []
        return {}
      }
      if (current !== undefined && !out) exists.outs.push(this.output(at))
      else if (current !== undefined && out) exists.outs = [...exists.outs.filter((item) => item !== out), out]
    }
    if (current === undefined) {
      if (view.puttingBack || view.edit || Object.keys(this.owedTexts()).length === 0) return {}
      const last = this.texts.at(-1)!
      rows.push({ key: `absent|${here}|${revisions()}`, revision: last.revision, kind: 'gone', value: textsOf(last.snapshot) })
      this.texts = []
      return {}
    }

    const write: Fields = {}
    const there: string[] = []
    for (const field of this.typedFields()) {
      const record = this.wanted(field)!
      if (this.settled(field) || this.proof(record, field, view) !== 'no') continue
      const text = record.texts[field]
      const value = printIn(field, text.value)
      const now = printIn(field, current[field])
      // Still in the edit about to be written.
      if (view.edit && printIn(field, view.edit[field]) === value && printIn(field, view.editBase?.[field]) !== value) continue
      if (now === value) {
        if (this.isOurs(record, field, view)) there.push(field)
        // A copy nobody vouches for settles nothing: written here, it can be proved.
        else if (view.elsewhere) write[field] = text.value
        continue
      }
      // Our output is in the document: a known text was put back AFTER it.
      if (this.known(field, view).has(now) && record.outs.some((out) => out.workspace === here && (out.fields[field]?.revision ?? -1) >= text.revision && !out.erased && !out.reaped && view.holds(out))) continue
      if (!this.isTheirs(record, field, now, view)) { write[field] = text.value; continue }
      const key = `field|${record.origin}|${record.tab}|${record.episode}|${field}|${text.revision}|${here}`
      rows.push({ key, revision: text.revision, kind: 'field', field, mine: text.value === null ? undefined : text.value, theirs: current[field] })
      record.offered[field] = { revision: text.revision, row: key }
    }
    // Offered, and its write lost with the page that made it: that write proves
    // nothing, and the server must not be asked about it in the place of the
    // others of the document (`sentCarriers`).
    if (view.upToDate) for (const record of this.texts) {
      record.outs = record.outs.filter((out) => out.workspace !== here || out.state === 'confirmed' || view.holds(out) || view.serverHolds?.(out)
        || Object.keys(out.fields).some((field) => !this.offered(record, field)))
    }
    this.seenIn(view, at, there)
    this.leave()
    return Object.keys(write).length > 0 ? { write } : {}
  }
}
