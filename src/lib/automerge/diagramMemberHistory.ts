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

import { decodeChange, getAllChanges, hasHeads, topoHistoryTraversal, view, type Doc } from '@automerge/automerge'
import { MEMBER_LISTS, type DiagramMemberIntent, type MemberList } from './diagramMemberIntents'

/**
 * What a DiagramDoc's history says about its members. A new version's
 * diagram is either a copy by value (a fresh document whose FIRST change holds
 * the copied state) or a copy with the whole history (summary workspaces, same
 * first change as its source); the two are read differently.
 */

export type DiagramMembers = Record<MemberList, string[]>

export function membersOf(doc: unknown): DiagramMembers {
  const lists = (doc ?? {}) as Partial<Record<MemberList, readonly unknown[]>>
  return Object.fromEntries(MEMBER_LISTS.map((list) => [list, [...(lists[list] ?? [])].map(String)])) as DiagramMembers
}

/** A document value never changes, and neither does its first change. */
const firstChanges = new WeakMap<object, string>()

export function firstChangeOf(doc: unknown): string | undefined {
  const known = firstChanges.get(doc as object)
  if (known) return known
  const first = topoHistoryTraversal(doc as Doc<unknown>)[0]
  if (first) firstChanges.set(doc as object, first)
  return first
}

/** The document already went through a write that expressed this gesture.
 * Change hashes name their content, so a copy that kept the history of the
 * document the gesture was written in answers for it too. */
export function holdsGesture(doc: unknown, record: Pick<DiagramMemberIntent, 'expressedIn'>): boolean {
  return Object.values(record.expressedIn ?? {})
    .some((heads) => heads.length > 0 && hasHeads(doc as Doc<unknown>, heads))
}

/** The diagram when its version was copied, and since. */
export interface CopyReference {
  had(list: MemberList, id: string): boolean
  /** Put on the diagram after the copy, by anyone, even if taken off again. */
  listedSince(list: MemberList, id: string): boolean
}

/** The copy kept the history, or nothing says it did not: only the source
 * tells where it was cut. */
export function needsSourceDocument(doc: unknown, record: Pick<DiagramMemberIntent, 'sourceFirstChange'>): boolean {
  return record.sourceFirstChange === undefined || record.sourceFirstChange === firstChangeOf(doc)
}

/** The state `doc` was copied with. `source` is the document the gesture was
 * made on, needed by a copy that kept the history; null without it. */
export function copyReference(
  doc: unknown,
  record: Pick<DiagramMemberIntent, 'sourceFirstChange'>,
  source: unknown,
): CopyReference | null {
  const history = topoHistoryTraversal(doc as Doc<unknown>)
  if (history.length === 0) return null
  if (!needsSourceDocument(doc, record)) return referenceAt(doc, new Set([history[0]]))
  if (!source) return null
  if (firstChangeOf(source) !== history[0]) return referenceAt(doc, new Set([history[0]]))
  const theirs = new Set(topoHistoryTraversal(source as Doc<unknown>))
  return referenceAt(doc, new Set(history.filter((hash) => theirs.has(hash))))
}

interface DecodedOp { action: string; obj: string; key?: string | null; value?: unknown }
interface Decoded { hash: string; deps: string[]; actor: string; startOp: number; ops: DecodedOp[] }

/** `copied`: the changes the copy was made of, a prefix closed by dependency. */
function referenceAt(doc: unknown, copied: ReadonlySet<string>): CopyReference {
  const changes = getAllChanges(doc as Doc<unknown>).map((raw) => decodeChange(raw) as unknown as Decoded)
  const inner = new Set(changes.filter((change) => copied.has(change.hash)).flatMap((change) => change.deps))
  const heads = [...copied].filter((hash) => !inner.has(hash))
  const then = membersOf(view(doc as Doc<unknown>, heads))
  const had = Object.fromEntries(MEMBER_LISTS.map((list) => [list, new Set(then[list])])) as Record<MemberList, Set<string>>
  const since = listedIn(changes, copied)
  return {
    had: (list, id) => had[list].has(id),
    listedSince: (list, id) => since[list].has(id),
  }
}

/** Every id a change outside `except` put in a member list. An entry is either
 * a scalar or a text object filled in the same change. */
function listedIn(changes: readonly Decoded[], except: ReadonlySet<string>): Record<MemberList, Set<string>> {
  const lists = new Map<string, MemberList>()
  const texts = new Map<string, { list: MemberList; text: string }>()
  for (const change of changes) {
    const counted = !except.has(change.hash)
    change.ops.forEach((op, index) => {
      const opId = `${change.startOp + index}@${change.actor}`
      if (op.obj === '_root' && op.action === 'makeList' && (MEMBER_LISTS as readonly unknown[]).includes(op.key)) {
        lists.set(opId, op.key as MemberList)
        return
      }
      if (!counted) return
      const list = lists.get(op.obj)
      const open = texts.get(op.obj)
      if (list && op.action === 'makeText') texts.set(opId, { list, text: '' })
      else if (typeof op.value !== 'string' || op.action !== 'set') return
      else if (list) texts.set(opId, { list, text: op.value })
      else if (open) open.text += op.value
    })
  }
  const listed: Record<MemberList, Set<string>> = { objectIds: new Set(), connectionIds: new Set(), groupIds: new Set() }
  for (const { list, text } of texts.values()) listed[list].add(text)
  return listed
}
