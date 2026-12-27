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
 * THE SECOND FRAME THIS SOCKET CARRIES THAT IS NOT AUTOMERGE'S.
 *
 * `workspaceBinding.ts` states a LEVEL: "this socket is bound to V". It is sent
 * once, at upgrade, and a tab whose default version moves learns of it only
 * from the binding of its NEXT socket — which the server forces by closing the
 * old one `REPOINT_RESIDUAL_DRAIN_DELAY_MS` (6 s) after the commit
 * (`defaultVersionRepoint.ts`). Measured on 2026-12-17
 * (`announceDelay`): the tab learned 6.15 s after the answer in median,
 * 6.24 s at most, and what it created meanwhile stayed in the old version.
 *
 * This frame states an EDGE, on the socket that is already open: "the default
 * of this landscape moved from `previousVersionId` to `versionId`". It is sent
 * by the cell that committed the change, right after the commit, to every
 * socket of that process bound to the version being left.
 *
 * ## The contract
 *
 * ```
 * { type: 'maplespire.workspace-repointed',
 *   landscapeId: string, previousVersionId: string, versionId: string,
 *   settleMs: number }
 * ```
 *
 * - Sent ONLY after the COMMIT answered: the receiver asks the server which
 *   version `current` names before it moves, so an announcement that outran the
 *   commit would be answered with the old version and hold the tab detached for
 *   the window. A commit whose answer was lost (`defaultVersionWrite.ts`
 *   `onMoved`, `confirmed: false`) is drained but never announced.
 * - Sent ONLY to sockets the registry bound to `previousVersionId`. That set
 *   also holds tabs that opened the old version BY NAME, because the registry
 *   binds the canonical key and cannot tell them apart (the drain has the same
 *   reach, see `defaultVersionRepoint.ts`). The receiver ignores it unless its
 *   own ref is the `current` alias of that landscape and its documents belong
 *   to `previousVersionId`: a tab opened on the old version stays there.
 * - `settleMs` is how long, from receipt, some cache in the deployment may
 *   still name the version being left (the router's directory, another
 *   cell's burst cache): `REPOINT_RESIDUAL_DRAIN_DELAY_MS`, the very bound the
 *   drain waits out. A receiver must not be sent back to `previousVersionId`
 *   by an answer it gets within that window. After it, an answer naming the
 *   old version is a default that really came back.
 * - That obligation covers the receiver's own SOCKETS too, not only its
 *   questions. Within the window, a socket it opens for the `current` alias of
 *   that landscape asks for `versionId` by name: the router resolves the alias
 *   from its directory, which may serve it unconfirmed for up to 3 s
 *   (`DIRECTORY_CURRENT_MAX_AGE_MS`), and canonicalizes the URL before the cell
 *   sees it, so the cell cannot tell that socket from one opened on the old
 *   version on purpose. Measured on 2026-12-18
 *   (`lateRouterFinding`): with only the question protected, the follow's own
 *   reload bound to the old version and wrote there, 3 rounds of 3.
 * - It is a HINT that saves time, never the only signal. Nothing is lost when
 *   it is dropped: the drain still closes the socket at `settleMs`, and the
 *   binding of the next socket says the same thing. That is what keeps a tab
 *   whose client predates this frame correct.
 *
 * ## A tab still running the previous client
 *
 * Its adapter recognises neither this type nor `peer`/`error`, so it hands the
 * frame to automerge-repo's `NetworkSubsystem`, which logs `invalid message`
 * for `!isRepoMessage(msg)` and returns (`NetworkSubsystem.js`, "networkAdapter
 * .on('message'"). Nothing else listens to the adapter's messages in the
 * previous client (`bridge.ts` listens to the subsystem's, which never
 * re-emits it). So the old tab ignores the frame and follows through the 6 s
 * cut exactly as before; `repointAnnouncement.conformance.test.ts` drives this
 * server's encoder into the installed `NetworkSubsystem` to keep that true.
 *
 * Namespaced, for the reason `WORKSPACE_BINDING_TYPE` is.
 */

import { encode } from 'cbor-x'

export const WORKSPACE_REPOINTED_TYPE = 'maplespire.workspace-repointed'

export interface WorkspaceRepointedFrame {
  type: typeof WORKSPACE_REPOINTED_TYPE
  landscapeId: string
  previousVersionId: string
  versionId: string
  /** Milliseconds, from receipt, during which an answer naming
   *  `previousVersionId` may come from a stale cache. */
  settleMs: number
}

export function encodeWorkspaceRepointed(announcement: {
  landscapeId: string
  previousVersionId: string
  versionId: string
  settleMs: number
}): Uint8Array {
  const frame: WorkspaceRepointedFrame = {
    type: WORKSPACE_REPOINTED_TYPE,
    landscapeId: announcement.landscapeId,
    previousVersionId: announcement.previousVersionId,
    versionId: announcement.versionId,
    settleMs: announcement.settleMs,
  }
  return encode(frame)
}
