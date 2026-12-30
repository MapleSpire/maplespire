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

import { accountStorageKey } from '../auth/accountNamespace'

/**
 * what the members' journal (`diagramMemberIntents.ts`) also keeps in
 * localStorage, for the time the browser's database fails or does not answer.
 *
 * One key per tab, written by that tab alone: localStorage has no transaction,
 * and two tabs that rewrite one key lose each other's entries. Every function
 * is synchronous and none throws: this is the second copy, never the reason a
 * gesture fails.
 */

const keyPrefix = (kind: string, scope: string) => `${accountStorageKey(`maplespire:${kind}:v1`)}:${encodeURIComponent(scope)}:`

/** What each tab wrote under `kind` for `scope`; null when it cannot be read. */
export function readTabCopies<T>(kind: string, scope: string): Map<string, T> | null {
  try {
    const prefix = keyPrefix(kind, scope)
    const copies = new Map<string, T>()
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      try {
        copies.set(key.slice(prefix.length), JSON.parse(localStorage.getItem(key) ?? 'null') as T)
      } catch {
        console.warn(`[member-copy] ${key} is not readable, and is left out`)
      }
    }
    return copies
  } catch {
    return null
  }
}

/** Keep oversized journals in the database only. The tab shares its storage
 * budget with the rest of the app. */
export const TAB_COPY_MAX_CHARS = 1_000_000

/** False when it could not be written (too long, storage refused, or full). */
export function writeTabCopy(kind: string, scope: string, tabId: string, value: unknown): boolean {
  try {
    const text = JSON.stringify(value)
    if (text.length > TAB_COPY_MAX_CHARS) throw new Error('too long')
    localStorage.setItem(keyPrefix(kind, scope) + tabId, text)
    return true
  } catch {
    // An older value left there would be taken for the latest one.
    dropTabCopy(kind, scope, tabId)
    return false
  }
}

export function dropTabCopy(kind: string, scope: string, tabId: string): void {
  try {
    localStorage.removeItem(keyPrefix(kind, scope) + tabId)
  } catch { /* nothing can be done, and nothing depends on it */ }
}

const ACTORS = 'local-actors'
const ACTORS_MAX = 200

/** The actors this browser's tabs write as: one tab's are known to the others at
 * once, when the database's list is read at a start only. One key for all, or
 * they would pile up. An actor lost to two tabs writing in the same instant is
 * taken for someone else until the next start: a row more to review, no loss. */
export function noteLocalActor(scope: string, actor: string): void {
  const known = copiedLocalActors(scope)
  if (!known.has(actor)) writeTabCopy(ACTORS, scope, 'all', [...known, actor].slice(-ACTORS_MAX))
}

export function copiedLocalActors(scope: string): Set<string> {
  const actors = readTabCopies<unknown>(ACTORS, scope)?.get('all')
  return new Set(Array.isArray(actors) ? actors.filter((actor): actor is string => typeof actor === 'string') : [])
}
