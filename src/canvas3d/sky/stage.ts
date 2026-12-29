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
import type { CameraViewportInsets } from '../camera'
import type { PostStack, QualityTier } from '../lit/post'
import * as glsl from './glsl'
import { bearing, createLand, seaLevel } from './land'
import { emptyMood, moodColors, type Mood } from './moods'
import { drawGlider, drawSketchSky, sketchLayers } from './sketchSky'

/**
 * The picture around the board: a sea of clouds, mountains, neighbouring
 * systems and the light they share, composed with the diagram.
 *
 * It takes the place of the lit post stack (same `PostStack` contract) and
 * draws the landscape in ITS OWN units: the longest side of the board always
 * measures 13 of them. A diagram of 5 or 500 shapes therefore sees the same
 * landscape at the same cost; only the board itself grows with the diagram.
 */

/** Half of the longest side of the board, in units of the landscape. */
export const BOARD_UNITS = 6.5

export interface SkyShot {
  time: number
  dt: number
  /** 0 is the flat colour of the 2D canvas, 1 the whole landscape. */
  open: number
  page: THREE.Color
  /** The sea of clouds; false draws a plain backdrop in the same light. */
  landscape: boolean
  /** Space covered by the editor panels, in CSS pixels. */
  insets?: CameraViewportInsets
  /** Centre of the board and size (world px) of one unit of the landscape. */
  center: { x: number; z: number }
  scale: number
  /** Half sides of the board, in units of the landscape. */
  half: { x: number; z: number }
  mood: Mood
  next: Mood
  wave: number
  flash: number
  passed: number
  /** The director accepted a new theme or light, even with motion paused. */
  started: boolean
  waving: boolean
  grow: number
  veil: number
  sun: [azimuth: number, elevation: number]
  key: THREE.Vector3
  /** The pointer over the canvas, in CSS pixels. */
  pointer: { x: number; y: number } | null
  /** Paused or reduced motion: nothing grows, nothing drifts. */
  still: boolean
}

interface Level {
  world: number
  steps: number
  trees: number
  halo: number
  samples: number
  /** The clouds drift slowly: between two camera moves they may keep the
   * same picture for this many frames. */
  every: number
}

// The three levels of the site; `low` also serves software rasterizers.
const levels: Record<QualityTier, Level> = {
  low: { world: 0.36, steps: 9, trees: 1400, halo: 4, samples: 0, every: 4 },
  medium: { world: 0.5, steps: 15, trees: 2800, halo: 5, samples: 2, every: 2 },
  high: { world: 0.62, steps: 24, trees: 4600, halo: 6, samples: 4, every: 2 },
}
/** The clouds are soft: past this many pixels, detail costs without showing. */
const WORLD_PIXELS = 1.5e6

export interface SkyStage extends PostStack {
  readonly light: Record<string, THREE.IUniform>
  readonly time: THREE.IUniform<number>
  /** The camera as the landscape sees it, in its own units. */
  readonly eye: THREE.PerspectiveCamera
  shoot(shot: SkyShot): void
  /** Draw what surrounds the board, alone, and give its picture. */
  paint(): THREE.Texture
  /** Every scene and target the first frame draws, for the compile gate. */
  compileJobs(): { scene: THREE.Scene; target: THREE.WebGLRenderTarget | null }[]
}

/** How far the landscape sits below the board, in parts of the view height. */
const HORIZON_SINK = 0.15

/** Where the sea lies right under the board on the picture. The landscape
 * hangs `sink` view heights lower than the board: the shadow, the light and
 * the wave that the board throws on the clouds have to follow it. */
export function underBoard(camera: THREE.PerspectiveCamera, sink: number, sea: number, out: THREE.Vector2): THREE.Vector2 {
  const at = new THREE.Vector3(0, sea, 0).project(camera)
  at.y += 2 * sink
  const ray = at.unproject(camera).sub(camera.position)
  const reach = ray.y < 0 ? (sea - camera.position.y) / ray.y : Infinity
  if (sink <= 0 || !Number.isFinite(reach)) return out.set(0, 0)
  // near the horizon the sea runs away: the board stays above its own clouds
  return out.set(camera.position.x + ray.x * reach, camera.position.z + ray.z * reach).clampLength(0, 2 * BOARD_UNITS)
}

type SkyRenderer = Pick<THREE.WebGLRenderer,
  | 'autoClear' | 'getRenderTarget' | 'setRenderTarget' | 'clear' | 'render'
  | 'getClearColor' | 'getClearAlpha' | 'setClearColor' | 'getDrawingBufferSize'
>

export function createSkyStage(
  renderer: SkyRenderer,
  scene: THREE.Scene,
  source: THREE.PerspectiveCamera,
  tier: QualityTier,
): SkyStage {
  const level = levels[tier]
  const half = { type: THREE.HalfFloatType, depthBuffer: false } as const
  const triangle = new THREE.BufferGeometry()
  triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
  const quad = new THREE.Mesh(triangle)
  quad.frustumCulled = false
  const screen = new THREE.Scene()
  screen.matrixAutoUpdate = false
  screen.add(quad)
  const flat = new THREE.Camera()
  const materials: THREE.RawShaderMaterial[] = []
  function program(name: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
    const material = new THREE.RawShaderMaterial({
      name, glslVersion: THREE.GLSL3, vertexShader: glsl.screenVertex, fragmentShader, uniforms,
      depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    })
    materials.push(material)
    return material
  }
  function pass(material: THREE.RawShaderMaterial, target: THREE.WebGLRenderTarget | null) {
    quad.material = material
    renderer.setRenderTarget(target)
    renderer.render(screen, flat)
  }

  const tileSize = tier === 'low' ? 512 : 1024
  const tile = new THREE.WebGLRenderTarget(tileSize, tileSize, {
    ...half, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping,
    generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
  })
  const tileProgram = program('sky-tile', glsl.tileFragment, {})
  let trails = [0, 1].map(() => new THREE.WebGLRenderTarget(192, 192, { ...half }))
  const city = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: level.samples })
  const land = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType, samples: level.samples, depthTexture: new THREE.DepthTexture(4, 4),
  })
  const world = new THREE.WebGLRenderTarget(4, 4, { ...half })
  const halos = Array.from({ length: level.halo }, () => new THREE.WebGLRenderTarget(4, 4, { ...half }))
  const spreads = Array.from({ length: level.halo }, () => new THREE.WebGLRenderTarget(4, 4, { ...half }))

  const vectors = () => moodColors(emptyMood()).map((c) => c.clone())
  const light = {
    uFrom: { value: vectors() }, uTo: { value: vectors() },
    uMedium: { value: new THREE.Vector4() },
    uStyleFrom: { value: new THREE.Vector4() }, uStyleTo: { value: new THREE.Vector4() },
    uWave: { value: new THREE.Vector4(1e4, 1, 0, 0) },
  }
  const time = { value: 0 }
  const lens = { uUnproject: { value: new THREE.Matrix4() }, uCamera: { value: new THREE.Matrix4() } }
  const air = { uSun: { value: new THREE.Vector3(0, 1, 0) }, uLevels: { value: new THREE.Vector4() } }
  const trailProgram = program('sky-trail', glsl.trailFragment, {
    tTrail: { value: null }, uPen: { value: new THREE.Vector4() }, uPress: { value: new THREE.Vector2(0, 0.97) },
    uCloudPath: { value: new THREE.Vector4() }, uCloudBrush: { value: new THREE.Vector2() },
  })
  const outdoors = {
    ...light, ...lens, ...air, uTime: time,
    tTile: { value: tile.texture }, tLand: { value: land.texture }, tDepth: { value: land.depthTexture },
    tTrail: { value: trails[0].texture as THREE.Texture | null },
    uCity: { value: new THREE.Vector4(BOARD_UNITS, BOARD_UNITS, 1, 0) },
    uHome: { value: new THREE.Vector2() },
    uSea: { value: new THREE.Vector4(seaLevel, 1.9, 0, 0) },
    uPixel: { value: 0.001 }, uDrift: { value: 0 }, uGrid: { value: new THREE.Vector2(320, 200) },
  }
  const worldProgram = program('sky-world', glsl.worldFragment, {
    ...outdoors, uDisc: { value: bearing(3, 4.5) }, uSteps: { value: level.steps },
  })
  const plainProgram = program('sky-plain', glsl.plainFragment, light)
  const nearProgram = program('sky-near', glsl.nearFragment, outdoors)
  nearProgram.blending = THREE.CustomBlending
  nearProgram.blendSrc = THREE.OneFactor
  nearProgram.blendDst = THREE.OneMinusSrcAlphaFactor
  const brightProgram = program('sky-bright', glsl.brightFragment, {
    tCity: { value: city.texture }, tWorld: { value: world.texture },
    uTexel: { value: new THREE.Vector2() }, uKnee: { value: new THREE.Vector3(0.92, 0.6, 0) },
  })
  const shrinkProgram = program('sky-shrink', glsl.shrinkFragment, { tSource: { value: null }, uTexel: { value: new THREE.Vector2() } })
  const growProgram = program('sky-grow', glsl.growFragment, {
    tSource: { value: null }, tDetail: { value: null }, uTexel: { value: new THREE.Vector2() }, uSpread: { value: 0.82 },
  })
  const finalProgram = program('sky-final', glsl.finalFragment, {
    ...light, uTime: time,
    tSketch: { value: sketchLayers.map(() => null) }, tGlider: { value: null },
    uPanorama: { value: new THREE.Vector3() }, uLook: { value: new THREE.Vector2() }, tTrail: outdoors.tTrail,
    uFrame: { value: new THREE.Vector2(0, 1) },
    tCity: { value: city.texture }, tWorld: { value: world.texture }, tBloom: { value: null }, tTile: { value: tile.texture },
    uSize: { value: new THREE.Vector2(1, 1) }, uAperture: { value: new THREE.Vector4() },
    uFinish: { value: new THREE.Vector4(0, 0.3, 0, 0.012) },
    uPage: { value: new THREE.Color() }, uWorld: { value: 1 },
  })

  const scenery = createLand({ ...light, ...air }, { trees: level.trees })
  const camera = new THREE.PerspectiveCamera()
  camera.matrixAutoUpdate = false
  const size = { width: 1, height: 1 }
  const pen = { x: 0, y: 0, press: 0, active: false }
  const ray = new THREE.Vector3()
  const seen = new THREE.Matrix4()
  let drawn = false
  let drift = 0
  let kept = 0
  let shot: SkyShot | null = null

  let sketch: THREE.CanvasTexture[] = []
  let glider: THREE.CanvasTexture | undefined

  function releaseSketch() {
    for (const texture of sketch) texture.dispose()
    sketch = []
    finalProgram.uniforms.tSketch.value = sketchLayers.map(() => null)
    glider?.dispose()
    glider = undefined
    finalProgram.uniforms.tGlider.value = null
  }

  /** The illustrated sky replaces only the landscape, never the diagram. */
  function illustration(at: SkyShot | null) {
    const { uPanorama, uLook, uFrame, tSketch, tGlider } = finalProgram.uniforms
    if (!at?.landscape || at.open <= 0.002 || !(at.mood.levels.sketch || at.next.levels.sketch)) {
      uPanorama.value.x = 0
      uLook.value.set(0, 0)
      if (sketch.length) releaseSketch()
      return false
    }
    uPanorama.value.set(1 - at.veil, camera.matrixWorld.elements[8], camera.matrixWorld.elements[9])
    if (!glider) {
      const sheet = document.createElement('canvas')
      drawGlider(sheet)
      glider = new THREE.CanvasTexture(sheet)
      tGlider.value = glider
    }

    const left = THREE.MathUtils.clamp((at.insets?.left ?? 0) / size.width, 0, .42)
    const right = THREE.MathUtils.clamp((at.insets?.right ?? 0) / size.width, 0, .42)
    const span = 1 - left - right
    const frame = uFrame.value
    // Keep the sheets bounded on high-DPI displays and supersampled PNG exports.
    const ratio = Math.min(1, Math.sqrt(4e6 / (city.width * city.height)))
    const w = Math.max(1, Math.round(city.width * ratio)), h = Math.max(1, Math.round(city.height * ratio))
    if (sketch[0]?.image.width !== w || sketch[0].image.height !== h || frame.x !== left || frame.y !== span) {
      for (const texture of sketch) texture.dispose()
      frame.set(left, span)
      sketch = drawSketchSky(w, h, left, span).map(sheet => {
        const texture = new THREE.CanvasTexture(sheet)
        // Keep antialiased strokes free of dark edges over transparent paper.
        texture.premultiplyAlpha = true
        texture.generateMipmaps = false
        texture.minFilter = THREE.LinearFilter
        return texture
      })
      tSketch.value = sketch
    }
    const pointer = at.pointer
    const x = pointer ? 2 * (pointer.x / size.width - left) / span - 1 : 0
    const y = pointer ? 2 * pointer.y / size.height - 1 : 0
    const look = uLook.value
    if (!at.still) {
      look.x = THREE.MathUtils.damp(look.x, THREE.MathUtils.clamp(x, -1, 1), 8, at.dt)
      look.y = THREE.MathUtils.damp(look.y, THREE.MathUtils.clamp(y, -1, 1), 8, at.dt)
    }
    return at.veil === 0 && at.mood.levels.sketch === 1 && at.next.levels.sketch === 1
  }

  function setSize(width: number, height: number) {
    Object.assign(size, { width, height })
    const buffer = renderer.getDrawingBufferSize(new THREE.Vector2())
    const w = Math.max(1, buffer.x), h = Math.max(1, buffer.y)
    city.setSize(w, h)
    const ratio = Math.min(level.world, Math.sqrt(WORLD_PIXELS / (w * h)))
    const ww = Math.max(1, Math.round(w * ratio)), wh = Math.max(1, Math.round(h * ratio))
    land.setSize(ww, wh)
    world.setSize(ww, wh)
    // halos start at half the CSS size, so that they look the same at every
    // pixel ratio and do not grow with it
    let x = Math.min(w, width * 1.25), y = Math.min(h, height * 1.25)
    halos.forEach((halo, i) => {
      x = Math.max(2, Math.round(x / 2))
      y = Math.max(2, Math.round(y / 2))
      halo.setSize(x, y)
      spreads[i].setSize(x, y)
    })
    const block = Math.max(3, Math.round(height / 225))
    outdoors.uGrid.value.set(Math.round(width / block), Math.round(height / block))
    finalProgram.uniforms.uSize.value.set(width, height)
    kept = 0
  }

  /** The camera of the board, seen from the landscape. */
  function follow({ center, scale }: SkyShot) {
    source.updateMatrixWorld()
    camera.quaternion.copy(source.quaternion)
    camera.position.set((source.position.x - center.x) / scale, source.position.y / scale, (source.position.z - center.z) / scale)
    camera.fov = source.fov
    camera.aspect = source.aspect
    // The board fills more of the view than on the site. The landscape sits a
    // little lower behind it, so that the horizon stays in the picture. Seen
    // from above there is no horizon, and both share the same lens.
    const down = -source.getWorldDirection(ray).y
    const sink = HORIZON_SINK * (1 - THREE.MathUtils.smoothstep(down, 0.5, 0.75))
    const view = source.view?.enabled ? source.view : null
    camera.setViewOffset(source.aspect, 1, view?.offsetX ?? 0, (view?.offsetY ?? 0) - sink, source.aspect, 1)
    camera.near = 0.3
    camera.far = camera.position.length() + 460
    camera.updateProjectionMatrix()
    camera.updateMatrix()
    camera.updateMatrixWorld(true)
    underBoard(camera, sink, seaLevel, outdoors.uHome.value)
    lens.uUnproject.value.copy(camera.projectionMatrixInverse)
    lens.uCamera.value.copy(camera.matrixWorld)
  }

  function sight({ pointer }: SkyShot) {
    if (!pointer) return undefined
    return ray.set(2 * pointer.x / size.width - 1, 1 - 2 * pointer.y / size.height, 0.5)
      .unproject(camera).sub(camera.position).normalize()
  }

  /** The pointer leaves a slow wake in the clouds. */
  function dragWake(at: SkyShot) {
    const uniforms = trailProgram.uniforms
    let x = pen.x, y = pen.y, hit = false
    const look = sight(at)
    if (look) {
      const distance = (seaLevel + 0.4 - camera.position.y) / look.y
      if (look.y < -0.03 && distance > 0 && distance < 90) {
        x = (camera.position.x + look.x * distance) / 56 + 0.5
        y = (camera.position.z + look.z * distance) / 56 + 0.5
        hit = Math.abs(x - 0.5) < 0.6 && Math.abs(y - 0.5) < 0.6
      }
    }
    const speed = hit && pen.active ? Math.hypot(x - pen.x, y - pen.y) / Math.max(at.dt, 0.004) : 0
    pen.press = THREE.MathUtils.damp(pen.press, Math.min(1, speed * 1.4), 9, at.dt)
    uniforms.uPen.value.set(pen.active ? pen.x : x, pen.active ? pen.y : y, x, y)
    Object.assign(pen, { x, y, active: hit })
    uniforms.uPress.value.set(hit ? pen.press * 0.4 : 0, Math.exp(-at.dt * 0.75))
    // The painted clouds lie on the page. Trace the same gesture in screen
    // heights in a spare channel alongside the 3D sea's world coordinates.
    const path = uniforms.uCloudPath.value, brush = uniforms.uCloudBrush.value
    const point = finalProgram.uniforms.uPanorama.value.x > 0 && at.pointer
    if (point) {
      const u = point.x / size.height, v = point.y / size.height
      path.set(brush.y ? path.z : u, brush.y ? path.w : v, u, v)
    }
    brush.set(size.width / size.height, point ? 1 - Math.exp(-15 * at.dt) : 0)
    uniforms.tTrail.value = trails[0].texture
    pass(trailProgram, trails[1])
    trails = [trails[1], trails[0]]
    outdoors.tTrail.value = trails[0].texture
  }

  function outside(at: SkyShot, blend: (name: keyof Mood['levels']) => number) {
    if (!at.still) dragWake(at)
    scenery.update({
      time: at.time, camera, key: at.key, lights: [blend('key'), blend('fill')],
      retro: blend('retro') > 0.5 ? 1 : 0, grow: at.grow, still: at.still,
    })
    bearing(at.sun[0], at.sun[1], air.uSun.value)
    // Seen from far away, the air in front of the board stays clear.
    air.uLevels.value.set(blend('fog'), blend('disc'), blend('night') * 0.95, Math.max(0, camera.position.length() - 26))
    outdoors.uSea.value.z = at.veil
    outdoors.uDrift.value = drift
    outdoors.uCity.value.set(at.half.x, at.half.z, 1, 0)
    outdoors.uPixel.value = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / world.height
    // First the mountains and the clouds, then the systems above them.
    for (const [layer, material] of [[scenery.scene, worldProgram], [scenery.near, nearProgram]] as const) {
      if (!layer.visible) continue
      renderer.setRenderTarget(land)
      renderer.clear()
      renderer.render(layer, camera)
      pass(material, world)
    }
  }

  function shine(open: number) {
    // Light spreads from windows, signals and the edge of the sun.
    brightProgram.uniforms.uKnee.value.z = open
    brightProgram.uniforms.uTexel.value.set(0.5 / halos[0].width, 0.5 / halos[0].height)
    pass(brightProgram, halos[0])
    for (let i = 1; i < halos.length; i++) {
      shrinkProgram.uniforms.tSource.value = halos[i - 1].texture
      shrinkProgram.uniforms.uTexel.value.set(1 / halos[i - 1].width, 1 / halos[i - 1].height)
      pass(shrinkProgram, halos[i])
    }
    let from = halos[halos.length - 1]
    for (let i = halos.length - 2; i >= 0; i--) {
      growProgram.uniforms.tSource.value = from.texture
      growProgram.uniforms.tDetail.value = halos[i].texture
      growProgram.uniforms.uTexel.value.set(1 / from.width, 1 / from.height)
      pass(growProgram, spreads[i])
      from = spreads[i]
    }
  }

  /** Run `draw` with the state of the renderer that these passes need. */
  function aside(draw: () => void) {
    const { autoClear } = renderer
    const previous = renderer.getRenderTarget()
    const color = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha()
    renderer.autoClear = false
    renderer.setClearColor(0, 0)
    draw()
    renderer.setRenderTarget(previous)
    renderer.setClearColor(color, alpha)
    renderer.autoClear = autoClear
  }

  function prepare(at: SkyShot | null) {
    if (!drawn) {
      pass(tileProgram, tile)
      drawn = true
    }
    if (at) {
      follow(at)
      const { mood, next } = at
      moodColors(mood).forEach((c, i) => light.uFrom.value[i].copy(c))
      moodColors(next).forEach((c, i) => light.uTo.value[i].copy(c))
      light.uMedium.value.set(mood.levels.sketch, mood.levels.atlas, next.levels.sketch, next.levels.atlas)
      light.uStyleFrom.value.set(mood.levels.night, mood.levels.stars, mood.levels.neon, mood.levels.retro)
      light.uStyleTo.value.set(next.levels.night, next.levels.stars, next.levels.neon, next.levels.retro)
      light.uWave.value.set(at.wave, 1.4 + at.wave * 0.07, at.flash, 0)
    }
    time.value = (at?.time ?? 0) % 3600
  }

  /** What surrounds the board, into `world`. */
  function surround(at: SkyShot | null, illustrated = false) {
    // Below this opening the aperture shows nothing of the landscape.
    if (!at || at.open <= 0.002) return
    if (at.landscape) {
      if (illustrated) {
        if (!at.still) dragWake(at)
        kept = 0
        return
      }
      const passed = THREE.MathUtils.smoothstep(at.wave, 4, 60)
      const blend = (name: keyof Mood['levels']) => THREE.MathUtils.lerp(at.mood.levels[name], at.next.levels[name], at.waving ? passed : 1)
      if (!at.still) drift += at.dt
      const moved = !seen.equals(camera.matrixWorld)
      if (moved || kept <= 0 || at.waving || at.grow < 1 || at.veil > 0) {
        outside(at, blend)
        seen.copy(camera.matrixWorld)
        kept = level.every
      }
      kept--
    } else {
      pass(plainProgram, world)
      kept = 0
    }
  }

  function render() {
    const at = shot
    prepare(at)
    renderer.setRenderTarget(city)
    renderer.clear()
    renderer.render(scene, source)
    const illustrated = illustration(at)
    surround(at, illustrated)
    const open = at ? at.open : 0
    shine(illustrated ? 0 : open)

    const { uniforms } = finalProgram
    uniforms.tBloom.value = spreads[0].texture
    // The page opens from its centre, as a gap in the mist.
    uniforms.uAperture.value.set(0.5 * size.width / size.height, 0.5, open * 2.6 - 0.45, 0.5)
    uniforms.uFinish.value.set(0.62 / halos.length, 0.3, at?.waving ? 0.006 * at.flash : 0, 0.014)
    if (at) uniforms.uPage.value.copy(at.page)
    uniforms.uWorld.value = open >= 1 ? 1 : THREE.MathUtils.smoothstep(open, 0, 0.12)
    if (open >= 1) uniforms.uAperture.value.z = 9
    pass(finalProgram, null)
  }

  function dispose() {
    releaseSketch()
    scenery.dispose()
    triangle.dispose()
    for (const material of materials) material.dispose()
    land.depthTexture?.dispose()
    for (const target of [tile, ...trails, city, land, world, ...halos, ...spreads]) target.dispose()
  }

  return {
    light, time, eye: camera,
    passCount: 4 + 2 * level.halo,
    sceneTarget: city,
    setLighting() { /* the mood of the hour lights this world */ },
    shoot(next) {
      // A paused change has no intermediate wave and may draw only once.
      // Also flush the last in-flight frame if a wave is stopped mid-way.
      if (next.started || (shot?.waving && !next.waving)) kept = 0
      shot = next
    },
    render: () => aside(render),
    paint() {
      aside(() => {
        prepare(shot)
        surround(shot)
      })
      return world.texture
    },
    setSize, dispose,
    passMaterials: () => materials,
    compileJobs: () => [
      { scene: scenery.scene, target: land },
      { scene: scenery.near, target: land },
    ],
  }
}
