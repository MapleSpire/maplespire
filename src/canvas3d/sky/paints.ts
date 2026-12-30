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

import type { BoardStyle3D } from '../boardStyle'

export type SkyTheme = 'daylight' | NonNullable<BoardStyle3D['scenery']>

/** Mesh attributes and shader uniforms share these slots. Neither depends on
 * the order of keys in a palette. */
export const finishNames = [
  'base', 'seam', 'rim', 'ground', 'grid', 'street', 'stripe', 'walk',
  'garden', 'frame', 'timber', 'glass', 'panes', 'sunlit', 'white', 'lamp',
  'roof', 'api', 'edge', 'data', 'metal', 'pulse', 'leaf', 'pine',
  'maple', 'gold', 'guest',
] as const
export type Finish = (typeof finishNames)[number]
export const finish = Object.fromEntries(finishNames.map((name, i) => [name, i])) as Record<Finish, number>

/** Brightness at night, and share of the windows that are lit. */
export const lamps: Partial<Record<Finish, readonly [glow: number, share: number]>> = {
  panes: [1.35, 0.66], sunlit: [2.1, 0.94], lamp: [4.2, 1], pulse: [1.5, 1], seam: [0.42, 1], glass: [0.07, 1],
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
      maple: '#cf5930', gold: '#efa637', guest: '#d6cfc3',
    },
    wires: { casing: '#a65130', metal: '#563f3b', signal: '#ff862f', energy: '#ffedb9' },
    platformOpacity: 0.5, groupInk: inks.dark,
  },
  neon: {
    id: 1,
    finishes: {
      base: '#17192d', seam: '#ec56de', rim: '#35365a', ground: '#24223e',
      grid: '#413956', street: '#16142b', stripe: '#fc9b3f', walk: '#464363',
      garden: '#1a365a', frame: '#524379', timber: '#872995', glass: '#171335',
      panes: '#43dbff', sunlit: '#ff499b', white: '#ede9ff', lamp: '#ede9ff',
      roof: '#b7ecff', api: '#aa3be5', edge: '#fa60d3', data: '#462f83',
      metal: '#2d2553', pulse: '#62faff', leaf: '#399b9e', pine: '#485aaa',
      maple: '#dc368d', gold: '#b94dda', guest: '#8b93c4',
    },
    wires: { casing: '#422c85', metal: '#ac5af2', signal: '#23f5ff', energy: '#f8ffff' },
    platformOpacity: 0.34, groupInk: '#e9dcff',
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
      maple: '#ec5656', gold: '#ffb72f', guest: '#cdc79f',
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
      maple: '#e9551d', gold: '#fdbb39', guest: '#d8ccae',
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
      maple: '#0b998e', gold: '#94d659', guest: '#546c85',
    },
    wires: { casing: '#08438a', metal: '#34577a', signal: '#0476ea', energy: '#78ffff' },
    platformOpacity: 0.4, groupInk: inks.dark,
  },
} as const satisfies Record<SkyTheme, SkyPalette>

export function skyThemeKey(scenery: SkyTheme | undefined): SkyTheme {
  return scenery && Object.hasOwn(palettes, scenery) ? scenery : 'daylight'
}

export function skyPalette(scenery: SkyTheme | undefined) {
  return palettes[skyThemeKey(scenery)]
}

/** Numeric protocol for existing probes and tag styles. Never a palette offset. */
export function skyTheme(scenery: SkyTheme | undefined) {
  return skyPalette(scenery).id
}
