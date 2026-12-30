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
import { contrastRatio, isDark, parseColor } from '../canvas3d/palette'
import { sampleCommunityBaseConfig } from '../plugins/sandbox/sampleCommunityTheme'
import { interfaceColors } from './interfaceColors'
import { builtinThemes } from './registry'

describe.each(['light', 'dark'] as const)('workspace colors in %s mode', (mode) => {
  const skins = [...builtinThemes.map((theme) => theme[mode]), sampleCommunityBaseConfig]

  it.each(skins)('keeps text, filled buttons and focus readable with $name', (skin) => {
    const tokens = interfaceColors(skin, mode)
    const paper = tokens['--color-surface-100']
    expect(isDark(paper)).toBe(mode === 'dark')
    expect(tokens['--color-line-focus']).toBe(tokens['--color-accent'])
    expect(tokens['--color-toolbar']).toBe(paper)
    expect(tokens['--color-dropdown']).toBe(paper)
    for (const key of [
      '--color-fg',
      '--color-fg-secondary',
      '--color-fg-muted',
      '--color-fg-subtle',
      '--color-accent',
    ] as const) {
      expect(contrastRatio(tokens[key], paper), key).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(tokens[key], tokens['--color-surface-200']), key).toBeGreaterThanOrEqual(4.5)
    }
    for (const key of ['--color-accent', '--color-accent-hover', '--color-accent-active'] as const) {
      expect(contrastRatio(tokens['--color-accent-text'], tokens[key]), key).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrastRatio(tokens['--color-on-inverse'], tokens['--color-inverse'])).toBeGreaterThanOrEqual(4.5)
    expect(Object.keys(tokens).filter((k) => /error|success|warning/.test(k))).toEqual([])
  })

  it('uses each plugin palette, including the single-look community sample', () => {
    const pairs = skins.map((skin) => {
      const palette = interfaceColors(skin, mode)
      return [palette['--color-surface-100'], palette['--color-accent']].join('/')
    })
    expect(new Set(pairs).size).toBe(skins.length)
    const accent = parseColor(interfaceColors(sampleCommunityBaseConfig, mode)['--color-accent'])!
    expect(accent.b).toBeGreaterThan(accent.r)
  })

  it('derives one accent for equivalent hex, RGB and HSL values', () => {
    const plugin = sampleCommunityBaseConfig
    const accent = (highlight: string) => interfaceColors({
      ...plugin, connections: { ...plugin.connections, highlight },
    }, mode)['--color-accent']
    const green = accent('#00ff00')
    for (const value of ['rgb(0,255,0)', 'rgb(0% 100% 0%)', 'hsl(120, 100%, 50%)', 'hsla(480deg 100% 50% / 1)']) {
      expect(accent(value), value).toBe(green)
    }
    expect(green).not.toBe(accent('#ff0000'))
    expect(parseColor('hsla(210deg 50% 40% / 40%)')).toEqual({ r: 51, g: 102, b: 153, a: 0.4 })
  })

  it('does not pass arbitrary CSS values from a plugin into the document', () => {
    const plugin = sampleCommunityBaseConfig
    const palette = interfaceColors(
      {
        ...plugin,
        canvas: { bg: 'url(bad)', grid: 'var(--bad)' },
        groups: { ...plugin.groups, label: '#gggggg' },
        connections: { ...plugin.connections, highlight: 'rgb(999, 0, 0)' },
      },
      mode,
    )
    expect(JSON.stringify(palette)).not.toMatch(/bad|var\(|url\(|NaN|999|gggggg/)
  })
})
