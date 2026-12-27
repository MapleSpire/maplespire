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

import { useEffect, useState } from 'react'
import { currentWorkspaceRef, workspaceRefKey } from '../automerge/workspace'
import { copyGeneration, copyLineage } from '../modelQuery/idbSchema'
import type { OfflineCopyStamp } from '../modelQuery/diagramListOffline'
import { isServerReadModelEnabled } from '../modelQuery/tierFlag'
import { getModelReadCacheWorker } from '../modelQuery/workerClient'

/**
 * the complete offline copy exit (1), Model Objects and Model Connections: the stamp of the
 * complete copy a page was answered from, or null.
 *
 * `coverage` is the PAGE's own: only the Worker rungs say `full`, and under
 * the server tier the ladder reaches them only once the server failed
 * (paged.ts), so `full` there means "offline, from the complete copy". Off
 * the server tier the copy IS the normal read path, and nothing is shown.
 */
export function useOfflineCopyStamp(coverage: 'working-set' | 'full' | undefined): OfflineCopyStamp | null {
  const active = coverage === 'full' && isServerReadModelEnabled()
  // Keyed by workspace: a switch with coverage still `full` must not keep the
  // previous workspace's generation on screen (review N8).
  const workspaceKey = workspaceRefKey(currentWorkspaceRef())
  const [stamp, setStamp] = useState<(OfflineCopyStamp & { workspaceKey: string }) | null>(null)
  useEffect(() => {
    if (!active) return
    let current = true
    void getModelReadCacheWorker().storageStatus({ workspaceKey })
      .then(([meta]) => {
        if (!current) return
        if (!meta || meta.coverage !== 'full') {
          setStamp(null)
          return
        }
        setStamp({
          workspaceKey,
          generation: copyGeneration(meta),
          ...(meta.completedAt !== undefined ? { completedAt: meta.completedAt } : {}),
          ...(copyLineage(meta)?.outdatedSince !== undefined ? { outdated: true as const } : {}),
        })
      }, () => { /* no stamp: the banner is simply not shown */ })
    return () => { current = false }
  }, [active, workspaceKey])
  if (!active || !stamp || stamp.workspaceKey !== workspaceKey) return null
  const { workspaceKey: _workspaceKey, ...shown } = stamp
  return shown
}
