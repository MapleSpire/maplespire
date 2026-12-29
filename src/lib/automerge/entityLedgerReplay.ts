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
 * One replay pass over the ledgers of objects and connections.
 * Pure: the bridge reads the documents and the server, records the rows, then
 * commits and applies. Rule A is `EntityLedger.plan`; added here is what needs
 * more than one entity: a carried object delete against the connections of the
 * new version (`planEntityIntentReplay`), and a
 * connection put back whose end is gone.
 */

import {
  connectionEndState, planEntityIntentReplay, type CarriedOverrideFinding, type EntityIntentReplayInput, type SentCarrier, type SerializedEntityIntent,
} from './entityIntents'
import type { Decision, EntityLedger, ReplayView } from './entityIntentLedger'
import type { LedgerKind, LedgerSet } from './entityLedgerSet'

type Fields = Record<string, unknown>

/** What the bridge knows of one entity, in the version shown. */
export interface EntityDocuments extends Omit<ReplayView, 'others' | 'live'> {
  /** `current` undefined means absent, not merely out of this tab's sight. */
  absenceProved: boolean
  /** everyone received the user's delete, and the entity is there again. */
  restored?: boolean
}

export interface LedgerReplayPlan {
  decisions: Array<{ ledger: EntityLedger; decision: Decision }>
  /** `base`: the copy it was planned over; `overEdit`: an edit not written yet,
   * which keeps its own; neither: the entity is written whole. */
  writes: Array<{ kind: LedgerKind; id: string; value: Fields; base?: Fields; overEdit?: true }>
  deleteObjectIds: string[]
  deleteConnectionIds: string[]
  overridden: CarriedOverrideFinding[]
  /** Left as they are until the server can be asked. */
  deferred: number
}

export function planLedgerReplay(input: {
  set: LedgerSet
  documents(ledger: EntityLedger): EntityDocuments
  carriers(kind: LedgerKind): SentCarrier[]
  live: ReadonlySet<string>
  /** For `planEntityIntentReplay`. */
  deletes: Omit<EntityIntentReplayInput, 'intents'>
  /** these ledgers only; every one without it. */
  only?: (ledger: EntityLedger) => boolean
}): LedgerReplayPlan {
  const { set, live, deletes } = input
  const plan: LedgerReplayPlan = { decisions: [], writes: [], deleteObjectIds: [], deleteConnectionIds: [], overridden: [], deferred: 0 }
  const removing = new Map<string, { ledger: EntityLedger; decision: Decision }>()
  const deleteIntents: SerializedEntityIntent[] = []
  const puttingBack: Array<{ ledger: EntityLedger; decision: Decision }> = []
  const backIds = new Set<string>()

  // what becomes of the objects their author deleted. A connection
  // goes if one of its ends goes; otherwise, deleted by the same gesture as
  // one of them, it stays or waits with it.
  const objects = new Map<string, 'goes' | 'stays' | 'waits'>()
  const fateOf = (ledger: EntityLedger) => {
    const { goesWith = [], seen } = (ledger.kind === 'connection' && ledger.deletion()) || {}
    if ([seen?.fromId, seen?.toId].some((id) => typeof id === 'string' && (deletes.deletedObjectIds.has(id) || objects.get(id) === 'goes'))) return 'goes'
    // An end this pass does not judge (its delete is finished, or it is back on
    // screen): what the server says of it, the callers ask.
    const ends = goesWith.map((id) => objects.get(id)
      ?? (deletes.currentObjects.has(id) ? 'stays' : deletes.witnessesReliable ? 'goes' : 'waits'))
    return (['goes', 'waits', 'stays'] as const).find((fate) => ends.includes(fate))
  }
  const ledgers = set.all()
  for (const ledger of [...ledgers.filter(({ kind }) => kind === 'object'), ...ledgers.filter(({ kind }) => kind !== 'object')]) {
    if (ledger.empty || input.only?.(ledger) === false) continue
    const read = input.documents(ledger)
    const documents = read.current ? { ...read, current: ledger.withMet(read.current) } : read
    // Out of sight, and the server could not be asked. Only what the user made
    // and no document took yet can be written without knowing.
    const unwritten = ledger.exists()?.created === true && ledger.outputs().every((out) => out.reaped || (set.here !== null && out.workspace !== set.here))
    if (documents.current === undefined && !documents.absenceProved && !ledger.deletion() && !documents.edit && !unwritten) {
      plan.deferred += 1
      continue
    }
    let decision = ledger.plan({ ...documents, others: set.othersOf(ledger.kind, ledger.id), live: (tab) => tab === set.tabId || live.has(tab) },
      { carriers: input.carriers(ledger.kind) })
    if (ledger.kind === 'object' && ledger.deletion()) {
      const stays = documents.restored || decision.putBack || decision.rows.some((row) => row.kind === 'delete')
      const goes = decision.remove || documents.deleting || (documents.upToDate && !documents.current)
      const waits = decision.waits || !documents.upToDate
      // Otherwise its delete is written already, or was taken back.
      const owed = decision.next.acts.some((act) => act.op === 'delete')
      objects.set(ledger.id, stays ? 'stays' : goes ? 'goes' : waits ? 'waits' : owed ? 'goes' : 'stays')
    }
    // Taken back since (typed in, undone), a delete is no longer to be decided,
    // unless an end goes: nothing hangs from an object that is gone.
    const deleted = decision.next.acts.some((act) => act.op === 'delete') || decision.rows.some((row) => row.kind === 'delete')
    const ends = fateOf(ledger)
    const fate = deleted || decision.waits || ends === 'goes' ? ends : undefined
    if (fate === 'stays' && !decision.waits && !decision.putBack) {
      const { texts, acts } = decision.next
      // What was typed in it before the delete is owed again, if it is there.
      const next = documents.current ? { ...decision.next, texts, acts: acts.filter((act) => act.op !== 'delete') } : withoutLife(decision).next
      if (next.texts.length > 0) plan.deferred += 1
      plan.decisions.push({ ledger, decision: { ...decision, next, remove: undefined } })
      continue
    }
    // Finished, or to be asked about, but it would hang from nothing.
    if (decision.waits || (fate === 'waits' && (decision.remove || documents.restored))) { plan.deferred += 1; continue }
    const intent = set.fold(ledger)?.intent
    if (fate === 'goes' && documents.current && !documents.deleting && !decision.remove && !intent?.carried) {
      const act = ledger.deletion()!
      // It goes with what someone typed in it: its author is told, text included.
      const value = { ...documents.current, ...decision.write }
      const typedSince = [...set.othersOf(ledger.kind, ledger.id), ...ledger.texts]
        .some((record) => record.op === 'upsert' && Object.values(record.texts).some((text) => text.at > act.at))
      const rows = decision.rows.length > 0 || decision.write || typedSince
        ? [{ key: `end|${set.here}|${ledger.id}`, revision: ledger.records().at(-1)!.revision, kind: 'gone' as const, value }] : []
      decision = { ...decision, rows, write: undefined, putBack: undefined, remove: true, next: { ...decision.next, acts: [...decision.next.acts.filter(({ op }) => op !== 'delete'), act] } }
    }
    const item = { ledger, decision }
    if (intent?.op === 'delete' && decision.next.acts.some((act) => act.op === 'delete') && (decision.remove || ledger.kind === 'connection')) deleteIntents.push(intent)
    if (decision.remove) { removing.set(`${ledger.kind}:${ledger.id}`, item); continue }
    if (decision.putBack) { puttingBack.push(item); if (ledger.kind === 'object') backIds.add(ledger.id); continue }
    plan.decisions.push(item)
    if (decision.write) {
      const from = documents.edit ?? documents.current!
      const value: Fields = { ...from, ...decision.write }
      for (const [field, text] of Object.entries(decision.write)) if (text === null) delete value[field]
      plan.writes.push({ kind: ledger.kind, id: ledger.id, value, ...(documents.edit ? { overEdit: true as const } : { base: documents.current }) })
    }
  }

  const held = planEntityIntentReplay({ ...deletes, intents: deleteIntents })
  plan.deleteObjectIds = held.replayDeleteObjectIds.filter((id) => removing.has(`object:${id}`))
  // The cascade of an applied object delete comes with it.
  plan.deleteConnectionIds = held.replayDeleteConnectionIds.filter((id) => removing.has(`connection:${id}`) || !set.ledger('connection', id)?.deletion())
  const applied = new Set([...plan.deleteObjectIds.map((id) => `object:${id}`), ...plan.deleteConnectionIds.map((id) => `connection:${id}`)])
  const settled = new Set(held.satisfied.map(({ kind, id }) => `${kind}:${id}`))
  for (const [key, { ledger, decision }] of removing) {
    if (applied.has(key)) plan.decisions.push({ ledger, decision })
    // Held back for its author: the row takes over from the record.
    else if (settled.has(key)) plan.decisions.push({ ledger, decision: { ...withoutLife(decision), remove: undefined } })
    else plan.deferred += 1
  }
  plan.overridden.push(...held.overridden)

  const stateOf = (id: unknown) => typeof id === 'string'
    // Still served, but this pass takes it away.
    ? objects.get(id) === 'goes' ? 'gone' : connectionEndState({ ...deletes, witnessesReliable: deletes.witnessesReliable === true }, backIds, id) : 'here'
  for (const { ledger, decision } of puttingBack) {
    const value = decision.putBack!
    const ends = ledger.kind === 'connection' ? [stateOf(value.fromId), stateOf(value.toId)] : []
    if (!ends.includes('gone') && ends.includes('unread')) { plan.deferred += 1; continue }
    if (ends.includes('gone')) {
      const rows = [{ key: `end|${set.here}|${ledger.id}`, revision: ledger.records().at(-1)!.revision, kind: 'gone' as const, value }]
      plan.decisions.push({ ledger, decision: { ...withoutLife(decision), rows: [...decision.rows, ...rows], putBack: undefined } })
      continue
    }
    plan.decisions.push({ ledger, decision })
    plan.writes.push({ kind: ledger.kind, id: ledger.id, value })
  }
  for (const { ledger, decision } of plan.decisions) plan.overridden.push(...findings(ledger, decision, deletes.incidentConnections?.get(ledger.id)))
  return plan
}

const withoutLife = (decision: Decision): Decision => ({ ...decision, next: { ...decision.next, texts: [], acts: [] } })

/** The rows of a decision, as the review records them (`rowsFromFindings`). */
function findings(ledger: EntityLedger, decision: Decision, incident: ReadonlyMap<string, { id: string; fromId: string; toId: string; label?: string }> | undefined): CarriedOverrideFinding[] {
  const { kind, id } = ledger
  const byRevision = new Map<number, CarriedOverrideFinding>()
  const out: CarriedOverrideFinding[] = []
  for (const row of decision.rows) {
    if (row.kind === 'field') {
      const finding = byRevision.get(row.revision) ?? { kind, id, revision: row.revision, fields: [] }
      if (!byRevision.has(row.revision)) { byRevision.set(row.revision, finding); out.push(finding) }
      finding.fields.push({ field: row.field!, mine: row.mine, theirs: row.theirs })
    } else if (row.kind === 'gone') out.push({ kind, id, revision: row.revision, fields: [], deleted: row.value ?? {} })
    else {
      out.push({
        kind, id, revision: row.revision, fields: [],
        heldDelete: {
          connections: [...(incident?.values() ?? [])].map((item) => ({ id: item.id, fromId: item.fromId, toId: item.toId, ...(item.label ? { label: item.label } : {}) })),
          unseen: [], changed: true,
        },
      })
    }
  }
  return out
}
