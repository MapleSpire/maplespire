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
 * Does the server hand out another client than the one this tab runs?
 *
 * One reading that differs proves little: during an update two servers answer
 * with two versions, and a reload could bring the old one back. So a difference
 * only starts a CONFIRMATION: {@link CONFIRMATIONS} rounds, each asking several
 * times, and every answer must name the same new client and the same server. Any
 * disagreement, or an answer without a build, starts the count again.
 *
 * It samples what answers. A cell that is down for the whole confirmation is not
 * seen, nor is one that the balancer never gives to this tab.
 */

import { API_BASE } from '../api/base'

export const IDLE_CHECK_MS = 5 * 60_000
export const CONFIRM_EVERY_MS = 20_000
export const CONFIRMATIONS = 4
/** The routers serve the cells in turn: one question would often meet the same one. */
export const ASKS_PER_ROUND = 3
/** Rounds without agreement before the pace goes back to {@link IDLE_CHECK_MS}: a server
 * left on another version must not be asked every {@link CONFIRM_EVERY_MS} for ever. */
export const FRUITLESS_ROUNDS = 30
/** A return to the tab or to the network asks at once, but not more often than this. */
export const POKE_EVERY_MS = 60_000
const ANSWER_WITHIN_MS = 10_000

const STAMP = /^[0-9a-f]{16}$/

async function readBuild(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(ANSWER_WITHIN_MS) })
    if (!response.ok) return null
    const { build } = await response.json() as { build?: unknown }
    return typeof build === 'string' && STAMP.test(build) ? build : null
  } catch {
    // No answer, or the page of a proxy in place of JSON: nothing is known.
    return null
  }
}

/** The build of the client that a reload would bring now, or null. */
export const readClientBuild = (): Promise<string | null> => readBuild(`${import.meta.env.BASE_URL}version.json`)
/** The build of the server that answers this request, or null. */
export const readServerBuild = (): Promise<string | null> => readBuild(`${API_BASE}/api/health`)

/** The build this tab runs, or null on a dev server. */
export function ownClientBuild(doc: Document = document): string | null {
  const build = doc.querySelector('meta[name="maplespire-build"]')?.getAttribute('content') ?? ''
  return STAMP.test(build) ? build : null
}

export interface VersionWatchPorts {
  own: string
  readClient: () => Promise<string | null>
  readServer: () => Promise<string | null>
  online: () => boolean
  onChange: (newVersion: boolean) => void
}

export interface VersionWatch {
  /** Something says that the answer may have changed: ask without waiting for the timer. */
  poke: () => void
  stop: () => void
}

/** The one value that every answer gives, or null. */
const agreed = (answers: readonly (string | null)[]): string | null =>
  answers.every((answer) => answer === answers[0]) ? answers[0] ?? null : null

export function startVersionWatch(ports: VersionWatchPorts): VersionWatch {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let asking = false
  let lastAskedAt = -Infinity
  let shown = false
  let fruitless = 0
  let seen: { client: string; server: string; rounds: number } | null = null

  const show = (next: boolean) => {
    if (next === shown) return
    shown = next
    ports.onChange(next)
  }
  const ask = (read: () => Promise<string | null>) =>
    Promise.all(Array.from({ length: ASKS_PER_ROUND }, read)).then(agreed)

  const fruitlessRound = (): number => {
    fruitless += 1
    return fruitless < FRUITLESS_ROUNDS ? CONFIRM_EVERY_MS : IDLE_CHECK_MS
  }

  /** Returns how long to wait before the next one. */
  async function round(): Promise<number> {
    const first = await ports.readClient()
    if (first === ports.own) {
      // Up to date, or the update was taken back: unless another web server still has it.
      if (shown && await ask(ports.readClient) !== ports.own) return IDLE_CHECK_MS
      seen = null
      fruitless = 0
      if (!stopped) show(false)
      return IDLE_CHECK_MS
    }
    if (shown) return IDLE_CHECK_MS
    if (first === null) {
      const confirming = seen !== null || fruitless > 0
      seen = null
      // One answer lost in the middle of an update must not put the news off by minutes.
      return confirming ? fruitlessRound() : IDLE_CHECK_MS
    }
    const [client, server] = await Promise.all([ask(ports.readClient), ask(ports.readServer)])
    if (client === null || client === ports.own || server === null) seen = null
    else if (seen?.client === client && seen.server === server) seen.rounds += 1
    else seen = { client, server, rounds: 1 }
    if (seen && seen.rounds >= CONFIRMATIONS) {
      seen = null
      if (!stopped) show(true)
      return IDLE_CHECK_MS
    }
    if (seen) return CONFIRM_EVERY_MS
    return fruitlessRound()
  }

  async function check(): Promise<void> {
    if (asking || stopped) return
    clearTimeout(timer)
    let wait = IDLE_CHECK_MS
    if (ports.online()) {
      asking = true
      lastAskedAt = performance.now()
      try {
        wait = await round()
      } finally {
        asking = false
      }
    } else {
      seen = null
      // Nothing was asked: the return of the network must not wait for the pace of the pokes.
      lastAskedAt = -Infinity
    }
    if (!stopped) timer = setTimeout(() => void check(), wait)
  }

  void check()
  return {
    // Less often than the rounds of a confirmation, which must not all fall in the
    // same moment of an update.
    poke: () => { if (performance.now() - lastAskedAt >= POKE_EVERY_MS) void check() },
    stop: () => {
      stopped = true
      clearTimeout(timer)
    },
  }
}
