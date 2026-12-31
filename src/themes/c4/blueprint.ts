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

import { personGeometry } from '../../canvas/personShape'
import type { C4Type } from '../../types'

/** Local coordinates. The lid, its two actions and the pinned icon all use the same depth. */
export function blueprintStore(w: number, h: number) {
  const cap = Math.min(14, w * 0.07, h * 14 / 158)
  return { cap, indicatorY: cap * 2 + Math.min(6, h * 0.055) }
}

export function blueprintLayout(type: C4Type, w: number, h: number, pinned: boolean) {
  const cx = w / 2
  const size = (n: number) => Math.min(n, w * 0.42, 92)
  if (type === 'actor') {
    const person = personGeometry(0, 0, w, h)
    const chin = person.headCy + person.headR
    const room = h - chin
    return {
      width: person.bodyW, scale: Math.min(1, room / 78, person.bodyW / 165),
      icon: pinned ? { x: person.headCx, y: person.headCy, size: person.headR * 1.12 } : undefined,
      title: chin + room * 0.20, type: chin + room * 0.46,
      rule: chin + room * 0.60, summary: chin + room * 0.78,
    }
  }
  if (type === 'store') {
    const { cap } = blueprintStore(w, h)
    const scale = Math.min(1, w / 180, h / 158)
    if (!pinned) {
      return { width: w, scale, title: h * 0.366, type: h * 0.53, rule: h * 0.64, summary: h * 0.762 }
    }
    const side = size(h * 0.25)
    return {
      width: w, scale, icon: { x: cx, y: cap * 2 + h * 0.02 + side / 2, size: side },
      title: h * 0.536, type: h * 0.676, rule: h * 0.764, summary: h * 0.858,
    }
  }
  return {
    width: w, scale: Math.min(1, w / 180, h / 150),
    icon: { x: cx, y: h * 0.212, size: size(h * 0.24) },
    title: h * 0.458, type: h * 0.625, rule: h * 0.724, summary: h * 0.839,
  }
}
