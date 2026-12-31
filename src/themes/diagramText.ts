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

import type { ObjectTextRect } from '../canvas/objectContentLayout'
import type { Ctx } from './ink'

export const diagramFonts = {
  ui: '"Diagram Inter", Inter', mono: '"Diagram Mono", "JetBrains Mono"',
  hand: 'Caveat', tech: 'Refinery', pixel: '"Jersey 10"',
}

type Lettering = {
  size: number
  ink: string
  family?: string
  weight?: number
  spacing?: number
  left?: boolean
  editing?: boolean
  fixedSize?: boolean
  leadingIcon?: (x: number, y: number) => void
}

/** The same fitted line supplies the inline editor with its hit area.
 * Fit a long title down to a readable size, then ellipsize by code point. */
export function diagramText(
  c: Ctx, text: string, x: number, y: number, width: number,
  { size, ink, family = diagramFonts.ui, weight = 600, spacing = 0, left, editing, leadingIcon, fixedSize }: Lettering,
): ObjectTextRect {
  c.save()
  c.textAlign = left ? 'left' : 'center'
  c.textBaseline = 'alphabetic'
  c.fillStyle = ink
  c.letterSpacing = spacing + 'px'
  if (leadingIcon) width = Math.max(1, width - 18)
  const font = (px: number) => weight + ' ' + px + 'px ' + family + ', Arial'
  c.font = font(size)
  const measured = c.measureText(text).width
  const limit = fixedSize ? width : width * 1.12
  if (measured > limit) {
    if (!fixedSize) {
      size = Math.max(Math.min(size, 11), size * width / measured)
      c.font = font(size)
    }
    if (c.measureText(text).width > limit) {
      const letters = Array.from(text)
      const tail = text.startsWith('[') && text.endsWith(']') ? '…]' : '…'
      let min = 0, max = letters.length
      while (max - min > 1) {
        const mid = Math.floor((min + max) / 2)
        if (c.measureText(letters.slice(0, mid).join('') + tail).width <= width) min = mid
        else max = mid
      }
      text = letters.slice(0, min).join('') + tail
    }
  }
  if (!editing && text) {
    if (leadingIcon) {
      x += left ? 18 : 9
      const start = left ? x : x - Math.min(width, c.measureText(text).width) / 2
      c.save()
      leadingIcon(start - 11, y)
      c.restore()
    }
    const metric = c.measureText('HÉgj')
    c.fillText(text, x, y + (metric.actualBoundingBoxAscent - metric.actualBoundingBoxDescent) * 0.5, width)
  }
  c.restore()
  return {
    x: left ? x : x - width / 2, y: y - size * 0.5, width, height: size, lineHeight: size, fontSize: size,
    ...(left ? { align: 'left' } : {}),
  }
}
