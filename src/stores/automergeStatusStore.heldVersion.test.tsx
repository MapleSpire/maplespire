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

import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useAutomergeStatus, useHeldVersionId } from './automergeStatusStore'

/** What the menus name instead of the default while a tab is held on V1. */
describe('the version a tab is held on', () => {
  beforeEach(() => {
    useAutomergeStatus.getState().beginWorkspaceSwitch()
    useAutomergeStatus.getState().noteWorkspacePinnedAfterRepoint({ landscapeId: 'L1', versionId: 'V1' }, 'server-unreachable')
  })
  afterEach(() => {
    cleanup()
    useAutomergeStatus.getState().beginWorkspaceSwitch()
  })

  const held = (ref: { landscapeId: string; versionId: string }) => renderHook(() => useHeldVersionId(ref)).result.current

  it('is named for the default address of that landscape', () => {
    expect(held({ landscapeId: 'L1', versionId: 'current' })).toBe('V1')
  })

  it('is not named for an address that pins a version: that one says where it is', () => {
    expect(held({ landscapeId: 'L1', versionId: 'V2' })).toBeNull()
  })

  it('is not named for another landscape', () => {
    expect(held({ landscapeId: 'L2', versionId: 'current' })).toBeNull()
  })

  it('a workspace switch forgets the hold and its notice: the next session decides', () => {
    expect(useAutomergeStatus.getState().workspaceRepointNotice, 'void-run guard').not.toBeNull()
    useAutomergeStatus.getState().beginWorkspaceSwitch()
    expect(useAutomergeStatus.getState()).toMatchObject({ workspaceRepointNotice: null, heldVersion: null })
    expect(held({ landscapeId: 'L1', versionId: 'current' })).toBeNull()
  })
})
