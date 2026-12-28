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

import { defineTheme } from '../../plugins/sdk/contract'
import { eightBitSkin } from './light'
import { drawPixelArtRect, drawPixelArtCylinder } from '../../canvas/engine/objectBox'

/**
 * Official 8-bit theme. Object box = pixel-art rect. The pixel grid snap and the
 * font floor are cross-cutting (they affect shared content layout, not just the
 * box), so they're declared via `meta.pixelSnap` / `meta.fontMinSize` and applied
 * by the engine.
 */
const ps = eightBitSkin.renderStyle.pixelSize || 2

export const eightbitTheme = defineTheme({
  meta: {
    id: eightBitSkin.id,
    name: eightBitSkin.name,
    version: '1.0.0',
    trust: 'official',
    pixelSnap: ps,
    fontMinSize: 8,
  },

  object: {
    mode: 'replace',
    draw(d, args) {
      const cd = d as unknown as CanvasRenderingContext2D
      const { geom, fill, stroke, type, state } = args
      const { x, y, w, h } = geom
      const objSkin = eightBitSkin.objects[type]
      const shadowColor = state.external ? objSkin.shadowColorExternal : objSkin.shadowColor
      if (type === 'store') {
        drawPixelArtCylinder(cd, x, y, w, h, fill, stroke as string, shadowColor, ps)
      } else {
        drawPixelArtRect(cd, x, y, w, h, fill, stroke as string, shadowColor, ps)
      }
      d.lineWidth = 1
      d.shadowColor = 'transparent'
    },
  },

  // Group box (8-bit): pixel border with stepped bevel corners. Parent-wrapper
  // groups fill at full alpha; standard groups use the configured fill/stroke
  // alphas. No double-stroke and no selection glow (the engine skips glow for
  // pixel-snap themes). `fill`/`stroke` are engine-resolved.
  group: {
    mode: 'replace',
    draw(d, args) {
      const cd = d as unknown as CanvasRenderingContext2D
      const { x, y, w, h } = args.geom
      const { fill, stroke, fillAlpha, strokeAlpha, strokeWidth, isParentWrapper } = args
      // Pixel border thickness in whole pixel-blocks; honors a user width.
      const borderW = ps * (strokeWidth ? Math.max(1, Math.round(strokeWidth)) : 2)
      const cornerGap = borderW

      if (isParentWrapper) {
        cd.fillStyle = fill
        cd.fillRect(x, y, w, h)
        cd.fillStyle = stroke
      } else {
        // Background fill (skipped when the group is transparent), then the
        // pixel border. Alphas are engine-resolved so per-group opacity wins.
        if (fillAlpha > 0) {
          cd.globalAlpha = fillAlpha
          cd.fillStyle = fill
          cd.fillRect(x, y, w, h)
        }
        cd.globalAlpha = strokeAlpha
        cd.fillStyle = stroke
      }

      // Border segments
      cd.fillRect(x + cornerGap, y, w - cornerGap * 2, borderW)
      cd.fillRect(x + cornerGap, y + h - borderW, w - cornerGap * 2, borderW)
      cd.fillRect(x, y + cornerGap, borderW, h - cornerGap * 2)
      cd.fillRect(x + w - borderW, y + cornerGap, borderW, h - cornerGap * 2)
      // Stepped corner fills
      cd.fillRect(x + cornerGap - ps, y + cornerGap - ps, ps, ps)
      cd.fillRect(x + w - cornerGap, y + cornerGap - ps, ps, ps)
      cd.fillRect(x + cornerGap - ps, y + h - cornerGap, ps, ps)
      cd.fillRect(x + w - cornerGap, y + h - cornerGap, ps, ps)
    },
  },
})
