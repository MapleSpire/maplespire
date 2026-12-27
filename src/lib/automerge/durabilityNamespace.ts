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

import { workspaceKvStore, type KvStore } from '../modelQuery/kvStore'
import { CURRENT_VERSION_ID, currentWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'

/**
 * WHERE the durability journals live — the pending-durability
 * ledger, the entity, placement and overlay-batch journals, the owed
 * DiagramDoc edits and the overlay rescues.
 *
 * They used to live under the TEXT of the session's ref
 * (`workspaceKvStore()`), so `L/<version>` for a session opened by a deep
 * link and `L/current` for one opened from the menu, although both hold the
 * same documents when `current` resolves to that version. A debt left by one
 * was neither counted nor re-presented by the other, and the badge said
 * Synced over it.
 *
 * They now live under the CONCRETE workspace the session's documents belong
 * to (`documentsWorkspaceKey()` in the bridge). A concrete ref names it. A
 * `current` ref learns it only from its root resolution, which comes after
 * the ledger must already be read (the ledger is withheld before the socket
 * is routed). So a `current` session starts UNBOUND, on its own text — the
 * legacy namespace an older build wrote. Before the resolution it reads only
 * that ledger, the pointer and the history below, and withholds the earlier
 * versions' debt; it reads no intent journal. At the resolution
 * (`settleAliasDurability` in the bridge) it binds to the resolved version
 * and moves the journals there (`durabilityJournalMove.ts`): everything from
 * the legacy namespace, and the `current` sessions' own records from the
 * pointer's namespace when the default moved. Only then are the other
 * journals hydrated, from the bound namespace.
 *
 * Only the durability journals move. The paging index, the minted-id reserve,
 * the deferred references and the epoch state stay under the ref's text
 * (`workspaceKvStore()`): see an internal measurement record.
 */

/** Kept in a `current` ref's LEGACY namespace (its own text): the concrete
 * namespace its last session's journals were left in, so the next session
 * reads them before its root resolution. */
export const ALIAS_DURABILITY_POINTER_KEY = 'durability-namespace:v1'
/** Beside it: every concrete namespace a session of the ref was bound to,
 * most recent first, while its ledger still owes something — so a later
 * session WITHHOLDS those versions' documents, as the old shared namespace
 * did (`withholdEarlierVersions` in the bridge). */
export const ALIAS_DURABILITY_HISTORY_KEY = 'durability-namespaces:v1'
/** The namespaces where a `current` session of THIS build wrote its
 * journals (same place). An older build follows the default without seeing the
 * v5 records and leaves them behind; the next session of this one takes them
 * from there. An older build never writes this key. */
export const ALIAS_LEDGER_NAMESPACES_KEY = 'entity-ledger-namespaces:v1'
/** The history's bound: the oldest names fall off past it. */
export const ALIAS_DURABILITY_HISTORY_MAX = 16

/** `current`-ref key → the concrete workspace key its journals live under. */
const aliasNamespaces = new Map<string, string>()

/** `landscapeId/versionId` names a concrete version (not the alias). */
export function isConcreteNamespace(namespace: string): boolean {
  const [landscapeId, versionId, extra] = namespace.split('/')
  return !!landscapeId && !!versionId && extra === undefined && versionId !== CURRENT_VERSION_ID
}

function landscapeOf(namespace: string): string {
  return namespace.split('/')[0] ?? ''
}

/** The namespace the durability journals of `ref` live under. */
export function durabilityNamespaceFor(ref: WorkspaceRef): string {
  const key = workspaceRefKey(ref)
  if (ref.versionId !== CURRENT_VERSION_ID) return key
  return aliasNamespaces.get(key) ?? key
}

/**
 * Bind a `current` ref's journals to `workspace` (`landscapeId/versionId`),
 * or back to the ref's own text with null. Refused — the binding left as it
 * was — for a concrete ref, which already names its namespace, and for a
 * workspace of another landscape or that is not concrete. Returns whether the
 * ref is now bound to `workspace`.
 */
export function bindAliasDurabilityNamespace(ref: WorkspaceRef, workspace: string | null): boolean {
  if (ref.versionId !== CURRENT_VERSION_ID) return false
  const key = workspaceRefKey(ref)
  if (workspace === null) {
    aliasNamespaces.delete(key)
    return true
  }
  if (!isConcreteNamespace(workspace) || landscapeOf(workspace) !== ref.landscapeId) return false
  aliasNamespaces.set(key, workspace)
  return true
}

/** The durability journals' store for `ref` (the active workspace by default). */
export function durabilityKvStore(ref: WorkspaceRef = currentWorkspaceRef()): KvStore {
  return workspaceKvStore(durabilityNamespaceFor(ref))
}

/**
 * The `workspaceKey`s a journal record read from `namespace` may carry and
 * still belong to a session whose in-memory key is `workspaceKey`.
 *
 * Every record carries the in-memory key of the session that wrote it — the
 * TEXT of its ref — and every hydration skips a record of another key. Once a
 * deep-link session (`L/V`) and a `current` session bound to V share the
 * namespace `L/V`, each must take the other's records, or the adoption that
 * follows the read empties a sibling's key it took nothing from. In a
 * concrete namespace `L/V`, both `L/V` and `L/current` are therefore V's. The
 * legacy namespace `L/current` keeps the old rule: its own key only.
 */
export function journalWorkspaceKeys(workspaceKey: string, namespace: string | undefined): ReadonlySet<string> {
  const keys = new Set([workspaceKey])
  if (namespace && isConcreteNamespace(namespace) && landscapeOf(namespace) === landscapeOf(workspaceKey)) {
    keys.add(namespace)
    keys.add(`${landscapeOf(namespace)}/${CURRENT_VERSION_ID}`)
  }
  return keys
}

/**
 * Set on a record a `current` session adopted from a deep-link session of
 * its bound version: the concrete key it was written under. The record is
 * re-keyed to the `current` session (so it is counted and replayed), but it
 * was made on THAT version, and a later move of the pointer namespace must
 * not carry it into the next default (architect lens, round 2: an edit made
 * on pinned V2 landed in V3). `durabilityJournalMove.ts` leaves it behind; a
 * deep-link session of that version takes it back and drops the mark.
 */
export const PINNED_WORKSPACE_FIELD = 'pinnedWorkspaceKey'

/** Whether a journal record carries `PINNED_WORKSPACE_FIELD`. */
export function isPinnedJournalRecord(record: unknown): boolean {
  return typeof (record as Record<string, unknown> | null)?.[PINNED_WORKSPACE_FIELD] === 'string'
}

/**
 * Whether a journal write for `workspaceKey` into `store` comes from an
 * earlier session of the active ref and must be dropped (architect lens,
 * round 3). A persist timer or a replay keeps the store it was armed with;
 * after a same-page repoint of a `current` ref, that store is the OLD
 * version's namespace. The new session has moved the `current` records out
 * of it and forgotten the pinned ones that stay there, so a write from its
 * memory would erase the pinned copy and put the moved records back. The
 * memory it would have written is the new session's, which persists it to
 * its own namespace. Only a store that names a namespace is judged, and only
 * for the active ref's own key.
 */
export function isStaleDurabilityStore(store: KvStore, workspaceKey: string): boolean {
  if (store.namespace === undefined) return false
  const ref = currentWorkspaceRef()
  if (workspaceRefKey(ref) !== workspaceKey) return false
  return store.namespace !== durabilityNamespaceFor(ref)
}

/** `entries` with every record `journalWorkspaceKeys` accepts re-keyed to
 * `workspaceKey`; the others as they were (the hydration skips them). A
 * concrete-keyed record re-keyed to an alias key is marked pinned; a pinned
 * record re-keyed to a concrete key loses the mark. */
export function rekeyJournalEntries<T>(
  entries: readonly T[] | undefined,
  workspaceKey: string,
  namespace: string | undefined,
): T[] | undefined {
  if (!Array.isArray(entries)) return undefined
  const accepted = journalWorkspaceKeys(workspaceKey, namespace)
  if (accepted.size === 1) return [...entries]
  const toConcrete = isConcreteNamespace(workspaceKey)
  return entries.map((entry) => {
    const recorded = (entry as { workspaceKey?: unknown } | null)?.workspaceKey
    if (typeof recorded !== 'string' || recorded === workspaceKey || !accepted.has(recorded)) return entry
    if (toConcrete) {
      const { [PINNED_WORKSPACE_FIELD]: _pin, ...rest } = entry as Record<string, unknown>
      return { ...rest, workspaceKey } as T
    }
    return isConcreteNamespace(recorded)
      ? { ...entry, workspaceKey, [PINNED_WORKSPACE_FIELD]: recorded }
      : { ...entry, workspaceKey }
  })
}

/** Test hook. */
export function __resetDurabilityNamespacesForTest(): void {
  aliasNamespaces.clear()
}
