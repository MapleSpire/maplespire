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
import { graffitiSkin } from '../../themes/graffiti/light'
import { graffitiSkinDark } from '../../themes/graffiti/dark'
import { skyTheme } from '../sky/paints'
import { penLabel } from './sketch'

describe('Street Sketch', () => {
  it('uses the hand-drawn district for both palettes', () => {
    for (const skin of [graffitiSkin, graffitiSkinDark]) {
      const board = skin.three!.board!
      expect(board.home).toBe('sky')
      expect(skyTheme(board.scenery)).toBe(3)
    }
  })

  it('keeps the pen stroke centered when a short cable swaps in a narrower label', () => {
    const material = new THREE.MeshStandardMaterial()
    const resize = penLabel(material, false, 180, 18)
    const shader = { uniforms: {}, vertexShader: '', fragmentShader: '' } as THREE.WebGLProgramParametersWithUniforms
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer)
    const bounds = shader.uniforms.pageBounds.value
    resize(84)
    expect(bounds.toArray()).toEqual([90, 9, 42, 9])
    resize(84, 14)
    expect(bounds.toArray()).toEqual([90, 9, 42, 7])
    resize(180)
    expect(bounds.toArray()).toEqual([90, 9, 90, 9])
    material.dispose()
  })
})
