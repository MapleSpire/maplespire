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
import { Matrix4, Vector3 } from 'three'
import { neonDistrict } from './neonDistrict'

describe('Neon City', () => {
  it('keeps every building outside the board, including compact and long campuses', () => {
    for (const [w,h] of [[340, 260], [2350, 1470], [16800, 1320]]) {
      const time = { value: 0 }
      const district = neonDistrict(w, h, 42, true, time)
      const m = new Matrix4()
      const p = new Vector3()
      const size = new Vector3()
      let clearance = Infinity
      for (let i = 0; i < district.count; i++) {
        district.getMatrixAt(i, m)
        p.setFromMatrixPosition(m)
        size.setFromMatrixScale(m)
        const rotated = Math.abs(m.elements[0]) < .01
        const dx = Math.abs(p.x) - (w + (rotated ? size.z : size.x)) / 2
        const dz = Math.abs(p.z) - (h + (rotated ? size.x : size.z)) / 2
        clearance = Math.min(clearance, Math.max(dx, dz))
      }
      expect(clearance).toBeGreaterThan(0)
      expect(district.material.uniforms.uSeconds).toBeDefined()
      expect(district.material.uniforms.uSeconds).toBe(time)
      expect(district.count).toBeLessThan(6500)
      expect(district.geometry.getAttribute('block').count).toBe(district.count)
      district.geometry.dispose()
      district.material.dispose()
      district.dispose()
    }
  })
})
