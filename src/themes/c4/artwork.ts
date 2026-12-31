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

import { symbol, type Illustration } from '../illustration'
import { blueprint } from './scene'
import { blueprintStore } from './blueprint'

export const artwork: Illustration = {
  kind: 'c4',
  motion: () => ({ rim: '#ffffff', glow: 6, trail: true }),
  light: {
    bg: '#eff8ff',
    grid: '#c2dcf3',
    line: '#225985',
    label: '#225985',
    paper: '#ffffff',
    group: '#144f8a',
    accent: '#095292',
    signal: '#1789fe',
  },
  dark: {
    bg: '#082e5d',
    grid: '#204677',
    line: '#b7e7ff',
    label: '#b7e7ff',
    paper: '#142c50',
    group: '#bef0ff',
    accent: '#6ee7ff',
    signal: '#43f0ff',
  },
  title: 'Inter',
  titleSize: 20,
  groupSize: 14,
  radius: 8,
  storeGeometry: blueprintStore,
  face(type) {
    return type === 'component'
      ? { text: '#0b2545', sub: '#12345a', accent: '#103861' }
      : { text: '#ffffff', sub: '#e1f9ff', accent: '#edfaff' }
  },
  scene: blueprint,
  icon(c, id, x, y, s, _dark, ink) {
    symbol(c, id, x, y, s, ink, false, 1.74)
  },
}
