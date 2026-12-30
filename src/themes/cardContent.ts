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

import type { C4Object } from '../types'
import type { ObjectTextBounds } from '../canvas/objectContentLayout'
import { objectShortDescription } from '../lib/objectDescription'
import { technologyNamesOf } from '../lib/technologyUsage'
import { diagramFonts as font, diagramText } from './diagramText'
import { line, paint, type Ctx } from './ink'
import type { Illustration, Glyph } from './illustration'

function fitsCard({ size }: C4Object) {
  return size.width >= 100 && size.height >= 76
}

/** On a one-line card the type occupies the summary slot. C4 and
 * MapleSpire have a separate row for the short description. */
export function shapeSummary(object: C4Object, compactArt?: Illustration) {
  if (compactArt && compactArt.kind !== 'c4' && !compactArt.header && fitsCard(object)) return undefined
  return objectShortDescription(object)
}

/** Keep measured multi-line text and the technology badge when space is
 * tight in detailed mode. Pinned cylinder icons need the lid-aware layout. */
export function usesCardContent(
  art: Illustration, object: C4Object, compact: boolean, hasLogo: boolean, explicitIcon: boolean,
) {
  const { width, height } = object.size
  if (!fitsCard(object)) return false
  if (art.kind === 'c4') {
    return object.scope !== 'external' && (object.type === 'app' || (object.type === 'store' && !explicitIcon))
  }
  if (art.header && !art.header(width, height)) return false
  return compact || (height >= 110 && !hasLogo)
}

interface CardData {
  object: C4Object
  art: Illustration
  glyph: Glyph
  dark: boolean
  compact: boolean
  brief?: string
  type: string
  shortType: string
  actionRoom: number
  container: string
  editingTitle: boolean
  editingDescription: boolean
  explicitIcon: boolean
  icon: (x: number, y: number, size: number, color: string, dark: boolean) => void
}

/** Illustrated cards share the same content contract. Each composition owns
 * its typography and spacing. Geometry stays in the diagram's world units. */
export function cardContent(c: Ctx, data: CardData): ObjectTextBounds {
  const { object, art, glyph, dark, compact, brief, editingTitle, editingDescription, icon } = data
  const { x, y } = object.position
  const { width: w, height: h } = object.size
  const cx = w / 2, api = glyph === 'api', store = glyph === 'sql'
  const face = art.face?.(glyph, dark)
  const ink = face?.text ?? '#ffffff'
  const sub = face?.sub ?? '#e1f9ff'
  const accent = face?.accent ?? '#edfaff'
  const tech = compact ? '' : technologyNamesOf(object).join(' · ')
  const title = object.name
  const room = w - 20
  const scale = Math.min(1, h / 132, w / 165)
  const capIcon = (size: number) => Math.min(size, w * 0.46, h * 0.46, 92)
  const twoRows = !!brief && !!tech && h >= 110
  let heading
  let description: ObjectTextBounds['description'] = null
  c.save()
  c.translate(x, y)
  c.lineJoin = c.lineCap = 'round'
  if (art.kind === 'c4') {
    const cylinder = store && !data.explicitIcon
    if (!cylinder) icon(cx, h * 0.212, capIcon(h * 0.24), accent, true)
    heading = diagramText(c, title, cx, h * (cylinder ? 0.366 : 0.458), room,
      { size: (api ? 26 : 21) * scale, ink, weight: 750, spacing: -0.56, editing: editingTitle })
    const kind = object.type === 'app' || store ? data.container : data.type
    const info = compact ? data.type : w < 196 && tech ? tech : [kind, tech].filter(Boolean).join(' · ')
    diagramText(c, '[' + info + ']', cx, h * (cylinder ? 0.53 : 0.625), w - 18,
      { size: (w < 196 ? 15.5 : 13.1) * scale, ink: sub, family: font.mono, weight: 540 })
    const rule = h * (cylinder ? 0.64 : 0.724)
    line(c, [20, rule, w - 20, rule], '#97d3ff94', 1)
    if (brief) description = diagramText(c, brief, cx, h * (cylinder ? 0.762 : 0.839), w - 18,
      { size: 13.55 * scale, ink, weight: 510, editing: editingDescription })
  } else if (art.kind === 'maplespire' && art.header?.(w, h)) {
    const { pad, side } = art.header(w, h)!
    icon(pad + side / 2, pad + side / 2, side * 0.61, accent, api || dark)
    const typeX = pad + side + 11
    const typeWidth = Math.max(0, w - pad - typeX - Math.max(10, data.actionRoom))
    const label = typeWidth < 70 ? data.shortType : data.type
    diagramText(c, label.toLocaleUpperCase(), typeX, pad + side / 2, typeWidth,
      { size: 11 * scale, ink: sub, weight: 660, left: true, spacing: 0.92 })
    heading = diagramText(c, title, pad, h * 0.565, w - pad * 2,
      { size: (api ? 28 : 23.5) * scale, ink, weight: 680, left: true, spacing: -0.86, editing: editingTitle })
    const footer = brief || tech || (compact ? '' : data.type)
    if (footer) {
      const row = h * 0.858
      c.save()
      c.translate(pad + 7, row)
      c.scale(0.63, 0.63)
      c.translate(-12, -12)
      paint(c, 'M3 7 12 2 21 7 12 12ZM3 12 12 17 21 12M3 17 12 22 21 17', null, api ? accent : sub, 1.85)
      c.restore()
      const text = diagramText(c, footer, pad + 23, row, w - pad * 2 - 23,
        { size: 13.5 * scale, ink: sub, weight: 550, left: true, editing: !!brief && editingDescription })
      if (brief) description = text
    }
  } else {
    const sketch = art.kind === 'graffiti', pixel = art.kind === 'eightbit', neon = art.kind === 'cyberpunk'
    if (neon && !object.links?.length) {
      const code = { web: '01', mobile: '02', api: '03', sql: '04', worker: '05', actor: '06', system: '07', component: '08' }
      diagramText(c, code[glyph], 16, 19, 28, { size: 10.7, ink: accent, family: font.mono, weight: 680, left: true })
    }
    if (art.plateIcon) {
      if (data.explicitIcon) {
        const slot = art.plateIcon(w, h)
        icon(slot.x, slot.y, slot.size, accent, dark)
      }
    } else {
      const iconSize = sketch ? (api ? 74 : h < 140 ? 49 : 58) : pixel ? (h < 139 ? 44 : 51) : h * 0.35
      icon(cx, h * (sketch ? 0.306 : pixel ? 0.316 : 0.281), capIcon(iconSize), accent, dark && !(pixel && api))
    }
    if (pixel && api && w >= 150) {
      for (const px of [38, w - 38]) {
        line(c, [px, h * 0.32 - 6, px, h * 0.32 + 6], '#fff597', 4)
        line(c, [px - 6, h * 0.32, px + 6, h * 0.32], '#fff597', 4)
      }
    }
    const size = sketch ? (api ? 43 : h < 140 ? 31 : 35) : pixel ? (api ? 40 : 32) : neon ? (api ? 38 : 28.5) : (api ? 27 : 22)
    const titleY = sketch ? 0.634 : pixel ? 0.619 : neon ? 0.59 : 0.628
    heading = diagramText(c, neon ? title.toUpperCase() : title, cx, h * titleY, w - (pixel ? 32 : neon ? 25 : 20), {
      size: size * scale * (twoRows ? 0.88 : 1), ink, editing: editingTitle,
      spacing: sketch ? 0 : pixel ? 0.7 : neon ? 1.15 : -0.7,
      weight: sketch ? 700 : pixel ? 400 : neon ? 600 : 720,
      family: sketch ? font.hand : pixel ? font.pixel : neon ? font.tech : font.ui,
    })
    const baseline = h * (sketch ? 0.846 : pixel ? 0.798 : neon ? 0.788 : 0.815)
    const meta = { size: (sketch ? h < 140 ? 14 : 15.2 : neon ? 15 : 14) * scale, ink: sub, family: font.mono,
      weight: sketch ? 620 : pixel ? 700 : neon ? 600 : 530 }
    if (twoRows) {
      diagramText(c, tech, cx, h * 0.778, room, { ...meta, size: meta.size * 0.86 })
      description = diagramText(c, brief!, cx, h * 0.884, w - 36, { size: 12 * scale, ink, weight: 510, editing: editingDescription })
    } else {
      const text = diagramText(c, tech || brief || data.type, cx, baseline, w - 30, { ...meta, editing: !!brief && !tech && editingDescription })
      if (!tech && brief) description = text
    }
  }
  c.restore()
  heading.x += x
  heading.y += y
  if (description) {
    description.x += x
    description.y += y
  }
  return { title: heading, description }
}
