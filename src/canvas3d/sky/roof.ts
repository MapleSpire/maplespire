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

/* SPDX-License-Identifier: AGPL-3.0-or-later
 * Copyright (c) 2026 Olivier Albertini
 *
 * What a roof of the sky world says at each distance. From afar the mark of
 * the technology and the name share the whole roof, the mark being the larger
 * of the two. The type joins them as soon as it can be read; the description
 * comes last and is the first to leave. */

import type { Object3D } from 'three'
import { TITLE_SIZE, TITLE_STEP } from '../boardType'

/** 0: mark and name. 1: and the type. 2: and the description. */
export type RoofStage = 0 | 1 | 2
export const ROOF_STAGES: readonly RoofStage[] = [0, 1, 2]

/** Projected capital height before the roof's own scaling, in CSS pixels.
 * Keep details at a board overview. Tiny distant nodes still shed both rows. */
const TYPE_PX = 2.1
const DESCRIPTION_PX = 2.9
// Below this width the extra rows would shrink both the title and the icon
// to make space for unreadable text, even with a steep viewing angle.
const DETAIL_WIDTH_PX = 88

/** `capPx` is what a capital of a text of size 1 measures on screen. */
export function roofStage(capPx: number, typeSize: number, descriptionSize: number, projectedWidth: number): RoofStage {
  if (projectedWidth < DETAIL_WIDTH_PX) return 0
  if (descriptionSize * capPx >= DESCRIPTION_PX) return 2
  return typeSize * capPx >= TYPE_PX ? 1 : 0
}

/** A text block, measured at scale 1. */
export interface Block { width: number; height: number }

/** Vertical places are centres, in the shape's own units. */
export interface RoofLook {
  icon: { z: number; size: number } | null
  title: { z: number; sx: number; sy: number }
  description: { z: number; sx: number } | null
  badge: { z: number; sx: number } | null
}

/** The place of one mark or text: `sx` across the roof, `sy` along it. */
export interface RoofSpot { x: number; z: number; sx: number; sy: number }

/** Puts a flat child in its place; false when it is there already. The depth
 * of a child is its y when the mesh is turned to lie down (texts, icons), its
 * z when the geometry already lies flat (plates): both take `sy`. */
export function layOnRoof(child: Object3D, { x, z, sx, sy }: RoofSpot): boolean {
  const { position, scale } = child
  if (position.x === x && position.z === z && scale.x === sx && scale.y === sy && scale.z === sy) return false
  position.x = x
  position.z = z
  scale.set(sx, sy, sy)
  return true
}

const GAP = 3
/** Three lines need more of the roof than one, at the cost of the mark. */
const TITLE_SHARE = [0.4, 0.52, 0.6]
/** Letters lie on the roof: a little taller, they read better at an angle. */
const TALLER = 1.3
const ICON_MAX = 48
/** Below this, a description would leave no room for the name and the mark. */
const CORE_MIN = 34

function rows(title: Block): number {
  return Math.min(3, Math.max(1, Math.round(title.height / (TITLE_SIZE * TITLE_STEP))))
}

/** The largest the name can be in a room, never stretched beyond `TALLER`. */
function fit(title: Block, width: number, height: number) {
  const wide = width / Math.max(1, title.width), high = height / Math.max(1, title.height)
  const sy = Math.min(high, wide * TALLER)
  return { sx: Math.min(wide, sy), sy }
}

export function roofLook(
  stage: RoofStage,
  room: { top: number; bottom: number; width: number },
  content: { icon: boolean; title: Block; description: number; badge: number; descriptionWidth?: number; badgeWidth?: number },
): RoofLook {
  const full = Math.max(1, room.bottom - room.top)
  // Leave 72 units for the mark, name and gutters. Only spend surplus
  // space on the two small rows, and respect the actual translated widths.
  const scale = Math.max(1, Math.min(1.75, (full - 72) / Math.max(1, content.description + content.badge)))
  const badgeScale = Math.min(scale, room.width / Math.max(1, content.badgeWidth ?? 1))
  const subScale = Math.min(scale, room.width / Math.max(1, content.descriptionWidth ?? 1))
  const badge = stage >= 1 ? content.badge * badgeScale : 0
  const under = full - (badge ? badge + GAP : 0)
  const sub = content.description * subScale
  const description = stage === 2 && under - sub - GAP >= CORE_MIN ? sub : 0
  const core = Math.max(1, under - (description ? description + GAP : 0))
  const gap = content.icon ? GAP : 0
  // A larger subtitle needs a distinct title above it.
  const share = content.icon ? Math.max(TITLE_SHARE[rows(content.title) - 1], description && subScale > 1 ? .46 : 0) : 1
  const { sx, sy } = fit(content.title, room.width, (core - gap) * share)
  const titleH = content.title.height * sy
  const size = content.icon ? Math.min(ICON_MAX, room.width * 0.5, core - gap - titleH) : 0

  // what is left over opens the rows a little, then the margins
  const parts = [size, titleH, description, badge].filter(Boolean)
  const spare = full - parts.reduce((sum, part) => sum + part, 0)
  const step = Math.min(8, spare / parts.length)
  let z = room.top + (spare - step * (parts.length - 1)) / 2
  const place = (height: number) => {
    const middle = z + height / 2
    z += height + step
    return middle
  }
  return {
    icon: size ? { z: place(size), size } : null,
    title: { z: place(titleH), sx, sy },
    description: description ? { z: place(description), sx: subScale } : null,
    badge: badge ? { z: place(badge), sx: badgeScale } : null,
  }
}

/** The lid of a store: a round roof, with the mark above the name. `z` counts
 * from the centre of a lid of radius `r`. */
export function lidLook(r: number, title: Block) {
  const inner = r * 0.94
  const size = r * [0.84, 0.62, 0.48][rows(title) - 1]
  // the corners of the mark touch the rim
  const top = -Math.sqrt(inner * inner - (size * size) / 4)
  const first = top + size + 2
  let best = { z: 0, sx: 0, sy: 0 }
  // a taller name reaches where the lid is narrower: keep the largest letters
  for (let last = first + 8; last < inner * 0.9; last += 1) {
    const reach = Math.max(Math.abs(first), last)
    const found = fit(title, 2 * Math.sqrt(inner * inner - reach * reach), last - first)
    if (Math.min(found.sx, found.sy) > Math.min(best.sx, best.sy)) best = { z: (first + last) / 2, ...found }
  }
  return { icon: { z: top + size / 2, size }, title: best }
}

/** Keep the existing mark and name at a distance. Up close fit each row
 * inside the narrower of the two chords at its top and bottom edges. */
export function lidDetails(stage: RoofStage, r: number, title: Block, summary: Block, type: Block): RoofLook {
  if (stage === 0) return { ...lidLook(r, title), description: null, badge: null }
  const inner = r * .94
  const gap = r * .03
  const top = -inner * .95
  const chord = (z: number) => 2 * Math.sqrt(Math.max(0, inner * inner - z * z))
  let bottom = inner * .71
  const row = (block: Block, limit: number) => {
    const sx = Math.min(1, limit / Math.max(1, block.height), chord(bottom) / Math.max(1, block.width),
      chord(bottom - limit) / Math.max(1, block.width))
    const height = block.height * sx
    const z = bottom - height / 2
    bottom -= height + gap
    return { z, sx }
  }
  const badge = row(type, r * .29)
  const description = stage === 2 && summary.height ? row(summary, r * .53) : null
  const room = bottom - top - gap
  const titleShare = Math.max(TITLE_SHARE[rows(title) - 1], description ? .5 : 0)
  const iconSize = Math.min(chord(top), room * (1 - titleShare))
  const first = top + iconSize + gap
  const size = fit(title, Math.min(chord(first), chord(bottom)), bottom - first)
  return {
    icon: { z: top + iconSize / 2, size: iconSize },
    title: { z: (first + bottom) / 2, ...size },
    description, badge,
  }
}
