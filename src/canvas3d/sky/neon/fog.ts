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

export const streetFog = /* glsl */ `
// A shallow bank of vapour runs through the lower storeys. March only
// as far as the first facade, so the alleys retain their depth in orbit.
vec3 streetFog(vec3 c, vec3 ray, float dist, float day) {
  vec3 eye = uCamera[3].xyz;
  float down = max(.001, -ray.y);
  float enter = max(0., (eye.y - 3.5) / down);
  float leave = min(min(dist, uLevels.w + 54.), (eye.y + 11.) / down);
  if (leave <= enter) return c;
  float stride = (leave - enter) / 6.;
  vec2 wind = uTime * vec2(.39, -.17);
  float density = 0.;
  for (int i = 0; i < 6; i++) {
    vec3 p = eye + ray * (enter + (float(i) + .5) * stride);
    vec4 bank = textureLod(tTile, (p.xz - wind) / 53., 1.);
    float filament = textureLod(tTile, (p.xz + vec2(p.y * 1.7, -p.y) - wind * 1.35) / 26., 1.6).a;
    float height = p.y + 1.7 - (bank.g - .5) * 5. - (filament - .5) * 3.;
    float vapour = smoothstep(.24, .84, bank.r * .47 + filament * .53);
    density += vapour * exp(-height * height * .36) * smoothstep(6., 12., length(p.xz));
  }
  vec3 scatter = mix(vec3(.023, .287, .42), vec3(.126, .122, .31),
    .52 + .48 * sin(dot(ray.xz, vec2(5.2, -6.))));
  scatter = mix(scatter, vec3(.59, .84, 1.), day);
  // A thin, faster layer picks up the light in the gaps between towers.
  float crossing = (eye.y + 2.3) / down;
  vec2 lane = eye.xz + ray.xz * crossing;
  float veil = textureLod(tTile, (lane - 1.8 * wind) / 31., 1.).a;
  float rolls = textureLod(tTile, (lane - wind) / 16., 1.).r;
  float vapour = smoothstep(.38, .86, .64 * veil + .36 * rolls)
    * smoothstep(0., 3., leave - crossing) * smoothstep(6., 10., length(lane));
  float light = 1. - .89 * smoothstep(.43, .71, down);
  return mix(c, scatter, light * (1. - .57 * day) * (1. - exp(-density * stride * .084 - vapour * .42)));
}

// The sun shines through the last of the rain. The disc sits behind the
// skyline, with streaks of cloud moving independently of the towers.
vec3 sunrise(vec3 ray, vec2 uv, float s, float drift) {
  float aspect = uGrid.x / uGrid.y;
  float portrait = 1. - smoothstep(.69, 1.25, aspect);
  vec2 p = (uv - mix(vec2(.387, .646), vec2(.31, .608), portrait)) * vec2(aspect, 1.);
  p.x += .055 * dot(ray.xz, vec2(.707, -.707));
  p *= 1. + .25 * portrait;
  float d = length(p);
  float high = smoothstep(.58, 1.01, uv.y + drift * .67);
  vec3 air = mix(tint(HORIZON, s), tint(ZENITH, s), high);
  air = mix(air, tint(HALO, s), .95 * exp(-4.9 * d));
  float rim = 1. - smoothstep(.0004, .002, abs(d - .091));
  float marks = smoothstep(.87, .96, sin(atan(p.y, p.x + .00001) * 65.));
  rim += marks * (1. - smoothstep(.001, .004, abs(d - .098)));
  float disc = 1. - smoothstep(.076, .078, d);
  vec3 light = mix(vec3(1.36, .11, .025), vec3(1.65, 1.22, .4), smoothstep(-.015, .065, p.y));
  air = mix(air, light, disc) + rim * vec3(.55, .35, .22);
  vec2 bank = ray.xy * vec2(.8, 9.) - vec2(uTime * .006, .0);
  float cirrus = smoothstep(.47, .74, textureLod(tTile, bank, 1.).g + .7 * drift);
  return mix(air, tint(LIT, s), .32 * cirrus);
}

vec3 streets(vec3 ray, vec2 uv, vec3 towers, float cover, float dist, float s) {
  float day = 1. - manner(s).x;
  vec2 wind = vec2(uTime * .003, uTime * .004);
  float noise = textureLod(tTile, ray.xy * 1.7 + wind, 1.).a;
  float layer = textureLod(tTile, ray.zy * 2.3 - wind, 2.).g;
  float drift = (noise + layer - 1.) * .084;
  float glow = exp(-abs(ray.y + .18 + drift) * 10.);
  vec3 petrol = vec3(.001, .009, .019);
  vec3 smog = mix(vec3(.008, .43, .55), vec3(.83, .62, .053),
    1. - smoothstep(.01, .3, abs(uv.x - .4 + drift)));
  vec3 air = petrol + smog * glow * (.49 + .68 * noise);
  if (day > 0.) air = mix(air, sunrise(ray, uv, s, drift), day);
  float far = smoothstep(20., 70., dist - uLevels.w);
  vec3 c = mix(air, mix(towers, air, mix(.018, .004, day) + .87 * far), cover);
  c += vec3(.001, .029, .042) * (.4 + layer) * exp(-abs(ray.y + .36 + drift) * 7.);
  float base = smoothstep(.29, .61, -ray.y);
  float fog = smoothstep(.34, .7, -ray.y + drift);
  c = mix(c, mix(petrol * .34, tint(HAZE, s), day), mix(base * .94, fog * .89, day));
  c = streetFog(c, ray, dist, day);
  float focus = 1. - smoothstep(.32, .83, length((uv - .5) * vec2(1.5, 1.)));
  vec3 night = c * (.61 - .21 * focus);
  if (day <= 0.) return night;
  vec3 morning = mix(c, tint(HAZE, s), .012 + .135 * focus);
  morning = mix(morning, air, .98 * smoothstep(.656, .78, uv.y));
  morning = mix(morning, tint(LIT, s), .61 * (1. - smoothstep(.0, .34, uv.y + drift)));
  return mix(night, morning, day);
}
`
