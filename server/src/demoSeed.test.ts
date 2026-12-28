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

import { describe, expect, it } from 'vitest'
import { defaultWorkspaceContent } from './demoSeed.js'
import { DEMO_SEED } from './demoSeed.gen.js'

describe('defaultWorkspaceContent', () => {
  const migrated = { model: { groups: { g: { id: 'g' } } }, diagrams: [] }

  it('takes the migrated content whatever the demo setting', () => {
    expect(defaultWorkspaceContent(migrated, true)).toBe(migrated)
    expect(defaultWorkspaceContent(migrated, false)).toBe(migrated)
  })

  it('without a migration, takes the demo only when it is on', () => {
    expect(defaultWorkspaceContent(null, true)).toBe(DEMO_SEED)
    expect(defaultWorkspaceContent(null, false)).toBeUndefined()
  })
})
