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

import type { SkinConfig } from '../../skins/types'
import type { GroupAccentBox } from './objectBox'

type Bar = SkinConfig['bottomBar']

/** Inside the silhouette, follow the front arc of an actual cylinder.
 * A storage object on a flat illustrated plate has no cylinder depth. */
export function drawPerspectiveIndicator(
  ctx: CanvasRenderingContext2D,
  box: GroupAccentBox,
  colors: readonly string[],
  bar: Bar,
  cap = 0,
) {
  const { x, y, w, h } = box
  if (!colors.length || w <= 0 || h <= 0) return
  const style = bar.indicator
  ctx.globalAlpha *= bar.opacity
  if (!style) {
    // Compatible with custom skins that specify a full-width stripe.
    const height = Math.min(h, Math.max(0, bar.height))
    ctx.beginPath()
    ctx.roundRect(x, y + h - height, w, height, [0, 0, bar.cornerRadius, bar.cornerRadius])
    ctx.clip()
    colors.forEach((color, i) => {
      ctx.fillStyle = color
      ctx.fillRect(x + i * w / colors.length, y + h - height, w / colors.length, height)
    })
    return
  }

  const scale = Math.min(1, h / 140)
  const height = Math.min(h / 12, Math.max(2, style.height * scale))
  const inset = Math.max(1, Math.min(h / 16, style.inset * scale))
  const room = cap ? w : w - Math.min(w / 2, Math.max(0, style.reserveEnd ?? 0))
  const width = Math.min(180, room * Math.min(0.8, Math.max(0.15, style.span)))
  const cx = x + room / 2
  const cy = y + h - inset - height / 2
  const step = width / colors.length
  const round = bar.cornerRadius > 0 && step > height * 2
  const gap = Math.min(1.5, step / 5)
  const pad = round ? height / 2 : 0
  ctx.lineCap = round ? 'round' : 'butt'
  ctx.setLineDash([])
  ctx.shadowColor = 'transparent'
  const stroke = (left: number, right: number, color: string, weight: number) => {
    ctx.beginPath()
    if (cap > 0) {
      ctx.ellipse(cx, cy - cap, w / 2, cap, 0, Math.acos(left * 2 / w), Math.acos(right * 2 / w), true)
    } else {
      ctx.moveTo(cx + left, cy)
      ctx.lineTo(cx + right, cy)
    }
    ctx.lineWidth = weight
    ctx.strokeStyle = color
    ctx.stroke()
  }
  const start = -width / 2
  stroke(start + pad, -start - pad, style.outline, height + 2)
  colors.forEach((color, i) => {
    const left = start + i * step + pad + (i > 0 ? gap / 2 : 0)
    const right = start + (i + 1) * step - pad - (i < colors.length - 1 ? gap / 2 : 0)
    stroke(left, right, color, height)
  })
}
