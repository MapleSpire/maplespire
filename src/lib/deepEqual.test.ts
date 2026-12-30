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

import { expect, it } from 'vitest'
import { deepEqual } from './deepEqual'

it('compares plain snapshots independent of field order and omitted optional values', () => {
  const a = [{ id: 'a', position: { x: 1, y: 2 }, label: undefined }]
  const b = [{ position: { y: 2, x: 1 }, id: 'a' }]
  expect(deepEqual(a, b)).toBe(true)
  expect(deepEqual(a, [])).toBe(false)
  expect(deepEqual(a, { 0: a[0] })).toBe(false)
  b[0].position.y++
  expect(deepEqual(a, b)).toBe(false)
  expect(deepEqual(['a', 'b'], ['b', 'a'])).toBe(false)
  expect(deepEqual({ label: null }, {})).toBe(false)
})
