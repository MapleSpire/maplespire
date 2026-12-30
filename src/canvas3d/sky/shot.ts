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
import type { Mood } from './moods'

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
  /** Street width in board pixels, independent of the landscape scale. */
  street: number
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

/** Sketch and Retro share the portion of the canvas between the editor panels
 * and the same pointer parallax. Screen positions use CSS pixels. */
export function panoramaFrame(at: SkyShot, size: { width: number; height: number }, look: THREE.Vector2) {
  const left = THREE.MathUtils.clamp((at.insets?.left ?? 0) / size.width, 0, .42)
  const right = THREE.MathUtils.clamp((at.insets?.right ?? 0) / size.width, 0, .42)
  const span = 1 - left - right
  if (!at.still) {
    const x = at.pointer ? 2 * (at.pointer.x / size.width - left) / span - 1 : 0
    const y = at.pointer ? 2 * at.pointer.y / size.height - 1 : 0
    look.x = THREE.MathUtils.damp(look.x, THREE.MathUtils.clamp(x, -1, 1), 8, at.dt)
    look.y = THREE.MathUtils.damp(look.y, THREE.MathUtils.clamp(y, -1, 1), 8, at.dt)
  }
  return { left, span, look }
}
