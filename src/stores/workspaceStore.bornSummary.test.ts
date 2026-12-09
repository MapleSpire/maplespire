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
 * an « espace entreprise » comes back from its creation with its
 * default version `preparing` — the owner cell promotes it asynchronously. The
 * store must not switch into it, must refuse a switch to it (by `current` too),
 * re-reads the list until it is ready, then ENTERS it if the user is still
 * where they asked from, or says why it ended ordinary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { switchWorkspace } from '../lib/automerge/switchWorkspace'
import * as api from '../lib/landscapes/api'
import { setActiveWorkspaceRef } from '../lib/automerge/workspace'
import { PREPARING_POLL_MS, useWorkspaceStore } from './workspaceStore'

vi.mock('../lib/automerge/switchWorkspace', () => ({
  switchWorkspace: vi.fn(async (ref: { landscapeId: string; versionId: string }) => {
    const { setActiveWorkspaceRef: setRef } = await import('../lib/automerge/workspace')
    setRef(ref)
  }),
  reloadWorkspace: vi.fn(async () => undefined),
}))
vi.mock('../lib/appNavigate', () => ({ navigateToWorkspaceRef: vi.fn(async () => undefined) }))
vi.mock('../lib/landscapes/api', () => ({
  listLandscapes: vi.fn(),
  createLandscape: vi.fn(),
}))

const HOME = { landscapeId: 'home', versionId: 'current' }

function born(status: string, summaryBirth?: api.VersionInfo['summaryBirth']): api.LandscapeInfo {
  return {
    id: 'ent', name: 'Entreprise', defaultVersionId: 'main', createdAt: '',
    versions: [{ id: 'main', landscapeId: 'ent', label: 'Main', rootUrl: '', parentVersionId: null, status, createdAt: '', ...(summaryBirth ? { summaryBirth } : {}) }],
  }
}
const home: api.LandscapeInfo = {
  id: 'home', name: 'Home', defaultVersionId: 'hv', createdAt: '',
  versions: [{ id: 'hv', landscapeId: 'home', label: 'Main', rootUrl: 'automerge:h', parentVersionId: null, status: 'active', createdAt: '' }],
}

describe('a born-summary landscape in the workspace store', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(switchWorkspace).mockClear()
    setActiveWorkspaceRef(HOME)
    useWorkspaceStore.setState({ busy: false, error: null, preparingNotice: null, bornPending: null, bornRefused: null, landscapes: [], ref: HOME })
  })
  afterEach(() => { vi.useRealTimers() })

  it('is not entered while preparing; the list is re-read; once ready it is ENTERED', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    const landed = await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    expect(landed).toBeNull()
    expect(api.createLandscape).toHaveBeenCalledWith('Entreprise', { summary: true })
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState()).toMatchObject({ busy: false, bornPending: { landscapeId: 'ent', name: 'Entreprise' } })
    // Still preparing at the next poll: nothing moves.
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    // Promoted by its owner meanwhile.
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'applied' })])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).toHaveBeenCalledWith({ landscapeId: 'ent', versionId: 'current' })
    expect(useWorkspaceStore.getState()).toMatchObject({ bornPending: null, busy: false, ref: { landscapeId: 'ent', versionId: 'current' } })
  })

  it('keeps watching through a server outage (a cell restarting) and enters it once ready', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    vi.mocked(api.listLandscapes).mockRejectedValue(new Error('list landscapes failed: HTTP 502'))
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(useWorkspaceStore.getState().error).toContain('502')
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'applied' })])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).toHaveBeenCalledWith({ landscapeId: 'ent', versionId: 'current' })
    expect(useWorkspaceStore.getState().error).toBeNull()
  })

  it('a refused birth is SAID (the landscape exists, ordinary) and nothing is entered', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'refused', reason: 'refused: fsck-not-clean' })])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    const { bornRefused, bornPending } = useWorkspaceStore.getState()
    expect(bornPending).toBeNull()
    expect(bornRefused).toEqual({ name: 'Entreprise', failed: false, reason: 'refused: fsck-not-clean' })
    // A later re-read (another copy still preparing) does not erase it.
    await useWorkspaceStore.getState().load()
    expect(useWorkspaceStore.getState().bornRefused).not.toBeNull()
  })

  it('a FAILED birth is said too, never entered as if it were summary', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'failed', reason: 'gave up' })])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().bornRefused).toEqual({ name: 'Entreprise', failed: true, reason: 'gave up' })
  })

  it('a birth the server already answers REFUSED is not entered either', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('active', { state: 'refused', reason: 'refused: peers-connected' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'refused', reason: 'refused: peers-connected' })])
    expect(await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })).toBeNull()
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().bornRefused).toMatchObject({ failed: false })
  })

  it('ready while another switch is running: kept, and entered at the next look', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'applied' })])
    useWorkspaceStore.setState({ busy: true })
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().bornPending).not.toBeNull()
    useWorkspaceStore.setState({ busy: false })
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).toHaveBeenCalledWith({ landscapeId: 'ent', versionId: 'current' })
  })

  it('a landscape deleted while it prepared drops the wait; the DEFAULT version is the one read', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    // A second, ACTIVE version listed first: the default one still prepares.
    const two = born('preparing', { state: 'pending' })
    two.versions.unshift({ id: 'other', landscapeId: 'ent', label: 'Other', rootUrl: 'automerge:o', parentVersionId: null, status: 'active', createdAt: '' })
    vi.mocked(api.listLandscapes).mockResolvedValue([home, two])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().bornPending).not.toBeNull()
    vi.mocked(api.listLandscapes).mockResolvedValue([home])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(useWorkspaceStore.getState().bornPending).toBeNull()
  })

  it('a user who moved elsewhere meanwhile is NOT yanked into it', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue(born('preparing', { state: 'pending' }))
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('preparing', { state: 'pending' })])
    await useWorkspaceStore.getState().newLandscape('Entreprise', { summary: true })
    setActiveWorkspaceRef({ landscapeId: 'home', versionId: 'hv' })
    vi.mocked(api.listLandscapes).mockResolvedValue([home, born('active', { state: 'applied' })])
    await vi.advanceTimersByTimeAsync(PREPARING_POLL_MS + 10)
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().bornPending).toBeNull()
  })

  it('a switch to it — by `current` — is refused while it prepares', async () => {
    useWorkspaceStore.setState({ landscapes: [home, born('preparing', { state: 'pending' })] })
    await useWorkspaceStore.getState().switchTo('ent', 'current')
    expect(switchWorkspace).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().error).toBe('version-preparing')
  })

  it('an ordinary creation is still entered at once', async () => {
    vi.mocked(api.createLandscape).mockResolvedValue({ ...born('active'), id: 'plain' })
    vi.mocked(api.listLandscapes).mockResolvedValue([home])
    const landed = await useWorkspaceStore.getState().newLandscape('Plain')
    expect(landed).toEqual({ landscapeId: 'plain', versionId: 'current' })
    expect(switchWorkspace).toHaveBeenCalledWith({ landscapeId: 'plain', versionId: 'current' })
  })
})
