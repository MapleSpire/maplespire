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
import type { LightRig } from '../lit/lighting'
import type { QualityTier } from '../lit/post'
import type { SkyInfo } from '../scene3dProbe'
import { createAlive, NodeTable, ROOF_NEAR, type Alive } from './alive'
import { createDirector } from './director'
import { dressBoard, layBoard, lawnArea, lightStreets, plantParks, raise } from './district'
import { DRUM_STOREYS, STOREY_GAP, UNIT, type Board, type SkyNode } from './layout'
import { createLeaves } from './leaves'
import { Mesher } from './mesher'
import type { Mood } from './moods'
import { reflectionLayer } from './neon/wetStreet'
import { districtLook, skyTheme, type DistrictLook, type Finish, type SkyTheme } from './paints'
import { planParks, type Plot } from './parks'
import { createSkyStage, type SkyRenderer, type SkyStage } from './stage'
import { createTraffic } from './traffic'

const { damp, lerp, smoothstep } = THREE.MathUtils

const leafCount: Record<QualityTier, number> = { low: 60, medium: 130, high: 240 }
/** Beyond this many shapes, panes are twice as wide: they project under a
 * pixel in the view that shows them all. */
const COARSE_FROM = 260

export interface SkyScene {
  theme: SkyTheme
  board: Board
  nodes: readonly SkyNode[]
  /** Areas no lawn may cover, already grown by their margin. */
  taken: readonly Plot[]
  /** The names of the connections. */
  names: readonly Plot[]
  lines: readonly (readonly { x: number; z: number }[])[]
  seed: number
  /** How thickly the parks are planted; 0 when the diagram carries other
   * props, or none at all. */
  parks: number
  /** Nothing stands on the board but the diagram: no lamps, no cars. */
  bare: boolean
  paints?: Partial<Record<Finish, string>>
}

export interface SkyMoment {
  time: number
  dt: number
  dark: boolean
  /** Paused or reduced motion. */
  still: boolean
  /** The user is busy: finish the assembly quickly. */
  hurry: boolean
  open: number
  page: THREE.Color
  /** The board floats above the clouds; false when it stands on a table, in a city… */
  landscape: boolean
  insets?: CameraViewportInsets
  /** Pointer over the canvas, CSS pixels. */
  pointer: { x: number; y: number } | null
  /** Where the pointer meets the ground, world px. */
  ground: { x: number; z: number } | null
}

/** Dark smudge on the ground around each building. */
const shadeVertex = /* glsl */ `
uniform highp sampler2D tNodes;
attribute float aNode;
attribute vec4 aBox; // half sides, corner radius, softness
varying vec2 vAt;
varying vec4 vBox;
varying float vStrength;
void main() {
  int node = int(aNode + 0.5);
  ivec2 at = ivec2((node % 128) * 2, node / 128);
  vec3 p = position + texelFetch(tNodes, at, 0).xyz;
  vStrength = texelFetch(tNodes, at + ivec2(1, 0), 0).x;
  vAt = uv;
  vBox = aBox;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`
const shadeFragment = /* glsl */ `
uniform float uShade;
varying vec2 vAt;
varying vec4 vBox;
varying float vStrength;
void main() {
  vec2 q = abs(vAt) - vBox.xy + vBox.z;
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - vBox.z;
  float a = 1.0 - smoothstep(-vBox.w, vBox.w, d);
  gl_FragColor = vec4(vec3(0.0185, 0.007, 0.0024), a * uShade * vStrength);
}
`

export class SkyWorld {
  readonly stage: SkyStage
  readonly tier: QualityTier
  private renderer: Pick<THREE.WebGLRenderer, 'getSize'>
  readonly group = new THREE.Group()
  /** Cool light from behind the camera, constant like on the site. */
  readonly fill = new THREE.DirectionalLight(0xdce9ff, 0.42)
  private alive: Alive
  private director: ReturnType<typeof createDirector>
  private direction: ReturnType<ReturnType<typeof createDirector>['advance']> | null = null
  private leaves: ReturnType<typeof createLeaves>
  private traffic: ReturnType<typeof createTraffic> | null = null
  private table: NodeTable | null = null
  private trees = 0
  private shade: THREE.ShaderMaterial
  private meshes: THREE.Mesh[] = []
  private index = new Map<string, number>()
  private nodes: readonly SkyNode[] = []
  private scene: SkyScene | null = null
  /** Where the shapes stand now: a drag moves them without a rebuild. */
  private places: { x: number; y: number; w: number; h: number }[] = []
  private hovers = new Map<number, number>()
  private target = 0
  private attention = 0
  private camera: THREE.PerspectiveCamera
  private look: DistrictLook
  private dark: boolean
  private aim = new THREE.Vector3(0, 1, 0)
  private spot = new THREE.Vector3()
  private place = new THREE.Vector4(0, 0, 0, 1)
  private board: Board = { cx: 0, cz: 0, X: 1, Z: 1, street: 1, scale: 1 }
  private ray = new THREE.Vector3()

  constructor(
    renderer: SkyRenderer & Pick<THREE.WebGLRenderer, 'getSize'>,
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    tier: QualityTier,
    theme: SkyTheme,
    dark: boolean,
    intro: boolean,
  ) {
    this.renderer = renderer
    this.camera = camera
    this.tier = tier
    this.look = districtLook(theme, dark)
    this.dark = dark
    this.stage = createSkyStage(renderer, scene, camera, tier)
    this.alive = createAlive(this.stage.street)
    this.director = createDirector(theme, dark, intro)
    this.leaves = createLeaves({ ...this.stage.light, uTime: this.stage.time }, leafCount[tier])
    this.shade = new THREE.ShaderMaterial({
      name: 'sky-contact', vertexShader: shadeVertex, fragmentShader: shadeFragment,
      uniforms: { tNodes: this.alive.shared.tNodes, uShade: { value: 0 } },
      transparent: true, depthWrite: false,
    })
    this.group.name = 'sky-district'
    this.group.add(this.leaves.mesh)
    this.fill.position.set(3, 4, -7)
  }

  /** Signals of the connections: their light, and how far they have joined. */
  get signal(): { power: THREE.IUniform<number>; join: THREE.IUniform<number> } {
    return { power: this.alive.shared.uSignal, join: this.alive.shared.uJoin }
  }

  get boardScale(): number {
    return this.board.scale
  }

  /** Build the district of a diagram. Two meshes whatever its size. */
  compose(scene: SkyScene): { vertices: number } {
    this.clear()
    const { board, nodes, theme } = scene
    this.board = board
    this.nodes = nodes
    this.places = nodes.map(({ rect }) => ({ ...rect }))
    this.place.set(board.cx, 0, board.cz, board.scale)
    const { shared, material, depth } = this.alive
    shared.uBoard.value.set(board.cx, board.cz, board.scale, UNIT)
    shared.uStorey.value.set(0, STOREY_GAP * UNIT)
    shared.tNodes.value?.dispose()
    this.table = new NodeTable(nodes.length)
    shared.tNodes.value = this.table.texture
    this.index.clear()
    this.hovers.clear()
    this.target = 0

    this.scene = scene
    this.look = districtLook(theme, this.dark, this.direction)
    this.alive.wear(this.look, scene.paints)

    const grounds = this.lay(scene)
    const blocks = new Mesher()
    const coarse = nodes.length > COARSE_FROM
    nodes.forEach((node, i) => {
      blocks.node = i + 1
      this.index.set(node.id, i + 1)
      raise(blocks, node, coarse)
      this.table!.place(i + 1, node.rect.x, node.baseY, node.rect.y)
      this.table!.strength(i + 1, node.strength)
    })
    for (const [name, mesher] of [['sky-grounds', grounds], ['sky-buildings', blocks]] as const) {
      if (!mesher.vertices) continue
      const mesh = new THREE.Mesh(mesher.geometry(), material)
      mesh.name = name
      mesh.layers.enable(reflectionLayer)
      mesh.customDepthMaterial = depth
      mesh.castShadow = mesh.receiveShadow = true
      // the vertex shader moves the pieces: the bounds of the buffer lie
      mesh.frustumCulled = false
      this.meshes.push(mesh)
    }
    if (nodes.length) this.meshes.push(this.contact(nodes))
    this.group.add(...this.meshes)

    if (!scene.bare) this.addTraffic(board)
    return { vertices: grounds.vertices + blocks.vertices }
  }

  private addTraffic(board: Board): void {
    const s = board.street
    this.traffic = createTraffic({ ...this.stage.light, uTime: this.stage.time }, { x: board.X / s - 0.56, z: board.Z / s - 0.56 })
    this.traffic.root.position.set(board.cx, 0.01 * s, board.cz)
    this.traffic.root.scale.setScalar(s)
    this.group.add(this.traffic.root)
  }

  private lay({ board, parks, bare, taken, names, lines, seed }: SkyScene): Mesher {
    const { from, to: theme } = this.look
    const before = from === theme ? null : from
    const grounds = new Mesher()
    this.trees = 0
    layBoard(grounds, board.cx, board.cz, board.X, board.Z, board.street)
    if (!bare) dressBoard(grounds, board.cx, board.cz, board.X, board.Z, board.street, theme, before)
    if (!bare) lightStreets(grounds, board.cx, board.cz, board.X, board.Z, board.street)
    if (parks) {
      const plan = planParks({
        ground: lawnArea(board.cx, board.cz, board.X, board.Z, board.street),
        taken, names, lines, verge: 0.24 * UNIT, unit: UNIT, seed, trees: 900, density: parks,
      })
      this.trees = plan.trees.length
      plantParks(grounds, plan, theme, before)
    }
    return grounds
  }

  /** Only the ground changes when a pack replaces the parks or the labels
   * move. Leave buildings, their hover state and the assembly clock intact. */
  replant(
    names: readonly Plot[],
    planting: Pick<SkyScene, 'parks' | 'bare' | 'seed'>,
    layout?: Pick<SkyScene, 'taken' | 'lines'>,
  ): boolean {
    const scene = this.scene
    if (!scene) return false
    const { parks, bare, seed } = planting
    // Keep the new exclusions even with parks off. A later pack change can
    // bring them back without composing the district again.
    this.scene = { ...scene, ...layout, names, ...planting }
    if (bare === scene.bare && parks === scene.parks &&
        (!parks || (!layout && seed === scene.seed && JSON.stringify(names) === JSON.stringify(scene.names)))) return false
    // Reuse this board's cars and programs across a visit to the bare board.
    if (!bare && !this.traffic) this.addTraffic(scene.board)
    return this.replaceGrounds(this.scene)
  }

  private replaceGrounds(scene: SkyScene): boolean {
    const mesh = this.meshes.find((m) => m.name === 'sky-grounds')
    if (!mesh) return false
    mesh.geometry.dispose()
    mesh.geometry = this.lay(scene).geometry()
    return true
  }

  private contact(nodes: readonly SkyNode[]): THREE.Mesh {
    const position: number[] = [], uv: number[] = [], box: number[] = [], owner: number[] = [], index: number[] = []
    const soft = 0.34 * UNIT
    nodes.forEach((node, i) => {
      const round = node.kind === 'drum'
      const X = round ? node.radius * 1.1 : node.rect.w / 2 + 4, Z = round ? X : node.rect.h / 2 + 4
      const cx = node.rect.w / 2, cz = node.rect.h / 2, k = i * 4
      for (const [a, b] of [[-1, 1], [1, 1], [1, -1], [-1, -1]]) {
        const x = a * (X + soft), z = b * (Z + soft)
        position.push(cx + x, 0.45, cz + z)
        uv.push(x, z)
        box.push(X, Z, round ? X : 0.2 * UNIT, soft)
        owner.push(i + 1)
      }
      index.push(k, k + 1, k + 2, k, k + 2, k + 3)
    })
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3))
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
    geometry.setAttribute('aBox', new THREE.Float32BufferAttribute(box, 4))
    geometry.setAttribute('aNode', new THREE.Float32BufferAttribute(owner, 1))
    geometry.setIndex(index)
    const mesh = new THREE.Mesh(geometry, this.shade)
    mesh.name = 'sky-contact'
    mesh.frustumCulled = false
    mesh.renderOrder = -9
    return mesh
  }

  private clear(): void {
    for (const mesh of this.meshes) {
      mesh.removeFromParent()
      mesh.geometry.dispose()
    }
    this.meshes = []
    this.traffic?.root.removeFromParent()
    this.traffic?.dispose()
    this.traffic = null
  }

  move(id: string, x: number, baseY: number, z: number): void {
    const node = this.index.get(id)
    if (!node) return
    this.table?.place(node, x, baseY, z)
    this.places[node - 1].x = x
    this.places[node - 1].y = z
  }

  /** The floors of this shape part; null closes them all. */
  hover(id: string | null): void {
    this.target = (id !== null && this.index.get(id)) || 0
    if (this.target && !this.hovers.has(this.target)) this.hovers.set(this.target, 0)
  }

  /** Height the roof (and the name on it) has risen above its rest. */
  lift(id: string): number {
    const node = this.index.get(id)
    if (!node || !this.direction) return 0
    const { kind, floors } = this.nodes[node - 1], rect = this.places[node - 1]
    const levels = kind === 'drum' ? DRUM_STOREYS : kind === 'person' ? 1 : floors
    let lift = (this.hovers.get(node) ?? 0) * levels * STOREY_GAP * UNIT
    if (this.direction.waving) {
      // the same hop as the roof in the vertex shader
      const { wave, flash } = this.direction, { cx, cz, scale } = this.board
      const d = (Math.hypot(rect.x + rect.w / 2 - cx, rect.y + rect.h / 2 - cz) / scale - wave) / (0.75 + wave * 0.03)
      lift += Math.exp(-d * d) * flash * 0.8 * UNIT
    }
    const cursor = this.alive.shared.uCursor.value
    if (cursor.z > 0) {
      const x = (rect.x + rect.w / 2 - cursor.x) / UNIT, z = (rect.y + rect.h / 2 - cursor.y) / UNIT
      const far = x * x + z * z
      if (far < 12) lift += Math.exp(-far * 0.62) * cursor.z * ROOF_NEAR * UNIT
    }
    return lift
  }

  /** 0 before the roofs have landed, 1 once the names are painted on them. */
  get written(): number {
    return this.direction ? smoothstep(this.direction.build, 0.7, 0.92) : 1
  }
  /** False while the district still assembles, waves or answers the pointer. */
  get quiet(): boolean {
    return !this.direction || (!this.direction.waving && this.direction.build >= 1.3 && this.hovers.size === 0)
  }

  /** What the effects are doing (dev probe). */
  info(): SkyInfo {
    const d = this.direction, cursor = this.alive.shared.uCursor.value
    return {
      theme: skyTheme(this.look.to), dark: this.dark, build: d?.build ?? null, rise: d?.rise ?? null, veil: d?.veil ?? null,
      wave: d?.wave ?? null, flash: d?.flash ?? null, waving: d?.waving ?? null,
      trees: this.trees, cars: this.traffic !== null && !this.scene?.bare,
      open: [...this.hovers].map(([node, value]) => ({ id: this.nodes[node - 1].id, value })),
      cursor: { x: cursor.x, z: cursor.y, strength: cursor.z },
    }
  }

  /** Play the assembly from the start: the 3D view opens. */
  open(): void {
    this.director.open()
    this.direction = null
  }

  /** Advance by `dt`. Tells whether the picture still moves by itself, and
   * whether something that casts a shadow did. */
  advance(at: SkyMoment): { moving: boolean; casting: boolean } {
    const { shared } = this.alive
    const { dt, time, still } = at
    const hadDirection = this.direction !== null
    this.dark = at.dark
    const selected = this.scene?.theme ?? this.look.to
    const d = this.director.advance(selected, this.dark, dt, still, at.hurry)
    const landed = hadDirection && this.direction!.build >= 1.3 && d.build >= 1.3
    this.direction = d
    // A queued choice takes over here, with the sky. The common case has
    // already laid this pair during compose. A paused switch skips the wave.
    if (this.scene && (d.started || this.look.dark !== this.dark)) {
      const previous = this.look
      this.look = districtLook(selected, this.dark, d)
      this.alive.wear(this.look, this.scene.paints)
      if (previous.to !== this.look.to || previous.from !== this.look.from) this.replaceGrounds(this.scene)
    }

    let casting = d.waving || !landed || d.started
    if (d.key.distanceToSquared(this.aim) > 1e-6) {
      this.aim.copy(d.key)
      casting = true
    }
    // one building at a time opens under the pointer
    for (const [node, value] of this.hovers) {
      const goal = node === this.target ? 1 : 0
      if (value === goal) {
        if (goal === 0) this.hovers.delete(node)
        continue
      }
      const next = still || Math.abs(value - goal) < 0.002 ? goal : damp(value, goal, goal ? 7.5 : 5.5, dt)
      this.hovers.set(node, next)
      this.table?.hover(node, next)
      casting = true
      if (next === 0) this.hovers.delete(node)
    }
    // trees and lamps rise a little around it
    const cursor = shared.uCursor.value
    const near = at.ground && !still && this.onBoard(at.ground) ? 1 : 0
    let settled = true
    if (near) {
      const follow = this.attention < 0.02 ? 1 : 1 - Math.exp(-dt * 13)
      const x = at.ground!.x - cursor.x, z = at.ground!.z - cursor.y
      if (Math.abs(x) + Math.abs(z) > 0.25) {
        cursor.x += x * follow
        cursor.y += z * follow
        settled = false
      }
    }
    const goal = near * (this.target ? 0.35 : 1)
    const attention = still ? 0 : damp(this.attention, goal, near ? 7 : 4, dt)
    this.attention = Math.abs(attention - goal) < 0.004 ? goal : attention
    if (this.attention !== goal) settled = false
    // pieces rise or fall: their shadows follow, then everything rests
    if (cursor.z !== this.attention || !settled) casting = true
    cursor.z = this.attention

    const standing = d.build
    shared.uTime.value = time % 3600
    shared.uBuild.value = standing >= 1.3 ? 2 : standing
    shared.uPulse.value.set(d.wave, 0.9 + d.wave * 0.05, d.flash, 0)
    shared.uJoin.value = smoothstep(standing, 0.92, 1.24)
    this.shade.uniforms.uShade.value = 0.62 * smoothstep(standing, 0.56, 0.86)

    const level = (name: keyof Mood['levels']) => lerp(d.mood.levels[name], d.next.levels[name], d.passed)
    const tint = (name: keyof Mood['colors'], out: THREE.Color) => out.copy(d.mood.colors[name]).lerp(d.next.colors[name], d.passed)
    const tone = this.tone
    shared.uNight.value.set(d.mood.levels.night, d.next.levels.night)
    shared.uNeon.value.set(d.mood.levels.neon, d.next.levels.neon)
    shared.uSignal.value = 1 + 1.15 * level('night')
    tint('haze', tone)
    shared.uMist.value.set(tone.r, tone.g, tone.b, 0.62)
    tint('horizon', tone)
    shared.uRimLight.value.set(tone.r, tone.g, tone.b, 0.2)
    tint('glow', tone)
    shared.uLamp.value.set(tone.r, tone.g * 0.82, tone.b * 0.6, 0.72 - 0.6 * level('neon') - 0.3 * level('retro'))
    shared.uFlash.value.copy(d.next.colors.accent)

    const lights: [number, number] = [level('key'), level('fill')]
    const eye = this.stage.eye
    const pointer = still ? null : at.pointer
    let sight: THREE.Vector3 | undefined
    if (pointer) {
      const size = this.renderer.getSize(this.size)
      sight = this.ray.set(2 * pointer.x / size.x - 1, 1 - 2 * pointer.y / size.y, 0.5).unproject(this.camera).sub(this.camera.position).normalize()
    }
    this.leaves.update({
      time, dt, camera: eye, key: d.key, lights, retro: level('retro') > 0.5 ? 1 : 0,
      amount: at.landscape ? at.open * d.rise * (1 - .79 * level('neon')) : 0, sight, place: this.place, size: 1,
    })
    this.traffic?.update({ time, key: d.key, lights, amount: this.scene?.bare ? 0 : smoothstep(standing, 1.08, 1.3), night: level('night'), place: this.place })

    const { cx, cz, scale, X, Z } = this.board
    this.stage.shoot({
      time, dt, open: at.open, page: at.page, landscape: at.landscape, center: { x: cx, z: cz }, scale, half: { x: X / scale, z: Z / scale },
      mood: d.mood, next: d.next, wave: d.wave, flash: d.flash, passed: d.passed, started: d.started, waving: d.waving,
      grow: d.rise, veil: d.veil, sun: d.sun, key: d.key, pointer, still, insets: at.insets, street: this.board.street,
    })
    return { moving: !still && (d.waving || standing < 1.3 || this.hovers.size > 0 && casting || !settled), casting }
  }
  private tone = new THREE.Color()
  private size = new THREE.Vector2()

  private onBoard({ x, z }: { x: number; z: number }): boolean {
    const { cx, cz, X, Z } = this.board
    return Math.abs(x - cx) < X * 1.05 && Math.abs(z - cz) < Z * 1.05
  }

  /** The light of the hour falls on the board as it does on the clouds. */
  light(rig: LightRig): void {
    const d = this.direction
    if (!d) return
    const level = (name: keyof Mood['levels']) => lerp(d.mood.levels[name], d.next.levels[name], d.passed)
    rig.hemi.color.copy(d.mood.colors.sky).lerp(d.next.colors.sky, d.passed)
    rig.hemi.groundColor.copy(d.mood.colors.ground).lerp(d.next.colors.ground, d.passed)
    rig.hemi.intensity = level('fill')
    rig.sun.color.copy(d.mood.colors.sun).lerp(d.next.colors.sun, d.passed)
    rig.sun.intensity = level('key')
    rig.sunDir.copy(d.key)
    this.spot.copy(d.key).multiplyScalar(this.reach)
    rig.sun.position.copy(rig.sun.target.position).add(this.spot)
  }

  /** The shadow of the whole board, whatever the bearing of the sun. */
  fitShadow(rig: LightRig, enabled: boolean): void {
    const { cx, cz, X, Z, scale } = this.board
    const sun = rig.sun, view = sun.shadow.camera
    sun.target.position.set(cx, 0, cz)
    sun.target.updateMatrixWorld()
    const extent = Math.hypot(X, Z) + UNIT
    this.reach = Math.max(1600, extent * 2)
    Object.assign(view, { left: -extent, right: extent, bottom: -extent, top: extent, near: Math.max(1, this.reach - extent * 1.4), far: this.reach + extent * 1.4 })
    view.updateProjectionMatrix()
    const size = this.tier === 'low' ? 1024 : 2048
    if (sun.shadow.mapSize.x !== size) {
      sun.shadow.mapSize.set(size, size)
      sun.shadow.map?.dispose()
      sun.shadow.map = null
    }
    sun.castShadow = enabled
    sun.shadow.bias = -0.00025
    sun.shadow.normalBias = Math.max(0.018 * UNIT, 0.02 * scale)
    sun.shadow.radius = 3.5
    sun.shadow.intensity = 1
    this.light(rig)
  }
  private reach = 1600

  /** The plain backdrop where it meets the ground (glsl.ts, plainFragment). */
  horizon(out: THREE.Color): void {
    const d = this.direction
    if (d) out.copy(d.mood.colors.horizon).lerp(d.next.colors.horizon, d.passed).multiplyScalar(0.88)
  }

  setGrid(main: number, full: number): void {
    this.alive.shared.uGrid.value.set(main, full)
  }

  dispose(): void {
    this.clear()
    this.leaves.dispose()
    this.shade.dispose()
    this.alive.dispose()
    this.fill.dispose()
    this.stage.dispose()
    this.group.removeFromParent()
  }
}
