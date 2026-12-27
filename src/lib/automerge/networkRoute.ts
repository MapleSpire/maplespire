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

import { CURRENT_VERSION_ID, type WorkspaceRef } from './workspace'
import { forgetWorkspaceBindingFrom } from './workspaceBinding'
import { forgetRepointAnnouncementFrom } from './repointAnnouncement'

export interface NetworkAdapterLike {
  disconnect(): void
}

export interface NetworkSubsystemLike<TAdapter extends NetworkAdapterLike> {
  addNetworkAdapter(adapter: TAdapter): void
  removeNetworkAdapter(adapter: TAdapter): void
}

/**
 * WHERE THE ALIAS OF A LANDSCAPE IS SENT, FOR A FEW SECONDS AFTER AN
 * ANNOUNCED MOVE.
 *
 * A tab told on its open socket that the default moved V1 → V2 asks the server
 * (fresh: the database), hears V2 and reloads, all within a few hundred ms of
 * the commit. The reload's socket asks for `current`, and the router resolves
 * that alias from its directory, which may serve it unconfirmed for up to 3 s
 * (`DIRECTORY_CURRENT_MAX_AGE_MS`) when its LISTEN is half-open. Measured
 * 2026-12-18 with that late alias simulated at the browser's boundary
 * (`announce-stale.spec.ts`, `ANNOUNCE_STALE=socket`): the socket was bound to
 * V1, V2 never materialized, the boot fell back to V1's local root, and the
 * session was pinned there and kept writing to V1 (3 rounds of 3).
 *
 * So until the announced window is over, a socket for `current` of that
 * landscape asks for the CONCRETE version the server named instead. A concrete
 * version cannot be repointed, and one the directory does not hold is read
 * from the database (`workspaceDirectory.ts` `resolve`): no late alias can
 * reach it. Only the URL changes: the ref stays `current`, so the journals,
 * the HTTP params and the next announcement (which reaches this socket, bound
 * to V2 like any other) are untouched. Past `until`, the alias is asked again:
 * the router hands each adapter `resolveUrl`, which the adapter asks at every
 * socket it opens, reconnects included. Without it the pin lived as long as the
 * adapter, and the drain of a LATER move bound the tab back to the version it
 * named (`adaptiveWebSocketClientAdapter.test.ts`).
 */
let aliasPin: { landscapeId: string; versionId: string; until: number } | null = null

export function pinAliasRoute(pin: { landscapeId: string; versionId: string; until: number } | null): void {
  aliasPin = pin
}

/** The ref a socket should ask for: the pin's version for the alias of its
 * landscape while the pin lasts, the ref itself otherwise. */
export function routedWorkspaceRef(ref: WorkspaceRef, now = Date.now()): WorkspaceRef {
  if (!aliasPin) return ref
  if (now >= aliasPin.until) {
    aliasPin = null
    return ref
  }
  if (ref.versionId !== CURRENT_VERSION_ID || ref.landscapeId !== aliasPin.landscapeId) return ref
  return { landscapeId: ref.landscapeId, versionId: aliasPin.versionId }
}

/** Build the only supported browser sync URL: every socket declares exactly
 * one workspace. Existing deployment query parameters are preserved. */
export function workspaceWebSocketUrl(baseUrl: string, ref: WorkspaceRef): string {
  const url = new URL(baseUrl)
  url.searchParams.set('landscapeId', ref.landscapeId)
  url.searchParams.set('versionId', ref.versionId)
  return url.toString()
}

/** Keeps one network adapter attached to the offline-first Repo. Switching a
 * workspace removes the old transport before the new one can announce local
 * documents, so one Automerge peer never spans two routed workspaces at once. */
export class WorkspaceNetworkRouter<TAdapter extends NetworkAdapterLike> {
  private adapter: TAdapter | null = null
  private routeKey: string | null = null
  private readonly network: NetworkSubsystemLike<TAdapter>
  private readonly createAdapter: (url: string, resolveUrl: () => string) => TAdapter
  private readonly baseUrl: string

  constructor(
    network: NetworkSubsystemLike<TAdapter>,
    createAdapter: (url: string, resolveUrl: () => string) => TAdapter,
    baseUrl: string,
  ) {
    this.network = network
    this.createAdapter = createAdapter
    this.baseUrl = baseUrl
  }

  async route(ref: WorkspaceRef, force = false): Promise<void> {
    const nextKey = `${ref.landscapeId}\0${ref.versionId}`
    if (!force && this.routeKey === nextKey && this.adapter) return

    this.detach()

    const resolveUrl = (): string => workspaceWebSocketUrl(this.baseUrl, routedWorkspaceRef(ref))
    const next = this.createAdapter(resolveUrl(), resolveUrl)
    this.adapter = next
    this.routeKey = nextKey
    this.network.addNetworkAdapter(next)
    // NetworkSubsystem schedules adapter.connect() through its peer-metadata
    // promise. Yield once so a serialized workspace switch cannot immediately
    // remove an adapter before that initialization microtask has run.
    await Promise.resolve()
  }

  /** No transport at all, until the next `route`: the Repo works offline. */
  detach(): void {
    const previous = this.adapter
    this.adapter = null
    this.routeKey = null
    if (!previous) return
    this.network.removeNetworkAdapter(previous)
    // A binding frame it sent that no handler took is about a socket that no
    // longer exists, and must not be replayed into the next session
    // (workspaceBinding.ts). Here rather than in the adapter's disconnect so
    // it holds for any network, not only one whose removal disconnects.
    forgetWorkspaceBindingFrom(previous)
    forgetRepointAnnouncementFrom(previous)
  }
}
