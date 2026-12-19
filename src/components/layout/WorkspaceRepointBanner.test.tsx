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
 * Which reason the banner states. The bridge tests assert
 * `workspaceRepointNotice.reason`; nothing else read it at unit level, so a
 * banner that always said "unsaved work" passed every unit test while a
 * fallback session told the user something false (QA lens, 2026-10-29).
 */

// @vitest-environment jsdom

import { fireEvent, render, screen, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { WorkspaceRepointBanner } from './WorkspaceRepointBanner'
import { reloadWorkspace } from '../../lib/automerge/switchWorkspace'
import { followNewDefaultNow } from '../../lib/automerge/repointFollower'

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../../lib/automerge/switchWorkspace', () => ({ reloadWorkspace: vi.fn(async () => undefined) }))
vi.mock('../../lib/automerge/repointFollower', () => ({ followNewDefaultNow: vi.fn(() => true) }))

describe('WorkspaceRepointBanner — the reason it states', () => {
  const workspaceSnapshot = useWorkspaceStore.getState()

  beforeEach(() => {
    useWorkspaceStore.setState({ ref: { landscapeId: 'L1', versionId: 'current' } })
  })

  afterEach(() => {
    cleanup()
    useAutomergeStatus.setState({ workspaceRepointNotice: null, heldVersion: null })
    useWorkspaceStore.setState({ ...workspaceSnapshot })
  })

  it('a boot-fallback hold says so, and exposes the reason', () => {
    useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'boot-fallback')
    render(<WorkspaceRepointBanner />)
    const banner = screen.getByTestId('workspace-repoint-banner')
    expect(banner.getAttribute('data-reason')).toBe('boot-fallback')
    expect(banner.textContent).toContain('workspace.repointed.messageBootFallback')
  })

  it('a tab waiting for the server says so; its button asks at once and keeps the notice', () => {
    useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'server-unreachable')
    render(<WorkspaceRepointBanner />)
    expect(screen.getByTestId('workspace-repoint-banner').textContent).toContain('workspace.repointed.messageServerUnreachable')
    fireEvent.click(screen.getByTestId('workspace-repoint-follow'))
    expect(followNewDefaultNow).toHaveBeenCalledTimes(1)
    expect(reloadWorkspace).not.toHaveBeenCalled()
    expect(screen.queryByTestId('workspace-repoint-banner')).not.toBeNull()
  })

  it.each(['boot-fallback', 'server-unreachable'] as const)('never cuts its sentence, whose end says where the changes go: %s', (reason) => {
    useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, reason)
    render(<WorkspaceRepointBanner />)
    // jsdom has no layout: e2e/two-cells/default-version.spec.ts measures it.
    expect(screen.getByTestId('workspace-repoint-message').className).not.toMatch(/truncate|line-clamp|nowrap/)
    expect(screen.getByTestId('workspace-repoint-banner').className).not.toMatch(/(^| )(fixed|h-9)( |$)/)
  })

  it('its button loads again when the page was reloaded during the wait and its socket has not spoken', () => {
    vi.mocked(followNewDefaultNow).mockReturnValueOnce(false)
    useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'server-unreachable')
    render(<WorkspaceRepointBanner />)
    fireEvent.click(screen.getByTestId('workspace-repoint-follow'))
    expect(reloadWorkspace).toHaveBeenCalledTimes(1)
  })

  it('closing the notice of a hold does not make the old version the default again', () => {
    const { noteWorkspacePinnedAfterRepoint, dismissWorkspaceRepointNotice, clearRepointWait } = useAutomergeStatus.getState()
    noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'boot-fallback')
    dismissWorkspaceRepointNotice()
    clearRepointWait()
    expect(useAutomergeStatus.getState().heldVersion?.versionId).toBe('V1')
  })
})
