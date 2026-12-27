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
 * Random event sequences over the REAL journal
 * (`PendingEntityIntents`) and the REAL planner (`planEntityIntentReplay`),
 * without the bridge. Test code only; nothing in the app imports it.
 *
 * Marie edits one object, `z`, in one or two tabs; Paul edits it on the server;
 * the default version is copied and moved. The simulator plays the bridge's
 * part of the boot-from-server path: what it calls, with which arguments, in
 * which order (`detectEdits`, `captureExplicitDeletes`, `writeEditsShards`,
 * `writeTombstones`, `acknowledgeEntityIntentBatch`, `carryRepointedWork`,
 * `maybeReplayEntityIntents`, `releaseConfirmedSentIntents`, `stopBridge`).
 *
 * The oracle never reads the journal to decide whether work was lost: it keeps
 * its own list of what Marie did, and looks at the documents and the review
 * rows at the end (`judge`). Every event is total (a no-op where it makes no
 * sense), so any subset of a sequence is a sequence: `shrink` relies on it.
 *
 * The tab calls the journal here as the bridge does today (`carry`, `prove`,
 * `learn`, `follow`…): a journal with other methods needs those four adapted,
 * or a stand-in with the same names. The judge needs nothing. And nothing here
 * reads `bridge.ts`: after a change there, play `npm run measure:rc19`.
 *
 * WIDE (`RunOptions.wide`, off in the older shapes so that their numbers stay
 * comparable): a second object, `y`, that only Marie types in, in the same
 * document as `z`; and the deletes in a document of their own, saved apart
 * (`flushMeta`). A proof is about one document at one moment: with one object
 * and one document, a wrong one cannot be seen.
 *
 * What this does NOT model: a delete written again by a LATER write of the same
 * session, once a colleague has put the object back (`tombstoneObjects` lives
 * as long as the session); the delete and the object kept in
 * two documents, one arriving without the other; a colleague's change arriving while an edit of the
 * same object is not written yet (the seed's rules), diagrams,
 * connections and their cascade, families other than objects, an IndexedDB
 * write that fails, and the resident path (develop journals only deletes there).
 */
import type { C4Object } from '../../types'
import {
  carrierKey, heldByLiveTabs, withoutLiveTabsHolds,
  type CarriedOverrideFinding, type PendingEntityIntents, type SentCarrier, type SerializedEntityIntent,
} from './entityIntents'
import { PendingEntityIntents as EntityIntentsV4, planEntityIntentReplay } from './entityIntentsV4.testkit'
import { planFieldScopedWrite } from './dirtyFieldRebase'

export const KEY = 'default/current'
export const FIELDS = ['name', 'shortDescription', 'description'] as const
export type Field = (typeof FIELDS)[number]
export type Value = Record<string, unknown> & { id: string }

export type SimEvent =
  /** `base`: she types the original value back. */
  | { t: 'type'; tab: 0 | 1; field: Field; base?: true }
  /** delete; undo (the object is back as it was shown); steps of the write,
   * apart because a crash can fall between two of them; the network. */
  | { t: 'delete' | 'undo' | 'write' | 'flush' | 'sync' | 'prove' | 'carry' | 'replay' | 'learn' | 'follow' | 'crash' | 'open' | 'reap' | 'reread'; tab: 0 | 1 }
  /** WIDE: she types in the other object; the deletes' document is saved, the
   * objects' one not yet. */
  | { t: 'typeOther' | 'flushMeta'; tab: 0 | 1 }
  | { t: 'paul'; field: Field; base?: true }
  | { t: 'paulDelete' | 'paulCreate' | 'copy' | 'switch' | 'back' | 'offline' | 'online' }

export interface Cell { value: unknown; op: number; by: 'base' | 'marie' | 'paul'; typed?: number }
export interface Life { alive: boolean; op: number; by: 'base' | 'marie' | 'paul' }
export interface Doc {
  cells: Record<Field, Cell>; life: Life; ops: Set<number>; batches: Set<string>
  /** WIDE: the name of `y`; the operations of the deletes' document. */
  other: Cell; meta: Set<number>
}

const copyDoc = (doc: Doc): Doc => ({
  cells: { ...doc.cells }, life: { ...doc.life }, ops: new Set(doc.ops), batches: new Set(doc.batches), other: { ...doc.other }, meta: new Set(doc.meta),
})
/** Last writer wins, field by field: the documents' own convergence. */
function mergeInto(to: Doc, from: Doc): void {
  for (const field of FIELDS) if (from.cells[field].op > to.cells[field].op) to.cells[field] = from.cells[field]
  if (from.life.op > to.life.op) to.life = from.life
  if (from.other.op > to.other.op) to.other = from.other
  for (const op of from.meta) to.meta.add(op)
  for (const op of from.ops) to.ops.add(op)
  for (const batch of from.batches) to.batches.add(batch)
}
export function valueOf(doc: Doc): Value | undefined {
  if (!doc.life.alive) return undefined
  const value: Value = { id: 'z' }
  for (const field of FIELDS) if (doc.cells[field].value !== undefined) value[field] = doc.cells[field].value
  return value
}

export const otherOf = (doc: Doc): Value => ({ id: 'y', name: doc.other.value })

/** One page: its journal, its documents in memory, and the bridge's own maps. */
export interface Tab {
  index: 0 | 1
  tabId: string
  journal: PendingEntityIntents
  version: number
  doc: Doc
  shown?: Value
  rendered?: Value
  knownServer?: Value
  lastWritten?: Value
  /** The pending overlay edit, and the base its write is measured from. */
  edit?: Value
  cycleBase?: Value
  /** WIDE: the same for `y`. */
  otherShown?: Value
  otherEdit?: Value
  otherBase?: Value
  tombstone: boolean
  unTomb: boolean
  undoStack: Value[]
  /** Written, not flushed: what `forgetIntentsOnceDurable` waits for. */
  flushing: Array<{ revision: number; ids?: string[]; life?: boolean }>
  /** The repoint's carry has not run yet. */
  carry?: { left: string | null; hold: string | null }
  /** Private state of a {@link Path} (the resident one of a candidate). */
  extra: Record<string, unknown>
}

export interface Row { finding: CarriedOverrideFinding; version: number }
export type LossKind =
  /** What she typed last is in no document of the final version, in no row. */
  | 'typed-lost'
  /** An older value of hers took the place of her last one. */
  | 'older-value-back'
  /** She deleted it, never undone; it is still there, no row. */
  | 'delete-lost'
  /** She undid the delete, or created it, and it is not there, no row. */
  | 'object-lost'
  /** A replay wrote over a value of Paul's she had not seen. */
  | 'colleague-overwritten'
  /** A replayed delete took away work of Paul's she had not seen. */
  | 'colleague-deleted'
  /** The journal never empties, with the server reachable. */
  | 'journal-stuck'
export interface Loss { kind: LossKind; field?: Field; detail: string }

/** `net`: false when the original was typed back over nothing but the original
 * (her own unwritten text apart): that owes nothing. */
interface Typed { seq: number; field: Field; value: unknown; version: number; tab: 0 | 1; net: boolean }

/** How a path uses the journal: develop's boot-from-server one here
 * ({@link serverPath}); a candidate may bring its own. */
export interface Path {
  name: string
  journal: (tabId: string) => PendingEntityIntents
  edited: (world: World, tab: Tab, after: Value, before: Value | undefined) => void
  deleted: (world: World, tab: Tab, before: Value) => void
  undone: (world: World, tab: Tab, value: Value) => void
  /** The documents just took the page's work. False: they do not hold all the
   * journal owes, so the flush marks nothing. */
  written: (world: World, tab: Tab, revision: number, batch: string) => boolean
  /** This entry of a page still open stays that page's. */
  ownersWork?: (entry: SerializedEntityIntent) => boolean
  /** Before the server is asked what it holds. */
  proving?: (world: World, tab: Tab) => void
  /** Extra work of the carry; `proved` answers for the version left. */
  carrying?: (world: World, tab: Tab, workspace: string, proved: (carrier: SentCarrier) => boolean) => void
  carried?: (world: World, tab: Tab) => void
  /** The page, or its session, is going away (`pagehide`, a follow's stop). */
  leaving?: (world: World, tab: Tab) => void
  /** A session starts on this page: its first, or after a follow. */
  booted?: (world: World, tab: Tab) => void
  replay: (world: World, tab: Tab) => void
}

export const workspaceOfVersion = (version: number): string => `default/V${version + 1}`
const documentId = (version: number): string => `doc-V${version + 1}`
const metaId = (version: number): string => `meta-V${version + 1}`
/** Whether this document has what the carrier names. */
export const docHolds = (doc: Doc) => ({ documentId: name, heads }: SentCarrier): boolean =>
  heads.every((head) => (name.startsWith('meta-') ? doc.meta : doc.ops).has(Number(head)))
/** `opTyped`'s place for the name of `y`. */
const OTHER = 3

export class World {
  seq = 0
  online = true
  servers: Doc[]
  defaultVersion = 0
  /** This browser: the documents saved on it, the journals, the last version shown. */
  saved = new Map<number, Doc>()
  journals = new Map<string, SerializedEntityIntent[]>()
  lastShown = 0
  tabs: [Tab | undefined, Tab | undefined] = [undefined, undefined]
  rows: Row[] = []
  typed: Typed[] = []
  /** Marie's last word on the object itself. */
  /** Her last delete: what an undo gives back was on screen then. */
  deletedAt = -1
  deletedValue?: Value
  gesture: { kind: 'none' | 'deleted' | 'present'; seq: number; version: number } = { kind: 'none', seq: 0, version: 0 }
  /** `typed` entries that reached the server of the version that was the default then. */
  delivered = new Set<number>()
  deliveredGesture = new Set<number>()
  /** Of these, what the server confirmed to a tab while that version was still
   * the default: nothing is owed any more, even to a version copied before.
   * Delivered without the tab knowing is not enough: it can still write it. */
  told = new Set<number>()
  toldGesture = new Set<number>()
  /** Paul's operations she has had on screen, and when. */
  seen = new Map<number, number>()
  during: Loss[] = []
  /** Before each event, those of {@link settle} included. */
  onEvent: () => void = () => undefined
  /** WIDE: what she typed in `y`, and what the last write took. */
  typedOther: Array<{ seq: number; value: unknown; tab: 0 | 1 }> = []
  wrote: string[] = []
  private pages = 0
  readonly opTyped = new Map<number, number>()
  readonly opGesture = new Map<number, number>()
  /** Which tab wrote it. */
  readonly opTab = new Map<number, 0 | 1>()

  readonly path: Path
  readonly start: 'present' | 'absent'
  /** A delete the server confirmed to her, never undone: the texts typed before
   * it went with the object, even when an old screen makes her type in it again. */
  private goneBefore = 0

  readonly wide: boolean

  constructor(path: Path, start: 'present' | 'absent' = 'present', wide = false) {
    this.path = path
    this.wide = wide
    this.start = start
    const cell = (value: unknown): Cell => ({ value, op: 0, by: 'base' })
    this.servers = [{
      cells: {
        name: cell(start === 'present' ? 'base-name' : undefined),
        shortDescription: cell(start === 'present' ? 'base-shortDescription' : undefined),
        description: cell(undefined),
      },
      life: { alive: start === 'present', op: 0, by: 'base' },
      ops: new Set([0]), batches: new Set(), other: cell('base-other'), meta: new Set([0]),
    }]
    this.open(0)
    // Her first page has finished its boot when she starts.
    this.carry(this.tabs[0]!)
  }

  // ── events ────────────────────────────────────────────────────────────────

  play(event: SimEvent): void {
    this.onEvent()
    this.seq += 1
    switch (event.t) {
      case 'offline': this.online = false; return
      case 'online': {
        this.online = true
        for (const tab of this.tabs) if (tab) this.noteConnected(tab)
        return
      }
      case 'paul': case 'paulDelete': case 'paulCreate': this.paul(event); return
      case 'copy': this.servers.push(copyDoc(this.servers[this.defaultVersion])); return
      case 'switch': this.moveDefault(this.servers.length - 1); return
      case 'back': this.moveDefault(Math.max(0, this.defaultVersion - 1)); return
      case 'open': if (!this.tabs[event.tab]) this.open(event.tab); return
    }
    const tab = this.tabs[event.tab]
    if (!tab) return
    switch (event.t) {
      case 'type': this.type(tab, event.field, event.base === true); return
      case 'typeOther': this.typeOther(tab); return
      case 'flushMeta': this.flushMeta(tab); return
      case 'delete': this.remove(tab); return
      case 'undo': this.undo(tab); return
      case 'write': this.write(tab); return
      case 'flush': this.flush(tab); return
      case 'sync': this.sync(tab); return
      case 'prove': this.prove(tab); return
      case 'carry': this.carry(tab); return
      case 'replay': if (!tab.carry) { this.path.replay(this, tab); this.persist(tab) } return
      case 'learn': this.learn(tab); return
      case 'follow': this.follow(tab); return
      case 'crash': this.leave(tab); this.tabs[event.tab] = undefined; return
      case 'reap': this.reap(tab); return
      case 'reread': this.reread(tab); return
    }
  }

  private paul(event: SimEvent): void {
    const doc = this.servers[this.defaultVersion]
    const op = this.seq
    if (event.t === 'paulDelete') {
      if (doc.life.alive) { doc.life = { alive: false, op, by: 'paul' }; doc.ops.add(op) }
    } else if (event.t === 'paulCreate') {
      if (doc.life.alive || doc.life.op === 0) return
      doc.life = { alive: true, op, by: 'paul' }
      for (const field of FIELDS) doc.cells[field] = { value: `paul-${op}-${field}`, op, by: 'paul' }
      doc.ops.add(op)
    } else if (event.t === 'paul' && doc.life.alive) {
      doc.cells[event.field] = { value: event.base ? this.original(event.field) : `paul-${op}`, op, by: 'paul' }
      doc.ops.add(op)
    }
  }

  original(field: Field): unknown {
    return this.start === 'present' && field !== 'description' ? `base-${field}` : undefined
  }

  private moveDefault(to: number): void {
    this.defaultVersion = to
  }

  private open(index: 0 | 1): void {
    const version = this.online ? this.defaultVersion : this.lastShown
    const tabId = `page-${++this.pages}`
    const journal = this.path.journal(tabId)
    const tab: Tab = { index, tabId, journal, version, doc: copyDoc(this.servers[0]), tombstone: false, unTomb: false, undoStack: [], flushing: [], extra: {} }
    this.tabs[index] = tab
    journal.trackConnection(() => this.online)
    // `hydrateEntityIntents` + `adoptTabJournalNamespace`.
    const live = new Set(this.tabs.flatMap((other) => (other ? [other.tabId] : [])))
    const adopted = [...this.journals]
    const stays = (owner: string) => (entry: SerializedEntityIntent) => live.has(owner) && this.path.ownersWork?.(entry) === true
    for (const [owner, entries] of adopted) journal.hydrate(KEY, withoutLiveTabsHolds(entries.filter((entry) => !stays(owner)(entry)), live, tabId))
    this.persist(tab)
    for (const [owner, entries] of adopted) {
      const held = heldByLiveTabs(entries, live, tabId)
      const left = entries.filter((entry) => held.includes(entry) || stays(owner)(entry))
      if (left.length > 0) this.journals.set(owner, left)
      else this.journals.delete(owner)
    }
    this.boot(tab, version, null, null)
  }

  private boot(tab: Tab, version: number, left: string | null, hold: string | null): void {
    tab.version = version
    this.lastShown = version
    const saved = this.saved.get(version)
    // Offline on a version this browser never saved: nothing to show from.
    tab.doc = this.online || !saved ? copyDoc(this.servers[version]) : copyDoc(saved)
    if (saved) mergeInto(tab.doc, saved)
    this.saved.set(version, copyDoc(tab.doc))
    tab.edit = tab.cycleBase = tab.lastWritten = tab.otherEdit = tab.otherBase = undefined
    tab.tombstone = tab.unTomb = false
    tab.flushing = []
    this.project(tab)
    tab.carry = { left, hold }
    this.path.booted?.(this, tab)
    if (this.online) this.noteConnected(tab)
  }

  /** The store follows the documents. */
  project(tab: Tab): void {
    const value = valueOf(tab.doc)
    tab.shown = tab.rendered = tab.knownServer = value
    tab.otherShown = otherOf(tab.doc)
    if (value) for (const field of FIELDS) this.see(tab.doc.cells[field].op)
    this.see(tab.doc.life.op)
  }

  private see(op: number): void {
    if (!this.seen.has(op)) this.seen.set(op, this.seq)
  }

  private noteConnected(tab: Tab): void {
    // A tab whose version is no longer the default is bound to it for a few
    // seconds more (`REPOINT_RESIDUAL_DRAIN_DELAY_MS`), so it connects too.
    if (tab.journal.noteConnected(KEY, workspaceOfVersion(tab.version))) this.persist(tab)
  }

  persist(tab: Tab): void {
    const entries = tab.journal.serialize(KEY)
    if (entries.length > 0) this.journals.set(tab.tabId, JSON.parse(JSON.stringify(entries)) as SerializedEntityIntent[])
    else this.journals.delete(tab.tabId)
  }

  private type(tab: Tab, field: Field, base: boolean): void {
    const before = tab.shown
    if (!before && !(this.start === 'absent' && this.gesture.kind === 'none' && !this.servers.some((doc) => doc.life.op > 0))) return
    const value = base ? this.original(field) : `marie-${this.seq}`
    const after: Value = { ...before, id: 'z' }
    if (value === undefined) delete after[field]
    else after[field] = value
    if (before && before[field] === after[field]) return
    // Typing in an object that is on screen says it exists: a delete of hers an
    // earlier page left in the journal is not her last word any more.
    if (this.gesture.kind === 'deleted' && this.toldGesture.has(this.gesture.seq)) this.goneBefore = this.gesture.seq
    if (!before || this.gesture.kind === 'deleted') this.gesture = { kind: 'present', seq: this.seq, version: tab.version }
    const under = tab.doc.cells[field]
    const net = value !== this.original(field)
      || (under.value !== value && (under.by === 'paul' || (under.typed !== undefined && this.delivered.has(under.typed))))
    this.typed.push({ seq: this.seq, field, value, version: tab.version, tab: tab.index, net })
    tab.shown = after
    this.path.edited(this, tab, after, before)
    this.persist(tab)
  }

  private typeOther(tab: Tab): void {
    if (!this.wide) return
    const before = tab.otherShown!
    const after: Value = { ...before, name: `other-${this.seq}` }
    this.typedOther.push({ seq: this.seq, value: after.name, tab: tab.index })
    if (!tab.otherEdit) tab.otherBase = before
    tab.otherEdit = tab.otherShown = after
    tab.journal.recordTyped(KEY, 'object', 'y', after, before, before)
    this.persist(tab)
  }

  private remove(tab: Tab): void {
    const before = tab.shown
    if (!before) return
    tab.undoStack.push(before)
    tab.shown = undefined
    this.gesture = { kind: 'deleted', seq: this.seq, version: tab.version }
    this.deletedAt = this.seq
    this.deletedValue = before
    this.path.deleted(this, tab, before)
    this.persist(tab)
  }

  private undo(tab: Tab): void {
    const value = tab.undoStack.pop()
    if (!value || tab.shown) return
    tab.shown = value
    this.goneBefore = 0
    this.gesture = { kind: 'present', seq: this.seq, version: tab.version }
    this.path.undone(this, tab, value)
    this.persist(tab)
  }

  /** `flushWrite`: the documents in memory take the delete, the un-delete and
   * the pending edit; the journal is told in the same task. */
  write(tab: Tab): void {
    const op = this.seq
    const { doc } = tab
    const revision = tab.journal.revisionNow
    if (!tab.tombstone && !tab.unTomb && !tab.edit && !tab.otherEdit) return
    const alive = doc.life.op
    this.wrote = [...(tab.edit ? ['z'] : []), ...(tab.otherEdit ? ['y'] : [])]
    if (tab.tombstone && doc.life.alive) {
      this.checkDelete(tab)
      doc.life = { alive: false, op, by: 'marie' }
      this.opGesture.set(op, this.gesture.seq)
      doc.ops.add(op)
    } else if (tab.unTomb && !doc.life.alive) {
      doc.life = { alive: true, op, by: 'marie' }
      this.opGesture.set(op, this.gesture.seq)
      doc.ops.add(op)
    }
    const batch = `batch-${op}-${tab.tabId}`
    if (tab.edit) {
      const held = valueOf(doc)
      const value = planFieldScopedWrite(tab.edit, tab.cycleBase, held)
      if (!doc.life.alive) { doc.life = { alive: true, op, by: 'marie' }; this.opGesture.set(op, this.gesture.seq) }
      for (const field of FIELDS) {
        if (held && held[field] === value[field]) continue
        if (!held && doc.cells[field].value === value[field]) continue
        this.put(tab, field, value[field], op)
      }
      doc.ops.add(op)
      doc.batches.add(batch)
      tab.lastWritten = tab.edit
      tab.knownServer = value
      tab.edit = tab.cycleBase = undefined
    }
    if (tab.otherEdit) {
      const { name } = tab.otherEdit
      const typed = this.typedOther.find((item) => item.value === name)
      if (doc.other.value !== name) {
        doc.other = { value: name, op, by: 'marie', typed: typed?.seq }
        if (typed) this.opTyped.set(op * 10 + OTHER, typed.seq)
        this.opTab.set(op, tab.index)
      }
      doc.ops.add(op)
      doc.batches.add(batch)
      tab.otherEdit = tab.otherBase = undefined
    }
    if (doc.life.op !== alive) doc.meta.add(op)
    if (this.path.written(this, tab, revision, batch)) {
      if (!this.wide) tab.flushing.push({ revision })
      else {
        // `noteLivesWritten`: at every write, not only the one of the delete.
        const ledger = tab.journal.ledgers(KEY).ledger('object', 'z')
        const life = ledger?.deletion() ? !doc.life.alive : ledger?.exists() !== undefined && doc.life.alive
        tab.flushing.push({ revision, ids: this.wrote, life })
      }
    }
    this.persist(tab)
  }

  private put(tab: Tab, field: Field, value: unknown, op: number): void {
    const { doc } = tab
    const current = doc.cells[field]
    const source = [...this.typed].reverse().find((item) => item.field === field && item.value === value)
    // Not typed: the object as an undo gives it back, seen when she deleted it;
    // or, never deleted (-1), a whole record replayed over what came since.
    const from = source?.seq ?? this.deletedAt
    if (current.by === 'paul' && doc.life.alive) {
      const seenAt = this.seen.get(current.op)
      // Accepted limit: a colleague who puts the original value back, where hers
      // never arrived, reads as « nobody touched it ».
      const untouched = source && current.value === this.original(field) && ![...doc.ops].some((known) => this.opTyped.get(known * 10 + FIELDS.indexOf(field)) === source.seq)
      if (!untouched && (seenAt === undefined || seenAt > from)) {
        this.during.push({ kind: 'colleague-overwritten', field, detail: `${String(value)} over ${String(current.value)} in V${tab.version + 1}` })
      }
    }
    doc.cells[field] = { value, op, by: 'marie', ...(source ? { typed: source.seq } : {}) }
    this.opTab.set(op, tab.index)
    if (source) this.opTyped.set(op * 10 + FIELDS.indexOf(field), source.seq)
  }

  private checkDelete(tab: Tab): void {
    if (this.gesture.kind !== 'deleted') return
    for (const field of FIELDS) {
      const { by, op, value } = tab.doc.cells[field]
      const seenAt = this.seen.get(op)
      // Accepted limit: put back exactly as she saw it, nothing tells it apart.
      if (by === 'paul' && value !== this.deletedValue?.[field] && (seenAt === undefined || seenAt > this.gesture.seq)) {
        this.during.push({ kind: 'colleague-deleted', field, detail: `${String(value)} in V${tab.version + 1}` })
        return
      }
    }
  }

  private heads(doc: Doc): string[] {
    return [...doc.ops].sort((a, b) => a - b).map(String)
  }

  /** `of`: WIDE, one of the two documents. */
  carriers(tab: Tab, of?: 'objects' | 'meta'): SentCarrier[] {
    const objects = { documentId: documentId(tab.version), heads: this.heads(tab.doc) }
    if (!this.wide) return [objects]
    const meta = { documentId: metaId(tab.version), heads: [...tab.doc.meta].sort((a, b) => a - b).map(String) }
    return of === 'objects' ? [objects] : of === 'meta' ? [meta] : [objects, meta]
  }

  /** The documents are on this browser's disk. */
  saveDocs(tab: Tab): void {
    const saved = this.saved.get(tab.version)
    if (saved) mergeInto(saved, tab.doc)
    else this.saved.set(tab.version, copyDoc(tab.doc))
  }
  /** And the journal is told: PENDING → SENT. */
  flush(tab: Tab): void {
    this.saveDocs(tab)
    this.saveMeta(tab)
    for (const { revision, ids } of tab.flushing) this.markSent(tab, revision, ids, 'objects')
    tab.flushing = []
    this.persist(tab)
  }

  /** WIDE: the deletes' document alone is on the disk. */
  private flushMeta(tab: Tab): void {
    if (!this.wide || tab.flushing.length === 0) return
    const saved = this.saved.get(tab.version)
    if (saved) {
      if (tab.doc.life.op > saved.life.op && !tab.doc.life.alive) saved.life = tab.doc.life
      for (const op of tab.doc.meta) saved.meta.add(op)
    }
    this.saveMeta(tab)
    this.persist(tab)
  }

  /** `acknowledgeDeleteIntents`. */
  private saveMeta(tab: Tab): void {
    for (const item of tab.flushing) if (item.life) { this.markSent(tab, item.revision, ['z'], 'meta'); item.life = false }
  }

  markSent(tab: Tab, revision: number, ids: readonly string[] = ['z'], of?: 'objects' | 'meta'): void {
    tab.journal.markSent(KEY, 'object', ids, revision, { workspace: workspaceOfVersion(tab.version), carriers: this.carriers(tab, of) }, false)
  }

  private sync(tab: Tab): void {
    if (!this.online) return
    const server = this.servers[tab.version]
    mergeInto(server, tab.doc)
    if (tab.version === this.defaultVersion) this.noteDelivered(server)
    // See the header: arrivals under an unwritten edit are another suite's.
    if (tab.edit || tab.otherEdit || tab.tombstone !== !tab.doc.life.alive && (tab.tombstone || tab.unTomb)) return
    mergeInto(tab.doc, server)
    tab.tombstone = tab.unTomb = false
    this.project(tab)
  }

  private noteDelivered(server: Doc, texts = this.delivered, gestures = this.deliveredGesture): void {
    for (const op of server.ops) {
      const gesture = this.opGesture.get(op)
      if (gesture !== undefined) gestures.add(gesture)
      for (let i = 0; i <= OTHER; i++) {
        const typed = this.opTyped.get(op * 10 + i)
        if (typed !== undefined) texts.add(typed)
      }
    }
  }

  serverHolds(version: number): (carrier: SentCarrier) => boolean {
    return docHolds(this.servers[version])
  }

  /** `releaseConfirmedSentIntents`. The answer also names the default version
   * (`acknowledgeDurableDocumentHeads`), before anything is released. */
  private prove(tab: Tab): void {
    if (!this.online || tab.carry) return
    this.learn(tab)
    // What THIS version's server holds: its answer says nothing of another's.
    if (tab.version === this.defaultVersion) this.noteDelivered(this.servers[tab.version], this.told, this.toldGesture)
    const workspace = workspaceOfVersion(tab.version)
    this.path.proving?.(this, tab)
    const through = tab.journal.sentSequenceNow
    const holds = this.serverHolds(tab.version)
    const asked = tab.journal.sentCarriers(KEY, workspace, through)
    const durable = new Set(asked.filter(holds).map((carrier) => carrier.documentId))
    const named = new Set(asked.flatMap((carrier) => carrier.heads.map((head) => `${carrier.documentId} ${head}`)))
    const here = docHolds(tab.doc)
    tab.journal.releaseSent(KEY, workspace, (carrier) => durable.has(carrier.documentId), through,
      (out) => out.carriers.every((carrier) => here(carrier) || carrier.heads.every((head) => named.has(`${carrier.documentId} ${head}`))))
    this.persist(tab)
  }

  /** `carryRepointedWork`. */
  private carry(tab: Tab): void {
    if (!tab.carry) return
    const { left, hold } = tab.carry
    const { journal } = tab
    const booted = workspaceOfVersion(tab.version)
    if (journal.keptFor(KEY, booted) > 0 && journal.holdingFor(KEY) === null) journal.holdReleasesIn(KEY, booted)
    if (hold !== null && hold !== booted) journal.holdReleasesIn(KEY, hold)
    const missing = new Map<string, Set<string>>()
    for (const workspace of journal.sentWorkspaces(KEY)) {
      if (workspace === booted || !this.online) continue
      const version = this.servers.findIndex((_, index) => workspaceOfVersion(index) === workspace)
      const holds = this.serverHolds(version)
      const records = journal.sentRecordCarriers(KEY, workspace)
      this.path.carrying?.(this, tab, workspace, holds)
      journal.releaseSent(KEY, workspace, holds)
      missing.set(workspace, new Set(records.filter((carrier) => !holds(carrier)).map(carrierKey)))
    }
    if (hold !== null && journal.holdingFor(KEY) === hold) journal.holdReleasesIn(KEY, null)
    journal.requeueSent(KEY, booted, (workspace, carrier) => missing.get(workspace)?.has(carrierKey(carrier)) === true, left)
    tab.carry = undefined
    this.path.carried?.(this, tab)
    if (this.online && tab.version === this.defaultVersion) this.backOnDefault(tab)
    this.persist(tab)
  }

  /** `noteDefaultVersion`: the server names the version this tab holds. */
  private backOnDefault(tab: Tab): void {
    const booted = workspaceOfVersion(tab.version)
    if (tab.journal.holdingFor(KEY) === booted || tab.journal.keptFor(KEY, booted) > 0) tab.journal.forgetHeldIn(KEY, booted)
  }

  private learn(tab: Tab): void {
    if (!this.online) return
    if (tab.version === this.defaultVersion) this.backOnDefault(tab)
    else tab.journal.holdReleasesIn(KEY, workspaceOfVersion(tab.version))
    this.persist(tab)
  }

  private leave(tab: Tab): void {
    if (!this.path.leaving) return
    this.path.leaving(this, tab)
    this.persist(tab)
  }

  /** `detachAndFollow`, then the stop and the boot into the new default. */
  private follow(tab: Tab): void {
    // A second move before the first one's carry is over is not modelled.
    if (!this.online || tab.version === this.defaultVersion || tab.carry) return
    const { journal } = tab
    const left = workspaceOfVersion(tab.version)
    this.leave(tab)
    journal.noteDetached(KEY)
    const hold = journal.holdingFor(KEY)
    journal.holdReleasesIn(KEY, null)
    // The stop's lifecycle flush writes what the debounce held; its SENT mark
    // lands after the epoch moved, so it marks nothing.
    this.write(tab)
    tab.flushing = []
    this.flush(tab)
    this.boot(tab, this.defaultVersion, left, hold)
    this.persist(tab)
  }

  /** The server reaped the document; what it lacked is gone from it. */
  private reap(tab: Tab): void {
    if (!this.online || tab.carry || tab.edit || tab.otherEdit || tab.tombstone || tab.unTomb) return
    tab.doc = copyDoc(this.servers[tab.version])
    this.saved.set(tab.version, copyDoc(tab.doc))
    tab.flushing = []
    tab.journal.requeueSentCarriedBy(KEY, new Set([documentId(tab.version), metaId(tab.version)]))
    this.project(tab)
    this.persist(tab)
  }

  /** The journal goes through the disk and back; the page lives on. */
  reread(tab: Tab): void {
    const holding = tab.journal.holdingFor(KEY)
    const entries = JSON.parse(JSON.stringify(tab.journal.serialize(KEY))) as SerializedEntityIntent[]
    tab.journal = this.path.journal(tab.tabId)
    tab.journal.trackConnection(() => this.online)
    tab.journal.hydrate(KEY, entries)
    if (holding !== null) tab.journal.holdReleasesIn(KEY, holding)
    this.path.booted?.(this, tab)
  }

  // ── the end ───────────────────────────────────────────────────────────────

  /** The server is back, every page follows, and everything has time to finish. */
  settle(): boolean {
    let quiet = this.finish()
    // A page that died beside a live one: its journal waits for the next opening.
    if (this.tabs.some((tab) => tab && [...this.journals.keys()].some((owner) => !this.tabs.some((live) => live?.tabId === owner)))) {
      this.play({ t: 'crash', tab: 0 })
      quiet = this.finish()
    }
    return quiet
  }

  private finish(): boolean {
    this.play({ t: 'online' })
    if (!this.tabs[0]) this.play({ t: 'open', tab: 0 })
    const steps = ['learn', 'follow', 'carry', 'replay', 'write', 'flush', 'sync', 'prove'] as const
    let before = ''
    for (let round = 0; round < 12; round++) {
      for (const tab of [0, 1] as const) for (const t of steps) this.play({ t, tab })
      const now = this.state()
      if (now === before) return true
      before = now
    }
    return false
  }

  private state(): string {
    return JSON.stringify([
      [...this.journals.values()], this.rows.length, this.tabs.map((tab) => tab && [tab.shown, tab.version, !!tab.edit, tab.otherShown, !!tab.otherEdit]),
      this.servers.map((doc) => [doc.cells, doc.life, doc.other]),
    ])
  }

  record(tab: Tab, findings: readonly CarriedOverrideFinding[]): void {
    for (const finding of findings) this.rows.push({ finding, version: tab.version })
  }

  /** Rows she did not need: the version already holds that text, or it is not
   * the last one she typed there. No loss, but a question asked for nothing. */
  needlessRows(): number {
    const final = valueOf(this.servers[this.defaultVersion])
    return this.rows.filter(({ finding }) => finding.id === 'z').flatMap(({ finding }) => finding.fields).filter((item) => {
      const last = this.typed.filter((typed) => typed.field === item.field).at(-1)
      return final?.[item.field] === item.mine || (last !== undefined && last.value !== item.mine)
    }).length
  }

  judge(quiet: boolean): Loss[] {
    const losses = [...this.during]
    const doc = this.servers[this.defaultVersion]
    const final = valueOf(doc)
    const rows = this.rows.map(({ finding }) => finding).filter((finding) => finding.id === 'z')
    const offered = (field: Field, value: unknown): boolean => rows.some((row) => (
      row.fields.some((item) => item.field === field && item.mine === value) || (row.deleted !== undefined && row.deleted[field] === value)))
    const reached = (seq: number): boolean => this.told.has(seq)
      || [...doc.ops].some((op) => FIELDS.some((_, i) => this.opTyped.get(op * 10 + i) === seq))
    if (this.gesture.kind === 'deleted') {
      const done = this.toldGesture.has(this.gesture.seq) || [...doc.ops].some((op) => this.opGesture.get(op) === this.gesture.seq)
      const paulMadeIt = doc.life.by === 'paul'
      // Delivered, then taken back by a write of her own page: she never undid it.
      const deletes = [...this.opGesture].filter(([, seq]) => seq === this.gesture.seq).map(([op]) => op)
      const revived = doc.life.by === 'marie' && deletes.length > 0 && doc.life.op > Math.min(...deletes)
      if (final && (!done || revived) && !paulMadeIt && !rows.some((row) => row.heldDelete)) losses.push({ kind: 'delete-lost', detail: JSON.stringify(final) })
    } else {
      const paulDeleted = !doc.life.alive && doc.life.by === 'paul'
      // Delivered to the version that was the default then, after this one had
      // been copied from it: accepted, as for the texts below.
      const said = [...this.opGesture].filter(([, seq]) => seq === this.gesture.seq).map(([op]) => op)
      const copiedBefore = this.toldGesture.has(this.gesture.seq) && said.every((op) => op > doc.life.op)
      if (this.gesture.kind === 'present' && !final && !paulDeleted && !copiedBefore && !rows.some((row) => row.deleted)) {
        losses.push({ kind: 'object-lost', detail: `deleted by ${doc.life.by}` })
      }
      for (const field of FIELDS) {
        const last = this.typed.filter((item) => item.field === field).at(-1)
        if (!last || last.seq < this.goneBefore || paulDeleted || losses.some((loss) => loss.kind === 'object-lost')) continue
        const cell = doc.cells[field]
        if (final && final[field] === last.value) continue
        if (offered(field, last.value)) continue
        const winner = cell.by === 'marie' ? this.typed.find((item) => item.seq === cell.typed) : undefined
        // The same field typed in two tabs: the last WRITE wins, as between two
        // people: the tab that typed it, writing it for the first time. Not an
        // older text written again after the newer one.
        const opsOf = (seq: number) => [...this.opTyped].filter(([key, typed]) => typed === seq && key % 10 === FIELDS.indexOf(field)).map(([key]) => Math.floor(key / 10))
        const again = winner !== undefined && winner.seq < last.seq && opsOf(last.seq).some((op) => op < cell.op
          && opsOf(winner.seq).some((first) => first < op && (this.opTab.get(first) === this.opTab.get(cell.op) || this.opTab.get(cell.op) !== winner.tab)))
        if (winner && winner.tab !== last.tab && !again) continue
        // Written by an undo: the value of before the delete, never typed.
        const givenBack = cell.by === 'marie' && !winner
        // Delivered to the version that was the default then, after this one had
        // been copied from it: accepted, as for `typed-lost`.
        const wrote = [...this.opTyped].filter(([, seq]) => seq === last.seq).map(([key]) => Math.floor(key / 10))
        if ((givenBack || (winner && winner.seq < last.seq)) && this.told.has(last.seq) && wrote.every((op) => op > cell.op)) continue
        if (givenBack ? last.net : winner && winner.seq < last.seq) {
          losses.push({ kind: 'older-value-back', field, detail: `${String(cell.value)} instead of ${String(last.value)}` })
        } else if (!reached(last.seq) && last.net) {
          losses.push({ kind: 'typed-lost', field, detail: `${String(last.value)}; the version holds ${String(final?.[field])}` })
        }
      }
    }
    const other = this.typedOther.at(-1)
    if (other && doc.other.value !== other.value
      && !this.rows.some(({ finding }) => finding.id === 'y' && finding.fields.some((item) => item.mine === other.value))) {
      // The three excuses of `z`: the last write of two tabs, unless it wrote an
      // older text again; delivered before this version was copied; reached.
      const cell = doc.other
      const winner = this.typedOther.find((item) => item.seq === cell.typed)
      const opsOf = (seq: number) => [...this.opTyped].filter(([key, typed]) => typed === seq && key % 10 === OTHER).map(([key]) => Math.floor(key / 10))
      const again = winner !== undefined && opsOf(other.seq).some((op) => op < cell.op
        && opsOf(winner.seq).some((first) => first < op && (this.opTab.get(first) === this.opTab.get(cell.op) || this.opTab.get(cell.op) !== winner.tab)))
      const before = this.told.has(other.seq) && opsOf(other.seq).every((op) => op > cell.op)
      if (!before && (!winner || winner.tab === other.tab || again)) {
        losses.push({ kind: winner ? 'older-value-back' : 'typed-lost', detail: `other object: ${String(other.value)}; the version holds ${String(doc.other.value)}` })
      }
    }
    const left = this.tabs.flatMap((tab) => (tab ? tab.journal.serialize(KEY) : []))
    if (!quiet || left.length > 0 || this.tabs.some((tab) => tab && tab.journal.pendingCount(KEY) > 0)) {
      losses.push({ kind: 'journal-stuck', detail: quiet ? left.map((item) => `${item.op}${item.sent ? ' sent' : ''}${item.heldIn ? ' held' : ''}`).join(', ') : 'never settles' })
    }
    return losses
  }
}

/** The boot-from-server path as it was before the per-entity ledgers, over the frozen
 * journal of then: the witness the new one is compared with. */
export function serverPathV4(): Path {
  /** `detectEdits`, for one object. */
  const capture = (tab: Tab, value: Value, before: Value | undefined): void => {
    const reAdded = tab.tombstone
    tab.tombstone = false
    if (reAdded) { tab.lastWritten = undefined; tab.unTomb = true }
    if (tab.rendered !== value && tab.edit !== value) {
      if (!tab.edit) tab.cycleBase = before !== undefined && !reAdded ? before : undefined
      tab.edit = value
      tab.journal.recordUpsert(KEY, 'object', 'z', value as unknown as C4Object,
        (tab.rendered ?? tab.lastWritten) as unknown as C4Object | undefined, tab.knownServer as unknown as C4Object | undefined)
      tab.journal.noteTyped(KEY, 'object', 'z', before)
      if (reAdded) tab.journal.markReAdded(KEY, 'object', 'z')
    } else if (reAdded) tab.journal.markReAdded(KEY, 'object', 'z')
  }
  return {
    name: 'before the v5 journal, boot-from-server',
    journal: (tabId) => new EntityIntentsV4(tabId) as unknown as PendingEntityIntents,
    edited: (_world, tab, after, before) => capture(tab, after, before),
    deleted: (_world, tab) => {
      tab.tombstone = true
      tab.unTomb = false
      tab.edit = tab.cycleBase = tab.lastWritten = undefined
      tab.journal.recordDelete(KEY, 'object', 'z')
    },
    // `applyDiff` gives back a copy, so `detectEdits` always sees an edit
    // (measured on the bridge: an undone delete never comes back).
    undone: (_world, tab, value) => {
      const back = { ...value }
      tab.shown = back
      capture(tab, back, undefined)
    },
    written: (_world, tab, revision, batch) => {
      if (tab.doc.batches.has(batch)) tab.journal.markWritten(KEY, 'object', ['z'], revision, batch, workspaceOfVersion(tab.version))
      tab.journal.noteWritten(KEY, 'object', ['z'], revision)
      return true
    },
    replay: (world, tab) => {
      const { journal: own } = tab
      const current = valueOf(tab.doc)
      const online = world.online
      const plan = planEntityIntentReplay({
        intents: own.pending(KEY) as never,
        currentObjects: new Map(current ? [['z', current as unknown as C4Object]] : []),
        currentConnections: new Map(),
        objectBatchIds: tab.doc.batches,
        connectionBatchIds: new Set(),
        deletedObjectIds: new Set(tab.doc.life.alive || tab.doc.life.op === 0 ? [] : ['z']),
        deletedConnectionIds: new Set(),
        witnessesReliable: online,
        landedBatchIds: online ? world.servers[tab.version].batches : new Set(),
        inFlightObjectIds: new Set(tab.edit ? ['z'] : []),
        deletionWins: true,
        ...(online ? { incidentConnections: new Map([['z', new Map()]]) } : {}),
      })
      world.record(tab, plan.overridden as CarriedOverrideFinding[])
      if (plan.satisfied.length > 0) {
        world.flush(tab)
        for (const { revision } of plan.satisfied) world.markSent(tab, revision)
      }
      if (plan.replayDeleteObjectIds.length > 0) {
        tab.tombstone = true
        tab.unTomb = false
        tab.shown = undefined
      }
      if (plan.unTombObjectIds.length > 0) tab.unTomb = true
      const [value] = plan.replayObjects as unknown as Value[]
      if (value) { tab.edit = tab.shown = value; tab.cycleBase = current }
    },
  }
}

// ── running, generating, shrinking ──────────────────────────────────────────

export interface Outcome { losses: Loss[]; final: Value | undefined; rows: number; needless: number }

export interface RunOptions {
  start?: 'present' | 'absent'
  /** Send every journal through the disk after every event. */
  rereadEveryStep?: boolean
  /** Two objects, two documents (see the header). */
  wide?: boolean
}

export function run(path: Path, events: readonly SimEvent[], options: RunOptions = {}): Outcome {
  // The journal dates its records (`recordedAt`), and two tabs' records are
  // ordered by it: one event, one second.
  const clock = Date.now
  let seconds = 0
  Date.now = () => 1_700_000_000_000 + seconds * 1000
  try {
    const world = new World(path, options.start, options.wide)
    world.onEvent = () => {
      seconds += 1
      if (options.rereadEveryStep) for (const tab of world.tabs) if (tab) world.reread(tab)
    }
    for (const event of events) world.play(event)
    const quiet = world.settle()
    return { losses: world.judge(quiet), final: valueOf(world.servers[world.defaultVersion]), rows: world.rows.length, needless: world.needlessRows() }
  } finally {
    Date.now = clock
  }
}

/** `type:name write flush` → events; `B` after a kind is the second tab,
 * `!` after a field the original value typed back. */
export function script(text: string): SimEvent[] {
  return text.split(' ').filter(Boolean).map((word) => {
    const [head, field] = word.split(':')
    const second = head.endsWith('B')
    const t = second ? head.slice(0, -1) : head
    if (!KINDS.has(t)) throw new Error(`no such event: ${word}`)
    return {
      t, ...(NO_TAB.has(t) || t === 'paul' ? {} : { tab: second ? 1 : 0 }),
      ...(field ? { field: field.replace('!', '') } : {}), ...(field?.endsWith('!') ? { base: true } : {}),
    } as SimEvent
  })
}

/** mulberry32: 32 bits of state, the same sequence on every machine. */
export function random(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Habits of the app: what usually happens in a row. A sequence is made of
 * these and of single events; without them a loss that needs ten steps in
 * order is never drawn. Each step is left out now and then. */
const HABITS = {
  /** The write debounce, the local flush, the server, its proof. */
  save: ['write', 'flush', 'sync', 'prove'],
  /** A new version made from this one becomes the default; the tab follows. */
  moved: ['copy', 'switch', 'learn', 'follow'],
  /** The same, the tab not told yet. */
  movedUnseen: ['copy', 'switch', 'learn'],
  /** What a boot does once the journal is read. */
  booted: ['carry', 'replay', 'write', 'flush'],
  restart: ['crash', 'open'],
  /** WIDE: the server answers before the objects' document is saved, or sent. */
  slowSave: ['write', 'flushMeta', 'prove'],
  unsent: ['write', 'flush', 'prove'],
  /** Everything has time to finish; she deletes, it is confirmed; she undoes. */
  changedMind: ['write', 'flush', 'sync', 'prove', 'delete', 'write', 'flush', 'sync', 'prove', 'undo'],
} as const
/** The same without a gap: the boot is over before she does anything. */
const WHOLE = {
  movedBooted: ['copy', 'switch', 'learn', 'follow', 'carry', 'replay', 'write', 'flush'],
  restartBooted: ['crash', 'open', 'carry', 'replay', 'write', 'flush'],
  openBooted: ['open', 'carry', 'replay', 'write', 'flush'],
} as const
type Habit = keyof typeof HABITS | keyof typeof WHOLE

export interface Shape {
  /** One entry per chance: a kind listed twice is twice as likely. */
  kinds: ReadonlyArray<SimEvent['t'] | Habit>
  /** How many draws at most; a habit is one draw. */
  length: number
  tabs: 1 | 2
  /** How often a field is typed back to its original value (0.12). */
  typedBack?: number
}

const KINDS: ReadonlySet<string> = new Set(['type', 'delete', 'undo', 'write', 'flush', 'sync', 'prove', 'carry', 'replay', 'learn', 'follow', 'crash', 'open',
  'typeOther', 'flushMeta', 'reap', 'reread', 'paul', 'paulDelete', 'paulCreate', 'copy', 'switch', 'back', 'offline', 'online'])
const NO_TAB: ReadonlySet<string> = new Set(['paulDelete', 'paulCreate', 'copy', 'switch', 'back', 'offline', 'online'])

export function sequence(seed: number, shape: Shape): SimEvent[] {
  const next = random(seed)
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
  const draws = 3 + Math.floor(next() * (shape.length - 2))
  const events: SimEvent[] = []
  for (let i = 0; i < draws; i++) {
    const drawn = pick(shape.kinds)
    const tab = (shape.tabs === 2 && next() < 0.5 ? 1 : 0) as 0 | 1
    const base = next() < (shape.typedBack ?? 0.12) ? { base: true as const } : {}
    const steps: ReadonlyArray<SimEvent['t']> = drawn in WHOLE ? WHOLE[drawn as keyof typeof WHOLE]
      : drawn in HABITS ? HABITS[drawn as keyof typeof HABITS].filter(() => next() >= 0.1)
        : [drawn as SimEvent['t']]
    for (const t of steps) {
      if (t === 'type') events.push({ t, tab, field: pick(FIELDS), ...base })
      else if (t === 'paul') events.push({ t, field: pick(FIELDS), ...base })
      else events.push((NO_TAB.has(t) ? { t } : { t, tab }) as SimEvent)
    }
  }
  return events
}

/** The shortest subsequence for which `fails` still holds, one removal at a time. */
export function shrink(events: readonly SimEvent[], fails: (events: readonly SimEvent[]) => boolean): SimEvent[] {
  let best = [...events]
  for (let changed = true; changed;) {
    changed = false
    for (let i = best.length - 1; i >= 0; i--) {
      const without = [...best.slice(0, i), ...best.slice(i + 1)]
      if (fails(without)) { best = without; changed = true }
    }
  }
  return best
}

/** The sequence as {@link script} reads it. */
export function show(events: readonly SimEvent[]): string {
  return events.map((event) => `${event.t}${'tab' in event && event.tab === 1 ? 'B' : ''}${
    'field' in event ? `:${event.field}${'base' in event && event.base ? '!' : ''}` : ''}`).join(' ')
}
