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
import { BACKDROP_RENDER_ORDER } from '../backdrop'
import type { QualityTier } from '../lit/post'
import { createDirector } from './director'
import type { Board } from './layout'
import { createSkyStage, type SkyStage } from './stage'

/**
 * The sea of clouds behind a board of another theme. The landscape is drawn on
 * its own, then shown by one mesh behind the scene: the board keeps the light,
 * the materials and the post stack of its theme.
 */
export class SkyBackdrop {
  readonly tier: QualityTier
  readonly stage: SkyStage
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  private director: ReturnType<typeof createDirector>

  constructor(renderer: THREE.WebGLRenderer, camera: THREE.PerspectiveCamera, tier: QualityTier, dark: boolean) {
    this.tier = tier
    this.stage = createSkyStage(renderer, new THREE.Scene(), camera, tier)
    this.director = createDirector('daylight', dark, false)
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2).deleteAttribute('normal'), new THREE.ShaderMaterial({
      name: 'sky-backdrop',
      uniforms: { tWorld: { value: null }, uPage: { value: new THREE.Color() }, uOpen: { value: 0 } },
      vertexShader: /* glsl */ `
        varying vec2 vAt;
        void main() {
          vAt = uv;
          gl_Position = vec4(position.xy, 1.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tWorld;
        uniform vec3 uPage;
        uniform float uOpen;
        varying vec2 vAt;
        void main() {
          gl_FragColor = vec4(mix(uPage, texture2D(tWorld, vAt).rgb, uOpen), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      depthTest: false, depthWrite: false, fog: false, allowOverride: false,
    }))
    this.mesh.name = 'sky-backdrop'
    this.mesh.renderOrder = BACKDROP_RENDER_ORDER
    this.mesh.frustumCulled = false
    this.mesh.raycast = () => {}
  }

  /** True while night falls or day breaks: every frame differs. */
  advance(at: {
    time: number; dt: number; dark: boolean; still: boolean; open: number
    page: THREE.Color; board: Board; pointer: { x: number; y: number } | null
  }): boolean {
    const d = this.director.advance('daylight', at.dark, at.dt, at.still, false)
    const { cx, cz, X, Z, scale } = at.board
    this.stage.shoot({
      time: at.time, dt: at.dt, open: at.open, page: at.page, landscape: true,
      center: { x: cx, z: cz }, scale, street: at.board.street, half: { x: X / scale, z: Z / scale },
      mood: d.mood, next: d.next, wave: d.wave, flash: d.flash, passed: d.passed, started: d.started, waving: d.waving,
      grow: d.rise, veil: d.veil, sun: d.sun, key: d.key, pointer: at.pointer, still: at.still,
    })
    const { uniforms } = this.mesh.material
    uniforms.uPage.value.copy(at.page)
    uniforms.uOpen.value = at.open
    return d.waving
  }

  /** Draw the landscape, before the frame that shows it. */
  paint(): void {
    this.mesh.material.uniforms.tWorld.value = this.stage.paint()
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
    this.stage.dispose()
  }
}
