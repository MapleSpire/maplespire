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

import * as THREE from 'three';
import { bearing } from './land';
import { blendMoods, emptyMood, type Hour } from './moods';
import type { SkyTheme } from './paints';

const { clamp, smoothstep } = THREE.MathUtils;

type Light = { sky: [number, number]; key: [number, number] };
const lights: Record<Hour, Light> = {
  dawn: { sky: [30, 9], key: [-64, 40] },
  day: { sky: [-58, 40], key: [-80, 54] },
  golden: { sky: [-33, 14], key: [-92, 38] },
  dusk: { sky: [-24, 4], key: [-98, 30] },
  night: { sky: [34, 30], key: [-52, 52] },
  neonDay: { sky: [-21, 5], key: [-74, 39] },
  neon: { sky: [4, 7], key: [-58, 48] },
  retro: { sky: [3, 6], key: [-84, 48] },
  sketch: { sky: [-29, 12], key: [-69, 44] },
  graphite: { sky: [26, 18], key: [-59, 48] },
  atlas: { sky: [31, 29], key: [-85, 50] },
  blueprint: { sky: [-36, 24], key: [-63, 44] },
  arcade: { sky: [3, 6], key: [-70, 46] },
};

const afterDark: Partial<Record<Hour, Hour>> = { golden: 'night', day: 'dusk', dawn: 'dusk', dusk: 'night' };

type Parts = { hour: Hour; weight: number }[];
// The site follows the hours of the page. A diagram stays at the opening one.
const hours: Parts = [{ hour: 'golden', weight: 1 }];
const nightHour = { sketch: 'graphite', atlas: 'blueprint', retro: 'arcade' } as const satisfies Partial<Record<SkyTheme, Hour>>;
function translate(theme: SkyTheme, hours: Parts, dark: boolean): Parts {
  if (theme === 'neon') return [{ hour: dark ? 'neon' : 'neonDay', weight: 1 }];
  const page = hours.map(({ hour, weight }) => ({ hour: dark ? afterDark[hour] ?? hour : hour, weight }));
  if (theme === 'daylight') return page;
  const total = page.reduce((sum, { weight }) => sum + weight, 0) || 1;
  const night = page.reduce((sum, { hour, weight }) => sum + weight * (hour === 'night' ? 1 : hour === 'dusk' ? 0.7 : 0), 0) / total;
  return [{ hour: theme, weight: 1 - night }, { hour: nightHour[theme], weight: night }];
}

const introLength = 3.3, waveLength = 2.3;
// The front crosses the city at walking pace, then races to the horizon.
const waveRadius = (t: number) => 15 * t ** 0.9 + 560 * smoothstep(t, 0.3, 1) ** 2.4;

export function createDirector(initial: SkyTheme, initialDark: boolean, intro: boolean) {
  const mood = emptyMood(), next = emptyMood();
  const key = new THREE.Vector3();
  // Turning the page to dark sends the same wave as a new theme.
  let now = { theme: initial, dark: initialDark }, before = now, phase = 1;
  let build = intro ? 0 : 1;

  function advance(theme: SkyTheme, dark: boolean, dt: number, instant: boolean, hurry: boolean) {
    const wanted = theme !== now.theme || dark !== now.dark;
    build = instant ? 1 : Math.min(1, build + dt / introLength * (hurry ? 3.4 : 1));
    let started = false;
    if (phase < 1) {
      // A second choice waits for the front to leave, a little faster.
      phase = instant ? 1 : Math.min(1, phase + dt / waveLength * (wanted ? 2.6 : 1));
      if (phase === 1) before = now;
    }
    if (wanted && phase === 1) {
      before = now;
      now = { theme, dark };
      phase = instant ? 1 : 0;
      if (instant) before = now;
      started = true;
    }
    const from = translate(before.theme, hours, before.dark), to = translate(now.theme, hours, now.dark);
    blendMoods(mood, from);
    blendMoods(next, to);
    const passed = smoothstep(phase, 0.04, 0.52);
    const aim = (name: keyof Light) => {
      const sum = [0, 0];
      for (const [parts, share] of [[from, 1 - passed], [to, passed]] as const) {
        const total = parts.reduce((n, { weight }) => n + weight, 0) || 1;
        for (const { hour, weight } of parts) for (const i of [0, 1]) sum[i] += lights[hour][name][i] * share * weight / total;
      }
      return sum as [number, number];
    };
    const keyAngle = aim('key');
    bearing(keyAngle[0], keyAngle[1], key);
    const rise = 1 - (1 - build) ** 3;
    return {
      started, waving: phase < 1, phase, theme: now.theme, previous: before.theme, mood, next, key, passed,
      evening: [Number(before.dark), Number(now.dark)] as const,
      sun: aim('sky'),
      wave: phase < 1 ? waveRadius(phase) : 1e4,
      flash: phase < 1 ? Math.sin(Math.PI * Math.min(1, phase * 1.15 + 0.12)) ** 0.7 : 0,
      build: build * 1.3, rise,
      veil: clamp(1 - build * 2.1, 0, 1) ** 1.5,
    };
  }

  return {
    advance,
    /** Play the assembly again: the 3D view opens. */
    open() { build = 0; phase = 1; before = now; },
    skip() { build = 1; },
  };
}
export type Direction = ReturnType<ReturnType<typeof createDirector>['advance']>;
