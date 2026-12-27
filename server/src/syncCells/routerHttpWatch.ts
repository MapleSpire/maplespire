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

import type { WorkspaceKey } from '../rbac/docScope.js'
import type { SyncCellOwnerRoute } from './ownership.js'
import type { CellLiveness } from './routerCellPool.js'

export interface WatchedExchange {
  /** `read`: a replayable request waiting for its headers. `stream`: an
   * established event stream of a placed request. A write is never watched: it
   * may still succeed. */
  kind: 'read' | 'stream'
  /** Null for a request no workspace placed: only the probes speak for it. */
  workspace: WorkspaceKey | null
  url: string
  cellId: string | null
  /** Must remove the exchange from this watch. */
  end: () => void
}

/** Successive unanswered probes that condemn a cell on their own. */
export const DEAD_CELL_PROBES = 3
const WATCH_INTERVAL_MS = 100

/**
 * WHEN TO STOP WAITING FOR A CELL (design §4.4).
 *
 * Two proofs only. ANOTHER CELL owns the workspace: a fresh owner map says so
 * and a direct Redis read confirms it. Or the cell answers no `/api/health`
 * probe. Neither a new token of the same cell nor an absence alone counts: the
 * lease lasts less than a Redis hiccup, so the first fresh map after one shows
 * exactly that, and every read in progress would be thrown away.
 */
export class RouterHttpWatch {
  private readonly watched = new Set<WatchedExchange>()
  private timer: ReturnType<typeof setInterval> | null = null
  private confirming: Promise<void> | null = null

  constructor(private readonly options: {
    partitionOf: (workspace: WorkspaceKey) => number
    /** `undefined`: the map is too old to prove anything. */
    sampleOwner: (partition: number) => SyncCellOwnerRoute | null | undefined
    freshOwner: (partition: number) => Promise<SyncCellOwnerRoute | null>
    liveness: CellLiveness
    onError: (error: unknown) => void
    intervalMs?: number
  }) {}

  get size(): number { return this.watched.size }

  add(exchange: WatchedExchange): () => void {
    this.watched.add(exchange)
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? WATCH_INTERVAL_MS)
      this.timer.unref?.()
    }
    return () => {
      this.watched.delete(exchange)
      if (this.watched.size === 0 && this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
    }
  }

  private tick(): void {
    for (const exchange of [...this.watched]) {
      if (this.options.liveness.failedProbes(exchange.url) >= DEAD_CELL_PROBES) exchange.end()
    }
    if (this.confirming) return
    const partitions = new Set<number>()
    for (const exchange of this.watched) {
      const partition = this.partitionOf(exchange)
      if (partition === null) continue
      const owner = this.options.sampleOwner(partition)
      if (owner !== undefined && this.gone(exchange, owner)) partitions.add(partition)
    }
    if (partitions.size === 0) return
    this.confirming = Promise.all([...partitions].map((partition) => this.confirm(partition)))
      .then(() => undefined, this.options.onError)
      .finally(() => { this.confirming = null })
  }

  private async confirm(partition: number): Promise<void> {
    const owner = await this.options.freshOwner(partition)
    // Read again after the await: an exchange may have been answered, or its
    // workspace moved, while Redis was asked.
    const sampled = this.options.sampleOwner(partition)
    if (sampled === undefined) return
    for (const exchange of [...this.watched]) {
      if (this.partitionOf(exchange) === partition && this.gone(exchange, sampled) && this.gone(exchange, owner)) exchange.end()
    }
  }

  /** Recomputed at every pass: a workspace can move to another partition while
   * the owner of the one it left does not change. */
  private partitionOf(exchange: WatchedExchange): number | null {
    if (!exchange.workspace) return null
    try { return this.options.partitionOf(exchange.workspace) } catch { return null }
  }

  private gone(exchange: WatchedExchange, owner: SyncCellOwnerRoute | null): boolean {
    if (owner) return owner.cellId !== exchange.cellId || owner.advertiseUrl !== exchange.url
    // A stream ended for an absence would reconnect into a 503.
    return exchange.kind === 'read' && this.options.liveness.failedProbes(exchange.url) >= 1
  }
}
