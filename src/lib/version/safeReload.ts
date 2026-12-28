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
 * Is this page ready to be reloaded? It never reloads by itself: it
 * answers `ready`, or says what a reload would put at risk, and the user chooses.
 */

import { writeEditsNow } from '../automerge/bridge'
import { diagramMemberIntents } from '../automerge/diagramMemberIntents'
import { pendingEntityIntents } from '../automerge/entityIntents'
import { pendingPlacementIntents } from '../automerge/placementIntents'
import { repo } from '../automerge/repo'
import { workspaceRefKey } from '../automerge/workspace'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useDraftsStore } from '../../stores/draftsStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { hasRefusedAction } from './refusedActions'
import { isWorkRunning } from './runningWork'
import { unsavedText } from './unsavedText'

/** How long the whole check may last. */
export const SAVE_WITHIN_MS = 5_000
const LOOK_EVERY_MS = 100
/** How many names the message gives. */
const NAMED = 3

export type ReloadCheck =
  | { kind: 'ready' }
  /** The page could not be fetched again: there is no service worker. */
  | { kind: 'unreachable' }
  | { kind: 'text'; field: HTMLElement; text: string }
  /** An import, or a landscape, version or draft being created or changed. */
  | { kind: 'working' }
  /** `count` is null when it is known only that something waits. `refused`: an action
   * was, and `count` is then 0 when nothing else waits. */
  | { kind: 'unsaved'; count: number | null; names: string[]; refused?: true }

/** What the journals of the open workspace still hold. The classic model keeps
 * none: `ready` alone speaks for it. */
export function waitingEdits(): { count: number; names: string[] } {
  const key = workspaceRefKey(useWorkspaceStore.getState().ref)
  const names = pendingEntityIntents.pending(key)
    .map((intent) => ('snapshot' in intent ? (intent.snapshot as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
  return {
    count: pendingEntityIntents.pendingCount(key) + pendingPlacementIntents.pendingCount(key) + diagramMemberIntents.pendingCount(key),
    names: [...new Set(names)].slice(0, NAMED),
  }
}

/** No workspace open on this page (sign-in, administration, an opening that failed):
 * nothing to edit, whatever the status says. */
const nothingOpen = (): boolean =>
  useAutomergeStatus.getState().projectedWorkspace === null && waitingEdits().count === 0
const working = (): boolean => isWorkRunning() || useWorkspaceStore.getState().busy || useDraftsStore.getState().busy
const saved = (): boolean =>
  nothingOpen() || (useAutomergeStatus.getState().status === 'ready' && waitingEdits().count === 0)

/** Would the page itself come back? Asked of the page, past every cache. */
async function pageAnswers(): Promise<boolean> {
  try {
    return (await fetch(import.meta.env.BASE_URL, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(SAVE_WITHIN_MS) })).ok
  } catch {
    return false
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

/** What the user was told and chose to put at risk. Anything else is still said. */
export interface Accepted {
  texts: readonly string[]
  working: boolean
  /** How many unconfirmed edits were announced; 0 when the number was not known, -1 before any. */
  unsaved: number
}
export const NOTHING_ACCEPTED: Accepted = { texts: [], working: false, unsaved: -1 }

/** `check` was on screen, and the user reloads anyway. */
export function accept(before: Accepted, check: ReloadCheck): Accepted {
  if (check.kind === 'text') return { ...before, texts: [...before.texts, check.text] }
  if (check.kind === 'working') return { ...before, working: true }
  // 0: only a refusal was said, no edit was put at risk.
  return check.kind === 'unsaved' && check.count !== 0 ? { ...before, unsaved: check.count ?? 0 } : before
}

/** A document refused a write: that edit is nowhere, whatever the status says from then
 * on, and asking again writes nothing. True until the page is reloaded. */
let refused = false
let refusalSaid = false
export function __forgetRefusalForTest(): void { refused = refusalSaid = false }

export async function checkBeforeReload(accepted: Accepted = NOTHING_ACCEPTED): Promise<ReloadCheck> {
  // Not `Date`: a clock set back would hold the user for as long.
  const until = performance.now() + SAVE_WITHIN_MS
  const left = () => Math.max(0, until - performance.now())
  // A field that saves when it is left does it now; React then renders it.
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
  await pause(0)
  const typed = unsavedText(accepted.texts)
  if (typed) return { kind: 'text', ...typed }

  try {
    writeEditsNow()
  } catch (error) {
    refused = true
    refusalSaid = false // each throw is another edit
    console.error('[version] the last edits could not be written before a reload:', error)
  }
  const kept = repo.flush().catch((error: unknown) => console.warn('[version] local save before a reload failed:', error))
  if (!await Promise.race([pageAnswers(), pause(left()).then(() => false)])) return { kind: 'unreachable' }

  await Promise.race([kept, pause(left())])
  while (((!accepted.working && working()) || (accepted.unsaved < 0 && !refused && !saved())) && left() > 0) await pause(LOOK_EVERY_MS)
  // Typed while this waited.
  const since = unsavedText(accepted.texts)
  if (since) return { kind: 'text', ...since }
  if (!accepted.working && working()) return { kind: 'working' }
  if (!refused && !hasRefusedAction() && saved()) return { kind: 'ready' }
  const { count, names } = waitingEdits()
  // A failure of just now was never announced, whatever was accepted before it.
  if (count <= accepted.unsaved && !hasRefusedAction() && (!refused || refusalSaid)) return { kind: 'ready' }
  refusalSaid = refused
  const unknown = count > 0 ? count : null
  if (!hasRefusedAction()) return { kind: 'unsaved', count: unknown, names }
  return { kind: 'unsaved', count: !refused && saved() ? 0 : unknown, names, refused: true }
}
