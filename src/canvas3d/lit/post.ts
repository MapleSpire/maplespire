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
import { BlendFunction, BloomEffect, Effect, EffectAttribute, EffectComposer, EffectPass, RenderPass } from 'postprocessing'
import { N8AOPostPass } from 'n8ao'
import type { Lighting3D } from '../specs'

/**
 * The lit profile's post stack (loaded as ITS OWN lazy chunk — unlit users
 * never download `postprocessing`/`n8ao`). One composer slotted behind
 * `Scene3D.renderFrame()`:
 *
 *   high    RenderPass → N8AO (half-res) → EffectPass(Lens + Bloom)
 *   medium  RenderPass → EffectPass(Lens + Bloom)
 *   low     (no stack — Scene3D renders composer-less)
 *
 * The composer shares the scene clock and goes idle with it. N8AO's
 * temporal accumulation stays off so probe pixels are deterministic.
 */

export type QualityTier = 'high' | 'medium' | 'low'

export interface PostStack {
  /** Live pass count (the sceneStats probe reports it). */
  readonly passCount: number
  setLighting(lighting: Lighting3D): void
  render(board: { x: number; z: number; w: number; h: number } | null, bench?: boolean, sketch?: 'light' | 'dark'): void
  /** Logical (CSS) size — the composer picks up renderer.getPixelRatio(). */
  setSize(width: number, height: number): void
  /** The buffer the RenderPass draws the scene into. three keys a program on
   * the target it renders to (tone mapping + output colour space differ
   * between the canvas and a linear half-float buffer), so scene programs
   * must be precompiled with THIS target bound or they compile again,
   * synchronously, on the first composed frame. */
  readonly sceneTarget: THREE.WebGLRenderTarget
  /** Every material the passes themselves own (fullscreen quads, AO, bloom
   * mips) — precompiled before the stack goes live. */
  passMaterials(): THREE.Material[]
  dispose(): void
}

/** Materials reachable from a pass object — a bounded walk of own fields
 * (postprocessing and n8ao keep their quads' materials one or two objects
 * deep). Renderer/scene/camera/textures are not followed. */
function collectMaterials(root: object, out: Set<THREE.Material>, depth: number, seen: Set<object>): void {
  if (depth < 0 || seen.has(root)) return
  seen.add(root)
  for (const key of Object.keys(root)) {
    const v = (root as Record<string, unknown>)[key]
    if (!v || typeof v !== 'object') continue
    if ((v as THREE.Material).isMaterial) {
      out.add(v as THREE.Material)
      continue
    }
    if (
      v instanceof THREE.WebGLRenderer ||
      (v as THREE.Scene).isScene ||
      (v as THREE.Camera).isCamera ||
      (v as THREE.Texture).isTexture ||
      (v as THREE.WebGLRenderTarget).isRenderTarget ||
      ArrayBuffer.isView(v)
    ) {
      continue
    }
    collectMaterials(v as object, out, depth - 1, seen)
  }
}

/** AO radius in WORLD px (cards are ~200 wide — this hugs edges + feet). */
const AO_RADIUS = 26
const AO_INTENSITY = 2.0

export function createPostStack(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  lighting: Lighting3D,
  tier: Exclude<QualityTier, 'low'>,
): PostStack {
  const size = renderer.getSize(new THREE.Vector2())
  const composer = new EffectComposer(renderer, {
    frameBufferType: THREE.HalfFloatType,
    multisampling: tier === 'high' ? 4 : 2,
  })
  composer.addPass(new RenderPass(scene, camera))

  if (tier === 'high') {
    const aoPass = new N8AOPostPass(scene, camera, size.x, size.y)
    aoPass.configuration.aoRadius = AO_RADIUS
    aoPass.configuration.intensity = AO_INTENSITY
    aoPass.configuration.halfRes = true
    aoPass.configuration.accumulate = false
    composer.addPass(aoPass)
  }

  const bloom = new BloomEffect({
    luminanceSmoothing: 0.12,
    mipmapBlur: true,
  })
  const setLighting = (next: Lighting3D) => {
    bloom.intensity = next.bloom?.strength ?? 0.35
    bloom.luminanceMaterial.threshold = next.bloom?.threshold ?? 0.85
  }
  setLighting(lighting)
  // Keep the entire board in focus at every orbit angle. Only the surrounding
  // scenery falls outside the focal plane, using reconstructed world positions.
  const outline = new THREE.Vector4()
  const worldFromClip = new THREE.Matrix4()
  const viewRay = new THREE.Vector3()
  const focus = new THREE.Vector2()
  const falloff = new THREE.Vector2()
  const samples = tier === 'high' ? 16 : 6
  const ink = new THREE.Uniform(0)
  const lens = new Effect('Miniature', /* glsl */ `
    uniform mat4 worldFromClip;
    uniform vec4 board;
    uniform float ink;
    // A second difference rejects the constant depth slope across a sheet.
    float penEdge(vec2 uv, vec2 delta, float center) {
      return abs(readDepth(uv + delta) + readDepth(uv - delta) - 2. * center);
    }
    uniform vec2 focus;
    uniform vec2 falloff;
    void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
      vec4 p = worldFromClip * vec4(uv * 2. - 1., depth * 2. - 1., 1.);
      vec2 outside = abs(p.xz / p.w - board.xy) - board.zw;
      float distanceOut = max(outside.x, outside.y);
      // Keep the apron and first street legible. Follow the optical axis
      // onto the scenery for an inspection orbit or a close look at a prop.
      vec2 look = abs(focus - board.xy) - board.zw;
      float inspect = smoothstep(0., 110., max(look.x, look.y));
      float vignette = smoothstep(.36, .76, length(uv - .5));
      float blur = mix(smoothstep(falloff.x, falloff.y, distanceOut), vignette * smoothstep(95., 660., distanceOut), inspect);
      vec3 c = inputColor.rgb;
      if (ink > 0.) {
        float thickness = .91 + .12 * sin(dot(gl_FragCoord.xy,vec2(.06,.27)));
        vec2 dx = vec2(thickness * texelSize.x,0.);
        vec2 dy = vec2(0.,thickness * texelSize.y);
        float stepDepth = max(penEdge(uv,dx,depth),penEdge(uv,dy,depth)) / max(1.-depth,.00001);
        float edge = smoothstep(.002, .01, stepDepth);
        vec3 pen = ink > 1.5 ? vec3(.34,.26,.19) : vec3(.027,.014,.008);
        c = mix(c, pen, edge * (ink > 1.5 ? .30 : .78));
        // Four taps suffice for a soft pencil wash outside the sheet.
        if (blur > .02) {
          vec3 paper = texture2D(inputBuffer,uv+dx).rgb + texture2D(inputBuffer,uv-dx).rgb
                     + texture2D(inputBuffer,uv+dy).rgb + texture2D(inputBuffer,uv-dy).rgb;
          c = mix(c, .25 * paper, blur * .56);
        }
        blur = 0.;
      }
      if (blur > .02) {
        vec2 v = vec2(1., 0.);
        vec3 taps = vec3(0.);
        for (int j = 0; j < ${samples}; j++) {
          v = mat2(-.73737, .67549, -.67549, -.73737) * v;
          vec2 delta = v * sqrt((float(j) + .5) / ${samples}.) * texelSize * (blur * 3.8);
          taps += texture2D(inputBuffer, uv + delta).rgb;
        }
        c = mix(c, taps / ${samples}., smoothstep(.02, .35, blur));
      }
      vec2 corner = uv - .5;
      float falloff = 1. - .86 * dot(corner, corner);
      c = max(vec3(0.), c * 1.11 - .019);
      // Fixed grain keeps the backdrop still when playback is paused.
      float grain = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(.06711, .005837)))) - .5;
      c *= 1. + grain * .032;
      outputColor = vec4(c * falloff, inputColor.a);
    }
  `, {
    blendFunction: BlendFunction.SRC,
    attributes: EffectAttribute.DEPTH | EffectAttribute.CONVOLUTION,
    uniforms: new Map<string, THREE.Uniform>([
      ['falloff', new THREE.Uniform(falloff)], ['ink', ink],
      ['focus', new THREE.Uniform(focus)], ['board', new THREE.Uniform(outline)], ['worldFromClip', new THREE.Uniform(worldFromClip)],
    ]),
  })
  composer.addPass(new EffectPass(camera, lens, bloom))

  return {
    setLighting,
    get passCount() {
      return composer.passes.length
    },
    render(board, bench, sketch) {
      ink.value = sketch === 'dark' ? 2 : sketch ? 1 : 0
      if (bench) falloff.set(12, 187)
      else falloff.set(50, 355)
      if (board) outline.set(board.x + board.w / 2, board.z + board.h / 2, board.w / 2, board.h / 2)
      else outline.set(0, 0, 1e8, 1e8)
      camera.updateMatrixWorld()
      camera.getWorldDirection(viewRay)
      const t = camera.position.y / Math.max(0.001, -viewRay.y)
      focus.set(camera.position.x + viewRay.x * t, camera.position.z + viewRay.z * t)
      worldFromClip.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse)
      composer.render()
    },
    setSize(width: number, height: number) {
      composer.setSize(width, height)
    },
    get sceneTarget() {
      return composer.inputBuffer
    },
    passMaterials() {
      const out = new Set<THREE.Material>()
      const seen = new Set<object>()
      for (const pass of composer.passes) collectMaterials(pass, out, 5, seen)
      return [...out]
    },
    dispose() {
      // EffectComposer.dispose() drops every pass + its render targets; the
      // AO pass owns extra internal targets that dispose with it.
      composer.dispose()
    },
  }
}
