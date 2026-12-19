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

import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { graffitiSkin } from '../../skins/graffitiSkin'
import { graffitiSkinDark } from '../../skins/graffitiSkinDark'
import { themeFor3d } from '../../plugins/theme3d'
import { resolve3dPalette } from '../palette'
import { CITY_SUN, cityLighting } from '../decor/cityShade'
import { penLabel } from './sketch'

describe('Street Sketch', () => {
  it('keeps the paper lighting on the city with either ink palette', () => {
    for (const skin of [graffitiSkin, graffitiSkinDark]) {
      const lighting = themeFor3d(skin)!.environment!.lighting!
      const town = cityLighting(lighting, resolve3dPalette(skin), true)
      expect(town.sun).toEqual({ ...lighting.sun, ...CITY_SUN })
      expect(town.ambient).toEqual(lighting.ambient)
    }
  })

  it('keeps the pen stroke centered when a short cable swaps in a narrower label', () => {
    const material = new THREE.MeshStandardMaterial()
    const resize = penLabel(material, false, 180, 18)
    const shader = { uniforms: {}, vertexShader: '', fragmentShader: '' } as THREE.WebGLProgramParametersWithUniforms
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
    const bounds = shader.uniforms.pageBounds.value
    resize(84)
    expect(bounds.toArray()).toEqual([90, 9, 42])
    resize(180)
    expect(bounds.toArray()).toEqual([90, 9, 90])
    material.dispose()
  })
})
