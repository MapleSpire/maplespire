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
 * Studio, Neon City and 8-Bit Retro. Pure data, no three.
 */
export const finishes = {
  base: ['#ad7356', '#17192d', '#924f39'],
  seam: ['#704738', '#ec56de', '#492f40'],
  rim: ['#e4b692', '#35365a', '#3abd8d'],
  ground: ['#e7d7bf', '#24223e', '#d2dcc6'],
  grid: ['#d3c1ad', '#413956', '#b0c7ab'],
  street: ['#8c8278', '#16142b', '#444061'],
  stripe: ['#fff5d8', '#fc9b3f', '#fdda6f'],
  walk: ['#f5e9d7', '#464363', '#e3d3a2'],
  garden: ['#9aaa78', '#1a365a', '#56b85e'],
  frame: ['#eed4b5', '#524379', '#713956'],
  timber: ['#a35938', '#872995', '#864839'],
  glass: ['#3e5861', '#171335', '#25385d'],
  panes: ['#789092', '#43dbff', '#76cef1'],
  sunlit: ['#ffc286', '#ff499b', '#ffdf75'],
  white: ['#fff9ed', '#ede9ff', '#fff6cc'],
  lamp: ['#fff9ed', '#ede9ff', '#fff6cc'],
  roof: ['#fffbef', '#b7ecff', '#fedc70'],
  api: ['#d56b42', '#aa3be5', '#d64353'],
  edge: ['#a34d31', '#fa60d3', '#661d46'],
  data: ['#446778', '#462f83', '#1b57a6'],
  metal: ['#43505a', '#2d2553', '#442d57'],
  pulse: ['#ff9242', '#62faff', '#ffb42f'],
  leaf: ['#7c9959', '#399b9e', '#1fb377'],
  pine: ['#3e725a', '#485aaa', '#0f865b'],
  maple: ['#cf5930', '#dc368d', '#ec5656'],
  gold: ['#efa637', '#b94dda', '#ffb72f'],
  // what stands outside the modelled system: same light, less colour
  guest: ['#d6cfc3', '#8b93c4', '#cdc79f'],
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
  casing: ['#a65130', '#422c85', '#9d2646'],
  metal: ['#563f3b', '#ac5af2', '#542847'],
  signal: ['#ff862f', '#23f5ff', '#ff9a28'],
  energy: ['#ffedb9', '#f8ffff', '#fff5b5'],
} as const

/** Lettering painted on the roofs. The dark ink is deeper than the site's
 * (#222933): a diagram has more names, and smaller ones. */
export const inks = { dark: '#0d0f18', quiet: '#4a4f59', light: '#fffaf4', faint: '#ffe2d2' } as const

export type SkyTheme = 0 | 1 | 2

/** The scenery a skin wears: skins without one of their own use Studio's. */
export function skyTheme(skin: string | undefined): SkyTheme {
  return skin === 'cyberpunk' ? 1 : skin === 'eightbit' ? 2 : 0
}
