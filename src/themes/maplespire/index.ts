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

import { illustratedTheme, symbol, type CardHeader, type CardIllustration } from '../illustration'
import { perspectiveBar } from '../perspectives'
import { box, line, paint, shadow } from '../ink'
import { stoneDark } from '../stoneDark'
import { stoneLight } from '../stoneLight'

function header(w: number, h: number): CardHeader | undefined {
  if (w < 130 || h < 96) return undefined
  const pad = Math.round(Math.min(h * (h < 116 ? 0.112 : 0.118), w * 0.095, 22))
  const side = Math.round(Math.min(h * (h < 116 ? 0.273 : 0.282), w * 0.23, 52))
  const titleTop = pad + side + Math.round(Math.min(h * 0.08, 16))
  const separator = h * 0.723
  return { pad, side, titleTop, separator, descriptionTop: separator + Math.min(11, Math.round(h * 0.058)) }
}

const artwork: CardIllustration = {
  kind: 'maplespire',
  motion: () => ({ rim: '#ffffff', glow: 6, trail: true, rate: { pulse: 0.8, strands: 0.85 } }),
  light: {
    bg: '#e7e6e2',
    grid: '#c6c1b8',
    line: '#6f6a62',
    label: '#3a362f',
    paper: '#ffffff',
    group: '#3a362f',
    accent: '#c06a2c',
    signal: '#d97a3d',
  },
  dark: {
    bg: '#161513',
    grid: '#3b362f',
    line: '#b4afa7',
    label: '#f2f0ec',
    paper: '#211f1c',
    group: '#f2f0ec',
    accent: '#e89456',
    signal: '#e89456',
  },
  title: 'Inter',
  titleSize: 23,
  groupSize: 15,
  labelRadius: 5,
  radius: 13,
  header,
  scene(c, w, h, dark, mini) {
    const scale = (mini ? h * 0.72 : Math.min(w * 0.136, h * 0.255)) / 136
    for (const right of mini ? [false] : [false, true]) {
      c.save()
      c.translate(w * (mini ? 0.5 : right ? 0.982 : 0.018), h * (mini ? 0.5 : right ? 0.68 : 0.32))
      c.scale(scale, scale)
      c.translate(-128, -130)
      c.globalAlpha = mini ? 1 : dark ? 0.095 : 0.074
      paint(c, 'M123 64h10v70h-10z M83 93l9-5 40 78-9 5z M164 88l9 5-40 78-9-5z', '#d97a3d')
      paint(c, 'M123 134h10v62h-10z M78 132l8-8 47 47-8 8z M170 124l8 8-47 47-8-8z', dark ? '#f2f0ec' : '#1e1d1b')
      c.restore()
    }
  },
  icon(c, id, x, y, s, _dark, ink) {
    symbol(c, id, x, y, s, ink, false, 1.8)
  },
  face(type, dark) {
    const hot = type === 'system'
    const sub = hot ? '#e0dbd2' : dark ? '#b4afa7' : '#56524c'
    return {
      text: hot ? '#ffffff' : dark ? '#f2f0ec' : '#1e1d1b',
      sub,
      accent: hot ? '#ffae74' : type === 'store' ? sub : dark ? '#e89456' : '#b85e26',
    }
  },
  plate(c, type, w, h, dark, fast) {
    const hot = type === 'system'
    const stroke = hot ? (dark ? '#e89456' : '#1e1d1b') : dark ? '#49433c' : '#d6d1c9'
    if (!fast) shadow(c, dark ? '#0000004d' : '#3a362f1a', 10, 4)
    box(c, 0, 0, w, h, 13, hot ? '#27231f' : dark ? '#211f1c' : '#ffffff', stroke, hot ? 1.7 : 1)
    shadow(c)
    const layout = header(w, h)
    if (!layout) return
    const { pad, side, separator } = layout
    const tile = hot ? '#503322' : type === 'store' ? (dark ? '#322e2a' : '#f1efeb') : dark ? '#34251a' : '#fbf1e8'
    box(c, pad, pad, side, side, 10, tile)
    line(c, [pad, separator, w - pad, separator], hot ? '#50473d' : dark ? '#3b362f' : '#eceae6', 1)
  },
  group(c, a, dark, p) {
    const { w, h } = a.geom
    const fill = a.customColors ? a.fill : dark ? '#2a2724aa' : '#f7f5f2aa'
    const stroke = a.state.selected ? p.accent : a.customColors ? a.stroke : dark ? '#484239' : '#cec9bf'
    c.globalAlpha = a.fillAlpha
    box(c, 0, 0, w, h, 17, fill)
    c.globalAlpha = 1
    box(c, 0, 0, w, h, 17, null, stroke, (a.strokeWidth || 1.2) + (a.state.selected ? 1 : 0))
  },
}

const identity = {
  id: 'maplespire',
  name: 'MapleSpire',
  description: 'Warm stone cards with coral line icons, left-aligned titles and a separate description area.',
}
export const mapleSpireDefinition = illustratedTheme(
  { ...stoneLight, ...identity, bottomBar: perspectiveBar(
    ['#A36A01', '#16787B', '#C53B40', '#267941', '#8D4DA2', '#C45F20', '#3869A0', '#6C645C'],
    { span: 0.55, inset: 4, height: 6, outline: '#FFFCF6' }, 6,
  ) },
  { ...stoneDark, ...identity, bottomBar: perspectiveBar(
    ['#F6BB60', '#6BD2C2', '#F58078', '#98D696', '#D7A1DC', '#F29758', '#8DBCE5', '#CFC7BD'],
    { span: 0.55, inset: 4, height: 6, outline: '#1C1917' }, 6,
  ) },
  artwork,
)
