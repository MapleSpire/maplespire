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

/**
 * The paints of maplespire.ca's district. Each row describes one material in
 * Studio, Neon City, 8-Bit Retro, Street Sketch and C4 Model. Pure data, no three.
 */

import type { BoardStyle3D } from '../boardStyle'

export const finishes = {
  base: ['#ad7356', '#17192d', '#924f39', '#b36d41', '#2466a6'],
  seam: ['#704738', '#ec56de', '#492f40', '#473536', '#62e0ff'],
  rim: ['#e4b692', '#35365a', '#3abd8d', '#f1c585', '#ffffff'],
  ground: ['#e7d7bf', '#24223e', '#d2dcc6', '#fff2d7', '#e2f4ff'],
  grid: ['#d3c1ad', '#413956', '#b0c7ab', '#d5bea3', '#97c9ed'],
  street: ['#8c8278', '#16142b', '#444061', '#807163', '#516f90'],
  stripe: ['#fff5d8', '#fc9b3f', '#fdda6f', '#fff1c9', '#ffffff'],
  walk: ['#f5e9d7', '#464363', '#e3d3a2', '#fff9e9', '#f9fdff'],
  garden: ['#9aaa78', '#1a365a', '#56b85e', '#c4c781', '#92ddc6'],
  frame: ['#eed4b5', '#524379', '#713956', '#f6dfb6', '#f4fbff'],
  timber: ['#a35938', '#872995', '#864839', '#a55229', '#2064a4'],
  glass: ['#3e5861', '#171335', '#25385d', '#483a33', '#103a68'],
  panes: ['#789092', '#43dbff', '#76cef1', '#668284', '#51c3ff'],
  sunlit: ['#ffc286', '#ff499b', '#ffdf75', '#ffbc52', '#ffd065'],
  white: ['#fff9ed', '#ede9ff', '#fff6cc', '#fff8e1', '#ffffff'],
  lamp: ['#fff9ed', '#ede9ff', '#fff6cc', '#fff3c9', '#d0faff'],
  roof: ['#fffbef', '#b7ecff', '#fedc70', '#fff3d0', '#1973ca'],
  api: ['#d56b42', '#aa3be5', '#d64353', '#e55720', '#063d87'],
  edge: ['#a34d31', '#fa60d3', '#661d46', '#9d431e', '#ffb734'],
  data: ['#446778', '#462f83', '#1b57a6', '#517987', '#155da9'],
  metal: ['#43505a', '#2d2553', '#442d57', '#483935', '#34577a'],
  pulse: ['#ff9242', '#62faff', '#ffb42f', '#ff9c27', '#34ebff'],
  leaf: ['#7c9959', '#399b9e', '#1fb377', '#d68a29', '#49c5ac'],
  pine: ['#3e725a', '#485aaa', '#0f865b', '#4a7553', '#198da0'],
  maple: ['#cf5930', '#dc368d', '#ec5656', '#e9551d', '#0b998e'],
  gold: ['#efa637', '#b94dda', '#ffb72f', '#fdbb39', '#94d659'],
  // what stands outside the modelled system: same light, less colour
  guest: ['#d6cfc3', '#8b93c4', '#cdc79f', '#d8ccae', '#546c85'],
} as const

export type Finish = keyof typeof finishes
export const finishNames = Object.keys(finishes) as Finish[]
export const finish = Object.fromEntries(finishNames.map((name, i) => [name, i])) as Record<Finish, number>

/** Brightness at night, and share of the windows that are lit. */
export const lamps: Partial<Record<Finish, readonly [glow: number, share: number]>> = {
  panes: [1.35, 0.66], sunlit: [2.1, 0.94], lamp: [4.2, 1], pulse: [1.5, 1], seam: [0.42, 1], glass: [0.07, 1],
}

/** Connections: casing, sockets, travelling light and the packet itself. */
export const wires = {
  casing: ['#a65130', '#422c85', '#9d2646', '#9b411f', '#08438a'],
  metal: ['#563f3b', '#ac5af2', '#542847', '#483935', '#34577a'],
  signal: ['#ff862f', '#23f5ff', '#ff9a28', '#ff8529', '#0476ea'],
  energy: ['#ffedb9', '#f8ffff', '#fff5b5', '#ffefad', '#78ffff'],
} as const

/** Lettering painted on the roofs. The dark ink is deeper than the site's
 * (#222933): a diagram has more names, and smaller ones. */
export const inks = { dark: '#0d0f18', quiet: '#4a4f59', light: '#fffaf4', faint: '#ffe2d2' } as const

/** Indices line up with the district, cable and atmospheric palettes. */
export type SkyTheme = 0 | 1 | 2 | 3 | 4

const indices: Record<NonNullable<BoardStyle3D['scenery']>, SkyTheme> = { neon: 1, retro: 2, sketch: 3, atlas: 4 }
export function skyTheme(scenery: BoardStyle3D['scenery']): SkyTheme {
  return scenery === undefined ? 0 : indices[scenery] ?? 0
}
