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

import { Color } from 'three';
import { neonColors } from '../../skins/neonColors';

// A mood lights the sky, the sea of clouds, the land and the city together.
// Studio follows the hour of the page. Neon City and 8-Bit Retro each keep
// a light of their own, with a darker variant for the night chapters.
const tints = ['zenith', 'horizon', 'halo', 'sun', 'lit', 'shade', 'deep', 'haze', 'glow', 'accent', 'sky', 'ground'] as const;
type Tint = (typeof tints)[number];
const levels = ['key', 'fill', 'night', 'stars', 'neon', 'retro', 'sketch', 'atlas', 'fog', 'disc'] as const;
type Level = (typeof levels)[number];
export type Mood = { colors: Record<Tint, Color>; levels: Record<Level, number> };

type Recipe = Record<Tint, string> & Partial<Record<Level, number>>;

const recipes = {
  dawn: {
    zenith: '#8fb0cf', horizon: '#ffd9bf', halo: '#ff9d7d', sun: '#ffd2ae',
    lit: '#fff0e4', shade: '#cfa3ab', deep: '#8d7396', haze: '#f6cfbf',
    glow: '#ffb066', accent: '#ffb27a', sky: '#ffeef0', ground: '#e8b9a6',
    key: 2.5, fill: 1.42, night: 0.12, fog: 0.0125,
  },
  day: {
    zenith: '#7db4da', horizon: '#f0f4ee', halo: '#fff0cd', sun: '#fff3da',
    lit: '#ffffff', shade: '#b7cadb', deep: '#7f9cb8', haze: '#dbe8ee',
    glow: '#ffd9a0', accent: '#ffb27a', sky: '#fbfdff', ground: '#dcd0c0',
    key: 2.62, fill: 1.58, night: 0, fog: 0.0105,
  },
  golden: {
    zenith: '#a9c7d8', horizon: '#ffe9cf', halo: '#ffab66', sun: '#ffdfb2',
    lit: '#fffaf0', shade: '#dfb9a9', deep: '#a98390', haze: '#f7dcc4',
    glow: '#ffb566', accent: '#ff9b4d', sky: '#fff3e6', ground: '#edc5a4',
    key: 2.9, fill: 1.44, night: 0.05, fog: 0.012,
  },
  dusk: {
    zenith: '#39406f', horizon: '#f39c78', halo: '#ff7345', sun: '#ffab78',
    lit: '#f2b3a2', shade: '#75587f', deep: '#39325c', haze: '#a86f85',
    glow: '#ffa552', accent: '#ff9b4d', sky: '#c9b2d6', ground: '#a96f64',
    key: 1.75, fill: 1.02, night: 0.72, stars: 0.35, fog: 0.0135,
  },
  night: {
    zenith: '#090d1f', horizon: '#333258', halo: '#5b4a6e', sun: '#a9bdf0',
    lit: '#6c7aa8', shade: '#262e52', deep: '#0c1022', haze: '#232746',
    glow: '#ff9d45', accent: '#ffb060', sky: '#7f90c8', ground: '#4a3c4c',
    key: 0.95, fill: 0.74, night: 1, stars: 1, fog: 0.0135,
  },
  neonDay: {
    ...neonColors.sunrise,
    glow: '#ffe325', accent: '#00cfe3', sky: '#effbff', ground: '#a6c5e4',
    key: 2.74, fill: 1.65, neon: 1, fog: 0.011,
  },
  neon: {
    zenith: '#020810', horizon: '#11617a', halo: '#27bdcb', sun: '#fff8dc',
    lit: '#245160', shade: '#09212e', deep: '#03070e', haze: '#0a2937',
    glow: '#fcee0a', accent: '#00f0ff', sky: '#caedff', ground: '#226881',
    key: 2.58, fill: 1.32, night: 1, neon: 1, fog: 0.0128,
  },
  retro: {
    zenith: '#5fbfc4', horizon: '#ffe08a', halo: '#ff9a4a', sun: '#fff0b8',
    lit: '#fff6d2', shade: '#f3ab76', deep: '#c96a7c', haze: '#ffdc98',
    glow: '#ffc64d', accent: '#ff7a59', sky: '#fff6dc', ground: '#e6bf90',
    key: 2.55, fill: 1.55, night: 0.05, retro: 1, fog: 0.0122, disc: 1,
  },
  sketch: {
    zenith: '#8abac0', horizon: '#ffe4b2', halo: '#ffaf54', sun: '#fff4cc',
    lit: '#fff6dd', shade: '#e0b692', deep: '#9d6755', haze: '#f7dabc',
    glow: '#ff9854', accent: '#e4491a', sky: '#fff3df', ground: '#f6c997',
    key: 2.65, fill: 1.6, night: 0.03, sketch: 1, fog: 0.013, disc: 0.7,
  },
  graphite: {
    zenith: '#15182f', horizon: '#b75e4b', halo: '#ea7135', sun: '#ffe9ab',
    lit: '#cf99a1', shade: '#493953', deep: '#201635', haze: '#614256',
    glow: '#ff9a3c', accent: '#ffc882', sky: '#beb6ce', ground: '#ab7058',
    key: 1.45, fill: 1.08, night: 1, stars: 1, sketch: 1, fog: 0.013, disc: 0.7,
  },
  atlas: {
    zenith: '#4898e6', horizon: '#e6faff', halo: '#92e6ff', sun: '#fffaff',
    lit: '#f6fcff', shade: '#9ac9f3', deep: '#477ebc', haze: '#c1e4ff',
    glow: '#48d1ff', accent: '#1474dd', sky: '#f2fbff', ground: '#c1dafa',
    key: 2.65, fill: 1.65, atlas: 1, fog: 0.0105, disc: 0.4,
  },
  blueprint: {
    zenith: '#040f2c', horizon: '#125fa5', halo: '#2384d9', sun: '#aadcff',
    lit: '#74b6ed', shade: '#193f78', deep: '#09173f', haze: '#183c71',
    glow: '#48baff', accent: '#4de1ff', sky: '#a4d7ff', ground: '#5b8bd4',
    key: 1.37, fill: 1.03, night: 1, stars: 1, atlas: 1, fog: 0.012, disc: 0.4,
  },
  arcade: {
    zenith: '#141433', horizon: '#c1476a', halo: '#ff8a4a', sun: '#ffcf8a',
    lit: '#a4639a', shade: '#3c2a63', deep: '#181538', haze: '#59346a',
    glow: '#ffc64d', accent: '#57e0a8', sky: '#9a86d0', ground: '#7b3f58',
    key: 1.2, fill: 0.95, night: 1, stars: 1, retro: 1, fog: 0.013, disc: 1,
  },
} satisfies Record<string, Recipe>;

export type Hour = keyof typeof recipes;

function mix(recipe: Recipe): Mood {
  return {
    colors: Object.fromEntries(tints.map(name => [name, new Color(recipe[name])])) as Mood['colors'],
    levels: Object.fromEntries(levels.map(name => [name, recipe[name] ?? 0])) as Mood['levels'],
  };
}

export const moods = Object.fromEntries(Object.entries(recipes).map(([name, recipe]) => [name, mix(recipe)])) as Record<Hour, Mood>;

export const emptyMood = () => mix(recipes.day);

// Accumulate in place. Moods blend every frame during a change of chapter.
export function blendMoods(out: Mood, parts: { hour: Hour; weight: number }[]) {
  const total = parts.reduce((sum, { weight }) => sum + weight, 0) || 1;
  for (const name of tints) {
    const color = out.colors[name].setRGB(0, 0, 0);
    for (const { hour, weight } of parts) {
      const source = moods[hour].colors[name], share = weight / total;
      color.r += source.r * share;
      color.g += source.g * share;
      color.b += source.b * share;
    }
  }
  for (const name of levels) {
    out.levels[name] = parts.reduce((sum, { hour, weight }) => sum + moods[hour].levels[name] * weight / total, 0);
  }
  return out;
}

// Uniform layout shared by every shader of the world.
export const moodTints = tints;
export const moodColors = (mood: Mood) => tints.map(name => mood.colors[name]);
export const moodGlsl = tints.map((name, i) => `#define ${name.toUpperCase()} ${i}`).join('\n')
  + `\nconst int TINTS = ${tints.length};\n`;
