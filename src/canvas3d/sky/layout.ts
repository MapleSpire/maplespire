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

/**
 * Sizes of the district, from the diagram alone. Pure, no three.
 *
 * Two scales meet here. Buildings keep the size of their shapes: one unit of
 * the site's model is always UNIT px. The board, its streets and the sky
 * around it grow with the diagram, so that 5 or 500 shapes make the same
 * picture seen from afar.
 */
import type { CameraLook } from '../camera'

export const UNIT = 48
/** One floor, in units. */
export const STOREY = 0.39
export const DRUM_STOREYS = 3
/** What a floor rises by when a building opens under the pointer, in units. */
export const STOREY_GAP = 0.36

export interface SkyNode {
  id: string
  kind: 'block' | 'drum' | 'person'
  rect: { x: number; y: number; w: number; h: number }
  baseY: number
  /** Height of the roof above baseY. */
  height: number
  floors: number
  /** Drums only. */
  radius: number
  outline?: { x: number; z: number }[]
  external: boolean
  hub: boolean
  /** 1 as painted, less for a shape the focus leaves aside. */
  strength: number
}

/** Every card has the floors of the site, whatever its size: the roofs of a
 * diagram stay level (188e38672). */
export const CARD_FLOORS = 2
export const CARD_HEIGHT = (CARD_FLOORS * STOREY + 0.12 + 0.278) * UNIT
export const PERSON_HEIGHT = 0.62 * UNIT

/** Sixth-and-a-half of the longest half side: the landscape's own unit. */
export interface Board { cx: number; cz: number; X: number; Z: number; street: number; scale: number }

export function boardFor(content: { cx: number; cz: number; width: number; height: number }): Board {
  const reach = Math.max(content.width, content.height) / 2 + 3 * UNIT
  // streets widen slowly with the board: on 200 shapes they still read
  const street = UNIT * Math.min(3.4, Math.max(1, Math.sqrt(reach / (6.5 * UNIT))))
  const pad = 1.35 * street + 1.7 * UNIT
  const X = Math.max(content.width / 2 + pad, 4.2 * UNIT)
  const Z = Math.max(content.height / 2 + pad, 4.2 * UNIT)
  return { cx: content.cx, cz: content.cz, X, Z, street, scale: Math.max(X, Z) / 6.5 }
}

/** The shape every other one talks to wears the accent roof, like the API of
 * the site. Only when there is no doubt about which one it is. */
export function hubOf(nodes: readonly string[], links: readonly { fromId: string; toId: string }[]): string | null {
  if (nodes.length < 4) return null
  const known = new Set(nodes), degree = new Map<string, Set<string>>()
  for (const { fromId, toId } of links) {
    if (fromId === toId || !known.has(fromId) || !known.has(toId)) continue
    for (const [a, b] of [[fromId, toId], [toId, fromId]]) {
      const peers = degree.get(a)
      if (peers) peers.add(b)
      else degree.set(a, new Set([b]))
    }
  }
  let best: string | null = null, most = 2, tie = false
  for (const [id, { size }] of degree) {
    if (size > most) [best, most, tie] = [id, size, false]
    else if (size === most) tie = true
  }
  return tie ? null : best
}

/** The opening shot of the site. Its lens of 36 degrees covers the box of the
 * model only, which stands below the middle of the page: across the whole
 * view that is about 52 degrees, with the board shifted down. The camera
 * stands 2.5 degrees higher here, since these roofs carry text to read. */
export const SKY_VIEW: CameraLook = { polar: 66, azimuth: 45, fov: 52, shift: { x: 0, y: 0.1 } }
/** Part of the view height kept for the sky above the board. A large diagram
 * needs the room for its names. */
export function skyHeadroom(shapes: number): number {
  return 0.3 - 0.18 * Math.min(1, Math.max(0, (shapes - 12) / 48))
}
/** Height of the two rows of bars at the bottom of the view, in CSS pixels. */
export const SKY_BARS = 122

/** Drag distance rarely lands on an exact multiple of 45 degrees. Give the
 * faces and diagonals a small landing zone with a smooth exit on each side. */
export function alignDrag(degrees: number): number {
  const stop = Math.round(degrees / 45) * 45
  const delta = degrees - stop, distance = Math.abs(delta)
  if (distance <= 1.5) return stop
  if (distance >= 5) return degrees
  const t = (distance - 1.5) / 3.5
  return stop + delta * t * t * (3 - 2 * t)
}
