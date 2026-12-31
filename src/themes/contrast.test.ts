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

import { describe, expect, it } from 'vitest'
import type { C4Type } from '../types'
import { plainConnectionColors } from '../canvas/connectionStroke'
import { legibleInk, painted } from '../canvas/legibleInk'
import { contrastRatio } from '../canvas3d/palette'
import type { SkinConfig } from '../skins/types'
import { builtinThemes } from './registry'
import { artwork as neon, plateColors } from './cyberpunk/plugin'

/** WCAG 2.2: 4.5:1 for text (1.4.3), 3:1 for a line that carries meaning (1.4.11). */
const TEXT = 4.5
const LINE = 3
/** "Lower" connections are meant to recede; this only keeps them on the screen. */
const RECEDED = 1.85

/**
 * The C4 model's own blues, which c4/c4.test.ts pins, do not reach 4.5:1 under
 * white or navy ink. Its text is held to 3:1.
 */
const textFloor = (id: string) => (id === 'c4' ? 3 : TEXT)

const skins: Array<[string, string, SkinConfig]> = builtinThemes.flatMap(({ plugin: { meta: { id } }, light, dark }) => [
  [`${id} light`, id, light] as [string, string, SkinConfig],
  [`${id} dark`, id, dark] as [string, string, SkinConfig],
])

/** Every pair below its floor, so one run lists them all. */
function tooFaint(pairs: Array<[what: string, ink: string, surface: string, floor: number]>): string[] {
  return pairs
    .filter(([, ink, surface, floor]) => contrastRatio(ink, surface) < floor)
    .map(([what, ink, surface, floor]) => `${what}: ${ink} on ${surface} is ${contrastRatio(ink, surface).toFixed(2)}, needs ${floor}`)
}

it('keeps Neon City text legible across every face gradient and on both protocol plates', () => {
  for (const dark of [false, true]) {
    const palette = dark ? neon.dark : neon.light
    for (const type of ['app', 'store', 'actor', 'component', 'system'] as const) {
      const route = neon.connectionInk!(type, dark)
      expect(tooFaint([['protocol', route, palette.paper, TEXT], ['line', route, palette.bg, LINE]])).toEqual([])
      const { text, sub, accent } = neon.face(type, dark)
      for (const surface of plateColors(type, dark)) {
        expect(tooFaint([['name', text, surface, TEXT], ['details', sub, surface, TEXT], ['icon', accent, surface, LINE]])).toEqual([])
      }
    }
  }
})

describe.each(skins)('%s', (_name, id, skin) => {
  const { bg } = skin.canvas
  const { connections, groups, anchors } = skin

  it('draws connections one can follow', () => {
    const [line] = plainConnectionColors(skin)
    expect(tooFaint([
      ['normal', line, bg, LINE],
      ['hover', connections.hover, bg, LINE],
      ['highlight', connections.highlight, bg, LINE],
      ['lower', connections.lower, bg, RECEDED],
      ['label', connections.labelText, painted(connections.labelBg, bg), TEXT],
    ])).toEqual([])
  })

  it('keeps "lower" connections quieter than the others', () => {
    const [line] = plainConnectionColors(skin)
    expect(contrastRatio(connections.lower, bg)).toBeLessThan(contrastRatio(line, bg))
  })

  it('gives the source dots the colours of their lines', () => {
    expect([anchors.color, anchors.colorLower]).toEqual([connections.normal, connections.lower])
  })

  it('names its groups legibly', () => {
    const faded = painted(groups.label.startsWith('#')
      ? `rgba(${[1, 3, 5].map((i) => parseInt(groups.label.slice(i, i + 2), 16)).join(', ')}, ${groups.labelAlpha})`
      : groups.label, bg)
    expect(tooFaint([
      ['name', faded, bg, TEXT],
      ['type', groups.typeLabel, bg, textFloor(id)],
      ['description', groups.description, bg, textFloor(id)],
    ])).toEqual([])
  })

  it('writes legibly on its shapes, external ones included', () => {
    // A shape drawn at 55 % loses its text with it: external shapes have colours instead.
    expect(skin.renderStyle.solidExternal).toBe(true)
    const pairs = (Object.keys(skin.objects) as C4Type[]).flatMap((type) => {
      const o = skin.objects[type]
      return ([['', o.fill, o.text, o.description, o.icon], [' external', o.fillExternal, o.textExternal, o.descriptionExternal, o.iconExternal]] as const)
        .flatMap(([scope, fill, title, description, icon]): Array<[string, string, string, number]> => {
          const surface = painted(fill, bg)
          return [
            [`${type}${scope} title`, title, surface, textFloor(id)],
            [`${type}${scope} description`, description, surface, textFloor(id)],
            [`${type}${scope} badge`, legibleInk([o.badgeText, title], o.badgeBg, surface, TEXT), painted(o.badgeBg, surface), textFloor(id)],
            [`${type}${scope} glyph`, legibleInk([connections.labelBg, surface], icon, surface, LINE), painted(icon, surface), 2],
          ]
        })
    })
    expect(tooFaint(pairs)).toEqual([])
  })

  it('tells an external shape from an internal one', () => {
    for (const type of Object.keys(skin.objects) as C4Type[]) {
      const o = skin.objects[type]
      expect([o.fillExternal, o.textExternal], type).not.toEqual([o.fill, o.text])
      expect(o.fillExternal, type).not.toBe(o.fill)
    }
  })
})
