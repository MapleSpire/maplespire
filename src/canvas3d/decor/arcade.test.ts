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
import { arcadeTown } from './arcade'

it('shares an arcade layout across appearances and leaves interaction on the loose tiles', () => {
  const clock = { value: 12 }
  const day = arcadeTown(1300, 750, 33, false, clock)
  const night = arcadeTown(1300, 750, 33, true, clock)
  expect(day.instanceMatrix.array).toEqual(night.instanceMatrix.array)
  expect(night.material.uniforms.uNight.value).toBe(1)
  expect(day.material.uniforms.uNight.value).toBe(0)
  for (const mesh of [day,night]) {
    expect(mesh.material.uniforms.uSeconds).toBe(clock)
    expect(mesh.userData.pick).toBeUndefined()
    expect(mesh.count).toBeLessThan(3000)
    expect(mesh.geometry.getAttribute('block').count).toBe(mesh.count)
    mesh.geometry.dispose()
    mesh.material.dispose()
    mesh.dispose()
  }
})
