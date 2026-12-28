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
/**
 * « espace entreprise » is offered at creation to a PLATFORM ADMIN
 * only (operator decision, D57/D79), and it is asked for only when the human
 * ticked it. The real gesture runs in `e2e/boot/summary-born-workspace.spec.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { WorkspaceMenu } from './WorkspaceMenu'
import { OrgSwitcherMenu } from './OrgSwitcherMenu'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useAuthStore } from '../../stores/authStore'
import { useModelStore } from '../../stores/modelStore'
import { DEFAULT_VERSION_UNCONFIRMED } from '../../lib/landscapes/api'

const newLandscape = vi.fn(async () => ({ landscapeId: 'new', versionId: 'current' }))

function signIn(isPlatformAdmin: boolean) {
  useAuthStore.setState({
    user: { id: 'u', email: 'u@x', name: 'U', isPlatformAdmin } as never,
  })
}

beforeEach(() => {
  useModelStore.setState({ workspaceReadOnly: false })
  useWorkspaceStore.setState({
    landscapes: [], busy: false, error: null, loading: false, bornPending: null, bornRefused: null,
    load: vi.fn(async () => undefined),
    newLandscape,
  } as never)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

function openLandscapes() {
  render(<WorkspaceMenu onClose={() => undefined} />)
  fireEvent.click(screen.getByTestId('workspace-landscapes'))
}

describe('WorkspaceMenu — a change of default version that could not be confirmed', () => {
  it('says so in words, never with the code', () => {
    signIn(false)
    render(<WorkspaceMenu onClose={() => undefined} />)
    fireEvent.click(screen.getByTestId('workspace-versions'))
    act(() => useWorkspaceStore.setState({ error: DEFAULT_VERSION_UNCONFIRMED }))
    expect(screen.getByTestId('workspace-error').textContent).toMatch(/could not be confirmed/)
  })
})

describe('the version named for a tab held on the previous default', () => {
  const version = (id: string, label: string) => ({ id, label, createdAt: '2026-12-16T00:00:00Z' })
  it.each([['WorkspaceMenu', <WorkspaceMenu onClose={() => undefined} />], ['OrgSwitcherMenu', <OrgSwitcherMenu />]])(
    '%s names the version the tab is on, never as the default', (_name, menu) => {
      signIn(false)
      useWorkspaceStore.setState({
        ref: { landscapeId: 'L1', versionId: 'current' },
        landscapes: [{ id: 'L1', name: 'Mine', defaultVersionId: 'V2', versions: [version('V1', 'Old one'), version('V2', 'New one')] }],
      } as never)
      const rendered = render(menu)
      // The menu lists every version: only its heading names the tab's.
      const container = screen.queryByTestId('workspace-active-version') ?? rendered.container
      expect(container.textContent).toContain('New one · default')
      act(() => useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'server-unreachable'))
      expect(container.textContent).toContain('Old one')
      expect(container.textContent).not.toMatch(/New one|· default/)
      // It followed: the new one is the default.
      act(() => useAutomergeStatus.getState().clearRepointWait())
      expect(container.textContent).toContain('New one · default')
      expect(container.textContent).not.toContain('Old one')
      // The default came back instead: the list the bridge reads again says so.
      act(() => useWorkspaceStore.setState({
        landscapes: useWorkspaceStore.getState().landscapes.map((l) => ({ ...l, defaultVersionId: 'V1' })),
      }))
      expect(container.textContent).toContain('Old one · default')
      expect(container.textContent).not.toContain('New one')
    })
})

describe('WorkspaceMenu — enterprise workspace at creation', () => {
  it('is not offered to a user who is not a platform admin (an org admin included)', () => {
    signIn(false)
    openLandscapes()
    expect(screen.getByTestId('new-landscape-name')).toBeTruthy()
    expect(screen.queryByTestId('new-landscape-summary')).toBeNull()
  })

  it('is offered to a platform admin, unticked by default', async () => {
    signIn(true)
    openLandscapes()
    const box = screen.getByTestId('new-landscape-summary') as HTMLInputElement
    expect(box.checked).toBe(false)
    fireEvent.change(screen.getByTestId('new-landscape-name'), { target: { value: 'Plain' } })
    fireEvent.click(screen.getByTestId('new-landscape-add'))
    await waitFor(() => expect(newLandscape).toHaveBeenCalledWith('Plain', undefined))
  })

  it('asks for summary only when ticked', async () => {
    signIn(true)
    openLandscapes()
    fireEvent.click(screen.getByTestId('new-landscape-summary'))
    fireEvent.change(screen.getByTestId('new-landscape-name'), { target: { value: 'Entreprise' } })
    fireEvent.click(screen.getByTestId('new-landscape-add'))
    await waitFor(() => expect(newLandscape).toHaveBeenCalledWith('Entreprise', { summary: true }))
  })

  it('the born-summary promotion: a landscape whose promotion is owed is listed « Preparing… » and cannot be opened', () => {
    signIn(true)
    const switchTo = vi.fn(async () => undefined)
    useWorkspaceStore.setState({
      switchTo,
      bornPending: { landscapeId: 'ent', name: 'Entreprise', fromRef: { landscapeId: 'home', versionId: 'current' } },
      landscapes: [
        { id: 'home', name: 'Home', defaultVersionId: 'hv', createdAt: '', versions: [{ id: 'hv', landscapeId: 'home', label: 'Main', rootUrl: 'a', parentVersionId: null, status: 'active', createdAt: '' }] },
        { id: 'ent', name: 'Entreprise', defaultVersionId: 'ev', createdAt: '', versions: [{ id: 'ev', landscapeId: 'ent', label: 'Main', rootUrl: '', parentVersionId: null, status: 'preparing', summaryBirth: { state: 'pending' }, createdAt: '' }] },
      ],
    } as never)
    openLandscapes()
    expect(screen.getByTestId('landscape-preparing-ent').textContent).toContain('Preparing')
    expect(screen.queryByTestId('landscape-preparing-home')).toBeNull()
    const row = screen.getByTestId('landscape-row-ent').querySelector('[data-testid="landscape-switch"]') as HTMLButtonElement
    expect(row.disabled).toBe(true)
    fireEvent.click(row)
    expect(switchTo).not.toHaveBeenCalled()
    expect(screen.getByTestId('new-landscape-summary-preparing').textContent).toContain('Entreprise')
  })

  it('the born-summary promotion: says when an enterprise workspace ended ordinary, with the reason', () => {
    signIn(true)
    useWorkspaceStore.setState({ bornRefused: { name: 'Entreprise', failed: false, reason: 'refused: fsck-not-clean' } } as never)
    openLandscapes()
    const text = screen.getByTestId('new-landscape-summary-refused').textContent ?? ''
    expect(text).toContain('ORDINARY')
    expect(text).toContain('fsck-not-clean')
    expect(text).toContain('refused')
  })

  it('the born-summary promotion: the enterprise choice is not carried over to the next creation', async () => {
    signIn(true)
    newLandscape.mockResolvedValueOnce(null as never)
    openLandscapes()
    fireEvent.click(screen.getByTestId('new-landscape-summary'))
    fireEvent.change(screen.getByTestId('new-landscape-name'), { target: { value: 'Entreprise' } })
    fireEvent.click(screen.getByTestId('new-landscape-add'))
    await waitFor(() => expect((screen.getByTestId('new-landscape-summary') as HTMLInputElement).checked).toBe(false))
  })

  it('keeps the server\'s refusal on screen', () => {
    signIn(true)
    useWorkspaceStore.setState({ error: 'created as an ORDINARY workspace' })
    openLandscapes()
    expect(screen.getByTestId('new-landscape-error').textContent).toContain('ORDINARY')
    expect(screen.queryByTestId('workspace-error'), 'said once').toBeNull()
  })

  it('shows a version\'s failure under the versions, not under the landscapes', async () => {
    signIn(false)
    useWorkspaceStore.setState({
      ref: { landscapeId: 'L1', versionId: 'current' },
      landscapes: [{ id: 'L1', name: 'Mine', defaultVersionId: 'V1', versions: [{ id: 'V1', label: 'Main', createdAt: '2026-12-16T00:00:00Z' }] }],
      newVersion: vi.fn(async () => { useWorkspaceStore.setState({ error: 'The label is taken' }); return null }),
    } as never)
    render(<WorkspaceMenu onClose={() => undefined} />)
    fireEvent.change(screen.getByTestId('new-version-label'), { target: { value: 'Main' } })
    fireEvent.click(screen.getByTestId('new-version-add'))
    await waitFor(() => expect(screen.getByTestId('workspace-error').textContent).toBe('The label is taken'))
    expect(screen.queryByTestId('new-landscape-error')).toBeNull()
  })
})
