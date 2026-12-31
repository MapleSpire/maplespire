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

import type { C4Type, ConnectionHighlightStyle } from '../types'
import type { ResolvedConnectionAnimation } from '../skins/connectionAnimation'

type Style = Exclude<ConnectionHighlightStyle, 'none'>

/** The plugin supplies data only. No canvas, scene, timer or renderer handles. */
export interface ConnectionMotion {
  signal: string
  byType?: Partial<Record<C4Type, string>>
  rim: string
  glow: number
  trail: boolean
  steps?: number
  scenery?: SceneryMotion
  /** Rate relative to the standard effect, per editor style. */
  rate?: Partial<Record<Style, number>>
}

export function signalPalette(colors: ResolvedConnectionAnimation, motion?: ConnectionMotion, type?: C4Type) {
  if (!motion) return colors
  const color = (type && motion.byType?.[type]) ?? motion.signal
  return { ...colors, color, strands: [color, ...colors.strands.slice(1)] }
}

/** Seconds on the plugin's clock. Stepped themes hold the whole effect
 * (including sparks and noise) between two successive positions. */
export function motionTime(seconds: number, style: ConnectionHighlightStyle, motion?: ConnectionMotion) {
  if (!motion || style === 'none') return seconds
  const t = seconds * (motion.rate?.[style] ?? 1)
  return motion.steps && style !== 'traveling-dot' ? Math.floor(t * 0.36 * motion.steps) / (0.36 * motion.steps) : t
}

export function signalPhase(seconds: number, index: number, motion: ConnectionMotion) {
  const raw = (motionTime(seconds, 'traveling-dot', motion) * 0.36 + index * 0.37 + 0.08) % 1
  return motion.steps ? Math.round(raw * motion.steps) / motion.steps : raw
}

export function signalOpacity(phase: number) {
  return Math.max(0, Math.min(1, phase * 19 - 0.5, (1 - phase) * 13 - 1.1))
}

export const TRAIL_COUNT = 13
export const TRAIL_STEP = 0.0062

export type SceneryMotion =
  | { kind: 'stars'; color: string }
  | { kind: 'leaves'; colors: string[]; ink: string; outline: number[][] }

const noise = (i: number) => (Math.sin(i * 981.735) + 1) * 345.17 % 1

/** Relative to the centre of the paper or board. */
export function sampleScenery(
  effect: SceneryMotion, w: number, h: number, time: number,
  draw: (x: number, y: number, angle: number, size: number, color: string, opacity: number, index: number) => void,
) {
  const margin = Math.min(w * 0.096, 184)
  if (effect.kind === 'leaves') {
    for (let i = 0; i < 11; i++) {
      const fall = (time * (0.026 + noise(i) * 0.023) + i * 0.348) % 1
      const dx = (0.1 + noise(i + 6) * 0.89) * margin + Math.cos(time * 0.63 + i) * 31
      const size = (0.51 + 0.46 * noise(i * 2)) * Math.min(w / 1240, 1.35)
      draw((i % 2 ? -1 : 1) * (w / 2 - dx), (fall - 0.5) * h * 1.2, time * (0.53 + noise(i)) + i * 0.53,
        size, effect.colors[i % effect.colors.length], 1, i)
    }
  } else {
    for (let i = 0; i < 24; i++) {
      const alpha = (1 + Math.sin(time * 1.98 + i * 2)) * 0.5
      draw((i % 2 ? 1 : -1) * (w / 2 - noise(i) * margin), h * (-0.4 + 0.65 * noise(i + 7)), 0,
        1 + 3 * alpha, effect.color, alpha, i)
    }
  }
}
