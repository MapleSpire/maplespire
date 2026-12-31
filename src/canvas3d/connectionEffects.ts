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
import type { ConnectionHighlightStyle } from '../types'
import { motionTime, signalOpacity, signalPhase, TRAIL_COUNT, TRAIL_STEP, type ConnectionMotion } from '../themes/connectionMotion'
import type { ResolvedConnectionAnimation } from '../skins/connectionAnimation'
import { colorAlpha, contrastRatio, mixColors } from './palette'
import { pathPoint, pathTangent, type PathGeometry } from './connectionPath'
import { srgbUniform } from './boardMaterials'
import { buildRibbon, pathLength } from './connectionRibbon'

/** One highlighted connection's focus animation (the 2D
 * renderConnectionHighlightEffect, translated to the board — each style is a
 * real port of its flat algorithm, see buildFlowEffect). Meshes live in
 * connLayer — disposed with it on every routing refresh; `tick` mutates only
 * transforms, buffer attributes, opacities and shader uniforms. */
export interface FlowUnit {
  kind: ConnectionHighlightStyle
  geom: PathGeometry
  /** Advance the animation to `now` (rAF timestamp). */
  tick: (now: number) => void
  /** traveling-dot / energy-beam: the traveling packet (probe handle). */
  dot?: THREE.Object3D
  /** A lit ink line's bead (painted in its core, no mesh of its own): where
   * its centre is (layer-local plan), for the probe. */
  pos?: { x: number; z: number }
  /** …its line, the fade uniforms of the meshes that paint it, and the fade
   * and on-screen clearance (css px) it was last drawn with. */
  bead?: { connId: string; ks: THREE.IUniform<number>[]; fade: number; clearPx: number }
  /** Normalized animation phase last rendered (dev probe: e2e asserts
   * PROGRESS on the phase — world distance depends on path length/pacing). */
  lastT?: number
}

/** A flat stroke on the board whose centerline, per-point half-width and
 * draw range are rewritten every frame — the scene-side equivalent of the 2D
 * engine re-stroking a displaced polyline (strands / electric / lightning). */
interface DynamicStroke {
  mesh: THREE.Mesh
  uColor: THREE.IUniform<THREE.Color>
  uAlpha: THREE.IUniform<number>
  /** `fn` fills world x/z + half-width for sample i (t = i/samples); pass
   * `active` < samples to collapse the tail (growing bolt). */
  update(fn: (i: number, t: number, out: { x: number; z: number; hw: number }) => void, active?: number): void
}

/** A flat, per-frame-rewritable stroke on the board (see DynamicStroke) —
 * soft-edged via a cross-axis falloff so a single wide ribbon reads like the
 * 2D engine's shadow-blurred stroke. Raw-sRGB color, no colorspace chunk
 * (the wall/floor-shader exactness trick). */
function makeStroke(layer: THREE.Group, samples: number, css: string, alpha: number, soft: number, y: number, additive: boolean): DynamicStroke {
  const vertCount = (samples + 1) * 2
  const positions = new Float32Array(vertCount * 3)
  const vs = new Float32Array(vertCount)
  for (let i = 0; i <= samples; i++) {
    vs[i * 2] = 1
    vs[i * 2 + 1] = -1
  }
  const geo = new THREE.BufferGeometry()
  const posAttr = new THREE.BufferAttribute(positions, 3)
  geo.setAttribute('position', posAttr)
  geo.setAttribute('aV', new THREE.BufferAttribute(vs, 1))
  const idx: number[] = []
  for (let i = 0; i < samples; i++) {
    const b = i * 2
    idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2)
  }
  geo.setIndex(idx)
  const uColor: THREE.IUniform<THREE.Color> = { value: srgbUniform(css) }
  const uAlpha: THREE.IUniform<number> = { value: alpha }
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    uniforms: { uColor, uAlpha, uSoft: { value: soft } },
    vertexShader: /* glsl */ `
      attribute float aV;
      varying float vV;
      void main() {
        vV = aV;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uAlpha;
      uniform float uSoft;
      varying float vV;
      void main() {
        float edge = uSoft > 0.0 ? pow(max(0.0, 1.0 - abs(vV)), uSoft) : 1.0;
        gl_FragColor = vec4(uColor, uAlpha * edge);
      }
    `,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.y = y
  mesh.frustumCulled = false // centerline rewrites every frame
  layer.add(mesh)

  const cx = new Float32Array(samples + 1)
  const cz = new Float32Array(samples + 1)
  const chw = new Float32Array(samples + 1)
  const out = { x: 0, z: 0, hw: 1 }
  const update = (fn: (i: number, t: number, o: typeof out) => void) => {
    for (let i = 0; i <= samples; i++) {
      fn(i, i / samples, out)
      cx[i] = out.x
      cz[i] = out.z
      chw[i] = out.hw
    }
    for (let i = 0; i <= samples; i++) {
      const p = Math.max(0, i - 1)
      const q = Math.min(samples, i + 1)
      let tx = cx[q] - cx[p]
      let tz = cz[q] - cz[p]
      const len = Math.hypot(tx, tz) || 1
      tx /= len
      tz /= len
      const nx = -tz * chw[i]
      const nz = tx * chw[i]
      const b = i * 6
      positions[b] = cx[i] + nx
      positions[b + 2] = cz[i] + nz
      positions[b + 3] = cx[i] - nx
      positions[b + 5] = cz[i] - nz
    }
    posAttr.needsUpdate = true
  }
  return { mesh, uColor, uAlpha, update }
}

/** A static overlay ribbon along the connection whose fragment shader owns
 * the animation (gradient-flow / pulse / neon-dash / energy-beam). `frag`
 * sees varyings vT (arc 0→1) and vV (cross −1→+1) + uBase/uTint + extras. */
function fxBand(
  layer: THREE.Group,
  pts: { x: number; y: number }[],
  width: number,
  anim: ResolvedConnectionAnimation,
  extras: Record<string, THREE.IUniform<number>>,
  frag: string,
): THREE.Mesh | null {
  const geo = buildRibbon(pts, width, null, true)
  if (!geo) return null
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uBase: { value: srgbUniform(anim.color) },
      uTint: { value: srgbUniform(anim.highlight) },
      ...extras,
    },
    vertexShader: /* glsl */ `
      attribute float aT;
      attribute float aV;
      varying float vT;
      varying float vV;
      void main() {
        vT = aT;
        vV = aV;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `uniform vec3 uBase;\nuniform vec3 uTint;\nvarying float vT;\nvarying float vV;\n${frag}`,
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.position.y = 0.6
  layer.add(mesh)
  return mesh
}

interface FlowContext {
  motion?: ConnectionMotion
  index?: number
  layer: THREE.Group
  style: ConnectionHighlightStyle
  dark: boolean
  blobTexture: () => THREE.Texture
}

/** Lines printed on the board only: the cables have effects of their own
 * (cableSignals.ts).
 *
 * The 2D focus animation (renderConnectionHighlightEffect), ported style by
 * style — every style keeps its flat algorithm, theme colors and timing:
 *
 *   traveling-dot  glow/halo/core packet, 1500ms cycle
 *   sparkle        six offset sine-fading dots + the subtle base glow line
 *   gradient-flow  wrapping gradient band, 2000ms cycle
 *   pulse          four expanding width-rings + bright center, 1400ms
 *   neon-dash      10/6 dash train sliding at 0.06px/ms, neon glow layers
 *   lightning      two jittered bolts growing source→target + strike flash
 *   energy-beam    aura/mid/core beam breathing at 0.004rad/ms + packet
 *   strands        3-strand helical rope (twist 1.04, taper 3.1), additive
 *                  bloom on dark boards, depth-ordered weave, spine included
 *   electric       3-octave summed-sine turbulent arc, glow→arc→white core,
 *                  with the 2D flicker
 */
export function buildFlowEffect(
  { layer, style, dark, blobTexture, motion, index = 0 }: FlowContext,
  geom: PathGeometry,
  pts: { x: number; y: number }[],
  width: number,
  anim: ResolvedConnectionAnimation,
  /** Lit ink lines: the line's core and its rim colour — a traveling dot
   * whose colour is within 2:1 of the core (the coral 'Point mobile' dot on
   * the coral highlight) is drawn cream, ringed in the rim ink. */
  guard: { coreCss: string; rimCss: string } | null = null,
): FlowUnit {
  const unit: FlowUnit = { kind: style, geom, tick: () => {} }
  const span = Math.hypot(geom.toEdge.x - geom.fromEdge.x, geom.toEdge.y - geom.fromEdge.y)
  const TAU = Math.PI * 2

  // flat glow/core discs — board decals like everything else on this layer.
  // Never tone-mapped: flow sparks are emissive accents whose colors must
  // survive a lit theme's ACES pass (no-op under the unlit profile).
  const disc = (r: number, css: string, opacity: number, blob: boolean, y: number) => {
    const mat = new THREE.MeshBasicMaterial({
      color: colorAlpha(css).color,
      transparent: true,
      opacity,
      depthWrite: false,
      toneMapped: false,
      ...(blob ? { alphaMap: blobTexture() } : {}),
    })
    const mesh = new THREE.Mesh(blob || motion?.steps ? new THREE.PlaneGeometry(r * 2, r * 2) : new THREE.CircleGeometry(r, 24), mat)
    mesh.rotation.x = -Math.PI / 2
    mesh.position.y = y
    return { mesh, mat }
  }

  // 2D traveling-dot anatomy: base glow r8 @.25 → white r4 → base core r2.5.
  // Lit ink line, dot colour within 2:1 of the line's core: the core disc
  // goes cream and a ring of the rim ink circles the white disc, so the
  // packet still reads on its own line.
  const travelingDot = (cycle: number): ((now: number) => void) => {
    const dot = new THREE.Group()
    const clash = guard !== null && contrastRatio(colorAlpha(anim.color).color, colorAlpha(guard.coreCss).color) < 2
    dot.add(
      disc(9, anim.color, 0.35, true, 0).mesh,
      disc(4, '#FFFFFF', 0.95, false, 0.1).mesh,
      disc(2.5, clash ? '#FBF4E8' : anim.color, 1, false, 0.2).mesh,
    )
    if (clash && guard) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(4, 5, 24),
        new THREE.MeshBasicMaterial({ color: colorAlpha(guard.rimCss).color, transparent: true, depthWrite: false, toneMapped: false }),
      )
      ring.rotation.x = -Math.PI / 2
      ring.position.y = 0.15
      dot.add(ring)
    }
    dot.position.y = 1.0
    // a translucent spark that travels: the arrow probe does not count it
    // as covering a line
    dot.userData.flowSpark = true
    layer.add(dot)
    unit.dot = dot
    return (now) => {
      const t = (now % cycle) / cycle
      unit.lastT = t
      const p = pathPoint(geom, t)
      dot.position.set(p.x, 1, p.y)
    }
  }

  // The path is static for the unit's lifetime — pre-sample points + normals
  // once so per-frame work is pure trig (strands/electric/lightning).
  const sampled = (n: number) => {
    const px = new Float32Array(n + 1)
    const pz = new Float32Array(n + 1)
    const nx = new Float32Array(n + 1)
    const nz = new Float32Array(n + 1)
    for (let i = 0; i <= n; i++) {
      const t = i / n
      const p = pathPoint(geom, t)
      const tan = pathTangent(geom, t)
      px[i] = p.x
      pz[i] = p.y
      nx[i] = -tan.y
      nz[i] = tan.x
    }
    return { px, pz, nx, nz }
  }

  switch (style) {
    case 'traveling-dot': {
      if (!motion) {
        unit.tick = travelingDot(1500)
        break
      }
      const dot = new THREE.Group()
      dot.userData.flowSpark = true
      unit.dot = dot
      const r = motion.steps ? 4 : 5.6
      const rim = disc(r + 1, motion.rim, 1, false, 0)
      const core = disc(r, anim.color, 1, false, 0.1)
      dot.add(rim.mesh, core.mesh)
      const glint = motion.steps ? null : disc(1.7, '#fffac9', 1, false, 0.2)
      if (glint) {
        glint.mesh.position.set(-1, 0.2, -1)
        dot.add(glint.mesh)
      }
      const tail = motion.trail ? makeStroke(layer, TRAIL_COUNT, anim.color, 1, 0.8, 0.75, false) : null
      if (tail) tail.mesh.userData.flowSpark = true
      layer.add(dot)
      unit.tick = now => {
        const phase = signalPhase(now / 1000, index, motion)
        unit.lastT = phase
        const p = pathPoint(geom, phase)
        dot.position.set(p.x, 1, p.y)
        const fade = signalOpacity(phase)
        rim.mat.opacity = core.mat.opacity = fade
        if (glint) glint.mat.opacity = fade
        if (tail) {
          tail.uAlpha.value = fade
          tail.update((i, t, out) => {
            const pos = pathPoint(geom, Math.max(0, phase - i * TRAIL_STEP))
            out.x = pos.x
            out.z = pos.y
            out.hw = motion.glow * (1 - t)
          })
        }
      }
      break
    }

    case 'sparkle': {
      // subtle glow line underneath (2D: base @0.2, width 4)
      const under = makeStroke(layer, 48, anim.color, 0.2, 1.4, 0.6, false)
      const base = sampled(48)
      under.update((i, _t, o) => {
        o.x = base.px[i]
        o.z = base.pz[i]
        o.hw = 2
      })
      const sparks: { obj: THREE.Object3D; core: THREE.MeshBasicMaterial; glow: THREE.MeshBasicMaterial }[] = []
      for (let i = 0; i < 6; i++) {
        const s = new THREE.Group()
        const glow = disc(5, anim.highlight, 0.5, true, 0)
        const core = disc(2, '#FFFFFF', 1, false, 0.1)
        s.add(glow.mesh, core.mesh)
        s.position.y = 1.0
        layer.add(s)
        sparks.push({ obj: s, core: core.mat, glow: glow.mat })
      }
      const cycle = 1800
      unit.tick = (now) => {
        unit.lastT = (now % cycle) / cycle
        for (let i = 0; i < sparks.length; i++) {
          const s = sparks[i]
          const localT = ((now + (i / sparks.length) * cycle) % cycle) / cycle
          const fade = Math.sin(localT * Math.PI)
          const p = pathPoint(geom, localT)
          s.obj.position.set(p.x, 1, p.y)
          const scale = 0.5 + fade
          s.obj.scale.set(scale, 1, scale)
          s.core.opacity = fade
          s.glow.opacity = fade * 0.5
        }
      }
      break
    }

    case 'gradient-flow': {
      const uHead: THREE.IUniform<number> = { value: 0 }
      fxBand(layer, pts, Math.max(width + 2.2, 5), anim, { uHead }, /* glsl */ `
        uniform float uHead;
        void main() {
          float d = abs(vT - uHead);
          d = min(d, 1.0 - d); // the 2D gradient wraps around its cycle
          float band = smoothstep(0.28, 0.0, d);
          vec3 col = mix(uBase, uTint, band);
          gl_FragColor = vec4(col, band * 0.95);
        }
      `)
      unit.tick = (now) => {
        unit.lastT = uHead.value = (now % 2000) / 2000
      }
      break
    }

    case 'pulse': {
      // Three pulses travel along the printed line. Keep the expanding
      // bands for skins that have no motion profile.
      const uHead: THREE.IUniform<number> = { value: 0 }
      fxBand(layer, pts, 28, anim, { uHead }, /* glsl */ `
        uniform float uHead;
        void main() {
          float av = abs(vV) * 14.0;
          if (${motion ? 'true' : 'false'}) {
            float wave = pow(max(0.0, cos((vT - uHead) * 18.84956)), 6.0);
            float a = wave * (1.0 - smoothstep(2.0, 10.0, av));
            gl_FragColor = vec4(mix(uBase, uTint, a), a);
            return;
          }
          float a = 0.0;
          for (int i = 0; i < 4; i++) {
            float rt = fract(uHead + float(i) * 0.25);
            float w = (2.0 + rt * 12.0) * 0.5;
            a += (1.0 - rt) * 0.35 * (1.0 - smoothstep(w - 0.8, w + 0.3, av));
          }
          float core = 1.0 - smoothstep(0.9, 1.5, av);
          vec3 col = mix(uBase, uTint, core);
          gl_FragColor = vec4(col, min(1.0, a + core * 0.8));
        }
      `)
      unit.tick = (now) => {
        unit.lastT = uHead.value = (now % 1400) / 1400
      }
      break
    }

    case 'neon-dash': {
      // 2D: 10/6 dash pattern sliding at 0.06px/ms under neon glow layers
      const uOffset: THREE.IUniform<number> = { value: 0 }
      const uLen: THREE.IUniform<number> = { value: pathLength(pts) }
      fxBand(layer, pts, 12, anim, { uOffset, uLen }, /* glsl */ `
        uniform float uOffset;
        uniform float uLen;
        void main() {
          float d = mod(vT * uLen - uOffset, 16.0);
          float on = 1.0 - smoothstep(9.6, 10.6, d);
          float av = abs(vV) * 6.0;
          float glow = 0.5 * pow(max(0.0, 1.0 - av / 6.0), 1.6);
          float mid = 0.8 * (1.0 - smoothstep(1.4, 1.9, av));
          float core = 1.0 - smoothstep(0.6, 0.95, av);
          vec3 col = mix(uBase, uTint, clamp(mid + core, 0.0, 1.0));
          gl_FragColor = vec4(col, on * min(1.0, glow + mid + core * 0.9));
        }
      `)
      unit.tick = (now) => {
        uOffset.value = (now * 0.06) % 16
        unit.lastT = uOffset.value / 16
      }
      break
    }

    case 'energy-beam': {
      // 2D: aura(14) / mid(8) / core(3) breathing beam + traveling packet
      const uIntensity: THREE.IUniform<number> = { value: 1 }
      fxBand(layer, pts, 14, anim, { uIntensity }, /* glsl */ `
        uniform float uIntensity;
        void main() {
          float av = abs(vV) * 7.0;
          float aura = 0.2 * (1.0 - smoothstep(4.0, 7.0, av));
          float mid = 0.4 * (1.0 - smoothstep(2.5, 4.0, av));
          float core = 0.9 * (1.0 - smoothstep(1.1, 1.6, av));
          vec3 col = mix(uBase, uTint, smoothstep(0.4, 0.9, core));
          gl_FragColor = vec4(col, min(1.0, aura + mid + core) * uIntensity);
        }
      `)
      const dotTick = travelingDot(1200)
      unit.tick = (now) => {
        dotTick(now)
        uIntensity.value = 0.6 + 0.4 * Math.sin(now * 0.004)
      }
      break
    }

    case 'lightning': {
      // 2D: bolt grows source→target over 1600ms; jitter is a fast sine on
      // the CHORD normal enveloped inside the grown span; two bolts + flash
      const N = 24
      const base = sampled(N)
      const chord = Math.atan2(geom.toEdge.y - geom.fromEdge.y, geom.toEdge.x - geom.fromEdge.x) + Math.PI / 2
      const cnx = Math.cos(chord)
      const cnz = Math.sin(chord)
      const bolts = [
        { st: makeStroke(layer, N, anim.highlight, 0.6, 0.8, 0.64, false), hw: 1.25, seedOff: 0 },
        { st: makeStroke(layer, N, anim.highlight, 0.35, 1.4, 0.62, false), hw: 2, seedOff: Math.PI },
      ]
      const flashCore = disc(3, '#FFFFFF', 0.9, false, 0.2)
      const flashGlow = disc(7, anim.highlight, 0.4, true, 0.1)
      const flash = new THREE.Group()
      flash.add(flashGlow.mesh, flashCore.mesh)
      flash.position.y = 1.0
      layer.add(flash)
      const cycle = 1600
      unit.tick = (now) => {
        const maxT = (now % cycle) / cycle
        unit.lastT = maxT
        const timeSeed = now * 0.018
        for (const b of bolts) {
          b.st.update((i, t, o) => {
            const grown = t <= maxT
            const env = grown ? Math.sin((t / Math.max(0.001, maxT)) * Math.PI) : 0
            const jitter = Math.sin(t * 40 + timeSeed + b.seedOff) * 5 * env
            o.x = base.px[i] + cnx * jitter
            o.z = base.pz[i] + cnz * jitter
            o.hw = grown ? b.hw : 0
          })
        }
        flash.visible = maxT > 0.01
        const lead = pathPoint(geom, Math.min(1, maxT))
        flash.position.set(lead.x, 1, lead.y)
      }
      break
    }

    case 'strands': {
      // drawStrands ported to the board: 3 strands orbit the path laterally
      // (the 2D swing IS perpendicular-to-path), depth = cos(orbit) drives
      // weave order + brightness + core whitening; additive bloom on dark.
      // Engine params: radius span·0.021∈[4,14], twist 1.04, thickness 1.35,
      // taper 3.1, speed 0.002, spread 0.2, intensity 0.2 → alphaMul 0.5.
      const S = 48
      const base = sampled(S)
      const R = Math.max(4, Math.min(14, span * 0.021))
      const TWIST = 1.04
      const SPEED = 0.002
      const TH = 1.35
      const TAPER = 3.1
      const SPREAD = 0.2
      const alphaMul = 0.5
      const additive = dark
      // spine — the connection line itself, energized (static)
      const spineCss = anim.strands[0]
      const spineGlow = makeStroke(layer, S, spineCss, (additive ? 0.34 : 0.44) * alphaMul * 1.6, 1.6, 0.6, additive)
      const spineCore = makeStroke(layer,
        S,
        mixColors(spineCss, '#FFFFFF', additive ? 0.6 : 0.35),
        0.9 * alphaMul,
        0,
        0.62,
        additive,
      )
      const fillSpine = (hw: number) => (i: number, _t: number, o: { x: number; z: number; hw: number }) => {
        o.x = base.px[i]
        o.z = base.pz[i]
        o.hw = hw
      }
      spineGlow.update(fillSpine(TH * 1.0))
      spineCore.update(fillSpine(TH * 0.45))
      const COUNT = 3
      const sx = new Float32Array(S + 1)
      const sz = new Float32Array(S + 1)
      const strands = Array.from({ length: COUNT }, (_, s) => {
        const color = anim.strands[s % anim.strands.length]
        return {
          color,
          phase: (s / COUNT) * TAU,
          fan: (s - (COUNT - 1) / 2) * SPREAD * R,
          glow: makeStroke(layer, S, color, 0.3, 2.2, 0.66, additive),
          core: makeStroke(layer, S, color, 0.9, 0, 0.68, additive),
          coreLo: srgbUniform(color),
          coreHi: srgbUniform(mixColors(color, '#FFFFFF', 0.5)),
        }
      })
      unit.tick = (now) => {
        const flow = (now * SPEED) % TAU
        unit.lastT = flow / TAU
        for (const st of strands) {
          let depthSum = 0
          for (let i = 0; i <= S; i++) {
            const t = i / S
            const env = Math.pow(Math.sin(t * Math.PI), TAPER)
            const ang = st.phase + t * TWIST * TAU - flow
            const lat = (Math.sin(ang) * R + st.fan) * env
            sx[i] = base.px[i] + base.nx[i] * lat
            sz[i] = base.pz[i] + base.nz[i] * lat
            depthSum += Math.cos(ang)
          }
          const front = (depthSum / (S + 1) + 1) / 2
          const dA = (0.5 + 0.5 * front) * alphaMul
          st.glow.uAlpha.value = (additive ? 0.7 : 0.55) * dA
          st.core.uAlpha.value = (additive ? 1.9 : 1.8) * dA
          st.core.uColor.value.copy(st.coreLo).lerp(st.coreHi, additive ? front : 0)
          // painter's order on orbit depth — the over/under weave
          st.glow.mesh.renderOrder = 40 + Math.round(front * 10) * 2
          st.core.mesh.renderOrder = 41 + Math.round(front * 10) * 2
          const gw = TH * 1.7
          const cw = TH * 0.55
          st.glow.update((i, _t, o) => {
            o.x = sx[i]
            o.z = sz[i]
            o.hw = gw
          })
          st.core.update((i, _t, o) => {
            o.x = sx[i]
            o.z = sz[i]
            o.hw = cw
          })
        }
      }
      break
    }

    case 'electric': {
      // 2D: three-octave summed-sine turbulence flowing over time, tapered
      // at the ends, drawn glow → tighter counter-arc → white-hot core with
      // the double-sine flicker.
      const N = 64
      const base = sampled(N)
      const amp = Math.max(3, Math.min(8, span * 0.02))
      const ec = anim.electric
      const layers = [
        { st: makeStroke(layer, N, ec, 0.42, 1.8, 0.6, false), aScale: 1, seed: 0, spd: 7, hw: 2.25, a: 0.5 },
        { st: makeStroke(layer, N, ec, 0.6, 1.2, 0.62, false), aScale: 0.62, seed: 2.4, spd: -6, hw: 1.2, a: 0.6 },
        { st: makeStroke(layer, N, mixColors(ec, '#FFFFFF', 0.72), 0.95, 0, 0.64, false), aScale: 1, seed: 0, spd: 7, hw: 0.7, a: 0.95 },
      ]
      unit.tick = (now) => {
        const tt = now * 0.001
        const flick = 0.72 + 0.28 * Math.sin(now * 0.021) * Math.sin(now * 0.037)
        unit.lastT = (now % 1000) / 1000
        for (const L of layers) {
          L.st.uAlpha.value = L.a * flick
          L.st.update((i, t, o) => {
            const env = Math.sin(t * Math.PI)
            const noise =
              Math.sin(t * 8 * Math.PI + L.seed + tt * L.spd) +
              0.55 * Math.sin(t * 17 * Math.PI + L.seed * 1.7 - tt * L.spd * 1.4) +
              0.3 * Math.sin(t * 33 * Math.PI + L.seed * 2.3 + tt * L.spd * 1.9)
            const d = noise * amp * L.aScale * env
            o.x = base.px[i] + base.nx[i] * d
            o.z = base.pz[i] + base.nz[i] * d
            o.hw = L.hw
          })
        }
      }
      break
    }
  }

  if (motion && style !== 'traveling-dot') {
    const tick = unit.tick
    unit.tick = now => tick(motionTime(now / 1000, style, motion) * 1000)
  }
  return unit
}
