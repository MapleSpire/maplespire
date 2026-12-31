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
import type { ConnectionMotion } from './connectionMotion'
import type { Theme } from './types'
import { box, paint, shadow, type Ctx } from './ink'

export type Glyph = 'web' | 'mobile' | 'api' | 'sql' | 'worker' | 'actor' | 'system' | 'component'
export type Face = { text: string; sub: string; accent: string }
// Only the icon painter receives the inferred role. Cards and wires use the model type.
export type Plate = (c: Ctx, type: C4Type, w: number, h: number, dark: boolean, fast: boolean, hub?: boolean) => void
export type GlyphPainter = (
  c: Ctx,
  glyph: Glyph,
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
  kind: 'studio' | 'c4' | 'graffiti' | 'cyberpunk' | 'eightbit' | 'maplespire'
  header?: (width: number, height: number) => CardHeader | undefined
  /** Centre of the diagram action, inset from a decorated card's top-right corner. */
  expandInset?: { right: number; top: number }
  /** Cylinder depth and action row in the same local coordinates as the plate. */
  storeGeometry?: (w: number, h: number) => { cap: number; indicatorY: number }
  motion: (palette: Palette, dark: boolean) => Omit<ConnectionMotion, 'signal'>
  light: Palette
  dark: Palette
  leaf?: (c: Ctx, x: number, y: number, angle: number, size: number, color: string, ink: string) => void
  scene: (c: Ctx, w: number, h: number, dark: boolean, miniature: boolean, grid?: boolean) => void
  title: string
  titleSize: number
  groupSize: number
  radius: number
  accentHub?: boolean
  face?: (type: C4Type, dark: boolean) => Face
  plate?: Plate
  plateIcon?: (w: number, h: number) => NonNullable<ObjectArgs['plateIcon']>
  texture?: (c: Ctx, w: number, h: number, color: string) => void
  icon: GlyphPainter
  /** Fit flourishes extending beyond the glyph into a square thumbnail. */
  iconScale?: Partial<Record<Glyph, number>>
  group?: (c: Ctx, args: GroupArgs, dark: boolean, palette: Palette) => void
  connectionInk?: (type: C4Type, dark: boolean) => string
  labelRadius?: number
  doubleLine?: boolean
  pixel?: boolean
}

export type CardIllustration = Illustration & Required<Pick<Illustration, 'plate' | 'face' | 'group'>>

export function isCardIllustration(art: Illustration): art is CardIllustration {
  return !!(art.plate && art.group && art.face)
}

/** Detached symbols in the icon catalogue and theme previews have no model object. */
export function typeForGlyph(glyph: Glyph): C4Type {
  if (glyph === 'sql') return 'store'
  if (glyph === 'actor' || glyph === 'system' || glyph === 'component') return glyph
  return 'app'
}

// A name hint for the fallback glyph only.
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

export function symbol(c: Ctx, glyph: Glyph, x: number, y: number, size: number, color: string, neon = false, weight = 1.95) {
  c.save()
  c.translate(x - size / 2, y - size / 2)
  c.scale(size / 24, size / 24)
  if (neon) shadow(c, color + 'af', 4)
  paint(c, paths[glyph], null, color, weight)
  if (neon) {
    shadow(c)
    paint(c, paths[glyph], null, '#ffffffca', 0.5)
    if (glyph === 'web') paint(c, 'M7 17h4M16 17h1', null, color, 1.1)
    if (glyph === 'mobile') paint(c, 'M9 8h6v5H9Z', null, color, 1.1)
  }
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
  art.icon(c, glyph, x, y, size, dark, ink)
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
  const { type } = args
  const hub = args.ctx.illustrationHub === args.id
  const color = art.face(type, dark).accent
  c.save()
  c.translate(x, y)
  c.lineJoin = c.lineCap = 'round'
  c.setLineDash([])
  c.shadowColor = 'transparent'
  if (hovered && !selected) {
    const ink = art.connectionInk?.(type, dark) ?? (dark ? art.dark : art.light).accent
    const radius = { studio: 28, maplespire: 19, cyberpunk: 4, c4: 10, graffiti: 14, eightbit: 2 }[art.kind]
    box(c, -9, -9, w + 18, h + 21, radius, ink + '33', ink, 2)
  } else if (selected || connectedToHover) {
    const rimColor = art.connectionInk?.(type, dark) ?? color
    const rim = selected ? 6 : 3
    if (art.connectionInk && selected) {
      c.shadowColor = rimColor
      c.shadowBlur = 9 * (args.ctx.anim.glowPulse ?? 1)
    }
    box(c, -rim, -rim, w + rim * 2, h + rim * 2 + 3, art.radius + rim, rimColor + '30', rimColor, selected ? 2.5 : 1.6)
    c.shadowColor = 'transparent'
  }
  art.plate(c, type, w, h, dark, args.ctx.fastMode, hub)
  // A relief icon and its plate share a single shadow/compositing pass.
  if (args.plateIcon) {
    const { x, y, size } = args.plateIcon
    drawSymbol(c, art, glyphFor(args), x, y, size, dark, color)
  }
  if (external || args.type === 'component') {
    c.setLineDash([5, 4])
    box(c, 4, 4, w - 8, h - 8, Math.max(0, art.radius - 4), null, color, 1.5)
  }
  c.restore()
  if (art.texture && !args.ctx.fastMode) {
    const t = args.textBox
    c.save()
    c.beginPath()
    c.rect(x + 7, y + 7, w - 14, h - 14)
    if (t) c.rect(t.x - 2, t.y - 3, t.w + 4, t.h + 6)
    c.clip('evenodd')
    c.translate(x, y)
    art.texture(c, w, h, color)
    c.restore()
  }
}

// Every hook runs through the official theme bridge. No author-supplied
// community code or artwork gets a main-thread canvas context here.
export function illustrationMotion(art: Illustration) {
  return {
    light: { signal: art.light.signal, ...art.motion(art.light, false) },
    dark: { signal: art.dark.signal, ...art.motion(art.dark, true) },
  }
}

export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: CardIllustration): Theme
export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: Illustration, base: ThemePlugin): Theme
export function illustratedTheme(light: SkinConfig, dark: SkinConfig, art: Illustration, base?: ThemePlugin): Theme {
  const day = canvasSkin(light, art)
  const night = canvasSkin(dark, art)
  const canvas2d = { light: day, dark: night, art }
  if (base) return { light, dark, plugin: base, canvas2d }
  if (!isCardIllustration(art)) throw new Error(`Incomplete artwork for ${light.id}`)
  const plugin: ThemePlugin = {
    connectionMotion: illustrationMotion(art),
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

// The background is screen-space, including the drafting paper. Cache it
// independently of the model, viewport, hover and selection.
export const maxArtworkPixels = 6_450_000

export function illustrationRatio(w: number, h: number, device: number) {
  const limit = Math.sqrt(maxArtworkPixels / Math.max(1, w * h))
  return Math.max(device, Math.min(2, Math.floor(limit * 64) / 64))
}

function paperDots(c: Ctx, kind: Illustration['kind'], w: number, h: number, dark: boolean) {
  if (kind === 'c4' || kind === 'eightbit') return
  c.fillStyle = kind === 'maplespire' ? (dark ? '#3b362f' : '#c6c1b8')
    : dark ? '#e6eaff33' : kind === 'graffiti' ? '#9353263b' : '#5a6b8038'
  const step = kind === 'studio' ? 20 : 24
  const radius = kind === 'cyberpunk' ? 0.7 : 0.88
  c.beginPath()
  for (let x = (w / 2) % step; x < w; x += step) {
    for (let y = (h / 2) % step; y < h; y += step) {
      c.moveTo(x + radius, y)
      c.arc(x, y, radius, 0, Math.PI * 2)
    }
  }
  c.fill()
}

const cache = new WeakMap<
  HTMLCanvasElement,
  { canvas: HTMLCanvasElement; scene: Illustration['scene']; grid: boolean; dark: boolean; w: number; h: number; ratio: number }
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
  grid = true,
) {
  const w = width - left - right
  if (w < 1 || h < 1 || typeof document === 'undefined') return
  const ratio = Math.min(dpr, Math.sqrt(maxArtworkPixels / (w * h)))
  let image = cache.get(c.canvas)
  if (
    !image ||
    image.w !== w ||
    image.h !== h ||
    image.dark !== dark ||
    image.grid !== grid ||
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
    art.scene(layer, w, h, dark, h <= 240, grid)
    if (grid && h > 240) paperDots(layer, art.kind, w, h, dark)
    image = { canvas, scene: art.scene, grid, dark, w, h, ratio }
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
