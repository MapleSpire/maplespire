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
 * The parser of `maplespire.workspace-repointed` and its one undelivered
 * slot. The frame's round trip from the server's encoder, and the previous
 * client's path, are in repointAnnouncement.conformance.test.ts. These cases
 * were added on 2026-12-20, for mutants found
 * alive in that file.
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  __resetRepointAnnouncementsForTest,
  installRepointAnnouncementHandler,
  noteRepointAnnouncement,
  parseRepointAnnouncementFrame,
  WORKSPACE_REPOINTED_TYPE,
} from './repointAnnouncement'

describe('the repoint announcement parser and slot', () => {
  afterEach(() => __resetRepointAnnouncementsForTest())
  const frame = { type: WORKSPACE_REPOINTED_TYPE, landscapeId: 'L1', previousVersionId: 'V1', versionId: 'V2' }

  it('reads settleMs 0 as a window of zero, not as the default', () => {
    expect(parseRepointAnnouncementFrame({ ...frame, settleMs: 0 }, 1_000)?.settlesAt).toBe(1_000)
  })

  it('reads an infinite settleMs as the default window, not the cap', () => {
    expect(parseRepointAnnouncementFrame({ ...frame, settleMs: Number.POSITIVE_INFINITY }, 0)?.settlesAt).toBe(6_000)
  })

  it('refuses an empty landscapeId', () => {
    expect(parseRepointAnnouncementFrame({ ...frame, landscapeId: '', settleMs: 6_000 })).toBeNull()
  })

  it('hands a delivered announcement to no later handler', () => {
    const first: string[] = []
    const second: string[] = []
    const uninstall = installRepointAnnouncementHandler((a) => first.push(a.versionId))
    noteRepointAnnouncement({ landscapeId: 'L1', previousVersionId: 'V1', versionId: 'V2', settlesAt: 0 }, {})
    uninstall()
    installRepointAnnouncementHandler((a) => second.push(a.versionId))
    expect(first).toEqual(['V2'])
    expect(second).toEqual([])
  })
})
