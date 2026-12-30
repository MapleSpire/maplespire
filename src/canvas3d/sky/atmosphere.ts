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
import type { QualityTier } from '../lit/post'
import { createArcade } from './arcade'
import { createRain } from './neon/rain'
import { createStreetMirror } from './neon/wetStreet'
import { sequence } from './sequence'
import type { panoramaFrame, SkyShot } from './shot'

const quality = {
  low: { drops: 4000, reflection: 480 },
  medium: { drops: 8000, reflection: 720 },
  high: { drops: 12800, reflection: 960 },
} satisfies Record<QualityTier, { drops: number; reflection: number }>

/** Objects that need the board's depth buffer, unlike the distant landscape.
 * Allocate on first use and keep their resources until the stage closes. */
export function createAtmosphere(scene: THREE.Scene, camera: THREE.PerspectiveCamera,
  shared: Record<string, THREE.IUniform>, tile: THREE.Texture, tier: QualityTier) {
  const { drops, reflection } = quality[tier]
  const mirror = createStreetMirror(tile, reflection)
  let rain: ReturnType<typeof createRain> | undefined
  let arcade: ReturnType<typeof createArcade> | undefined

  function prepare(renderer: Parameters<typeof mirror.draw>[0], at: SkyShot | null, distance: number,
    buffer: { width: number; height: number }, frame: ReturnType<typeof panoramaFrame> | null) {
    const outside = at?.landscape && at.open > .002 ? at.open * at.grow * (1 - at.veil) : 0
    const wet = at && (at.mood.levels.neon || at.next.levels.neon) ? outside : 0
    if (wet > .001 && !rain) {
      rain = createRain(shared, sequence(2077), drops)
      scene.add(rain.mesh)
    }
    if (rain && at) rain.update(buffer.width, buffer.height, wet, distance, at.center, at.scale)
    else if (rain) rain.mesh.visible = false
    mirror.draw(renderer, scene, camera, buffer.width, buffer.height, .015 * (at?.street ?? 1), wet)

    const power = at && outside ? outside * THREE.MathUtils.lerp(at.mood.levels.retro,
      at.next.levels.retro, THREE.MathUtils.smoothstep(at.wave, 8, 28)) : 0
    if (!at || !frame || power <= .002) {
      if (arcade) arcade.group.visible = false
      return
    }
    if (!arcade) {
      arcade = createArcade()
      scene.add(arcade.group)
    }
    arcade.update(camera, distance * at.scale, at.scale, at.time, power, frame)
  }

  return {
    street: mirror.uniforms, prepare,
    dispose() {
      rain?.dispose()
      arcade?.dispose()
      mirror.dispose()
    },
  }
}
