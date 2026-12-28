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
import { defaultSkin } from '../themes/default/light'
import { builtinThemes } from '../themes/registry'
import { sampleCommunityBaseConfig } from './sandbox/sampleCommunityTheme'
import { isSafeColor } from './color'
import { validateSkinConfig } from './schema'

/** The validator guards gallery installs, so it must accept every theme the app
 * itself ships: community themes are built by spreading one of them. */
describe('validateSkinConfig', () => {
  for (const theme of builtinThemes) {
    for (const appearance of ['light', 'dark'] as const) {
      it(`accepts the built-in ${theme.light.id} (${appearance})`, () => {
        expect(validateSkinConfig(theme[appearance]).errors).toEqual([])
      })
    }
  }

  it('accepts the sample community config', () => {
    expect(validateSkinConfig(sampleCommunityBaseConfig).errors).toEqual([])
  })

  it('still refuses an unsafe color, including in the per-object `description` color', () => {
    const hostile = structuredClone(defaultSkin)
    hostile.objects.app.description = 'url(https://example.com/x)'
    hostile.canvas.bg = 'image-set("x" 1x)'
    expect(validateSkinConfig(hostile).errors.map((e) => e.split(':')[0])).toEqual([
      'canvas.bg',
      'objects.app.description',
    ])
  })

  // Each of these used to pass, then threw inside the draw loop.
  type Skin = typeof defaultSkin
  const breaking: Array<[string, (skin: Skin) => void]> = [
    ['objects.app.fill', (s) => { delete (s.objects.app as Partial<Skin['objects']['app']>).fill }],
    ['objects.app.fill', (s) => { s.objects.app.fill = 'none' }],
    ['objects.app.fill', (s) => { s.objects.app.fill = 'rgb(,)' }],
    ['objects.app.fill', (s) => { (s.objects.app as { fill: unknown }).fill = 7 }],
    ['comments.question', (s) => { delete (s.comments as Partial<Skin['comments']>).question }],
    ['renderStyle.titleShadow.shadows', (s) => { (s.renderStyle as { titleShadow: unknown }).titleShadow = { enabled: true } }],
    ['three.floorBg', (s) => { (s as { three: unknown }).three = { floorBg: 7 } }],
    ['three.wallFront', (s) => { s.three = { wallFront: 'url(https://example.com)' } }],
    ['renderStyle.titleSize.base', (s) => { s.renderStyle.titleSize = { base: 1e9, min: 9 } }],
    ['bottomBar.tagColors[0]', (s) => { (s.bottomBar as { tagColors: unknown }).tagColors = ['url(x)'] }],
    ['connections.normal', (s) => { s.connections.normal = 'url(https://example.com)' }],
    ['bottomBar.tagColors[1]', (s) => { (s.bottomBar as { tagColors: unknown }).tagColors = ['#fff', 3] }],
  ]
  for (const [path, damage] of breaking) {
    it(`refuses ${damage.toString().slice(8)}`, () => {
      const skin = structuredClone(defaultSkin)
      damage(skin)
      expect(validateSkinConfig(skin).errors.map((e) => e.split(': ')[0])).toEqual([path])
    })
  }

  // A canvas gradient throws on the refused ones (checked in Chromium).
  it('accepts only colors a canvas parses', () => {
    const good = ['#FFF', '#ffffff80', 'rgb(1, 2, 3)', 'rgba(1,2,3,.5)', 'rgb(1 2 3 / 50%)', 'rgb(10%, 20%, 30%)', 'hsl(120, 50%, 50%)', 'hsla(120deg 50% 50% / 0.5)', 'transparent']
    const bad = ['none', '#FFFFF', 'rgb(,)', 'hsl(120,50,50)', 'rgb(10%,20,30)', 'rgb(1/2/3)', 'rgb(1.2.3,4,5)', 'rgb(1 2 3 4)', 'red;', 'url(x)']
    expect(good.filter((c) => !isSafeColor(c))).toEqual([])
    expect(bad.filter(isSafeColor)).toEqual([])
  })

  it('accepts a theme without the optional fields, and with its own technologies', () => {
    const skin = structuredClone(defaultSkin)
    skin.bottomBar.technology = { Rust: '#DEA584' } as unknown as Skin['bottomBar']['technology']
    delete skin.connectionAnimation
    delete skin.renderStyle.fontFamily
    delete skin.renderStyle.solidExternal
    skin.renderStyle.titleShadow = { enabled: true, shadows: [{ color: '#000000', offsetX: -1, offsetY: 1 }] }
    expect(validateSkinConfig(skin).errors).toEqual([])
  })

  it('still refuses a negative size', () => {
    const broken = structuredClone(defaultSkin)
    broken.objects.app.shadowBlur = -1
    expect(validateSkinConfig(broken).ok).toBe(false)
  })
})
