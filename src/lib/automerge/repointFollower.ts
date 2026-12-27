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
 * A tab whose default version moved: reload ONLY once the server names the
 * version to reload into.
 *
 * The sync socket and REST can be served by different cells. With the REST one
 * down, the socket says « V2 » while the root cannot be read: a reload then
 * boots the cached root, V1's, whose socket says « V2 » again, and so on. That
 * was 15 to 69 reloads per open tab in an outage of 25 to 35 s, with the page
 * unusable meanwhile.
 *
 * So the server is asked first. No answer, or the version the tab already has
 * (a cell whose copy of the default is late): nothing is reloaded, the tab
 * works offline, and the question is asked again later and later.
 */

import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { CURRENT_VERSION_ID, type WorkspaceRef } from './workspace'

/** 1, 2, 4, 8, 10 s, plus up to half of it, so that all the tabs of an outage
 * do not come back at once: 1 to 15 s. */
export function repointRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  return Math.round(Math.min(10_000, 1_000 * 2 ** Math.min(attempt, 8)) * (1 + random() / 2))
}

export interface Repoint {
  /** Key of the ref that moved: the delays grow per workspace. */
  workspaceKey: string
  /** The version this tab's documents belong to. */
  bootedVersionId: string
  /**
   * Set when the server ANNOUNCED the move on the open socket (see
   * repointAnnouncement.ts): `Date.now()` until which an answer naming
   * `bootedVersionId`, the version left, may come from a cache that has not
   * caught up. Inside it such an answer is asked again soon, and the socket is
   * NOT reopened: a router or cell still holding the alias would bind it
   * straight back to the version left. An answer naming another version is
   * followed at once, and the reload's socket asks for THAT version until the
   * window is over, for the same reason (`deps.follow`'s `told`). Past it, the
   * answer is believed.
   */
  settlesAt?: number
}

/** How soon a stale answer inside the window is asked again. Short, because
 * a tab detached by an announcement is offline until it follows. */
export const ANNOUNCED_RECHECK_MS = 300

export interface RepointFollowerDeps {
  /** The version the server names now, never from a cache; null when it names
   * none. Rejects when there is no answer. */
  askVersion(): Promise<string | null>
  /** Is this failure « no answer yet », rather than a refusal? */
  mayAnswerLater(error: unknown): boolean
  /** Reload the workspace. `told` is set only inside an announced window: the
   * version the server just named, and the end of the window, so the reload's
   * socket can ask for that version rather than an alias a late router still
   * resolves to the version left (`networkRoute.ts` `pinAliasRoute`). */
  follow(told?: { versionId: string; until: number }): void
  /** Open the sync socket again: only it can say that the default came back. */
  reconnect(): void
  /** The tab stays where it is until the next attempt. */
  waiting(delayMs: number, why: 'no-answer' | 'same-version'): void
}

export class RepointFollower {
  private readonly deps: RepointFollowerDeps
  private readonly random: () => number
  private current: Repoint | null = null
  /** Kept across the reload that `follow` makes: it ends with `agreed`. */
  private attempts = { workspaceKey: '', count: 0 }
  /** Follows since the socket last agreed: one that lands back on the version
   * it left meets the same frame, and must not reload again at once. */
  private unconfirmed = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Outdates the answer of a question asked before a stop or a newer one. */
  private question = 0

  constructor(deps: RepointFollowerDeps, random: () => number = Math.random) {
    this.deps = deps
    this.random = random
  }

  /** The socket named another version than the tab's. */
  moved(repoint: Repoint): void {
    if (this.attempts.workspaceKey !== repoint.workspaceKey) {
      this.attempts = { workspaceKey: repoint.workspaceKey, count: 0 }
      this.unconfirmed = 0
    }
    this.current = repoint
    if (this.unconfirmed > 0) {
      this.question += 1
      clearTimeout(this.timer)
      this.wait('no-answer')
    } else void this.ask(false)
  }

  /** The user's button, or the network coming back: ask now. False when there
   * is nothing to ask about yet (a page reloaded during the wait, before its
   * socket spoke). */
  retryNow(): boolean {
    if (this.current) void this.ask(false)
    return this.current !== null
  }

  /** The socket names the version of the tab. */
  agreed(): void {
    this.stop()
    this.attempts.count = 0
    this.unconfirmed = 0
  }

  /** The session ends. The delays already grown are kept. */
  stop(): void {
    this.question += 1
    this.current = null
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private async ask(scheduled: boolean): Promise<void> {
    clearTimeout(this.timer)
    this.timer = undefined
    const question = ++this.question
    const repoint = this.current
    if (!repoint) return
    let version: string | null
    try {
      version = await this.deps.askVersion()
    } catch (error) {
      if (question !== this.question) return
      // A refusal is an answer: the boot is what states it to the user.
      if (this.deps.mayAnswerLater(error)) this.wait('no-answer')
      else this.follow()
      return
    }
    if (question !== this.question) return
    if (version !== repoint.bootedVersionId) {
      const inWindow = repoint.settlesAt !== undefined && Date.now() < repoint.settlesAt
      this.follow(inWindow && version !== null ? { versionId: version, until: repoint.settlesAt! } : undefined)
    } else if (repoint.settlesAt !== undefined && Date.now() < repoint.settlesAt) this.recheck(repoint.settlesAt)
    // Late cell, or a default that came back? The socket tells, but only after
    // a delay: a late cell would otherwise make it reconnect in a loop.
    else if (scheduled) this.deps.reconnect()
    else this.wait('same-version')
  }

  private follow(told?: { versionId: string; until: number }): void {
    this.current = null
    this.unconfirmed += 1
    this.deps.follow(told)
  }

  /** Inside an announced window: ask again, no sooner than the window allows
   * to be over, with no banner (the tab is moving, not stuck). Scheduled, so
   * the first answer past the window asks the socket rather than waiting. */
  private recheck(settlesAt: number): void {
    const delayMs = Math.max(1, Math.min(ANNOUNCED_RECHECK_MS, settlesAt - Date.now()))
    this.timer = setTimeout(() => void this.ask(true), delayMs)
  }

  private wait(why: 'no-answer' | 'same-version'): void {
    const delayMs = repointRetryDelayMs(this.attempts.count, this.random)
    this.attempts.count += 1
    this.timer = setTimeout(() => void this.ask(true), delayMs)
    this.deps.waiting(delayMs, why)
  }
}

/** The wait, kept for a reload the USER makes during it: the page would
 * otherwise show the old version as « default » until its socket answers.
 * Per tab (sessionStorage) and per landscape. Only what is said depends on it. */
const waitKey = (landscapeId: string) => `maplespire:repoint-wait:${landscapeId}`
export function rememberRepointWait(landscapeId: string, versionId: string): void {
  try { sessionStorage.setItem(waitKey(landscapeId), versionId) } catch { /* said again by the socket */ }
}
export function forgetRepointWait(landscapeId: string): void {
  try { sessionStorage.removeItem(waitKey(landscapeId)) } catch { /* nothing was kept */ }
}
export function rememberedRepointWait(landscapeId: string): string | null {
  try { return sessionStorage.getItem(waitKey(landscapeId)) } catch { return null }
}

/** Was this tab waiting before the reload that starts it? Said from the
 * address, before anything is asked: with the server down the session, then the
 * root, can take 40 s to give up. The bridge confirms it once it has a root. */
export function resumeRepointNotice(ref: WorkspaceRef): void {
  const versionId = ref.versionId === CURRENT_VERSION_ID ? rememberedRepointWait(ref.landscapeId) : null
  if (!versionId) return
  useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: ref.landscapeId, versionId }, 'server-unreachable')
}

/** The banner's button, without the banner importing the bridge. */
let follower: RepointFollower | null = null
export function installRepointFollower(next: RepointFollower): void { follower = next }
export function followNewDefaultNow(): boolean { return follower?.retryNow() ?? false }
