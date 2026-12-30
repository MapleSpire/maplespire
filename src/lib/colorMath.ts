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


// CSS color values we accept: ones a canvas can parse, since a gradient stop
// throws on any other. Anything outside this (notably `url(...)`,
// `image-set(...)`, `expression(...)`, `javascript:`) is rejected.
const HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const NUM = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)'
/** `a, b, c[, alpha]` or `a b c[ / alpha]`. */
const channels = (a: string, b: string, c: string) =>
  `(?:${a}\\s*,\\s*${b}\\s*,\\s*${c}(?:\\s*,\\s*${NUM}%?)?|${a}\\s+${b}\\s+${c}(?:\\s*/\\s*${NUM}%?)?)`
const PCT = `${NUM}%`
const RGB = new RegExp(`^rgba?\\(\\s*(?:${channels(NUM, NUM, NUM)}|${channels(PCT, PCT, PCT)})\\s*\\)$`)
const HSL = new RegExp(`^hsla?\\(\\s*${channels(`${NUM}(?:deg)?`, PCT, PCT)}\\s*\\)$`)
const COLOR_KEYWORDS = new Set(['transparent', 'white', 'black', 'currentcolor'])

export function isSafeColor(value: unknown): boolean {
  return typeof value === 'string' && validColor(value.trim().toLowerCase())
}

function validColor(v: string): boolean {
  if (v.length === 0 || v.length > 64) return false
  if (COLOR_KEYWORDS.has(v)) return true
  return HEX.test(v) || RGB.test(v) || HSL.test(v)
}

export interface RGBA {
  r: number
  g: number
  b: number
  a: number
}

export function parseColor(value: string): RGBA | null {
  const v = value.trim().toLowerCase()
  if (!validColor(v) || v === 'currentcolor') return null
  if (v === 'white') return { r: 255, g: 255, b: 255, a: 1 }
  if (v === 'black' || v === 'transparent') return { r: 0, g: 0, b: 0, a: v === 'black' ? 1 : 0 }
  if (v.startsWith('#')) {
    const hex = v.slice(1)
    const n = (s: string) => parseInt(s, 16)
    if (hex.length === 3 || hex.length === 4) {
      const [r, g, b, a] = hex.split('').map((c) => n(c + c))
      return { r, g, b, a: hex.length === 4 ? a / 255 : 1 }
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: n(hex.slice(0, 2)),
        g: n(hex.slice(2, 4)),
        b: n(hex.slice(4, 6)),
        a: hex.length === 8 ? n(hex.slice(6, 8)) / 255 : 1,
      }
    }
    return null
  }
  // The shared grammar already checked arity, separators and units.
  const [first, second, third, alpha] = v.slice(v.indexOf('(') + 1, -1).trim().split(/[,\s/]+/)
  const unit = (s: string) => Math.min(1, parseFloat(s) / (s.endsWith('%') ? 100 : 1))
  const a = alpha === undefined ? 1 : unit(alpha)
  if (v.startsWith('rgb')) {
    const channel = (s: string) => s.endsWith('%') ? Math.round(255 * unit(s)) : Math.min(255, parseFloat(s))
    return { r: channel(first), g: channel(second), b: channel(third), a }
  }
  const hue = (parseFloat(first) % 360) / 30
  const lightness = unit(third)
  const amplitude = unit(second) * Math.min(lightness, 1 - lightness)
  const channel = (offset: number) => {
    const k = (offset + hue) % 12
    return Math.round(255 * (lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return { r: channel(0), g: channel(8), b: channel(4), a }
}

/** Persist an opaque outline without relying on a browser's CSS parser. */
export function outlineColor(value: string): string | undefined {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value
  const c = parseColor(value)
  if (!c || !c.a) return
  return '#' + [c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')
}

export function rgbaStr(c: RGBA, alphaMul = 1): string {
  const a = Math.max(0, Math.min(1, c.a * alphaMul))
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${+a.toFixed(3)})`
}

/** Mix `a` toward `b` by t (0 → a, 1 → b) in sRGB — the CSS `color-mix(in srgb)`
 * the kit uses. Falls back gracefully on unparseable input. */
export function mixColors(a: string, b: string, t: number): string {
  const ca = parseColor(a)
  const cb = parseColor(b)
  if (!ca || !cb) return t < 0.5 ? a : b
  return rgbaStr({
    r: ca.r + (cb.r - ca.r) * t,
    g: ca.g + (cb.g - ca.g) * t,
    b: ca.b + (cb.b - ca.b) * t,
    a: ca.a + (cb.a - ca.a) * t,
  })
}

export function withAlpha(color: string, alpha: number): string {
  const c = parseColor(color)
  if (!c) return color
  return rgbaStr({ ...c, a: alpha })
}

export function isDark(color: string): boolean {
  const c = parseColor(color)
  if (!c) return false
  return (c.r * 299 + c.g * 587 + c.b * 114) / 1000 < 128
}

function channelLuminance(v: number): number {
  const s = v / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function luminance(c: RGBA): number {
  return 0.2126 * channelLuminance(c.r) + 0.7152 * channelLuminance(c.g) + 0.0722 * channelLuminance(c.b)
}

/** WCAG 2 contrast ratio of `fg` over `bg` (fg alpha is composited onto an
 * opaque bg first — a translucent grey reads as the blend, not the grey).
 * Unparseable input returns 21 so callers never "fix" what they cannot read. */
export function contrastRatio(fg: string, bg: string): number {
  const f = parseColor(fg)
  const b = parseColor(bg)
  if (!f || !b) return 21
  const over = {
    r: f.r * f.a + b.r * (1 - f.a),
    g: f.g * f.a + b.g * (1 - f.a),
    b: f.b * f.a + b.b * (1 - f.a),
    a: 1,
  }
  const l1 = luminance(over)
  const l2 = luminance(b)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

/** `fg` as an OPAQUE color with at least `min`:1 contrast on `bg`: the
 * composited color is mixed toward black (light bg) or white (dark bg) in
 * small steps until it clears the floor. Already-readable colors come back
 * opaque but otherwise unchanged. */
export function ensureContrast(fg: string, bg: string, min = 4.5): string {
  const f = parseColor(fg)
  const b = parseColor(bg)
  if (!f || !b) return fg
  const opaque = rgbaStr({
    r: f.r * f.a + b.r * (1 - f.a),
    g: f.g * f.a + b.g * (1 - f.a),
    b: f.b * f.a + b.b * (1 - f.a),
    a: 1,
  })
  if (contrastRatio(opaque, bg) >= min) return opaque
  const pole = isDark(bg) ? '#FFFFFF' : '#000000'
  for (let t = 0.05; t < 1; t += 0.05) {
    const next = mixColors(opaque, pole, t)
    if (contrastRatio(next, bg) >= min) return next
  }
  return mixColors(opaque, pole, 1)
}

/** Split a css color into an opaque color string + alpha (three materials take
 * color and opacity separately). */
export function colorAlpha(css: string): { color: string; alpha: number } {
  const c = parseColor(css)
  if (!c) return { color: css, alpha: 1 }
  return { color: rgbaStr({ ...c, a: 1 }), alpha: c.a }
}
