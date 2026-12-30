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
import { normalizeProfileLocale, PROFILE_LOCALES } from './profileLocale.js'

describe('profile language preference', () => {
  it.each(PROFILE_LOCALES)('accepts %s as a canonical base code', (code) => {
    expect(normalizeProfileLocale(` ${code.toUpperCase()} `)).toBe(code)
  })

  it('distinguishes an omitted preference from an explicit reset', () => {
    expect(normalizeProfileLocale(undefined)).toBeUndefined()
    for (const value of [null, '', '  ']) expect(normalizeProfileLocale(value)).toBeNull()
  })

  it.each(['xx', 'en-US', 'zh-Hans', 'english', 'constructor', 42, {}, ['fr']])('rejects %j', (value) => {
    expect(() => normalizeProfileLocale(value)).toThrow('locale')
  })
})
