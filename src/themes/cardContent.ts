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
import { blueprintLayout } from './c4/blueprint'
import { line, paint, type Ctx } from './ink'
import type { Face, Illustration } from './illustration'

function fitsCard({ size }: C4Object) {
  return size.width >= 100 && size.height >= 76
}

/** On a one-line card the type occupies the summary slot. C4 and
 * MapleSpire have a separate row for the short description. */
export function shapeSummary(object: C4Object, compactArt?: Illustration) {
  if (compactArt && compactArt.kind !== 'c4' && !compactArt.header && fitsCard(object)) return undefined
  return objectShortDescription(object)
}

/** Use the same illustrated composition for a pinned logo and an automatic glyph. */
export function usesCardContent(
  art: Illustration, object: C4Object, compact: boolean,
) {
  const { width, height } = object.size
  if (art.kind === 'c4') return true
  if (!fitsCard(object)) return false
  if (art.header && !art.header(width, height)) return false
  return compact || height >= 110
}

interface CardData {
  object: C4Object
  art: Illustration
  face?: Face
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
  technologyIcon?: (x: number, y: number) => void
  icon: (x: number, y: number, size: number, color: string, dark: boolean) => void
}

/** Illustrated cards share the same content contract. Each composition owns
 * its typography and spacing. Geometry stays in the diagram's world units. */
export function cardContent(c: Ctx, data: CardData): ObjectTextBounds {
  const { object, art, dark, compact, brief, editingTitle, editingDescription, icon } = data
  const { x, y } = object.position
  const { width: w, height: h } = object.size
  const cx = w / 2
  const face = data.face
  const ink = face?.text ?? '#ffffff'
  const sub = face?.sub ?? '#e1f9ff'
  const accent = face?.accent ?? '#edfaff'
  const tech = compact ? '' : data.technologyIcon && !art.header ? data.type : technologyNamesOf(object).join(' · ')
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
    const layout = blueprintLayout(object.type, w, h, data.explicitIcon)
    const slot = layout.icon
    if (slot) icon(slot.x, slot.y, slot.size, accent, true)
    const textWidth = Math.max(1, layout.width - 18)
    const inset = Math.min(20, layout.width * 0.1)
    heading = diagramText(c, title, cx, layout.title, Math.max(1, layout.width - 20),
      { size: 21 * layout.scale, ink, weight: 750, spacing: -0.56 * layout.scale, editing: editingTitle })
    const kind = object.type === 'app' || object.type === 'store' ? data.container : data.type
    const info = compact ? data.type : [kind, tech].filter(Boolean).join(' · ')
    diagramText(c, '[' + info + ']', cx, layout.type, textWidth,
      { size: Math.min(13.1 * layout.scale, layout.rule - layout.type), ink: sub, family: font.mono, weight: 540 })
    const half = layout.width / 2 - inset
    line(c, [cx - half, layout.rule, cx + half, layout.rule], ink === '#ffffff' ? '#97d3ff94' : '#12345a66', 1)
    description = diagramText(c, brief ?? '', cx, layout.summary, textWidth,
      { size: 13.55 * layout.scale, ink, weight: 510, fixedSize: true, editing: editingDescription })
  } else if (art.kind === 'maplespire' && art.header?.(w, h)) {
    const { pad, side } = art.header(w, h)!
    icon(pad + side / 2, pad + side / 2, side * 0.61, accent, dark)
    const typeX = pad + side + 11
    const typeWidth = Math.max(0, w - pad - typeX - Math.max(10, data.actionRoom))
    const label = typeWidth < 70 ? data.shortType : data.type
    diagramText(c, label.toLocaleUpperCase(), typeX, pad + side / 2, typeWidth,
      { size: 11 * scale, ink: sub, weight: 660, left: true, spacing: 0.92, leadingIcon: data.technologyIcon })
    heading = diagramText(c, title, pad, h * 0.565, w - pad * 2,
      { size: 23.5 * scale, ink, weight: 680, left: true, spacing: -0.86, editing: editingTitle })
    const footer = brief || tech || (compact ? '' : data.type)
    if (footer) {
      const row = h * 0.858
      c.save()
      c.translate(pad + 7, row)
      c.scale(0.63, 0.63)
      c.translate(-12, -12)
      paint(c, 'M3 7 12 2 21 7 12 12ZM3 12 12 17 21 12M3 17 12 22 21 17', null, sub, 1.85)
      c.restore()
      const text = diagramText(c, footer, pad + 23, row, w - pad * 2 - 23,
        { size: 13.5 * scale, ink: sub, weight: 550, left: true, editing: !!brief && editingDescription })
      if (brief) description = text
    }
  } else {
    const sketch = art.kind === 'graffiti', pixel = art.kind === 'eightbit', neon = art.kind === 'cyberpunk'
    if (neon && !object.links?.length) {
      const code = { app: '01', store: '04', actor: '06', system: '07', component: '08' }
      diagramText(c, code[object.type], 16, 19, 28, { size: 10.7, ink: accent, family: font.mono, weight: 680, left: true })
    }
    if (art.plateIcon) {
      if (data.explicitIcon) {
        const slot = art.plateIcon(w, h)
        icon(slot.x, slot.y, slot.size, accent, dark)
      }
    } else {
      const iconSize = sketch ? (h < 140 ? 49 : 58) : pixel ? (h < 139 ? 44 : 51) : h * 0.35
      icon(cx, h * (sketch ? 0.306 : pixel ? 0.316 : 0.281), capIcon(iconSize), accent, dark)
    }
    const size = sketch ? (h < 140 ? 31 : 35) : pixel ? 32 : neon ? 28.5 : 22
    const titleY = sketch ? 0.634 : pixel ? 0.619 : neon ? 0.59 : 0.628
    heading = diagramText(c, neon ? title.toUpperCase() : title, cx, h * titleY, w - (pixel ? 32 : neon ? 25 : 20), {
      size: size * scale * (twoRows ? 0.88 : 1), ink, editing: editingTitle,
      spacing: sketch ? 0 : pixel ? 0.7 : neon ? 1.15 : -0.7,
      weight: sketch ? 700 : pixel ? 400 : neon ? 600 : 720,
      family: sketch ? font.hand : pixel ? font.pixel : neon ? font.tech : font.ui,
    })
    const baseline = h * (sketch ? 0.846 : pixel ? 0.798 : neon ? 0.788 : 0.815)
    const meta = { size: (sketch ? h < 140 ? 14 : 15.2 : neon ? 15 : 14) * scale, ink: sub, family: font.mono,
      weight: sketch ? 620 : pixel ? 700 : neon ? 600 : 530, leadingIcon: data.technologyIcon }
    if (twoRows) {
      diagramText(c, tech, cx, h * 0.778, room, { ...meta, size: meta.size * 0.86 })
      description = diagramText(c, brief!, cx, h * (neon || pixel ? 0.868 : 0.884), w - (pixel ? 54 : 36),
        { size: 12 * scale, ink, weight: 510, editing: editingDescription })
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
