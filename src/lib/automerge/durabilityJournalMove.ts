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
import { DIAGRAM_MEMBER_JOURNAL_LAYOUT } from './diagramMemberIntents'
import { mergeDurableHeadSnapshots, type DurableHeadSnapshot } from './durableSync'
import { isConcreteNamespace, isPinnedJournalRecord } from './durabilityNamespace'
import { ENTITY_INTENT_JOURNAL_LAYOUTS } from './entityIntents'
import { uniteJournals } from './entityLedgerSet'
import { OVERLAY_BATCH_JOURNAL_KEY } from './overlayBatchJournal'
import { mergeStoredRescues } from './overlayClearRescue'
import { mergeStoredOwedEdits } from './owedDiagramDocEdits'
import { PLACEMENT_INTENT_JOURNAL_LAYOUT, PLACEMENT_INTENT_LEGACY_KEY } from './placementIntents'

/** The pending-durability ledger (`bridge.ts`). */
export const DURABLE_HEAD_LEDGER_KEY = 'pending-durable-heads:v1'
/** the owed DiagramDoc edits (`bridge.ts`). */
export const OWED_DIAGRAM_DOC_EDITS_KEY = 'owed-diagram-doc-edits:v1'
/** when the user last named, in a tab whose registry was fenced, a
 * diagram of it: the reloaded page then leaves the fenced document's older name. */
export const FENCED_REGISTRY_DECISIONS_KEY = 'fenced-registry-decisions'
/** Diagram id, then field: when. */
export type RegistryDecisions = Record<string, Record<string, number>>

export function mergeRegistryDecisions(one: RegistryDecisions | undefined, other: RegistryDecisions): RegistryDecisions {
  const merged: RegistryDecisions = { ...one }
  for (const [id, fields] of Object.entries(other)) {
    const held = { ...merged[id] }
    for (const [field, at] of Object.entries(fields)) held[field] = Math.max(held[field] ?? 0, at)
    merged[id] = held
  }
  return merged
}
/** Pre-flag pass 8: the overlay rescues (`bridge.ts`). */
export const OVERLAY_RESCUES_KEY = 'overlay-clear-rescues:v1'

export interface DurabilityMoveReport {
  /** Ledger entries written into the target namespace. */
  ledgerMoved: number
  /** Ledger entries of another workspace, written into THEIR namespace (a
   * move out of the legacy `L/current` namespace only). */
  ledgerDistributed: number
  /** Ledger entries of another workspace left where they were (a move out of
   * a concrete namespace: they are that version's). */
  ledgerLeft: number
  /** The namespaces `ledgerDistributed` went to. */
  distributedTo: string[]
  /** Journal keys whose records were carried into the target. */
  journalKeysMoved: string[]
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** `target` then `source`, without the records `target` already holds. */
function unionRecords(target: unknown, source: readonly unknown[]): unknown[] {
  // Two copies of one v5 record are one, with what each knows.
  return uniteJournals(Array.isArray(target) ? target : [], source)
}

/**
 * Empty `key` in `from` only if it still holds what was carried: a live tab
 * that re-recorded since keeps its newer content (the adoption protocol's
 * rule, `tabJournalAdoption.ts`).
 */
async function releaseIfUnchanged(from: KvStore, key: string, carried: unknown, emptied: unknown): Promise<boolean> {
  let released = false
  await from.update<unknown>(key, (current) => {
    if (current !== undefined && sameJson(current, carried)) {
      released = true
      return emptied
    }
    return current
  })
  return released
}

/** The records of `value` a move carries: all of them, or — `aliasKey` set —
 * those a session of that ref wrote (`workspaceKey`). */
function carriedRecords(value: unknown, aliasKey: string | undefined): unknown[] {
  if (!Array.isArray(value)) return []
  if (aliasKey === undefined) return value
  // A pinned record was adopted from a deep link of the version it is in:
  // it stays there (`PINNED_WORKSPACE_FIELD`).
  return value.filter((record) =>
    (record as { workspaceKey?: unknown } | null)?.workspaceKey === aliasKey && !isPinnedJournalRecord(record))
}

/** One per-tab journal layout: each registered tab's records, then the
 * registry, then the source emptied of what was carried. */
async function moveTabJournal(
  from: KvStore,
  to: KvStore,
  layout: { registryKey: string; keyOfTab: (tabId: string) => string },
  moved: string[],
  aliasKey: string | undefined,
): Promise<void> {
  const registry = await from.get<unknown>(layout.registryKey)
  const tabIds = Array.isArray(registry) ? registry.filter((id): id is string => typeof id === 'string') : []
  if (tabIds.length === 0) return
  const carried = new Map<string, unknown[]>()
  const kept = new Map<string, unknown[]>()
  for (const tabId of tabIds) {
    const records = await from.get<unknown>(layout.keyOfTab(tabId))
    const carry = carriedRecords(records, aliasKey)
    if (carry.length === 0) continue
    await to.update<unknown[]>(layout.keyOfTab(tabId), (old) => unionRecords(old, carry))
    carried.set(tabId, records as unknown[])
    kept.set(tabId, (records as unknown[]).filter((record) => !carry.includes(record)))
  }
  // The target registry lists every tab whose key the target now holds,
  // BEFORE anything leaves the source.
  if (carried.size > 0) {
    await to.update<string[]>(layout.registryKey, (old) => {
      const ids = Array.isArray(old) ? old.filter((id) => typeof id === 'string') : []
      for (const tabId of carried.keys()) if (!ids.includes(tabId)) ids.push(tabId)
      return ids
    })
  }
  const released: string[] = []
  for (const tabId of tabIds) {
    const records = carried.get(tabId)
    if (!records) {
      // Nothing carried: an empty key leaves the registry; one that holds
      // what this move does not carry (another ref's records) stays.
      if (carriedRecords(await from.get<unknown>(layout.keyOfTab(tabId)), undefined).length === 0) released.push(tabId)
      continue
    }
    const rest = kept.get(tabId) ?? []
    if (await releaseIfUnchanged(from, layout.keyOfTab(tabId), records, rest)) {
      if (rest.length === 0) released.push(tabId)
      moved.push(layout.keyOfTab(tabId))
    }
  }
  await from.update<string[]>(layout.registryKey, (old) =>
    (Array.isArray(old) ? old : []).filter((id) => !released.includes(id)))
}

/** One single-key journal, merged into the target with `merge`. */
async function moveSingleKey(
  from: KvStore,
  to: KvStore,
  key: string,
  merge: (target: unknown, source: unknown) => unknown,
  isEmpty: (value: unknown) => boolean,
  emptied: unknown,
  moved: string[],
): Promise<void> {
  const source = await from.get<unknown>(key)
  if (source === undefined || isEmpty(source)) return
  await to.update<unknown>(key, (target) => merge(target, source))
  if (await releaseIfUnchanged(from, key, source, emptied)) moved.push(key)
}

/** One single-key journal of records: those `carriedRecords` keeps, merged
 * by record; the source keeps the rest. */
async function moveRecordKey(from: KvStore, to: KvStore, key: string, aliasKey: string | undefined, moved: string[]): Promise<void> {
  const source = await from.get<unknown>(key)
  const carry = carriedRecords(source, aliasKey)
  if (carry.length === 0) return
  await to.update<unknown>(key, (target) => unionRecords(target, carry))
  const rest = (source as unknown[]).filter((record) => !carry.includes(record))
  if (await releaseIfUnchanged(from, key, source, rest)) moved.push(key)
}

const isEmptyArray = (value: unknown): boolean => !Array.isArray(value) || value.length === 0
const isEmptyRecord = (value: unknown): boolean =>
  !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0

/**
 * Move the durability journals from the namespace `fromNamespace` to the
 * concrete namespace `toNamespace`.
 *
 * The rule a move keeps is the one the journals already keep between tabs:
 * NOTHING LEAVES THE SOURCE BEFORE THE TARGET HOLDS IT, and the source is
 * emptied only of what was carried (a key a live tab rewrote since stays).
 * So a move interrupted anywhere leaves the records in the source, the
 * target, or both — and running it again carries the rest. Merging is by
 * record (`unionRecords`), by document (`mergeDurableHeadSnapshots`), by
 * field (`mergeStoredOwedEdits`) and by finding (`mergeStoredRescues`), so a
 * second run adds nothing.
 *
 * The ledger is the one journal split by workspace: each entry carries the
 * concrete workspace it was marked under. An entry of `toNamespace`, or one
 * that names none (marked before the session could tell, or before the tag
 * existed), goes to the target. An entry of ANOTHER workspace W:
 *  - out of the legacy `L/current` namespace, goes to W's own namespace,
 *    where a session of W — opened by a deep link, or a `current` that comes
 *    back to W — will count it. That is what the old shared namespace did by
 *    keeping it dormant;
 *  - out of a concrete namespace, stays: it is that version's own debt. So
 *    does an entry that names none there: a session of that version wrote it
 *    (a deep link always knows its version), or an older build did — and
 *    carried to another version, a partition would take it for that
 *    version's own and present an old document on the new socket
 *    (correctness lens F3).
 *
 * `aliasKey` — a move out of the version a `current` ref was bound to, into
 * the one it now resolves to — carries only the intent, placement and
 * overlay-batch records a session of that ref wrote (`workspaceKey`): the
 * work that follows the default when it moves. A deep link's records of that
 * version, its owed DiagramDoc edits and overlay rescues (documents of that
 * version), stay.
 *
 * `storeFor` gives a namespace's store (for that distribution).
 */
export async function moveDurabilityJournals(input: {
  from: KvStore
  to: KvStore
  fromNamespace: string
  toNamespace: string
  storeFor: (namespace: string) => KvStore
  aliasKey?: string
}): Promise<DurabilityMoveReport> {
  const { from, to, fromNamespace, toNamespace, storeFor, aliasKey } = input
  const report: DurabilityMoveReport = { ledgerMoved: 0, ledgerDistributed: 0, ledgerLeft: 0, distributedTo: [], journalKeysMoved: [] }
  // One store under two names (a test's single fake store) has nothing to
  // move — and moving it into itself would empty what it just wrote.
  if (from === to || fromNamespace === toNamespace || !isConcreteNamespace(toNamespace)) return report
  const legacySource = !isConcreteNamespace(fromNamespace)

  // The ledger.
  const persisted = await from.get<unknown>(DURABLE_HEAD_LEDGER_KEY)
  const entries = mergeDurableHeadSnapshots(persisted, [])
  if (entries.length > 0) {
    const own: DurableHeadSnapshot[] = []
    const elsewhere = new Map<string, DurableHeadSnapshot[]>()
    const left: DurableHeadSnapshot[] = []
    for (const entry of entries) {
      const tag = entry.workspace
      if (tag === toNamespace || (typeof tag !== 'string' && legacySource)) own.push(entry)
      else if (legacySource && typeof tag === 'string' && isConcreteNamespace(tag)) elsewhere.set(tag, [...(elsewhere.get(tag) ?? []), entry])
      else left.push(entry)
    }
    // The source's frontier is the LOCAL side of the merge: both are
    // persisted, and a document re-presented syncs everything it holds, so
    // either frontier delivers the changes; this one is the session's.
    if (own.length > 0) await to.update<unknown>(DURABLE_HEAD_LEDGER_KEY, (target) => mergeDurableHeadSnapshots(target, own))
    for (const [workspace, distributed] of elsewhere) {
      await storeFor(workspace).update<unknown>(DURABLE_HEAD_LEDGER_KEY, (target) => mergeDurableHeadSnapshots(target, distributed))
      // Named even when the source is not shrunk below: the namespace holds
      // them now, and whoever withholds them must know where to look.
      report.distributedTo.push(workspace)
    }
    let shrunk = false
    await from.update<unknown>(DURABLE_HEAD_LEDGER_KEY, (current) => {
      // Conditional, like every release: a tab that marked since keeps it.
      if (!sameJson(mergeDurableHeadSnapshots(current, []), entries)) return current
      shrunk = true
      // Emptied INSIDE the conditional update, not by a later `del` that a
      // tab's mark in between would lose (correctness lens F4).
      return left.length > 0 ? left : undefined
    })
    if (shrunk) {
      report.ledgerMoved = own.length
      report.ledgerDistributed = entries.length - own.length - left.length
      report.ledgerLeft = left.length
    } else {
      report.ledgerLeft = entries.length
    }
  }

  const moved = report.journalKeysMoved
  for (const layout of ENTITY_INTENT_JOURNAL_LAYOUTS) await moveTabJournal(from, to, layout, moved, aliasKey)
  await moveTabJournal(from, to, PLACEMENT_INTENT_JOURNAL_LAYOUT, moved, aliasKey)
  await moveTabJournal(from, to, DIAGRAM_MEMBER_JOURNAL_LAYOUT, moved, aliasKey)
  await moveRecordKey(from, to, PLACEMENT_INTENT_LEGACY_KEY, aliasKey, moved)
  await moveRecordKey(from, to, OVERLAY_BATCH_JOURNAL_KEY, aliasKey, moved)
  if (aliasKey !== undefined) return report
  await moveSingleKey(from, to, OWED_DIAGRAM_DOC_EDITS_KEY,
    (target, source) => mergeStoredOwedEdits(target, mergeStoredOwedEdits(source, {}, []), []), isEmptyRecord, {}, moved)
  await moveSingleKey(from, to, FENCED_REGISTRY_DECISIONS_KEY,
    (target, source) => mergeRegistryDecisions(target as RegistryDecisions | undefined, source as RegistryDecisions), isEmptyRecord, {}, moved)
  await moveSingleKey(from, to, OVERLAY_RESCUES_KEY,
    (target, source) => mergeStoredRescues(target, mergeStoredRescues(source, [], []), []), isEmptyArray, [], moved)
  return report
}
