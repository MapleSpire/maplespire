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

import inter600 from '@fontsource/inter/files/inter-latin-600-normal.woff'
import { INTER_CAP_EM } from './labelLegibility'

type Measure = (text: string, size: number) => number
let context: CanvasRenderingContext2D | null
const advances = new Map<string, number>()
let face: Promise<boolean> | undefined
let ready = false

/** Share Troika's local font asset even offline. Only invalidate a scene that
 * actually measured labels before the browser finished loading the face. */
export function prepareTitleFont(reflow: () => void) {
  if (ready || typeof FontFace === 'undefined' || !document.fonts) return
  face ??= new FontFace('BoardInter', `url("${inter600}")`, { weight: '600' })
    .load().then(loaded => {
      document.fonts.add(loaded)
      ready = true
      advances.clear()
      return true
    }, () => false) // The canvas fallback remains usable on a font decode failure.
  void face.then(ok => { if (ok && context) reflow() })
}

/** Measure once per distinct label at a large em to avoid rounding tiny glyphs.
 * Troika uses bundled Inter. A little side bearing covers a fallback face
 * while the application fonts are loading. */
export const inkWidth: Measure = (text, size) => {
  if (!text) return 0
  if (!context && typeof document !== 'undefined') {
    context = document.createElement('canvas').getContext('2d')
    if (context) context.font = '600 100px BoardInter, Inter, "Segoe UI", sans-serif'
  }
  if (!context) return Array.from(text).length * size * .59
  let em = advances.get(text)
  if (em === undefined) {
    em = context.measureText(text).width / 100
    if (advances.size >= 2048) advances.clear()
    if (text.length <= 240) advances.set(text, em)
  }
  return em * size * 1.045
}

const letters = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
function* graphemes(text: string) {
  if (letters) {
    for (const entry of letters.segment(text)) yield entry.segment
  } else {
    yield* text
  }
}
export const TITLE_STEP = 1.13
export const TITLE_SIZE = 13

const singleLine = (text: string) => text.trim().replace(/\s+/gu, ' ')

/** Respect the author's rows and keep long captions within 22 em per row.
 * Unlike a card title, a full connection label can grow vertically. */
export function boardCaption(text: string, size = 13) {
  const span = (s: string) => inkWidth(s, size)
  const room = 22 * size
  return text.trim().split(/\r\n?|\n/u).map(row => {
    const line = singleLine(row)
    return span(line) <= room ? line : wrapLine(line, room, span, Infinity).lines.join('\n')
  }).join('\n')
}

/** Word breaks first, grapheme boundaries only for a single oversize word.
 * Stop after the first overflow line, including for pasted opaque IDs. */
function wrapLine(text: string, room: number, span: (s: string) => number, rows: number) {
  const lines: string[] = []
  let current = ''
  let abbreviated = false
  const flush = () => {
    lines.push(current)
    current = ''
    if (lines.length >= rows) abbreviated = true
    return abbreviated
  }
  words: for (const word of text.split(' ')) {
    const next = current ? current + ' ' + word : word
    if (span(next) <= room) {
      current = next
      continue
    }
    if (current && flush()) break
    if (span(word) <= room) {
      current = word
      continue
    }
    for (const segment of graphemes(word)) {
      if (current && span(current + segment) > room && flush()) break words
      current += segment
    }
  }
  if (abbreviated) {
    const tail = Array.from(graphemes(lines.pop()!))
    while (tail.length && span(tail.join('') + '…') > room) tail.pop()
    current = tail.join('').trimEnd() + '…'
  }
  if (current || !lines.length) lines.push(current)
  return { lines, abbreviated }
}

export function fitTitle(value: string, width: number, height: number, measure: Measure = inkWidth) {
  const room = Math.max(1, width)
  const text = singleLine(value)
  const rows = Math.max(1, Math.min(3, Math.floor(height / (TITLE_SIZE * TITLE_STEP))))
  const span = (s: string) => measure(s, TITLE_SIZE)
  const { lines, abbreviated } = wrapLine(text, room, span, rows)
  // Balance two lines for a wider reading angle at overview zoom.
  if (!abbreviated && lines.length === 2 && lines.join(' ') === text) {
    let best = Math.max(...lines.map(span))
    const parts = text.split(' ')
    for (let i = 1; i < parts.length; i++) {
      const a = parts.slice(0, i).join(' ')
      const b = parts.slice(i).join(' ')
      const longest = Math.max(span(a), span(b))
      if (longest >= best) continue
      best = longest
      lines[0] = a
      lines[1] = b
    }
  }
  const lineWidth = Math.max(1, ...lines.map(span))
  const blockHeight = lines.length * TITLE_SIZE * TITLE_STEP
  return {
    text: lines.join('\n'), abbreviated, width: lineWidth,
    height: blockHeight, scale: Math.min(1, room / lineWidth, Math.max(1, height) / blockHeight),
  }
}

/** Leave the word break intact on a circular lid. A narrow chord can
 * shrink a line as a unit without breaking a word into a stray letter. */
export function lidTitle(value: string, radius: number, measure: Measure = inkWidth) {
  const width = radius * 1.5
  return fitTitle(value, width, TITLE_SIZE * TITLE_STEP * 3, measure)
}

/** Keep a rim around the drum in the box supplied by the layout. */
export function drumRadius({ width, height }: { width: number; height: number }) {
  return Math.max(46, Math.min(76, width * .4, height * .49))
}

export interface TitleSpace {
  /** Bounds in the card's local coordinates at full detail and at overview. */
  xRoom: number
  height: number
  baseScale: number
  top: number
  bottom: number
  compactTop: number
  compactBottom: number
}

/** At fit zoom, spend the space released by the description
 * on the name. A small vertical bias offsets the board's foreshortening.
 * Only the mesh transform changes as the camera moves. */
export function titleTransform(box: TitleSpace, pxPerUnit: number, details: boolean) {
  const top = details ? box.top : box.compactTop
  const bottom = details ? box.bottom : box.compactBottom
  const room = Math.max(1, bottom - top) / box.height
  const target = 9.5 / Math.max(.01, TITLE_SIZE * INTER_CAP_EM * pxPerUnit)
  const sy = Math.min(room, Math.max(box.baseScale, Math.min(2.1, target)))
  return { sx: Math.min(box.xRoom, sy, Math.max(box.baseScale, sy / 1.25)), sy, center: (top + bottom) / 2 }
}
