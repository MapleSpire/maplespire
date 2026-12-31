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

import type { ConnectionHighlightStyle } from '../types'
import type { SkinConfig } from '../skins/types'
import { drawStrands, hexToRgba, isDarkColor, lighten as lightenHex, type ResolvedConnectionAnimation } from '../skins/connectionAnimation'
import {
  motionTime, sampleScenery, signalOpacity, signalPhase, TRAIL_COUNT, TRAIL_STEP,
  type ConnectionMotion, type SceneryMotion,
} from './connectionMotion'
import type { Illustration } from './illustration'
import { line, shadow, type Ctx } from './ink'

export function drawSceneryMotion(
  ctx: Ctx, effect: SceneryMotion, leaf: Illustration['leaf'], w: number, h: number, seconds: number,
) {
  sampleScenery(effect, w, h, seconds, (x, y, angle, size, color, alpha) => {
    if (effect.kind === 'leaves') leaf?.(ctx, x, y, angle, size, color, effect.ink)
    else {
      ctx.globalAlpha = alpha
      line(ctx, [x - size, y, x + size, y], color, 1.8)
      line(ctx, [x, y - size, x, y + size], color, 1.8)
    }
  })
}

type Point = { x: number; y: number }
interface EffectPath {
  pointAt(t: number): Point
  tangentAt(t: number): Point
  trace(): void
  label?: Point & { width: number; height: number }
}

function disc(ctx: Ctx, p: Point, radius: number) {
  ctx.beginPath()
  ctx.arc(p.x, p.y, radius, 0, Math.PI * 2)
  ctx.fill()
}

function drawSignal(
  ctx: Ctx, motion: ConnectionMotion, color: string, phase: number,
  pointAt: EffectPath['pointAt'], label: EffectPath['label'],
) {
  const p = pointAt(phase)
  let fade = signalOpacity(phase)
  if (label) {
    const dx = Math.max(label.x - p.x, p.x - label.x - label.width, 0)
    const dy = Math.max(label.y - p.y, p.y - label.y - label.height, 0)
    fade = Math.min(fade, Math.hypot(dx, dy) / 7)
  }
  if (fade <= 0) return
  const alpha = ctx.globalAlpha * fade
  ctx.globalAlpha = alpha
  ctx.strokeStyle = motion.rim
  ctx.fillStyle = color
  if (motion.steps) {
    ctx.lineWidth = 2
    ctx.lineJoin = 'miter'
    ctx.fillRect(p.x - 4, p.y - 4, 8, 8)
    ctx.strokeRect(p.x - 4, p.y - 4, 8, 8)
    return
  }
  if (motion.glow) shadow(ctx, color, motion.glow)
  if (motion.trail) {
    for (let i = 1; i <= TRAIL_COUNT && phase - i * TRAIL_STEP > 0.026; i++) {
      ctx.globalAlpha = alpha * (1 - i / (TRAIL_COUNT + 1))
      disc(ctx, pointAt(phase - i * TRAIL_STEP), 5.6 * 0.69)
    }
    ctx.globalAlpha = alpha
  }
  disc(ctx, p, 5.6)
  ctx.lineWidth = 1.65
  ctx.stroke()
  ctx.fillStyle = '#fffac9'
  disc(ctx, { x: p.x - 1, y: p.y - 1 }, 1.7)
}

/** Called inside a saved canvas state, in diagram coordinates. */
export function drawConnectionEffect(
  ctx: Ctx, style: ConnectionHighlightStyle, timeMs: number, index: number,
  skin: SkinConfig, colors: ResolvedConnectionAnimation, motion: ConnectionMotion | undefined,
  { pointAt, tangentAt, trace, label }: EffectPath,
) {
  const { color: base, highlight: tint, strands: strandColors, electric: electricColor } = colors
  const { x: fromX, y: fromY } = pointAt(0)
  const { x: toX, y: toY } = pointAt(1)
  const time = motionTime(timeMs / 1000, style, motion) * 1000
  const glow = motion?.glow ?? 6
  const particle = (p: Point, r: number) => {
    if (motion?.steps) ctx.fillRect(p.x - r, p.y - r, 2 * r, 2 * r)
    else disc(ctx, p, r)
  }
  if (motion) {
    ctx.lineCap = motion.steps ? 'square' : 'round'
    ctx.lineJoin = motion.steps ? 'miter' : 'round'
    if (glow && style !== 'traveling-dot' && style !== 'strands') shadow(ctx, base, glow * 0.6)
  }

  switch (style) {
    case 'traveling-dot': {
      if (motion) {
        drawSignal(ctx, motion, base, signalPhase(timeMs / 1000, index, motion), pointAt, label)
        break
      }
      const cycle = 1500
      const animT = (time % cycle) / cycle
      const pos = pointAt(animT)

      ctx.fillStyle = hexToRgba(base, 0.25)
      particle(pos, 8)

      ctx.fillStyle = '#FFFFFF'
      particle(pos, 4)

      ctx.fillStyle = base
      particle(pos, 2.5)
      break
    }

    case 'gradient-flow': {
      const cycle = 2000
      const offset = (time % cycle) / cycle
      const gradient = ctx.createLinearGradient(fromX, fromY, toX, toY)
      gradient.addColorStop((offset + 0.0) % 1, hexToRgba(base, 0))
      gradient.addColorStop((offset + 0.25) % 1, hexToRgba(base, 0.5))
      gradient.addColorStop((offset + 0.5) % 1, hexToRgba(tint, 0.95))
      gradient.addColorStop((offset + 0.75) % 1, hexToRgba(base, 0.5))
      gradient.addColorStop((offset + 0.999) % 1, hexToRgba(base, 0))

      ctx.strokeStyle = gradient
      ctx.lineWidth = 4
      trace()
      ctx.stroke()
      break
    }

    case 'lightning': {
      const cycle = 1600
      const sweep = (time % cycle) / cycle
      // Bolt grows from source (t=0) toward target (t=1)
      const maxT = sweep
      const timeSeed = time * 0.018

      const segments = 24
      for (let bolt = 0; bolt < 2; bolt++) {
        ctx.beginPath()
        let started = false
        for (let i = 0; i <= segments; i++) {
          const t = i / segments
          if (t > maxT) break
          const base = pointAt(t)
          const envelope = Math.sin((t / Math.max(0.001, maxT)) * Math.PI)
          const jitter = Math.sin(t * 40 + timeSeed + bolt * 3.14) * 5 * envelope
          const perpAngle = Math.atan2(toY - fromY, toX - fromX) + Math.PI / 2
          const bx = base.x + Math.cos(perpAngle) * jitter
          const by = base.y + Math.sin(perpAngle) * jitter
          if (!started) {
            ctx.moveTo(bx, by)
            started = true
          } else {
            ctx.lineTo(bx, by)
          }
        }
        if (started) {
          const alpha = bolt === 0 ? 0.6 : 0.35
          ctx.strokeStyle = hexToRgba(bolt === 0 ? base : tint, alpha)
          ctx.lineWidth = bolt === 0 ? 2.5 : 4
          ctx.stroke()
        }
      }

      // Bright strike flash at the leading edge
      if (maxT > 0.01) {
        const leadPos = pointAt(Math.min(1, maxT))
        ctx.fillStyle = 'rgba(255, 255, 255, 0.9)'
        particle(leadPos, 3)
        ctx.fillStyle = hexToRgba(tint, 0.4)
        particle(leadPos, 7)
      }
      break
    }

    case 'pulse': {
      const cycle = 1400
      const pulseT = (time % cycle) / cycle
      if (motion) {
        for (let i = 0; i < 3; i++) {
          const t = (pulseT + i / 3) % 1
          const p = pointAt(t)
          const swell = Math.sin(t * Math.PI)
          const radius = 3 + 7 * swell
          ctx.strokeStyle = hexToRgba(base, swell)
          ctx.lineWidth = 2.5
          ctx.beginPath()
          if (motion.steps) ctx.rect(p.x - radius, p.y - radius, radius * 2, radius * 2)
          else ctx.arc(p.x, p.y, radius, 0, Math.PI * 2)
          ctx.stroke()
          ctx.fillStyle = hexToRgba(tint, swell)
          particle(p, 3)
        }
        break
      }
      for (let i = 0; i < 4; i++) {
        const ringT = (pulseT + i / 4) % 1
        const alpha = (1 - ringT) * 0.35
        const width = 2 + ringT * 12
        ctx.strokeStyle = hexToRgba(base, alpha)
        ctx.lineWidth = width
        trace()
        ctx.stroke()
      }

      // Bright center line
      ctx.strokeStyle = hexToRgba(tint, 0.8)
      ctx.lineWidth = 2.5
      trace()
      ctx.stroke()
      break
    }

    case 'sparkle': {
      const sparkleCount = 6
      const cycle = 1800
      for (let i = 0; i < sparkleCount; i++) {
        const offset = i / sparkleCount
        const localT = ((time + offset * cycle) % cycle) / cycle
        const pos = pointAt(localT)
        const fade = Math.sin(localT * Math.PI)

        ctx.fillStyle = `rgba(255, 255, 255, ${fade})`
        particle(pos, 1.5 + fade * 1.5)

        ctx.fillStyle = hexToRgba(tint, fade * 0.5)
        particle(pos, 3 + fade * 3)
      }

      // Subtle glow line underneath
      ctx.strokeStyle = hexToRgba(base, 0.2)
      ctx.lineWidth = 4
      trace()
      ctx.stroke()
      break
    }

    case 'energy-beam': {
      const intensity = 0.6 + 0.4 * Math.sin(time * 0.004)

      // Outer aura
      ctx.strokeStyle = hexToRgba(base, 0.2 * intensity)
      ctx.lineWidth = 14
      trace()
      ctx.stroke()

      // Mid glow
      ctx.strokeStyle = hexToRgba(lightenHex(base, 0.2), 0.4 * intensity)
      ctx.lineWidth = 8
      ctx.stroke()

      // Core beam
      ctx.strokeStyle = hexToRgba(tint, 0.9 * intensity)
      ctx.lineWidth = 3
      ctx.stroke()

      // Traveling energy packet
      const cycle = 1200
      const animT = (time % cycle) / cycle
      const pos = pointAt(animT)

      ctx.fillStyle = `rgba(255, 255, 255, ${0.8 * intensity})`
      particle(pos, 3)

      ctx.fillStyle = hexToRgba(tint, 0.4 * intensity)
      particle(pos, 6)
      break
    }

    case 'neon-dash': {
      const dashLen = 10
      const gapLen = 6
      const totalLen = dashLen + gapLen
      const speed = 0.06
      const offset = -((time * speed) % totalLen)

      ctx.save()
      ctx.setLineDash([dashLen, gapLen])
      ctx.lineDashOffset = offset

      // Neon glow layers
      ctx.shadowColor = base
      ctx.shadowBlur = glow * 2
      ctx.strokeStyle = hexToRgba(base, 0.5)
      ctx.lineWidth = 5
      trace()
      ctx.stroke()

      ctx.shadowBlur = glow
      ctx.strokeStyle = hexToRgba(tint, 0.8)
      ctx.lineWidth = 3
      ctx.stroke()

      ctx.shadowBlur = 0
      ctx.strokeStyle = motion?.rim ?? skin.anchors.stroke
      ctx.lineWidth = 1.5
      ctx.stroke()

      ctx.restore()
      break
    }

    case 'strands': {
      const strandSpan = Math.hypot(toX - fromX, toY - fromY)
      drawStrands(ctx, {
        pointAt,
        tangentAt,
        colors: strandColors,
        timeMs: time,
        // Tuned from a playground config (amplitude .25, waviness .65,
        // thickness .35, glow .7, taper 5.6, spread .2, intensity .2, scale .55,
        // speed .45), mapped to px against the connection length.
        radius: Math.max(4, Math.min(14, strandSpan * 0.021)),
        twist: 1.04,
        thickness: 1.35,
        glow: glow * 0.45,
        taper: 3.1,
        speed: 0.002,
        spread: 0.2,
        intensity: 0.2,
        additive: isDarkColor(skin.canvas.bg),
        spine: true, // the connection line is part of the effect
      })
      break
    }

    case 'electric': {
      // A turbulent electric arc wriggling along the line — the canvas take on the
      // SVG turbulence/displacement "electric border". The path is displaced
      // perpendicular by a summed-sine fractal (three octaves) that flows over
      // time, tapered to nothing at the ends so it meets the shapes, and drawn as
      // an outer glow → mid arc → white-hot core, with a subtle flicker.
      const N = 64
      const tt = time * 0.001
      const span = Math.hypot(toX - fromX, toY - fromY)
      const amp = Math.max(3, Math.min(8, span * 0.02))
      const flick = 0.72 + 0.28 * Math.sin(time * 0.021) * Math.sin(time * 0.037)
      const ec = electricColor

      const traceArc = (aScale: number, seed: number, spd: number) => {
        ctx.beginPath()
        for (let i = 0; i <= N; i++) {
          const t = i / N
          const p = pointAt(t)
          const tan = tangentAt(t)
          const nx = -tan.y, ny = tan.x
          const env = Math.sin(t * Math.PI) // → 0 at both ends
          const noise =
            Math.sin(t * 8 * Math.PI + seed + tt * spd) +
            0.55 * Math.sin(t * 17 * Math.PI + seed * 1.7 - tt * spd * 1.4) +
            0.3 * Math.sin(t * 33 * Math.PI + seed * 2.3 + tt * spd * 1.9)
          const d = noise * amp * aScale * env
          const x = p.x + nx * d, y = p.y + ny * d
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y)
        }
      }

      ctx.save()
      ctx.lineCap = motion?.steps ? 'square' : 'round'
      ctx.lineJoin = motion?.steps ? 'miter' : 'round'
      // outer glow
      ctx.shadowColor = ec
      ctx.shadowBlur = glow * 2.5
      ctx.strokeStyle = hexToRgba(ec, 0.42 * flick)
      ctx.lineWidth = 4.5
      traceArc(1, 0, 7); ctx.stroke()
      // second, tighter arc offset the other way
      ctx.shadowBlur = glow * 1.5
      ctx.strokeStyle = hexToRgba(ec, 0.6 * flick)
      ctx.lineWidth = 2.4
      traceArc(0.62, 2.4, -6); ctx.stroke()
      // white-hot core
      ctx.shadowBlur = glow
      ctx.strokeStyle = hexToRgba(lightenHex(ec, 0.72), 0.95 * flick)
      ctx.lineWidth = 1.4
      traceArc(1, 0, 7); ctx.stroke()
      ctx.restore()
      break
    }
  }
}
