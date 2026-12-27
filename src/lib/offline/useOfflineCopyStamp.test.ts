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

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { DEFAULT_WORKSPACE_REF, setActiveWorkspaceRef } from '../automerge/workspace'

const mocks = vi.hoisted(() => ({ storageStatus: vi.fn(), tier: vi.fn() }))
vi.mock('../modelQuery/workerClient', () => ({ getModelReadCacheWorker: () => ({ storageStatus: mocks.storageStatus }) }))
vi.mock('../modelQuery/tierFlag', () => ({ isServerReadModelEnabled: mocks.tier }))

import { useOfflineCopyStamp } from './useOfflineCopyStamp'

/**
 * the Model Objects / Model Connections banner's stamp —
 * shown only for a page the COMPLETE copy answered under the server tier, and
 * only for the workspace on screen.
 */
describe('useOfflineCopyStamp', () => {
  beforeEach(() => {
    setActiveWorkspaceRef({ landscapeId: 'L', versionId: 'V' })
    mocks.tier.mockReturnValue(true)
    mocks.storageStatus.mockImplementation(async ({ workspaceKey }: { workspaceKey: string }) => [{
      workspaceKey, coverage: 'full', activeGeneration: workspaceKey === 'L/V' ? 42 : 7, completedAt: 1_000,
    }])
  })

  afterEach(() => {
    setActiveWorkspaceRef(DEFAULT_WORKSPACE_REF)
    vi.clearAllMocks()
  })

  it('a page from the complete copy, server tier on: the copy’s generation and date', async () => {
    const { result } = renderHook(() => useOfflineCopyStamp('full'))
    await waitFor(() => expect(result.current).toEqual({ generation: 42, completedAt: 1_000 }))
    expect(mocks.storageStatus).toHaveBeenCalledWith({ workspaceKey: 'L/V' })
  })

  it('an outdated copy says so, under the generation it was downloaded at', async () => {
    mocks.storageStatus.mockResolvedValue([{
      coverage: 'full', activeGeneration: 901, lineage: { activeGeneration: 901, downloadedGeneration: 500, outdatedSince: 5 },
    }])
    const { result } = renderHook(() => useOfflineCopyStamp('full'))
    await waitFor(() => expect(result.current).toEqual({ generation: 500, outdated: true }))
  })

  it('nothing for a working set, a server page (no coverage), or off the server tier', async () => {
    for (const coverage of ['working-set', undefined] as const) {
      const { result } = renderHook(() => useOfflineCopyStamp(coverage))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(result.current).toBeNull()
    }
    mocks.tier.mockReturnValue(false)
    const { result } = renderHook(() => useOfflineCopyStamp('full'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(result.current).toBeNull()
  })

  it('nothing when the stored copy is no longer complete, whatever the page says', async () => {
    mocks.storageStatus.mockResolvedValue([{ coverage: 'working-set', activeGeneration: 42 }])
    const { result } = renderHook(() => useOfflineCopyStamp('full'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(result.current).toBeNull()
  })

  it('a workspace switch never shows the previous workspace’s stamp', async () => {
    const { result, rerender } = renderHook(() => useOfflineCopyStamp('full'))
    await waitFor(() => expect(result.current?.generation).toBe(42))
    setActiveWorkspaceRef({ landscapeId: 'M', versionId: 'W' })
    rerender()
    expect(result.current).toBeNull()
    await waitFor(() => expect(result.current?.generation).toBe(7))
  })
})
