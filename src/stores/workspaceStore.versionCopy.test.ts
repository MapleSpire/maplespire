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
 * the copy of a summary workspace comes back `preparing`. The store
 * must NOT switch into it (its root does not exist yet), must refuse a switch
 * to it while it prepares (or after it failed), and keeps re-reading the list
 * until it is published.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { switchWorkspace } from '../lib/automerge/switchWorkspace'
import * as api from '../lib/landscapes/api'
import { PREPARING_POLL_MS, useWorkspaceStore } from './workspaceStore'
import { versionUnavailable } from '../lib/landscapes/versionStatus'

vi.mock('../lib/automerge/switchWorkspace', () => ({
  switchWorkspace: vi.fn(async () => undefined),
  reloadWorkspace: vi.fn(async () => undefined),
}))
vi.mock('../lib/appNavigate', () => ({ navigateToWorkspaceRef: vi.fn(async () => undefined) }))
vi.mock('../lib/landscapes/api', () => ({
  listLandscapes: vi.fn(),
  createVersion: vi.fn(),
}))

const landscape = (status: string) => [{
  id: 'ls', name: 'L', defaultVersionId: 'main', createdAt: '',
  versions: [
    { id: 'main', landscapeId: 'ls', label: 'Main', rootUrl: 'automerge:a', parentVersionId: null, status: 'active', createdAt: '' },
    { id: 'copy', landscapeId: 'ls', label: 'Main copy', rootUrl: 'automerge:b', parentVersionId: 'main', status, createdAt: '' },
  ],
}]

describe('the copy of a summary workspace in the workspace store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(switchWorkspace).mockClear()
    useWorkspaceStore.setState({ busy: false, error: null, preparingNotice: null, landscapes: [] })
  })
  afterEach(() => { vi.useRealTimers() })

  it('a PREPARING copy is not switched into; the notice names it; the list is re-read until it is published', async () => {
    vi.mocked(api.createVersion).mockResolvedValue({
      id: 'copy', landscapeId: 'ls', label: 'Main copy', rootUrl: 'automerge:b', parentVersionId: 'main', status: 'preparing', createdAt: '',
    })
    vi.mocked(api.listLandscapes).mockResolvedValue(landscape('preparing'))
    const landed = await useWorkspaceStore.getState().newVersion('ls', 'Main copy', 'main')
    expect(landed).toBeNull()
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().preparingNotice).toBe('Main copy')
    expect(useWorkspaceStore.getState().busy).toBe(false)
    // Published meanwhile: the next poll clears the notice.
    vi.mocked(api.listLandscapes).mockResolvedValue(landscape('active'))
    const calls = vi.mocked(api.listLandscapes).mock.calls.length
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(vi.mocked(api.listLandscapes).mock.calls.length).toBe(calls + 1)
    expect(useWorkspaceStore.getState().preparingNotice).toBeNull()
  })

  it('a switch to a preparing or failed copy is refused before anything is torn down', async () => {
    for (const status of ['preparing', 'copy-failed']) {
      useWorkspaceStore.setState({ landscapes: landscape(status), error: null, busy: false })
      await useWorkspaceStore.getState().switchTo('ls', 'copy')
      expect(switchWorkspace).not.toHaveBeenCalled()
      expect(useWorkspaceStore.getState().error).toBe(status === 'preparing' ? 'version-preparing' : 'version-copy-failed')
    }
  })

  it('an active version is not unavailable; absent status (older servers) reads active', () => {
    expect(versionUnavailable({ status: 'active' })).toBeNull()
    expect(versionUnavailable({})).toBeNull()
    expect(versionUnavailable({ status: 'preparing' })).toBe('preparing')
    expect(versionUnavailable({ status: 'copy-failed' })).toBe('copy-failed')
  })
})
