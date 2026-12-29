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

import type { C4Type } from '../types'
import type { SkinConfig } from '../skins/types'
import type { ThemePlugin, ObjectArgs, GroupArgs } from '../plugins/sdk/contract'
import type { Theme } from './types'
import { box, paint, type Ctx } from './ink'

export type Glyph = 'web' | 'mobile' | 'api' | 'sql' | 'worker' | 'actor' | 'system' | 'component'
export type Picture = Exclude<Glyph, 'actor' | 'system' | 'component'>
export type Face = { text: string; sub: string; accent: string }
export type Plate = (c: Ctx, glyph: Glyph, w: number, h: number, dark: boolean, fast: boolean) => void
export type GlyphPainter = (
  c: Ctx,
  glyph: Picture,
  x: number,
  y: number,
  size: number,
  dark: boolean,
  ink: string,
) => void

export interface Palette {
  bg: string
  grid: string
  line: string
  label: string
  paper: string
  group: string
  accent: string
  signal: string
}
/** Optional geometry for cards with a leading icon and type in the header.
 * All coordinates are local to the object. Text and hit areas stay in the engine. */
export interface CardHeader {
  pad: number
  side: number
  titleTop: number
  separator: number
  descriptionTop: number
}

export interface Illustration {
  header?: (width: number, height: number) => CardHeader | undefined
  /** Centre of the diagram action, inset from a decorated card's top-right corner. */
  expandInset?: { right: number; top: number }
  light: Palette
  dark: Palette
  scene: (c: Ctx, w: number, h: number, dark: boolean, miniature: boolean) => void
  title: string
  titleSize: number
  groupSize: number
  radius: number
  face?: (glyph: Glyph, dark: boolean) => Face
  plate?: Plate
  texture?: (c: Ctx, width: number, height: number, color: string) => void
  icon: GlyphPainter
  /** Fit flourishes extending beyond the glyph into a square thumbnail. */
  iconScale?: Partial<Record<Glyph, number>>
  group?: (c: Ctx, args: GroupArgs, dark: boolean, palette: Palette) => void
  connectionInk?: (glyph: Glyph, dark: boolean) => string
  labelRadius?: number
  doubleLine?: boolean
  pixel?: boolean
}

export type CardIllustration = Illustration & Required<Pick<Illustration, 'plate' | 'face' | 'group'>>

export function isCardIllustration(art: Illustration): art is CardIllustration {
  return !!(art.plate && art.group && art.face)
}

// A hint for the fallback glyph only. The model type, assigned artwork, names,
// badges, anchors and edit targets always come from the editor.
export function glyphFor({ type, name }: { type: C4Type; name: string }): Glyph {
  if (type === 'store') return 'sql'
  if (type !== 'app') return type
  if (/\b(mobile|ios|android|iphone|swift)\b/i.test(name)) return 'mobile'
  if (/\b(api|backend|back.end|gateway|serveur|server)\b/i.test(name)) return 'api'
  if (/\b(worker|queue|bus|event|messag\w*|tâches?|jobs?|batch|livraison)\b/i.test(name)) return 'worker'
  return 'web'
}

const paths: Record<Glyph, string> = {
  actor: 'M12 3a4 4 0 1 0 0 8a4 4 0 1 0 0-8M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2Z',
  system: 'M3 6l9-4 9 4v12l-9 4-9-4ZM3 6l9 5 9-5M12 11v11',
  component: 'M6 7V3h15v18H6v-4M6 10v4M2 6h8v4H2ZM2 14h8v4H2Z',
  web: 'M2 4h20v16H2zM2 9h20M6 6h.1M9 6h.1M7 14h10',
  mobile: 'M7 2h10v20H7zM11 5h2M11 19h2',
  api: 'M7 6l-5 6 5 6M17 6l5 6-5 6M14 3l-4 18',
  sql: 'M3 6c0-5 18-5 18 0s-18 5-18 0v12c0 5 18 5 18 0V6M3 12c0 5 18 5 18 0',
  worker: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
}

export function symbol(c: Ctx, glyph: Glyph, x: number, y: number, size: number, color: string, neon = false) {
  c.save()
  c.translate(x - size / 2, y - size / 2)
  c.scale(size / 24, size / 24)
  if (neon) {
    c.shadowColor = color
    c.shadowBlur = 5
  }
  paint(c, paths[glyph], null, color, 1.95)
  if (neon) paint(c, paths[glyph], null, '#ffffffbd', 0.56)
  c.restore()
}

export function drawSymbol(
  c: Ctx,
  art: Illustration,
  glyph: Glyph,
  x: number,
  y: number,
  size: number,
  dark: boolean,
  ink: string,
) {
  c.save()
  c.lineCap = c.lineJoin = 'round'
  if (glyph === 'actor' || glyph === 'system' || glyph === 'component') {
    symbol(c, glyph, x, y, size, ink, !!art.connectionInk && dark)
  } else {
    art.icon(c, glyph, x, y, size, dark, ink)
  }
  c.restore()
}

function canvasSkin(skin: SkinConfig, art: Illustration): SkinConfig {
  const p = art[skin.appearance ?? 'light']
  return {
    ...skin,
    canvas: { bg: p.bg, grid: p.grid },
    groups: {
      ...skin.groups,
      label: p.group,
      labelAlpha: 1,
      navColor: p.group,
      parentWrapperFill: p.paper,
      typeLabel: p.label,
      description: p.label,
    },
    connections: {
      ...skin.connections,
      normal: p.line,
      labelBg: p.paper,
      labelText: p.label,
      labelStroke: p.line + '66',
      highlight: p.accent,
      hover: p.accent,
      strokeWidth: art.pixel ? 3 : 2.25,
      strokeWidthHighlight: 3.25,
      strokeWidthActive: 3.5,
      doubleInnerColor: undefined,
      doubleOuterColor: undefined,
    },
    anchors: { ...skin.anchors, color: p.line, colorHover: p.accent, colorHighlighted: p.accent },
    renderStyle: {
      solidExternal: skin.renderStyle.solidExternal,
      actorShape: skin.renderStyle.actorShape,
      groupHudFill: skin.renderStyle.groupHudFill,
      titleSize: { base: art.titleSize, min: art.pixel ? 13 : 10 },
      titleFontFamily: art.title,
      groupTitleFontFamily: art.title,
      fontFamily: art.header ? art.title : '"JetBrains Mono", monospace',
      pixelSize: skin.renderStyle.pixelSize,
      doubleStroke: art.doubleLine ? { enabled: true, outerWidth: 1, innerWidth: 2.1, offset: 1.3 } : undefined,
    },
  }
}

function drawPlate(c: Ctx, args: ObjectArgs, art: CardIllustration, dark: boolean) {
  const { x, y, w, h } = args.geom
  const { selected, hovered, connectedToHover, external } = args.state
  const glyph = glyphFor(args)
  const color = art.face?.(glyph, dark).accent ?? (dark ? art.dark : art.light).accent
  c.save()
  c.translate(x, y)
  c.lineJoin = c.lineCap = 'round'
  c.setLineDash([])
  c.shadowColor = 'transparent'
  if (selected || hovered || connectedToHover) {
    const rim = selected ? 6 : hovered ? 4 : 3
    if (art.texture && selected) {
      c.shadowColor = color
      c.shadowBlur = 9 * (args.ctx.anim.glowPulse ?? 1)
    }
    box(c, -rim, -rim, w + rim * 2, h + rim * 2 + 3, art.radius + rim, color + '30', color, selected ? 2.5 : 1.6)
    c.shadowColor = 'transparent'
  }
  art.plate(c, glyph, w, h, dark, args.ctx.fastMode)
  if (external || args.type === 'component') {
    c.setLineDash([5, 4])
    box(c, 4, 4, w - 8, h - 8, Math.max(0, art.radius - 4), null, color, 1.5)
  }
  c.restore()
  if (art.texture && args.textBox && !args.ctx.fastMode) {
    // Keep the title and description out of the scan lines. Clip in world
    // coordinates so a dragged or resized card keeps its own clear area.
    const t = args.textBox
    c.save()
    c.beginPath()
    c.rect(x + 7, y + 7, w - 14, h - 14)
    c.rect(t.x - 2, t.y - 3, t.w + 4, t.h + 6)
    c.clip('evenodd')
    c.translate(x, y)
    art.texture(c, w, h, color)
    c.restore()
  }
}

// Every hook runs through the official theme bridge. No author-supplied
// community code or artwork gets a main-thread canvas context here.
export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: CardIllustration): Theme
export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: Illustration, base: ThemePlugin): Theme
export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: Illustration, base?: ThemePlugin): Theme {
  const day = canvasSkin(light, art)
  const night = canvasSkin(dark, art)
  const canvas2d = { light: day, dark: night, art }
  if (base) return { light, dark, plugin: base, canvas2d }
  if (!isCardIllustration(art)) throw new Error(`Incomplete artwork for ${light.id}`)
  const plugin: ThemePlugin = {
    meta: {
      id: light.id,
      name: light.name,
      version: '2.0.0',
      trust: 'official',
      ...(art.pixel ? { pixelSnap: light.renderStyle.pixelSize ?? 2, fontMinSize: 8 } : {}),
    },
    object: {
      mode: 'replace',
      draw(d, args) {
        drawPlate(d as unknown as Ctx, args, art, args.ctx.style === night.renderStyle)
      },
    },
    group: {
      mode: 'replace',
      draw(d, args) {
        const c = d as unknown as Ctx
        const isDark = args.ctx.style === night.renderStyle
        const { x, y, w, h } = args.geom
        c.save()
        c.translate(x, y)
        c.lineJoin = c.lineCap = 'round'
        art.group(c, args, isDark, isDark ? art.dark : art.light)
        c.restore()
        // Keep the path available to the editor's selection glow.
        c.beginPath()
        c.roundRect(x, y, w, h, art.radius)
      },
    },
  }
  return { light, dark, plugin, canvas2d }
}

// Use one bounded bitmap per canvas. Panning, hover, selection and changing
// zoom reuse the illustration while the native world grid keeps moving.
const cache = new WeakMap<
  HTMLCanvasElement,
  { canvas: HTMLCanvasElement; scene: Illustration['scene']; dark: boolean; w: number; h: number; ratio: number }
>()
export function drawBackdrop(
  c: Ctx,
  art: Illustration,
  dark: boolean,
  width: number,
  h: number,
  dpr: number,
  left = 0,
  right = 0,
) {
  const w = width - left - right
  if (w < 1 || h < 1 || typeof document === 'undefined') return
  const ratio = Math.min(dpr, Math.sqrt(5_000_000 / (w * h)))
  let image = cache.get(c.canvas)
  if (
    !image ||
    image.w !== w ||
    image.h !== h ||
    image.dark !== dark ||
    image.scene !== art.scene ||
    image.ratio !== ratio
  ) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(w * ratio)
    canvas.height = Math.ceil(h * ratio)
    const layer = canvas.getContext('2d')
    if (!layer) return
    layer.scale(ratio, ratio)
    layer.lineJoin = layer.lineCap = 'round'
    layer.fillStyle = (dark ? art.dark : art.light).bg
    layer.fillRect(0, 0, w, h)
    art.scene(layer, w, h, dark, h <= 240)
    image = { canvas, scene: art.scene, dark, w, h, ratio }
    cache.set(c.canvas, image)
  }
  c.drawImage(image.canvas, left, 0, w, h)
  // Continue the scenery behind the floating panels, including the slim
  // visible margin at either edge of the window.
  if (left || right) {
    c.save()
    c.scale(-1, 1)
    if (left) c.drawImage(image.canvas, -left, 0, w, h)
    if (right) c.drawImage(image.canvas, -left - 2 * w, 0, w, h)
    c.restore()
  }
}
