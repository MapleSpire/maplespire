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
  if (typeof value !== 'string') return false
  const v = value.trim().toLowerCase()
  if (v.length === 0 || v.length > 64) return false
  if (COLOR_KEYWORDS.has(v)) return true
  return HEX.test(v) || RGB.test(v) || HSL.test(v)
}
