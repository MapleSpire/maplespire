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

import { DRUM_STOREYS, STOREY, UNIT, type SkyNode } from './layout'
import { footprint, Mesher, wound } from './mesher'
import { hasLandmark, trim, landmark } from './accents'
import { finish, type Finish, type SkyTheme } from './paints'
import type { Parks, Plot, Tree } from './parks'

/** The label-bearing roof: hops straight up with the name painted on it. */
const ROOF = 100
/** Lifts a mesher into the coordinates of one building. */
type Box = (paint: Finish, x: number, y: number, z: number, w: number, h: number, d: number, level?: number) => void

/** Facade of the site: glass core, floor bands, mullions and panes. */
function building(mesher: Mesher, x: number, z: number, w: number, d: number, floors: number, frame: Finish, coarse: boolean): number {
  const u = UNIT
  const box: Box = (paint, bx, y, bz, bw, h, bd, level = 0) => {
    mesher.level = level
    mesher.box(finish[paint], bx, y, bz, bw, h, bd)
  }
  // One core for all the floors: it stays down when the upper ones rise, and
  // their windows are left standing in the open, as lit rooms.
  box('glass', x, 0.12 * u, z, w, floors * STOREY * u, d)
  const pitch = (coarse ? 0.6 : 0.3) * u
  const columns = Math.max(1, Math.floor(w / pitch)), rows = Math.max(1, Math.floor(d / pitch))
  for (let floor = 0; floor < floors; floor++) {
    const y = (floor * STOREY + 0.12) * u
    box(frame, x, y - 0.042 * u, z, w + 0.07 * u, 0.084 * u, d + 0.07 * u, floor)
    for (let i = 0; i < columns; i++) {
      const at = x + (i - (columns - 1) / 2) * pitch
      box(frame, at - 0.47 * pitch, y + 0.025 * u, z, 0.042 * u, 0.37 * u, d + 0.045 * u, floor)
      if ((floor + i) % 3 !== 1) {
        box((floor * 3 + i) % 4 ? 'panes' : 'sunlit', at, y + 0.075 * u, z, 0.73 * pitch, 0.25 * u, d + 0.012 * u, floor)
      }
    }
    for (let i = 0; i < rows; i++) {
      const at = z + (i - (rows - 1) / 2) * pitch
      box(frame, x, y + 0.025 * u, at, w + 0.045 * u, 0.37 * u, 0.048 * u, floor)
      if ((floor + i) % 2) box('panes', x, y + 0.095 * u, at + 0.4 * pitch, w + 0.01 * u, 0.21 * u, 0.53 * pitch, floor)
    }
  }
  mesher.level = 0
  return (floors * STOREY + 0.12) * u
}

/** Everything that stands for a shape, around the shape's own origin. */
export function raise(mesher: Mesher, node: SkyNode, coarse: boolean): void {
  const u = UNIT, { w, h: d } = node.rect
  const paint = (name: Finish) => finish[name]
  if (node.kind === 'drum') {
    // the radius and height of the drum are the engine's: anchors, cables
    // and hit areas are measured on them
    const { radius: r, height } = node
    const x = w / 2, z = d / 2, v = height / 1.58, sides = 40
    mesher.disc(paint('walk'), x, 0, z, r * 1.17, 0.11 * u, sides)
    for (let i = 0; i < DRUM_STOREYS; i++) {
      const y = (0.15 + i * 0.435) * v
      mesher.level = i
      mesher.disc(paint('metal'), x, y - 0.065 * v, z, r * 0.957, 0.13 * v, sides)
      mesher.disc(paint('data'), x, y + 0.05 * v, z, r, 0.36 * v, sides)
      mesher.disc(paint('panes'), x, y + 0.3425 * v, z, r * 1.005, 0.035 * v, sides)
      // three status lights on each of the two faces the camera sees first
      for (const [ax, az] of [[0, 1], [1, 0]]) {
        for (let j = 0; j < 3; j++) {
          const side = (j - 1) * 0.13 * u
          mesher.box(paint(j === 0 ? 'pulse' : 'white'), x + ax * r + az * side, y + 0.165 * v, z + az * r + ax * side,
            (az ? 0.07 : 0.03) * u, 0.07 * u, (az ? 0.03 : 0.07) * u)
        }
      }
    }
    mesher.level = ROOF + DRUM_STOREYS
    mesher.disc(paint(node.hub ? 'api' : node.external ? 'guest' : 'roof'), x, height - 0.14 * v, z, r * 0.986, 0.14 * v, sides)
    mesher.level = 0
    return
  }
  const roof = paint(node.hub ? 'api' : node.external ? 'guest' : 'roof')
  if (node.kind === 'person' && node.outline) {
    // the silhouette of the 2D canvas, cut out of one thick board
    const outline = wound(node.outline)
    const cx = w / 2, cz = d / 2
    const about = outline.map((p) => ({ x: p.x - cx, z: p.z - cz }))
    const grown = about.map((p) => ({ x: p.x * (1 + 8 / w), z: p.z * (1 + 8 / d) }))
    mesher.prism(paint('walk'), grown, cx, 0, cz, 0.1 * u, 0.03 * u)
    mesher.level = 1
    mesher.prism(paint(node.hub ? 'edge' : 'timber'), about, cx, 0.1 * u, cz, node.height - 0.32 * u, 0.02 * u)
    mesher.level = ROOF + 1
    mesher.prism(roof, about, cx, node.height - 0.22 * u, cz, 0.22 * u, 0.045 * u)
    mesher.level = 0
    return
  }
  const x = w / 2, z = d / 2, floors = node.floors
  mesher.prism(paint('walk'), footprint(w + 0.18 * u, d + 0.18 * u, 0.19 * u), x, 0.01 * u, z, 0.095 * u, 0.028 * u)
  building(mesher, x, z, Math.max(0.6 * u, w - 0.13 * u), Math.max(0.6 * u, d - 0.13 * u), floors, node.hub ? 'timber' : 'frame', coarse)
  mesher.level = ROOF + floors
  mesher.prism(paint(node.hub ? 'edge' : 'timber'), footprint(w, d, 0.15 * u), x, node.height - 0.33 * u, z, 0.105 * u, 0.03 * u)
  mesher.prism(roof, footprint(w, d, 0.16 * u), x, node.height - 0.23 * u, z, 0.23 * u, 0.045 * u)
  mesher.level = 0
}

/** From the pavement to the underside of the board, in streets. */
export const BOARD_DEPTH = 0.79

/** The floating board and its ring street. `s` is the size of one street
 * unit, `X` and `Z` the half sides of the board, `cx`/`cz` its centre. */
export function layBoard(mesher: Mesher, cx: number, cz: number, X: number, Z: number, s: number): void {
  const layer = (paint: Finish, inset: number, y: number, h: number) =>
    mesher.prism(finish[paint], footprint(2 * (X - inset * s), 2 * (Z - inset * s), (0.5 - inset) * s, 6), cx, (y - h / 2) * s, cz, h * s, Math.min(h * 0.3, 0.045) * s, true)
  layer('base', 0.04, -0.57, 0.44)
  layer('seam', 0.07, -0.33, 0.09)
  layer('rim', 0, -0.16, 0.27)
  layer('ground', 0.055, -0.035, 0.07)
  const flat = (paint: Finish, x: number, y: number, z: number, w: number, h: number, d: number) =>
    mesher.box(finish[paint], cx + x, y * s, cz + z, w, h * s, d, true)
  const road = 0.56 * s, kerb = 0.95 * s
  for (const side of [-1, 1]) {
    flat('street', 0, 0.003, side * (Z - road), 2 * X - 0.54 * s, 0.012, 0.58 * s)
    flat('street', side * (X - road), 0.003, 0, 0.58 * s, 0.012, 2 * Z - 1.7 * s)
    flat('walk', 0, 0, side * (Z - kerb), 2 * X - 1.7 * s, 0.05, 0.2 * s)
    flat('walk', side * (X - kerb), 0, 0, 0.2 * s, 0.05, 2 * Z - 2.1 * s)
    for (const [length, along] of [[X, true], [Z, false]] as const) {
      const count = Math.floor((length - 1.9 * s) / (0.5 * s))
      for (let i = -count; i <= count; i++) {
        const at = i * 0.5 * s
        if (along) flat('stripe', at, 0.014, side * (Z - road), 0.22 * s, 0.006, 0.03 * s)
        else flat('stripe', side * (X - road), 0.014, at, 0.03 * s, 0.006, 0.22 * s)
      }
    }
    for (let i = 0; i < 6; i++) {
      for (const edge of [-1, 1]) {
        flat('white', side * (X - (1.65 - i * 0.1) * s), 0.019, edge * (Z - road), 0.055 * s, 0.008, 0.49 * s)
        flat('white', edge * (X - road), 0.019, side * (Z - (1.65 - i * 0.1) * s), 0.49 * s, 0.008, 0.055 * s)
      }
    }
  }
}

/** Lamps along the pavement, `u` tall like the buildings they stand beside. */
export function lightStreets(mesher: Mesher, cx: number, cz: number, X: number, Z: number, s: number): void {
  const u = UNIT, inner = 1.2 * s
  const lamp = (x: number, z: number) => {
    mesher.disc(finish.metal, x, 0, z, 0.025 * u, 0.8 * u, 6)
    mesher.box(finish.lamp, x, 0.735 * u, z, 0.115 * u, 0.19 * u, 0.115 * u)
    mesher.box(finish.metal, x, 0.914 * u, z, 0.16 * u, 0.052 * u, 0.16 * u)
  }
  for (const [half, along] of [[X, true], [Z, false]] as const) {
    const count = Math.max(2, Math.min(24, 2 * Math.round(half / (3.5 * s))))
    for (let i = 0; i < count; i++) {
      const at = ((i + 0.5) / count * 2 - 1) * (half - 1.2 * s)
      for (const side of [-1, 1]) {
        if (along) lamp(cx + at, cz + side * (Z - inner))
        else lamp(cx + side * (X - inner), cz + at)
      }
    }
  }
}

/** Both sets of fittings participate in the same wave as the buildings. */
export function dressBoard(mesher: Mesher, cx: number, cz: number, X: number, Z: number, s: number, theme: SkyTheme, before: SkyTheme | null) {
  const draw = (which: SkyTheme, swap: number) => {
    mesher.swap = swap
    trim(which, X / s, Z / s, (shape, paint, x, y, z) =>
      mesher.ornament(finish[paint], shape, cx + x * s, y * s, cz + z * s, s))
  }
  draw(theme, before === null ? 0 : 1)
  if (before !== null) draw(before, 2)
  mesher.swap = 0
}

function plant(mesher: Mesher, { x, z, size, kind }: Tree, theme: SkyTheme): void {
  const u = UNIT, h = size, y = h * 0.67 + 0.1, leaf = finish[kind]
  if (theme === 'neon') {
    // A substation fits the reserved tree footprint, below the label plane.
    // Full-size towers stay in the skyline, outside the editable diagram.
    const top = (.28 + .31 * h) * u
    mesher.box(finish.metal, x, .1 * u, z, .44 * u, top - .1 * u, .38 * u)
    mesher.box(finish.glass, x, top - .24 * u, z, .46 * u, .17 * u, .39 * u)
    const light = kind === 'pine' ? finish.pulse : kind === 'maple' ? finish.beacon : finish.sunlit
    mesher.box(light, x, top - .16 * u, z, .47 * u, .04 * u, .4 * u)
    for (const i of [-1, 0, 1]) mesher.box(finish.frame, x + i * .13 * u, top, z, .079 * u, .075 * u, .34 * u)
    return
  }
  mesher.box(finish.timber, x, 0, z, 0.085 * u, y * u, 0.085 * u)
  if (theme === 'retro') {
    mesher.box(leaf, x, (y - h * 0.24) * u, z, 0.58 * u, h * 0.48 * u, 0.58 * u)
    mesher.box(leaf, x, (y + h * 0.31 - 0.1) * u, z, 0.38 * u, 0.2 * u, 0.38 * u)
  } else if (theme === 'atlas') {
    mesher.disc(leaf, x, (y - .33 * h) * u, z, .145 * h * u, .22 * h * u, 10, 2)
    mesher.disc(leaf, x, (y - .11 * h) * u, z, .29 * h * u, .22 * h * u, 10)
    mesher.disc(leaf, x, (y + .11 * h) * u, z, .29 * h * u, .22 * h * u, 10, .5)
  } else if (kind === 'pine') {
    for (let i = 0; i < 3; i++) {
      mesher.disc(leaf, x, (y + (i - 1) * 0.19 * h - 0.23 * h) * u, z, h * (0.24 - i * 0.05) * u, h * 0.46 * u, 8, 0)
    }
  } else mesher.crown(leaf, x, y * u, z, 0.275 * h * u, 0.39 * h * u, x * z)
}

export function plantParks(mesher: Mesher, parks: Parks, theme: SkyTheme, before: SkyTheme | null): void {
  const u = UNIT
  for (const { x, y, w, h } of parks.lawns) {
    mesher.prism(finish.garden, footprint(w, h, 0.21 * u), x + w / 2, 0.019 * u, y + h / 2, 0.09 * u, 0.027 * u, true)
  }
  for (const { x, y, w, h } of parks.paths) {
    mesher.box(finish.walk, x + w / 2, 0.106 * u, y + h / 2, w, 0.02 * u, h, true)
  }
  for (const { x, z } of parks.benches) {
    mesher.box(finish.timber, x, 0.19 * u, z, 0.6 * u, 0.08 * u, 0.22 * u)
    mesher.box(finish.timber, x, 0.23 * u, z - 0.1 * u, 0.6 * u, 0.2 * u, 0.04 * u)
    for (const leg of [-1, 1]) mesher.box(finish.metal, x + leg * 0.22 * u, 0.11 * u, z, 0.06 * u, 0.12 * u, 0.18 * u)
  }
  // Use a tree's reserved footprint, never a model object or a wire label.
  const back = parks.trees.reduce<Tree | undefined>((best, tree) =>
    tree.size >= 1.1 && (!best || tree.x + tree.z < best.x + best.z) ? tree : best, undefined)
  const plantAll = (which: SkyTheme) => {
    for (const tree of parks.trees) {
      if (hasLandmark(which) && tree === back) {
        const scale = .53 * u
        landmark(which, 0, 0, (shape, paint, x, y, z) =>
          mesher.ornament(finish[paint], shape, back.x + x * scale, y * scale + .06 * u, back.z + z * scale, scale))
      } else plant(mesher, tree, which)
    }
  }
  const both = before !== null && before !== theme
  mesher.swap = both ? 1 : 0
  plantAll(theme)
  if (both) {
    mesher.swap = 2
    plantAll(before)
  }
  mesher.swap = 0
}

/** Ground that lawns may use: inside the pavement and its lamps. */
export function lawnArea(cx: number, cz: number, X: number, Z: number, s: number): Plot {
  const inset = 1.32 * s
  return { x: cx - X + inset, y: cz - Z + inset, w: 2 * (X - inset), h: 2 * (Z - inset) }
}
