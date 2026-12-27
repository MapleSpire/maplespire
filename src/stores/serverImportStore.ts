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
 * The server import this tab is following, shared by the import modal
 * and the workspace banner. ONE follower per tab: the modal starts it, the
 * banner finds a running job at boot (another tab, a reload) and starts it;
 * either way both read the same job. The server holds the truth; closing the
 * tab stops only the polling.
 */

import { create } from 'zustand'
import type { WorkspaceRef } from '../lib/automerge/workspace'
import { workspaceRefKey } from '../lib/automerge/workspace'
import { followServerImport, getActiveServerImport, type ServerImportJob } from '../lib/import/serverImport'

interface ServerImportState {
  /** The workspace the job belongs to (concrete ref), and the job's last read. */
  ref: WorkspaceRef | null
  job: ServerImportJob | null
  /** The user closed the banner of an ENDED job. */
  dismissed: boolean
  track: (ref: WorkspaceRef, job: ServerImportJob) => void
  /** Look for a running job of `ref` once (banner, at boot). */
  discover: (ref: WorkspaceRef) => Promise<void>
  dismiss: () => void
  reset: () => void
}

let follower: AbortController | null = null

export const useServerImportStore = create<ServerImportState>((set, get) => ({
  ref: null,
  job: null,
  dismissed: false,
  track: (ref, job) => {
    const current = get()
    if (current.job?.id === job.id && follower && !follower.signal.aborted) {
      set({ job })
      return
    }
    follower?.abort()
    const controller = new AbortController()
    follower = controller
    set({ ref, job, dismissed: false })
    if (job.state !== 'pending') return
    void followServerImport(ref, job.id, (next) => {
      if (controller.signal.aborted) return
      set({ job: next })
    }, { signal: controller.signal }).finally(() => {
      if (follower === controller) follower = null
    })
  },
  discover: async (ref) => {
    const job = await getActiveServerImport(ref).catch(() => null)
    if (!job) return
    // A late answer must never take the follower from a job of ANOTHER
    // workspace still running (reviews: discover(A) in flight, the user moves
    // to B and starts an import there; A's answer would cancel B's follower).
    const current = get()
    if (current.job?.id === job.id) return
    if (current.job?.state === 'pending' && current.ref && workspaceRefKey(current.ref) !== workspaceRefKey(ref)) return
    get().track(ref, job)
  },
  dismiss: () => set({ dismissed: true }),
  reset: () => {
    follower?.abort()
    follower = null
    set({ ref: null, job: null, dismissed: false })
  },
}))

/** The job, if it belongs to `ref`. */
export function serverImportFor(state: Pick<ServerImportState, 'ref' | 'job'>, ref: WorkspaceRef | null): ServerImportJob | null {
  if (!ref || !state.ref || !state.job) return null
  return workspaceRefKey(state.ref) === workspaceRefKey(ref) ? state.job : null
}
