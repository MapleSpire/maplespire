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
 * THE DEFAULT VERSION MOVED, SAID ON THE SOCKET THAT IS ALREADY OPEN.
 *
 * The contract, and why a client that predates it stays correct, is in
 * `server/src/syncCells/repointAnnouncement.ts`. In short: the cell that
 * committed the change sends `{ landscapeId, previousVersionId, versionId,
 * settleMs }` to every socket bound to the version left. It is a hint that
 * saves the ~6 s the binding of the next socket used to take; the drain that
 * forces that next socket stays, and is still what a previous client follows.
 *
 * This module only carries the frame from the adapter to the bridge, the way
 * `workspaceBinding.ts` carries the binding: the adapter is built at module
 * load, before the bridge exists. What to DO with it is the bridge's
 * (`onRepointAnnounced`): the same follow a disagreeing binding starts, and only
 * for a tab on the `current` alias whose documents are those of the version
 * left. A tab that opened the old version by name receives the frame too (the
 * server cannot tell it apart) and does nothing.
 */

/** Must equal `WORKSPACE_REPOINTED_TYPE` in
 * `server/src/syncCells/repointAnnouncement.ts` (two packages, no shared
 * module). `repointAnnouncement.conformance.test.ts` asserts the equality and
 * drives the server's encoder into this adapter. */
export const WORKSPACE_REPOINTED_TYPE = 'maplespire.workspace-repointed'

/** Used when a frame carries no usable window: the server's
 * `REPOINT_RESIDUAL_DRAIN_DELAY_MS` on the day this was written. Only a bound on
 * what a stale answer may do, never a delay anyone waits out. */
export const DEFAULT_REPOINT_SETTLE_MS = 6_000
/** A window longer than this is the server's mistake, not a cache's. */
export const MAX_REPOINT_SETTLE_MS = 30_000

export interface RepointAnnouncement {
  landscapeId: string
  previousVersionId: string
  versionId: string
  /** `Date.now()` before which an answer naming `previousVersionId` may be a
   * stale cache's rather than the default's. */
  settlesAt: number
}

/** The frame, or null for anything else on the wire. */
export function parseRepointAnnouncementFrame(value: unknown, now: number = Date.now()): RepointAnnouncement | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  if (candidate.type !== WORKSPACE_REPOINTED_TYPE) return null
  const { landscapeId, previousVersionId, versionId, settleMs } = candidate
  if (typeof landscapeId !== 'string' || !landscapeId) return null
  if (typeof previousVersionId !== 'string' || !previousVersionId) return null
  if (typeof versionId !== 'string' || !versionId) return null
  // Nothing moved: not an announcement anyone can act on.
  if (previousVersionId === versionId) return null
  const window = typeof settleMs === 'number' && Number.isFinite(settleMs) && settleMs >= 0
    ? Math.min(settleMs, MAX_REPOINT_SETTLE_MS)
    : DEFAULT_REPOINT_SETTLE_MS
  return { landscapeId, previousVersionId, versionId, settlesAt: now + window }
}

export type RepointAnnouncementHandler = (announcement: RepointAnnouncement) => void

let handler: RepointAnnouncementHandler | null = null

/**
 * The announcement no handler took yet, and the transport it came on. One
 * slot, as for the binding: the bridge installs its handler at the end of a
 * boot, and a change committed during that boot would otherwise wait for the
 * drain. Forgotten with its transport (`forgetRepointAnnouncementFrom`): it is
 * about a socket bound to the version left, and a later session has its own.
 */
let undelivered: { announcement: RepointAnnouncement; source: object } | null = null

let framesSeen = 0
let lastAnnouncement: RepointAnnouncement | null = null

export function installRepointAnnouncementHandler(next: RepointAnnouncementHandler | null): () => void {
  handler = next
  deliver()
  return () => { if (handler === next) handler = null }
}

export function forgetRepointAnnouncementFrom(source: object): void {
  if (undelivered?.source === source) undelivered = null
}

/** From the adapter's message path: must never throw into it. */
export function noteRepointAnnouncement(announcement: RepointAnnouncement, source: object): void {
  framesSeen += 1
  lastAnnouncement = announcement
  undelivered = { announcement, source }
  deliver()
}

function deliver(): void {
  const current = handler
  const frame = undelivered
  if (!current || !frame) return
  undelivered = null
  try {
    current(frame.announcement)
  } catch (error) {
    // The drain still moves this tab: a policy fault costs the ~6 s, nothing more.
    console.warn('[workspace-repointed] handler failed', error)
  }
}

/** Test seam only: module state outlives a test file otherwise. */
export function __resetRepointAnnouncementsForTest(): void {
  handler = null
  undelivered = null
  framesSeen = 0
  lastAnnouncement = null
}

/** DEV/E2E probe, the `__workspaceBinding` idiom: per page, not an API. */
if (import.meta.env.DEV && typeof window !== 'undefined') {
  ;(window as unknown as { __repointAnnouncement?: unknown }).__repointAnnouncement = {
    handlerInstalled: () => handler !== null,
    framesSeen: () => framesSeen,
    last: () => lastAnnouncement,
  }
}
