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

import { contrastRatio, ensureContrast } from '../../lib/colorMath'
import { neonColors } from '../../skins/neonColors'
import type { BoardStyle3D } from '../boardStyle'

export type SkyTheme = 'daylight' | NonNullable<BoardStyle3D['scenery']>

export interface DistrictLook {
  from: SkyTheme
  to: SkyTheme
  lettering: SkyTheme
  fromDark: boolean
  toDark: boolean
  dark: boolean
}

/** A rebuild can arrive before the director's next frame, or while a
 * previous wave is still running. Only the lettering follows a queued pick. */
export function districtLook(selected: SkyTheme, dark: boolean, wave?: {
  waving: boolean; theme: SkyTheme; previous: SkyTheme; evening: readonly [number, number]
} | null): DistrictLook {
  const lettering = { lettering: selected, dark }
  if (wave?.waving) return {
    ...lettering, from: wave.previous, to: wave.theme,
    fromDark: !!wave.evening[0], toDark: !!wave.evening[1],
  }
  return {
    ...lettering, from: wave?.theme ?? selected, to: selected,
    fromDark: wave ? !!wave.evening[1] : dark, toDark: dark,
  }
}

/** Mesh attributes and shader uniforms share these slots. Neither depends on
 * the order of keys in a palette. */
export const finishNames = [
  'base', 'seam', 'rim', 'ground', 'grid', 'street', 'stripe', 'walk',
  'garden', 'frame', 'timber', 'glass', 'panes', 'sunlit', 'white', 'lamp',
  'roof', 'api', 'edge', 'data', 'metal', 'pulse', 'leaf', 'pine',
  'maple', 'gold', 'guest', 'beacon',
] as const
export type Finish = (typeof finishNames)[number]
export const finish = Object.fromEntries(finishNames.map((name, i) => [name, i])) as Record<Finish, number>

/** Brightness at night, and share of the windows that are lit. */
export const lamps: Partial<Record<Finish, readonly [glow: number, share: number]>> = {
  beacon: [2.6, 1], panes: [1.35, 0.66], sunlit: [2.1, 0.94], lamp: [4.2, 1], pulse: [1.5, 1], seam: [0.42, 1], glass: [0.07, 1],
}

/** Lettering painted on the roofs. The dark ink is deeper than the site's
 * (#222933): a diagram has more names, and smaller ones. */
export const inks = { dark: '#0d0f18', quiet: '#4a4f59', light: '#fffaf4', faint: '#ffe2d2' } as const

interface SkyPalette {
  /** Stable code used by the scene probe and the tag's data-lettering attribute. */
  id: number
  finishes: Record<Finish, string>
  wires: { casing: string; metal: string; signal: string; energy: string }
  platformOpacity: number
  groupInk: string
}

export const palettes = {
  daylight: {
    id: 0,
    finishes: {
      base: '#ad7356', seam: '#704738', rim: '#e4b692', ground: '#e7d7bf',
      grid: '#d3c1ad', street: '#8c8278', stripe: '#fff5d8', walk: '#f5e9d7',
      garden: '#9aaa78', frame: '#eed4b5', timber: '#a35938', glass: '#3e5861',
      panes: '#789092', sunlit: '#ffc286', white: '#fff9ed', lamp: '#fff9ed',
      roof: '#fffbef', api: '#d56b42', edge: '#a34d31', data: '#446778',
      metal: '#43505a', pulse: '#ff9242', leaf: '#7c9959', pine: '#3e725a',
      maple: '#cf5930', gold: '#efa637', guest: '#d6cfc3', beacon: '#cf5930',
    },
    wires: { casing: '#a65130', metal: '#563f3b', signal: '#ff862f', energy: '#ffedb9' },
    platformOpacity: 0.5, groupInk: inks.dark,
  },
  neon: {
    id: 1,
    finishes: {
      base: '#070c13', seam: neonColors.cyan, rim: '#182430', ground: '#14232d',
      grid: '#345565', street: '#060b13', stripe: neonColors.yellow, walk: '#304353',
      garden: '#152935', frame: '#375365', timber: '#eacf06', glass: '#061019',
      panes: '#00bfdd', sunlit: '#ffc014', white: '#d1fbff', lamp: '#d1fbff',
      roof: neonColors.roof, api: neonColors.yellow, edge: '#0a1019', data: '#123b4c',
      metal: '#182b38', pulse: neonColors.cyan, leaf: '#007b89', pine: '#164453',
      maple: neonColors.red, gold: neonColors.yellow, guest: '#345565', beacon: '#ff0062',
    },
    wires: { casing: '#102b38', metal: neonColors.yellow, signal: neonColors.cyan, energy: '#f8ffff' },
    platformOpacity: 0.34, groupInk: '#d1fbff',
  },
  retro: {
    id: 2,
    finishes: {
      base: '#924f39', seam: '#492f40', rim: '#3abd8d', ground: '#d2dcc6',
      grid: '#b0c7ab', street: '#444061', stripe: '#fdda6f', walk: '#e3d3a2',
      garden: '#56b85e', frame: '#713956', timber: '#864839', glass: '#25385d',
      panes: '#76cef1', sunlit: '#ffdf75', white: '#fff6cc', lamp: '#fff6cc',
      roof: '#fedc70', api: '#d64353', edge: '#661d46', data: '#1b57a6',
      metal: '#442d57', pulse: '#ffb42f', leaf: '#1fb377', pine: '#0f865b',
      maple: '#ec5656', gold: '#ffb72f', guest: '#cdc79f', beacon: '#ec5656',
    },
    wires: { casing: '#9d2646', metal: '#542847', signal: '#ff9a28', energy: '#fff5b5' },
    platformOpacity: 0.42, groupInk: inks.dark,
  },
  sketch: {
    id: 3,
    finishes: {
      base: '#b36d41', seam: '#473536', rim: '#f1c585', ground: '#fff2d7',
      grid: '#d5bea3', street: '#807163', stripe: '#fff1c9', walk: '#fff9e9',
      garden: '#c4c781', frame: '#f6dfb6', timber: '#a55229', glass: '#483a33',
      panes: '#668284', sunlit: '#ffbc52', white: '#fff8e1', lamp: '#fff3c9',
      roof: '#fff3d0', api: '#e55720', edge: '#9d431e', data: '#517987',
      metal: '#483935', pulse: '#ff9c27', leaf: '#d68a29', pine: '#4a7553',
      maple: '#e9551d', gold: '#fdbb39', guest: '#d8ccae', beacon: '#e9551d',
    },
    wires: { casing: '#9b411f', metal: '#483935', signal: '#ff8529', energy: '#ffefad' },
    platformOpacity: 0.48, groupInk: inks.dark,
  },
  atlas: {
    id: 4,
    finishes: {
      base: '#2466a6', seam: '#62e0ff', rim: '#ffffff', ground: '#e2f4ff',
      grid: '#97c9ed', street: '#516f90', stripe: '#ffffff', walk: '#f9fdff',
      garden: '#92ddc6', frame: '#f4fbff', timber: '#2064a4', glass: '#103a68',
      panes: '#51c3ff', sunlit: '#ffd065', white: '#ffffff', lamp: '#d0faff',
      roof: '#1973ca', api: '#063d87', edge: '#ffb734', data: '#155da9',
      metal: '#34577a', pulse: '#34ebff', leaf: '#49c5ac', pine: '#198da0',
      maple: '#0b998e', gold: '#94d659', guest: '#546c85', beacon: '#0b998e',
    },
    wires: { casing: '#08438a', metal: '#34577a', signal: '#0476ea', energy: '#78ffff' },
    platformOpacity: 0.4, groupInk: inks.dark,
  },
} as const satisfies Record<SkyTheme, SkyPalette>

export function skyThemeKey(scenery: SkyTheme | undefined): SkyTheme {
  return scenery && Object.hasOwn(palettes, scenery) ? scenery : 'daylight'
}

// One district ID and one set of meshes for both hours. Keep the dark label
// plates and yellow hub while the ceramic façades catch the morning sun.
const neonDay = {
  ...palettes.neon,
  groupInk: neonColors.ceramic.roof,
  finishes: {
    ...palettes.neon.finishes, ...neonColors.ceramic,
    base: '#35617b', rim: '#e8f6ff', grid: '#6497aa', street: '#385b75',
    stripe: '#fff536', walk: '#f0fbff', garden: '#89c7d4', frame: '#f4fcff',
    timber: '#ffcc12', panes: '#00c7dd', sunlit: '#ffad39', edge: '#124567',
    data: '#2e6780', metal: '#406583', pulse: '#00dce5', leaf: '#11adba',
    pine: '#26798d', maple: '#ff376a',
  },
} as const satisfies SkyPalette

export function skyPalette(scenery: SkyTheme | undefined, dark = true) {
  return scenery === 'neon' && !dark ? neonDay : palettes[skyThemeKey(scenery)]
}

/** Numeric protocol for existing probes and tag styles. Never a palette offset. */
export function skyTheme(scenery: SkyTheme | undefined) {
  return skyPalette(scenery).id
}

/** Type badges and relationship labels share a finish and corner treatment. */
const lettering = {
  daylight: { paper: '#fff1d6', ink: '#58311e', radius: 8 },
  atlas: { paper: '#e5f6ff', ink: '#062d60', radius: 4 },
  neon: { paper: '#82fbff', ink: '#071926', radius: 2 },
  retro: { paper: '#fff09b', ink: '#401a42', radius: 0 },
  sketch: { paper: '#fff8dc', ink: '#482f29', radius: 3 },
}

export function labelPaint(theme: SkyTheme, dark: boolean) {
  const { ink, paper, radius } = lettering[theme]
  return dark ? { bg: ink, text: paper, radius } : { bg: paper, text: ink, radius }
}

/** Keep lettering paired with the roof finish when the accent inverts. */
export function roofPaint(theme: SkyTheme, role: 'api' | 'guest' | 'roof', dark: boolean) {
  const { finishes } = skyPalette(theme, dark)
  const css = finishes[role]
  const pale = contrastRatio(inks.light, css) > contrastRatio(inks.dark, css)
  const ink = pale ? inks.light : inks.dark
  return {
    css, ink, quiet: ensureContrast(pale ? inks.faint : inks.quiet, css),
    mark: pale || theme === 'neon' ? ink : finishes.timber,
    chip: labelPaint(theme, dark),
  }
}
