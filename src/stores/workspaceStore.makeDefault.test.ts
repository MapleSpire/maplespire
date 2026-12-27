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
 * "Make default" refused by the server: a 503 does not say whether the change
 * was applied, so the store keeps a message AND shows the list as it is now.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_VERSION_UNCONFIRMED } from '../lib/landscapes/api'
import { useWorkspaceStore } from './workspaceStore'

vi.mock('../lib/automerge/switchWorkspace', () => ({
  switchWorkspace: vi.fn(async () => undefined),
  reloadWorkspace: vi.fn(async () => undefined),
}))
vi.mock('../lib/appNavigate', () => ({ navigateToWorkspaceRef: vi.fn(async () => undefined) }))

const list = (defaultVersionId: string) => ({ landscapes: [{ id: 'ls', name: 'L', defaultVersionId, createdAt: '', versions: [] }] })

describe('makeDefault, refused', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  for (const [status, body, error] of [
    [503, { error: 'workspace owner unavailable', retryable: true }, DEFAULT_VERSION_UNCONFIRMED],
    [502, { error: 'the answer was lost', retryable: false, outcome: 'unknown' }, DEFAULT_VERSION_UNCONFIRMED],
    [504, { error: 'the answer was lost', retryable: false, outcome: 'unknown' }, DEFAULT_VERSION_UNCONFIRMED],
    [404, { error: 'Version not found in landscape' }, 'Version not found in landscape'],
  ] as const) {
    it(`${status}: keeps « ${error} » and the list the server has now`, async () => {
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'PUT'
        ? Response.json(body, { status }) : Response.json(list('v2')))))
      useWorkspaceStore.setState({ busy: false, error: null, landscapes: list('v1').landscapes })
      await useWorkspaceStore.getState().makeDefault('ls', 'v2')
      const { error: shown, busy, landscapes } = useWorkspaceStore.getState()
      expect({ shown, busy, current: landscapes[0]?.defaultVersionId }).toEqual({ shown: error, busy: false, current: 'v2' })
    })
  }
})
