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

import { MAX_ROUTE_BURST_CACHE_TTL_MS } from './workspaceRoute.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { encodeWorkspaceRepointed } from './repointAnnouncement.js'

/**
 * A REPOINT MOVES A POINTER SOCKETS ARE STILL FOLLOWING.
 *
 * `setDefaultVersion` moves `landscapes.default_version_id`; this module lets
 * the rest of the process learn it has. The client's sync socket
 * carries its workspace ref VERBATIM (`networkRoute.ts`'s
 * `workspaceWebSocketUrl`), and the app's default ref is
 * `{ landscapeId, versionId: 'current' }` (`workspace.ts`) — so most sockets
 * are following the alias, and the server re-resolves it on every upgrade.
 *
 * Two things happen here, in this order:
 *
 *  1. INVALIDATE the route resolver's memory of the alias, so the next upgrade
 *     reads the database rather than being told the old answer.
 *  2. DRAIN the sockets bound to the OLD default, so a tab whose socket never
 *     falls learns about the move instead of waiting for a blip.
 *
 * ## Why the invalidation has to survive a flight it did not start
 *
 * `createSingleFlightWorkspaceRouteResolver` keeps a resolved `current` for
 * 500 ms. Dropping the entry is not enough on its own: a resolution ISSUED
 * before the repoint is still at the database, and its `.then` writes the stale
 * answer into the cache afterwards. `invalidate` therefore also refuses the
 * answers of flights older than itself — see the generation counter there.
 *
 * ## Why the drain is safe: it depends on the CLIENT
 *
 * The condition this rests on is not visible from this file. A drained socket
 * reconnects to the SAME url — `versionId=current` — and the server
 * canonicalises it to the NEW version. A client that did not follow would
 * arrive on the new workspace still holding the OLD one's root, model shards
 * and diagrams, whose durable `automerge_document_workspace` rows name the old
 * version: every document earns a `workspace-mismatch` deny, and the work done
 * after the repoint is lost.
 *
 * What makes it safe: the server names the workspace it bound each socket to
 * (`workspaceBinding.ts`, sent at upgrade), and the browser compares that name
 * against the version its documents actually belong to. On a disagreement it
 * either FOLLOWS the move (nothing unsaved — which is what `'current'` means)
 * or HOLDS its transport on the version it was editing and says so in a banner
 * (something unsaved). Do not remove that client behaviour without removing
 * the drain.
 *
 * And the reason to drain at all: without it, a tab whose socket never drops keeps syncing the
 * old version indefinitely and the user learns of the move only by reloading.
 * The alias would then mean "the default as of whenever your network last
 * hiccuped", which is not a semantics anyone can reason about.
 *
 * ## Why the drain WAITS, and where the delay comes from
 *
 * `invalidate` is local to this process by construction, and
 * `syncCells/routerMain.ts` holds its own directory in its own process — it
 * rewrites the upgrade url to the version IT resolved
 * (`canonicalizeWorkspaceUrl`). A socket drained at once comes back in 50-200 ms
 * (`reconnectDelayMs`, 1012). The router's directory normally follows the commit
 * within milliseconds, but a half-open LISTEN leaves it on the old default for
 * up to `DIRECTORY_CURRENT_MAX_AGE_MS`, and another cell's burst cache has its own
 * window: inside either, the socket would be canonicalised straight back onto the OLD default. The client would
 * then see a binding it AGREES with, do nothing, and the drain would have spent
 * the one reconnect it gets for nothing.
 *
 * `REPOINT_RESIDUAL_DRAIN_DELAY_MS` is therefore derived from the ceiling that
 * bounds every process's alias cache, not chosen, so the two cannot drift.
 *
 * The cost is that a follow takes a few seconds rather than a few hundred
 * milliseconds after an administrative action. The alternative — drain now AND
 * again after the window — buys that latency back in the deployment that runs no
 * router, and costs a second class of reconnect (every held and concrete-version
 * tab, twice) plus a second mechanism to reason about. If the latency is ever
 * worth that, it is one branch here, not a redesign.
 *
 * ## What the drain reaches that it does not strictly mean to
 *
 * The registry binds the CANONICAL workspace, so it cannot tell a socket that
 * asked for `'current'` from one that asked for the old version by name. The
 * drain therefore also reaches tabs deliberately pinned to that concrete
 * version. For them the reconnect is a no-op — same url, same binding, and the
 * client's own handler early-returns on a concrete ref — so what it costs is one
 * reconnect, to a population that is small precisely because that version has
 * just stopped being the default. Recording the requested alias per socket would
 * remove the waste at the price of a wiring line every construction site must
 * remember; that trade is not worth it for an administrative event.
 *
 * ## What neither half reaches, said plainly
 *
 * Both run in the process that HANDLED the repoint, and the drain reaches only
 * the sockets bound to this process. That is enough because the request is
 * PLACED on the cell that owns the version being left, the only one that can
 * hold its sockets: see `DEFAULT_VERSION_PATH` (`workspaceRouteExtractors.ts`),
 * which covers the PUT and the AI tool.
 *
 * The write itself is tied to that ownership: `defaultVersionWrite.ts` holds
 * the lease's durable row until the commit, so no other cell can start serving
 * the version before the new default is readable — unless the connection that
 * holds the row dies in the instant before the commit
 * (`default_version_hold_lost`), or the catalogue's connection dies while the
 * server is committing, which no line reports. The change is announced all the
 * same.
 *
 * AFTER the commit, if this cell stops or loses the version before the drain
 * runs, its sockets are closed anyway (`onOwnershipLost`, or the shutdown) and
 * come back without the delay above. They land on the new default unless the
 * router, or the next cell, still holds the old alias because its notification
 * was lost; such a tab then stays on the old version until its next reconnect.
 * The log cannot say whether one did: `ownedAtDrain: false` on the drain's line
 * means the sockets had left this cell, and a `default_version_repointed` line
 * with no `default_version_drained` line means the process stopped first, or the
 * same version was left again within the delay, which starts the wait again.
 *
 * The standalone router does learn of it, from the same commit
 * (`syncCells/workspaceDirectory.ts`); the bound that must hold when its
 * notifications are silently lost is `DIRECTORY_CURRENT_MAX_AGE_MS`, which a test
 * keeps at or below `MAX_ROUTE_BURST_CACHE_TTL_MS` (5 s), the ceiling applied
 * where each cell's alias TTL is read.
 *
 * NOT COVERED: the production CALL SITE. Changing
 * `installDefaultVersionRepointHandler(...)` to `(null)` in
 * `automergeServer.ts` leaves the suite green, because `startAutomergeSync` is
 * booted by no test. Same exposure as `installDenyLedgerReleaseGuard` and
 * `installProvisionalPlacementSource`; a boot test for `startAutomergeSync`
 * would close it.
 */

/**
 * How long the drain waits out the alias caches this process cannot invalidate.
 *
 * DERIVED from the ceiling rather than restated: `MAX_ROUTE_BURST_CACHE_TTL_MS`
 * is the longest any process in the deployment may keep a `current` alias warm,
 * so an entry written at the instant of the repoint is gone by then. The extra
 * second is the margin for an entry written a moment AFTER the repoint by a
 * resolution that was already at the database — the same race the generation
 * counter closes locally and cannot close across a process boundary.
 */
export const REPOINT_RESIDUAL_DRAIN_DELAY_MS = MAX_ROUTE_BURST_CACHE_TTL_MS + 1_000

/** Sent to the browser as the 1012 close reason; `drainWorkspace` bounds it. */
const DRAIN_REASON = 'Default version repointed; reconnecting'

export interface DefaultVersionRepoint {
  landscapeId: string
  /** The default BEFORE the update. Null when the landscape had none. */
  previousVersionId: string | null
  versionId: string
  /**
   * False when the COMMIT was sent and its answer lost (`defaultVersionWrite.ts`
   * `onMoved`): the default may not have moved. Such a change is drained as
   * before, and NOT announced on the open sockets, whose tabs would
   * otherwise sit detached for the whole window waiting for a version the
   * database may never name. Absent means confirmed: every caller but the PUT
   * reports a change it saw committed.
   */
  confirmed?: boolean
}

export interface DefaultVersionRepointDeps {
  /** `InvalidatableWorkspaceRouteResolver.invalidate`. */
  invalidateRoutes: (landscapeId: string) => number
  /**
   * `ConnectionRegistry.drainWorkspace`, bound to this process's registry.
   * REQUIRED rather than optional: an absent drain would be a silent no-op that
   * still reports success.
   */
  drainSockets: (workspace: WorkspaceKey, reason: string) => number
  /**
   * `ConnectionRegistry.announceToWorkspace`: send `frame` on every open socket
   * of this process bound to `workspace`, closing none; returns how many took
   * it. REQUIRED for the same reason as `drainSockets`. See
   * `repointAnnouncement.ts` for the frame's contract.
   */
  announceSockets: (workspace: WorkspaceKey, frame: Uint8Array) => number
  /** Does this process still own the workspace? Only reported: it separates
   *  "nobody was watching" from "the sockets are no longer here". */
  owns: (workspace: WorkspaceKey) => boolean
  log?: (line: string) => void
  /**
   * Arm a one-shot timer; returns its canceller. Injected so a test can drive
   * the delay without a real clock, and so the production default can `unref`
   * the handle — a pending drain must never be the reason a process stays up.
   */
  schedule?: (run: () => void, delayMs: number) => () => void
}

export type DefaultVersionRepointHandler = (repoint: DefaultVersionRepoint) => void

/** The handler, plus the disposer for the drains it has armed but not yet run. */
export type DefaultVersionRepointService = DefaultVersionRepointHandler & {
  /** Cancel every drain still waiting out the residual delay. */
  stopPendingDrains(): void
}

function defaultSchedule(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs)
  timer.unref?.()
  return () => clearTimeout(timer)
}

export function createDefaultVersionRepointHandler(
  deps: DefaultVersionRepointDeps,
): DefaultVersionRepointService {
  const log = deps.log ?? ((line: string) => console.warn(line))
  const schedule = deps.schedule ?? defaultSchedule
  // Keyed by the workspace being drained. Ids match `WORKSPACE_ID`
  // (`[A-Za-z0-9_-]`), so `/` cannot occur in either half and this join is
  // unambiguous without an escape.
  const pending = new Map<string, () => void>()

  const handler = ((repoint) => {
    // A PUT that names the version already in place is not a repoint, and the
    // admin console re-submitting its form is an ordinary thing.
    if (repoint.previousVersionId === repoint.versionId) return

    const invalidatedRoutes = deps.invalidateRoutes(repoint.landscapeId)

    const { landscapeId, previousVersionId, versionId } = repoint
    // No previous default means no socket can have resolved the alias to a
    // concrete version, so there is nothing bound to move. Invalidating was
    // still worth doing: a CONCRETE entry for this landscape can exist.
    const armed = previousVersionId !== null
    // Tell the tabs NOW, on the socket they already have. After the
    // invalidation, so a tab that moves at once meets a fresh alias here; and
    // before arming the drain, which stays as the net for every tab that does
    // not act on this frame (a previous client, a frame lost, a tab held by the
    // boot fallback). The drain does not depend on this succeeding.
    let announcedSockets = 0
    let announceError: string | null = null
    const announceSkipped = armed && repoint.confirmed === false ? 'unconfirmed' : null
    if (armed && announceSkipped === null) {
      try {
        announcedSockets = deps.announceSockets(
          { landscapeId, versionId: previousVersionId },
          encodeWorkspaceRepointed({
            landscapeId,
            previousVersionId,
            versionId,
            settleMs: REPOINT_RESIDUAL_DRAIN_DELAY_MS,
          }),
        )
      } catch (err) {
        announceError = err instanceof Error ? err.message : String(err)
      }
    }
    if (armed) {
      const key = `${landscapeId}/${previousVersionId}`
      // Left twice within the delay: the wait starts again at the LAST change,
      // whose alias caches are the ones to outlive. Going back and forth faster
      // than the delay puts the drain off until it stops.
      pending.get(key)?.()
      const cancel = schedule(() => {
        pending.delete(key)
        const left = { landscapeId, versionId: previousVersionId }
        let drainedSockets = 0
        let ownedAtDrain: boolean | null = null
        let error: string | null = null
        try {
          drainedSockets = deps.drainSockets(left, DRAIN_REASON)
          ownedAtDrain = deps.owns(left)
        } catch (err) {
          // A throw here is on a TIMER, so it would take the process down
          // rather than the request that caused it — and the repoint itself
          // committed long ago.
          error = err instanceof Error ? err.message : String(err)
        }
        log(JSON.stringify({
          event: 'sync.cell.default_version_drained',
          landscapeId,
          previousVersionId,
          versionId,
          drainedSockets,
          ownedAtDrain,
          error,
        }))
      }, REPOINT_RESIDUAL_DRAIN_DELAY_MS)
      pending.set(key, cancel)
    }

    log(JSON.stringify({
      event: 'sync.cell.default_version_repointed',
      landscapeId,
      previousVersionId,
      versionId,
      invalidatedRoutes,
      // Sent synchronously above, so this count is a fact: sockets the frame was
      // QUEUED on (ws.send accepted it), not frames received nor tabs that acted.
      announcedSockets,
      announceError,
      announceSkipped,
      // The drain is DEFERRED, so this line cannot carry its count and must not
      // pretend to: it reports what was armed. The count arrives on
      // `sync.cell.default_version_drained`, and its absence is itself a fact —
      // a repoint with no matching drain line means the process went away first,
      // or the same version was left again within the delay (one drain for both).
      drainArmed: armed,
      drainDelayMs: armed ? REPOINT_RESIDUAL_DRAIN_DELAY_MS : null,
    }))
  }) as DefaultVersionRepointService

  handler.stopPendingDrains = () => {
    for (const cancel of pending.values()) cancel()
    pending.clear()
  }

  return handler
}

let installed: DefaultVersionRepointHandler | null = null

/**
 * Point `announceDefaultVersionRepoint` at this process's sync server. Returns
 * the uninstaller.
 *
 * A module rather than an argument threaded through `setDefaultVersion`'s
 * callers (same reasoning as `rbac/provisionalPlacementSource.ts`): a
 * per-call-site wiring line is easy for tests to inject around, and
 * `setDefaultVersion` has TWO callers (`index.ts`'s PUT and
 * `ai/core/tools/workflowTools.ts`). A line each of them must remember is a
 * line one of them will forget.
 */
export function installDefaultVersionRepointHandler(
  handler: DefaultVersionRepointHandler | null,
): () => void {
  installed = handler
  return () => { installed = null }
}

/**
 * Tell whatever sync server lives in this process that a landscape's default
 * version moved. Returns whether anything was listening — false is the ordinary
 * answer in a process that runs no sync server (fsck, the gc worker, a script),
 * not a fault.
 *
 * Never throws and never awaits: a repoint is a durable database write that has
 * already succeeded by the time this runs, and turning a cache-invalidation
 * failure into a 500 would tell the admin the repoint did not happen when it
 * did. A throwing handler is logged rather than silently swallowed.
 */
export function announceDefaultVersionRepoint(repoint: DefaultVersionRepoint): boolean {
  const handler = installed
  if (!handler) return false
  try {
    handler(repoint)
  } catch (err) {
    console.warn(JSON.stringify({
      event: 'sync.cell.default_version_repoint_failed',
      landscapeId: repoint.landscapeId,
      versionId: repoint.versionId,
      error: err instanceof Error ? err.message : String(err),
    }))
  }
  return true
}
