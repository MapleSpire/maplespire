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

import type { TechnologyBearingState } from '../lib/technologyUsage'
import { firstTechnologyLogo } from '../lib/technologies/shapeIconArtwork'
import type { IconDefinition } from '../lib/techIcons'
import { drawSymbol, symbol, typeForGlyph, type Glyph } from './illustration'
import { ensureContrast, outlineColor } from '../lib/colorMath'
import { builtinThemes, getThemes, isCommunityTheme } from './registry'
import type { Theme } from './types'

// Pin a small, language-independent reference, never a bitmap or the diagram's
// current theme. Only the shipped painters may be used to resolve a reference.
const PREFIX = 'maplespire:theme-icon/'
const labels = {
  web: 'Web',
  mobile: 'Mobile',
  api: 'API',
  sql: 'Database',
  worker: 'Worker',
  actor: 'Actor',
  system: 'System',
  component: 'Component',
} satisfies Record<Glyph, string>

export interface ThemeIcon extends IconDefinition {
  glyph: Glyph
  iconLight: string
}

const OUTLINE = PREFIX + 'outline/'

function iconPack(theme: Theme) {
  const { id, name } = theme.light
  // Community hooks belong to the sandbox. Preserve just a validated colour
  // so a collaborator without the theme can still see the same outline.
  const color = outlineColor(theme.light.canvas.grid) ?? outlineColor(theme.light.connections.highlight) ?? '#64748b'
  const base = isCommunityTheme(theme) ? OUTLINE + color.slice(1) : PREFIX + id
  const icons = (Object.keys(labels) as Glyph[]).map(
    (glyph): ThemeIcon => ({
      glyph,
      name: `${name} · ${labels[glyph]}`,
      // Keep the colour usable without the plugin. Its id distinguishes
      // two authors who happen to use the same name or outline colour.
      iconLight: isCommunityTheme(theme) ? `${base}/${glyph}/${encodeURIComponent(id)}` : `${base}/${glyph}`,
      packs: ['Theme'],
      compatibleWith: ['all'],
      abbr: labels[glyph][0],
      text: theme.light.groups.label,
      bg: theme.light.canvas.bg,
    }),
  )
  return { id, name, illustrated: !!theme.canvas2d?.art, icons }
}

const builtins = builtinThemes.map(iconPack)
export function getThemeIconPacks(themes = getThemes()) {
  return [...builtins, ...themes.filter(isCommunityTheme).map(iconPack)]
}

/** Legacy names and colour-only outlines identify a pin only if unambiguous.
 * Run before filtering so searching cannot transfer the check mark. */
export function selectedThemeIcon(packs: ReturnType<typeof getThemeIconPacks>, path?: string, name?: string) {
  const icons = packs.flatMap((pack) => pack.icons)
  if (!path) {
    const matches = icons.filter((icon) => icon.name === name)
    return matches.length === 1 ? matches[0] : undefined
  }
  if (!path.startsWith(OUTLINE)) return icons.find((icon) => icon.iconLight === path)
  const outline = parseOutline(path)
  if (!outline) return
  const [, color, glyph, owner] = outline
  if (owner) return packs.find((pack) => encodeURIComponent(pack.id) === owner)?.icons.find((icon) => icon.glyph === glyph)
  const matches = icons.filter((icon) => icon.name === name &&
    icon.iconLight.toLowerCase().startsWith(`${OUTLINE}${color.toLowerCase()}/${glyph}/`))
  return matches.length === 1 ? matches[0] : undefined
}

function parseOutline(path: string) {
  return /^([0-9a-fA-F]{6})\/([a-z]+)(?:\/(community%3A[\w.%~-]+))?$/.exec(path.slice(OUTLINE.length))
}

type IllustrationRef = { glyph: Glyph } & ({ theme: Theme; color?: never } | { theme?: never; color: string })

const illustrations = new Map<string, IllustrationRef>()
for (const theme of builtinThemes) {
  for (const glyph of Object.keys(labels) as Glyph[]) {
    illustrations.set(`${PREFIX}${theme.light.id}/${glyph}`, { theme, glyph })
  }
}

export function themeIconFor(path?: string): IllustrationRef | undefined {
  if (!path?.startsWith(PREFIX)) return undefined
  if (!path.startsWith(OUTLINE)) return illustrations.get(path)
  const match = parseOutline(path)
  if (!match || !Object.hasOwn(labels, match[2])) return undefined
  return { glyph: match[2] as Glyph, color: '#' + match[1] }
}

/** Canvas can also choose a theme illustration automatically. Portable SVG
 * reserves its main slot for an explicit pin or the original technology. */
export function themeIconSlots(shape: TechnologyBearingState, width: number, automatic = false) {
  const pin = shape.iconAssignment
  const pinned = pin?.source === 'generic' ? themeIconFor(pin.iconLightPath) : undefined
  const technology = width >= 96 && (pinned || automatic) ? firstTechnologyLogo(shape) : undefined
  return { pinned, technology }
}

/** Draw at canvas resolution even at high zoom. Classic palettes use the
 * shared C4 outlines with their own object colours. */
export function drawThemeIcon(
  ctx: CanvasRenderingContext2D,
  { theme, glyph, color }: IllustrationRef,
  x: number,
  y: number,
  size: number,
  dark: boolean,
  foreground?: string,
) {
  const appearance = dark ? 'dark' : 'light'
  const art = theme?.canvas2d?.art
  const type = typeForGlyph(glyph)
  if (art) {
    // A detached icon sits on the destination surface, outside its original plate.
    const ink = art.kind === 'c4' ? foreground ?? art[appearance].accent
      : art.connectionInk?.(type, dark) ?? art.face?.(type, dark).accent ?? foreground ?? art[appearance].accent
    drawSymbol(ctx, art, glyph, x, y, size, dark, ink)
    return
  }
  ctx.save()
  ctx.lineCap = ctx.lineJoin = 'round'
  const ink = theme ? theme[appearance].objects[type].icon : ensureContrast(color, dark ? '#262626' : '#fafafa')
  symbol(ctx, glyph, x, y, size, ink)
  ctx.restore()
}

export function drawThemeThumbnail(ctx: CanvasRenderingContext2D, ref: IllustrationRef, dark: boolean) {
  const { width, height } = ctx.canvas
  const scale = ref.theme?.canvas2d?.art?.iconScale?.[ref.glyph] ?? 1
  ctx.clearRect(0, 0, width, height)
  drawThemeIcon(ctx, ref, width / 2, height / 2, 0.8 * Math.min(width, height) * scale, dark)
}

// Badges, 3D textures and exports need actual image URLs. Cache only known
// entries, one transparent raster per appearance, generated entirely offline.
const images = new Map<string, string>()

export function resolveThemeIcon(path: string, appearance: 'light' | 'dark'): string | undefined {
  if (!path.startsWith(PREFIX)) return path
  const ref = themeIconFor(path)
  if (!ref || typeof document === 'undefined') return undefined
  const key = appearance + path
  const cached = images.get(key)
  if (cached) return cached
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 160
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  drawThemeThumbnail(ctx, ref, appearance === 'dark')
  const url = canvas.toDataURL()
  if (images.size >= 256) images.delete(images.keys().next().value!)
  images.set(key, url)
  return url
}
