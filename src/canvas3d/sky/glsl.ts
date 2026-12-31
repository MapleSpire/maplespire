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

import { moodGlsl } from './moods';
import { streetFog } from './neon/fog';
import { sketchLayers, sketchMargin } from './sketchSky';

export const screenVertex = /* glsl */`
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const head = /* glsl */`
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
layout(location = 0) out vec4 color;
`;

// The light of the scene. A change of skin sweeps outwards from the API:
// what lies inside the wave already uses the next mood.
export const moodUniforms = /* glsl */`
${moodGlsl}
uniform vec3 uFrom[TINTS];
uniform vec3 uTo[TINTS];
uniform vec4 uStyleFrom; // night, stars, neon, retro
uniform vec4 uStyleTo;
uniform vec4 uMedium; // paper and blueprint, before and after the front
vec2 mediumAt(float s) { return mix(uMedium.xy, uMedium.zw, s); }
uniform vec4 uWave; // radius, width, light, unused
float swept(float r) { return 1.0 - smoothstep(uWave.x - uWave.y, uWave.x, r); }
vec3 tint(int i, float s) { return mix(uFrom[i], uTo[i], s); }
vec4 manner(float s) { return mix(uStyleFrom, uStyleTo, s); }
`;

// Air between the camera and what it looks at.
export const airGlsl = /* glsl */`
uniform vec3 uSun;
uniform vec4 uLevels; // fog, disc size, city glow, clear air in front of the lens
vec3 haze(vec3 c, vec3 rd, float dist, float s) {
  float f = 1.0 - exp(-pow(max(dist - uLevels.w, 0.0) * uLevels.x, 1.6));
  vec3 air = mix(tint(HAZE, s), tint(HORIZON, s), 0.5 * smoothstep(-0.12, 0.04, rd.y));
  air += tint(HALO, s) * 0.3 * pow(max(dot(rd, uSun), 0.0), 5.0);
  return mix(c, air, f);
}
`;

const hash = /* glsl */`
uvec2 pcg(uvec2 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  v ^= v >> 16u;
  v.x += v.y * 1664525u; v.y += v.x * 1664525u;
  return v ^ (v >> 16u);
}
vec2 random(ivec2 cell) { return vec2(pcg(uvec2(cell + 4096))) / 4294967295.0; }
float grain(vec2 pixel) { return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715)))); }
`;

// One seamless tile feeds every cloud, veil and aperture.
// r: cauliflower domes, g: broad swell, b: fine domes, a: wisps.
export const tileFragment = /* glsl */`
${head}
${hash}
vec2 cell(ivec2 c, int period, int seed) {
  c = ((c % period) + period) % period;
  return random(c + seed * 97);
}
float gradient(ivec2 c, int period, int seed, vec2 f) {
  float a = cell(c, period, seed).x * 6.2831853;
  return dot(vec2(cos(a), sin(a)), f);
}
float perlin(vec2 p, int period, int seed) {
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p), u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(
    mix(gradient(i, period, seed, f), gradient(i + ivec2(1, 0), period, seed, f - vec2(1, 0)), u.x),
    mix(gradient(i + ivec2(0, 1), period, seed, f - vec2(0, 1)), gradient(i + ivec2(1), period, seed, f - 1.0), u.x),
    u.y);
}
float swell(vec2 uv, int period, int seed) {
  float sum = 0.0, gain = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += perlin(uv * float(period), period, seed + i) * gain;
    period *= 2;
    gain *= 0.5;
  }
  return sum;
}
float dome(vec2 uv, int period, int seed) {
  vec2 p = uv * float(period);
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  float top = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec2 n = ivec2(x, y);
    vec2 r = cell(i + n, period, seed);
    vec2 d = vec2(n) + 0.15 + 0.7 * r - f;
    // Large billows also stand taller than small ones.
    float size = 0.6 + 0.52 * cell(i + n, period, seed + 7).y;
    top = max(top, size * max(0.0, 1.0 - dot(d, d) / (size * size)));
  }
  return top;
}
void main() {
  vec2 warp = vec2(swell(vUv, 4, 11), swell(vUv, 4, 23)) * 0.035;
  vec2 uv = vUv + warp;
  float base = dome(uv, 6, 1);
  float second = dome(uv + 0.37, 13, 2);
  float puffs = base * 0.62 + (0.35 + 0.65 * base) * (second * 0.3 + (0.3 + 0.7 * second) * (dome(uv, 27, 3) * 0.15 + dome(uv, 57, 4) * 0.075));
  float fine = dome(uv, 24, 5) * 0.6 + dome(uv, 53, 6) * 0.4;
  vec2 bend = vec2(swell(vUv + 0.31, 3, 31), swell(vUv + 0.67, 3, 37)) * 0.16;
  color = vec4(puffs, 0.5 + swell(vUv, 3, 43), fine, 0.5 + 1.25 * swell(vUv + bend, 5, 53));
}
`;

// The pointer leaves a slow wake in the clouds.
export const trailFragment = /* glsl */`
${head}
uniform sampler2D tTrail;
uniform vec4 uPen; // from, to
uniform vec2 uPress; // strength, decay
uniform vec4 uCloudPath;
uniform vec2 uCloudBrush; // viewport aspect, pressure
float segment(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  return length(p - a - ab * clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-5), 0.0, 1.0));
}
void main() {
  vec2 px = 1.0 / vec2(textureSize(tTrail, 0));
  vec2 old = texture(tTrail, vUv).rg * 0.6 + 0.1 * (
    texture(tTrail, vUv + vec2(px.x, 0)).rg + texture(tTrail, vUv - vec2(px.x, 0)).rg
    + texture(tTrail, vUv + vec2(0, px.y)).rg + texture(tTrail, vUv - vec2(0, px.y)).rg);
  float d = segment(vUv, uPen.xy, uPen.zw);
  float sea = old.r * uPress.y + uPress.x * exp(-d * d * 620.0);
  float paper = old.g * uPress.y * uPress.y;
  if (uCloudBrush.y > 0.) {
    float r = segment(vUv * vec2(uCloudBrush.x, 1.), uCloudPath.xy, uCloudPath.zw);
    paper += max(0., exp(-r * r * 46.) - paper) * uCloudBrush.y;
  }
  color = vec4(clamp(sea, 0., 1.), paper, 0, 1);
}
`;

// What the landscape and the systems floating above it have in common.
const outdoors = /* glsl */`
${head}
${moodUniforms}
${airGlsl}
uniform sampler2D tTile, tLand, tDepth, tTrail;
uniform mat4 uUnproject, uCamera;
uniform vec4 uCity; // half width, half depth, presence, unused
uniform vec2 uHome; // the place on the sea right under the board, as seen
uniform vec4 uSea; // base height, wake, veil, unused
uniform float uTime, uPixel, uDrift;
uniform vec2 uGrid; // size of the retro pixels

vec3 unproject(vec2 uv, float depth) {
  vec4 p = uUnproject * vec4(vec3(uv, depth) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}

float sea(vec2 p, float lod) {
  vec2 wind = vec2(0.62, -0.38) * uDrift;
  vec4 a = textureLod(tTile, (p + wind) / 46.0, lod);
  vec4 b = textureLod(tTile, (p.yx * vec2(1.0, -1.0) - wind * 1.55 + 9.0) / 19.0, lod + 1.3);
  float broad = textureLod(tTile, (p + wind * 0.55 + 31.0) / 150.0, max(lod - 1.8, 0.0)).g;
  float h = a.r * 3.1 + b.r * 0.8 + b.b * 0.16 + (broad - 0.5) * 3.4 - 0.55;
  h -= 0.85 * exp(-dot(p, p) / 110.0);
  vec2 t = p / 56.0 + 0.5;
  if (uSea.y > 0.0 && all(lessThan(abs(t - 0.5), vec2(0.5)))) h -= textureLod(tTrail, t, 0.0).r * uSea.y;
  return uSea.x - 2.2 + h;
}

// 8-Bit Retro paints the landscape with large pixels.
bool blocks(inout vec2 uv) {
  bool coarse = max(uStyleFrom.w * step(uWave.x, 60.0), uStyleTo.w * step(60.0, uWave.x)) > 0.5;
  if (coarse) uv = (floor(uv * uGrid) + 0.5) / uGrid;
  return coarse;
}
vec3 dither(vec3 c, vec2 uv) {
  ivec2 b = ivec2(floor(uv * uGrid)) & 3;
  const float bayer[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  vec3 g = sqrt(max(c, 0.0));
  return pow(floor(g * 21.0 + (bayer[b.x + b.y * 4] + 0.5) / 16.0) / 21.0, vec3(2.0));
}

// Outlines cover a part of the pixel and show what is behind for the rest.
// The depth keeps one sample only: look for the nearest surface around it.
float surface(vec2 uv, float cover) {
  float depth = texture(tDepth, uv).r;
  if (cover < 0.996) {
    ivec2 at = ivec2(uv * vec2(textureSize(tDepth, 0))), edge = textureSize(tDepth, 0) - 1;
    for (int i = 0; i < 4; i++) {
      ivec2 side = i < 2 ? ivec2(i * 2 - 1, 0) : ivec2(0, i * 2 - 5);
      depth = min(depth, texelFetch(tDepth, clamp(at + side, ivec2(0), edge), 0).r);
    }
  }
  return depth;
}

// A veil of mist can roll over the lens itself.
vec3 mist(vec3 c, vec2 uv, float s) {
  if (uSea.z <= 0.0) return c;
  float wisps = textureLod(tTile, uv * vec2(0.7, 0.42) + vec2(uTime * 0.011, uTime * 0.004), 1.0).a;
  float v = smoothstep(1.0 - uSea.z * 1.7, 1.45 - uSea.z * 1.25, wisps + 0.25);
  return mix(c, mix(tint(LIT, s), tint(HAZE, s), 0.4), clamp(v, 0.0, 1.0));
}
`;

export const worldFragment = /* glsl */`
${outdoors}
${hash}
uniform vec3 uDisc;
uniform int uSteps;

const float SPAN = 5.2;

${streetFog}
float star(vec3 rd) {
  vec2 p = vec2(atan(rd.x, rd.z) * 38.0, rd.y * 74.0);
  ivec2 i = ivec2(floor(p));
  vec2 r = random(i), f = fract(p) - 0.2 - 0.6 * r;
  float pulse = 0.65 + 0.35 * sin(uTime * (0.6 + r.y * 1.8) + r.x * 40.0);
  return step(0.82, r.x) * pulse * smoothstep(0.1 + 0.05 * r.y, 0.0, length(f)) * (0.4 + r.y);
}

vec3 sky(vec3 rd, float s) {
  vec4 style = manner(s);
  float e = max(rd.y, 0.0);
  float rise = 1.0 - exp(-e * 3.7);
  rise = mix(rise, floor(rise * 11.0 + 0.5) / 11.0, style.w);
  vec3 c = mix(tint(HORIZON, s), tint(ZENITH, s), rise);
  float toward = max(dot(rd, uSun), 0.0);
  float low = exp(-e * 5.0);
  c += tint(HALO, s) * (0.3 * pow(toward, 4.0) * (0.35 + 0.65 * low) + 0.55 * pow(toward, 60.0));
  if (style.x + style.y > 0.01) {
    c += star(rd) * style.y * smoothstep(0.02, 0.32, rd.y) * vec3(0.85, 0.92, 1.0);
    // Curtains of northern light above the horizon.
    float az = atan(rd.x, rd.z);
    float fold = textureLod(tTile, vec2(az * 0.42 + uTime * 0.0035, 0.21 + uTime * 0.002), 2.0).a;
    float edge = 0.14 + 0.24 * fold;
    float curtain = smoothstep(edge, edge + 0.02, rd.y) * exp(-(rd.y - edge) * 9.0);
    float rays = 0.45 + 0.55 * textureLod(tTile, vec2(az * 2.1 - uTime * 0.006, 0.6), 1.0).a;
    vec3 veil = mix(vec3(0.12, 0.85, 0.62), tint(ACCENT, s), 0.35 + 0.65 * style.z);
    c += veil * curtain * rays * style.x * (0.16 + 0.42 * style.z);
  }
  if (uLevels.y > 0.0) {
    vec2 medium = mediumAt(s);
    float kind = medium.x + medium.y;
    vec3 centre = normalize(mix(uDisc, uSun, kind));
    float a = acos(clamp(dot(rd, centre), -1.0, 1.0));
    float cut = (rd.y - uDisc.y) / 0.115;
    float gaps = smoothstep(0.16, 0.24, fract(cut * 4.5) + step(0.12, cut));
    float disc = smoothstep(0.118, 0.113, a) * gaps * uLevels.y;
    vec3 fire = mix(tint(ACCENT, s), vec3(1.0, 0.86, 0.42), smoothstep(-0.9, 0.9, cut));
    // Keep the slats exclusive to the arcade sun. The notebook has a
    // solid print and the blueprint a thin compass ring.
    float printDisc = 1.0 - smoothstep(.067, .069, a);
    float ring = 1.0 - smoothstep(.0007, .0023, abs(a - .087));
    disc = mix(disc, printDisc * .88 + medium.y * ring * .62, kind);
    fire = mix(fire, mix(tint(HALO, s), tint(SUN, s), .62), kind);
    c = mix(c, fire * 1.25, disc);
    c += tint(HALO, s) * uLevels.y * 0.3 * exp(-max(a - 0.11, 0.0) * 6.0);
  }
  return c;
}

void main() {
  vec2 uv = vUv;
  bool coarse = blocks(uv);

  vec3 ro = uCamera[3].xyz;
  vec3 far = unproject(uv, 1.0);
  vec3 rd = normalize(mat3(uCamera) * far);
  vec4 land = texture(tLand, uv);
  float cover = coarse || land.a < 0.004 || land.a > 0.996 ? step(0.5, land.a) : land.a;
  float landDist = cover > 0.0 ? length(unproject(uv, surface(uv, land.a))) : 1e5;

  float top = uSea.x + 2.3, floorY = uSea.x - SPAN + 1.2;
  float down = -rd.y;
  float ground = down > 0.0 ? max(0.0, (ro.y - uSea.x) / down) : 1e5;
  float reach = ground < 1e4 ? length((ro + rd * ground).xz - uHome) : 1e4;
  // Above the horizon the wave keeps climbing towards the zenith.
  float skyReach = 90.0 + 230.0 * max(rd.y, 0.0);
  float s = swept(min(reach, skyReach));

  vec3 back = sky(rd, swept(skyReach)), solid = cover > 0.0 ? land.rgb / land.a : back;

  // The clouds in front of the land, and all of them where it lets them show.
  vec4 cloud = vec4(0.0), front = vec4(0.0);
  float cloudDist = 0.0, frontDist = 0.0;
  bool past = false;
  float enter = ro.y > top ? (down > 1e-4 ? (ro.y - top) / down : 1e5) : 0.0;
  float leave = down > 1e-4 ? (ro.y - floorY) / down : (rd.y > 1e-4 ? (top - ro.y) / rd.y : 1e5);
  leave = min(leave, 420.0 + uLevels.w);
  if (cover == 1.0) leave = min(leave, landDist);
  float neon = manner(s).z;
  if (enter < leave && neon < 1.) {
    float span = leave - enter;
    float count = float(uSteps);
    float jitter = coarse ? 0.5 : grain(gl_FragCoord.xy);
    float before = enter;
    vec3 lit = tint(LIT, s), shade = tint(SHADE, s), deep = tint(DEEP, s), glow = tint(GLOW, s);
    vec4 style = manner(s);
    vec3 ray = normalize(vec3(uSun.x, max(uSun.y, 0.4), uSun.z));
    float toward = max(dot(rd, uSun), 0.0);
    for (int i = 0; i < uSteps; i++) {
      float f = (float(i) + jitter) / count;
      float t = enter + span * f;
      vec3 p = ro + rd * t;
      float lod = log2(max(t * uPixel * 22.0, 1.0));
      float h = sea(p.xz, lod);
      float d = h - p.y;
      float stride = t - before;
      before = t;
      if (!past && t > landDist) {
        past = true;
        front = cloud;
        frontDist = cloudDist;
      }
      if (d <= 0.0) continue;
      float a = 1.0 - exp(-d * 2.4 * min(stride, 1.6) - 0.15);
      // Two samples towards the light carve the billows.
      float h1 = sea(p.xz + ray.xz * 0.9, lod + 0.4), h2 = sea(p.xz + ray.xz * 3.1, lod + 1.4);
      float block = max(h1 - p.y - ray.y * 0.9, 0.0) * 0.9 + max(h2 - p.y - ray.y * 3.1, 0.0) * 0.42;
      float open = exp(-block);
      float facing = clamp(0.5 + (h - h1) * 0.72, 0.0, 1.0);
      float height = clamp((p.y - uSea.x + 2.3) / 3.6, 0.0, 1.0);
      float ambient = exp(-d * 0.5) * (0.24 + 0.76 * height);
      vec3 c = mix(deep, shade, ambient);
      c = mix(c, lit, clamp(open * (0.12 + 0.88 * facing) * (0.34 + 0.8 * height), 0.0, 1.0));
      // Thin crests carry the colour of the sun.
      c += tint(HALO, s) * pow(toward, 3.0) * open * exp(-d * 2.2) * 0.38;
      // The board floats above. Its shadow falls away from the sun.
      vec2 q = p.xz - uHome + uSun.xz / max(uSun.y, 0.2) * (-0.7 - p.y);
      vec2 edge = abs(q) - uCity.xy + 0.3;
      float outside = length(max(edge, 0.0)) + min(max(edge.x, edge.y), 0.0);
      float shadow = (1.0 - smoothstep(-1.6, 2.6, outside)) * uCity.z * (1.0 - 0.6 * style.x);
      c = mix(c, mix(deep, shade, 0.55), shadow * 0.72);
      // At night the city lights the vapour around it.
      vec2 r = p.xz - uHome;
      float near = exp(-max(length(max(abs(r) - uCity.xy + 1.5, 0.0)), 0.0) * 0.34);
      c += glow * near * uLevels.z * (0.12 + 0.88 * height) * (0.3 + 0.7 * ambient);
      vec3 rim = mix(tint(ACCENT, s), glow, 0.5 + 0.5 * sin(p.x * 0.21 - p.z * 0.17));
      c += rim * style.z * pow(height, 5.0) * 0.55 * open;
      // A bright crest runs along the wave front.
      float ring = exp(-abs(length(r) - uWave.x) / (0.5 + uWave.x * 0.035));
      c += tint(ACCENT, 1.0) * ring * uWave.z * (0.5 + 1.8 * height);
      a *= 1.0 - cloud.a;
      cloud += vec4(c * a, a);
      cloudDist += t * a;
      if (cloud.a > 0.985) break;
    }
    if (!past) {
      front = cloud;
      frontDist = cloudDist;
    }
    if (front.a > 0.0) front.rgb = haze(front.rgb / front.a, rd, frontDist / front.a, s) * front.a;
    if (cover < 1.0) {
      // Close the last gaps with the shadowed floor of the sea.
      float shut = smoothstep(0.0, 0.05, down);
      if (cloud.a > 0.0) {
        cloudDist /= cloud.a;
        cloud.rgb += tint(DEEP, s) * (1.0 - cloud.a) * shut;
        cloud.a = mix(cloud.a, 1.0, shut);
        cloud.rgb = haze(cloud.rgb / cloud.a, rd, cloudDist, s) * cloud.a;
      } else cloud = vec4(haze(tint(DEEP, s), rd, leave, s), 1.0) * shut;
    }
  }
  vec3 c = mix(back * (1.0 - cloud.a) + cloud.rgb, solid * (1.0 - front.a) + front.rgb, cover);

  if (neon > 0.) c = mix(c, streets(rd, uv, solid, cover, landDist, s), neon);
  c = mist(c, uv, s);
  color = vec4(coarse ? dither(c, uv) : c, 1.0);
}
`;

// The neighbouring systems, laid over the clouds. Where one sinks, the sea
// closes above it.
export const nearFragment = /* glsl */`
${outdoors}
void main() {
  vec2 uv = vUv;
  bool coarse = blocks(uv);
  vec4 land = texture(tLand, uv);
  if (land.a < 0.004) discard;
  vec3 ray = unproject(uv, surface(uv, land.a));
  vec3 p = (uCamera * vec4(ray, 1.0)).xyz;
  float s = swept(length(p.xz - uHome));
  float depth = sea(p.xz, log2(max(length(ray) * uPixel * 22.0, 1.0))) - p.y;
  float cover = (coarse ? step(0.5, land.a) : land.a) * exp(-max(depth, 0.0) * 1.9);
  vec3 c = mist(land.rgb / land.a, uv, s);
  color = vec4(coarse ? dither(c, uv) : c, 1.0) * cover;
}
`;

/** A bare wall of light, for a board that stands on something else than clouds. */
export const plainFragment = /* glsl */`
${head}
${moodUniforms}
void main() {
  float s = swept(length(vUv - 0.5) * 60.0);
  color = vec4(mix(tint(HAZE, s), tint(HORIZON, s), smoothstep(0.1, 0.62, vUv.y)) * 0.88, 1.0);
}
`;

export const brightFragment = /* glsl */`
${head}
uniform sampler2D tCity, tWorld;
uniform vec2 uTexel;
uniform vec3 uKnee; // threshold, world weight, presence of the world
vec3 sampleAt(vec2 uv) {
  vec4 city = texture(tCity, uv);
  vec3 world = texture(tWorld, uv).rgb * uKnee.z;
  vec3 c = min(city.rgb, 24.0) + world * uKnee.y * (1.0 - city.a);
  float peak = max(c.r, max(c.g, c.b));
  return c * smoothstep(uKnee.x, uKnee.x + 0.9, peak);
}
void main() {
  // Four soft taps keep small windows from flickering as the board turns.
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i & 1, i >> 1) * 2.0 - 1.0;
    vec3 c = sampleAt(vUv + o * uTexel);
    float w = 1.0 / (1.0 + max(c.r, max(c.g, c.b)));
    sum += c * w;
    total += w;
  }
  color = vec4(sum / total, 1.0);
}
`;

export const shrinkFragment = /* glsl */`
${head}
uniform sampler2D tSource;
uniform vec2 uTexel;
void main() {
  vec3 c = texture(tSource, vUv).rgb * 0.25;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i & 1, i >> 1) * 2.0 - 1.0;
    c += texture(tSource, vUv + o * uTexel).rgb * 0.125;
    c += texture(tSource, vUv + o * uTexel * 2.0).rgb * 0.0625;
  }
  color = vec4(c, 1.0);
}
`;

export const growFragment = /* glsl */`
${head}
uniform sampler2D tSource, tDetail;
uniform vec2 uTexel;
uniform float uSpread;
void main() {
  vec3 c = texture(tSource, vUv).rgb * 4.0;
  vec4 d = vec4(uTexel, -uTexel.x, 0.0);
  c += (texture(tSource, vUv + d.xw).rgb + texture(tSource, vUv + d.zw).rgb
    + texture(tSource, vUv + d.wy).rgb + texture(tSource, vUv - d.wy).rgb) * 2.0;
  c += texture(tSource, vUv + d.xy).rgb + texture(tSource, vUv + d.zy).rgb
    + texture(tSource, vUv - d.xy).rgb + texture(tSource, vUv - d.zy).rgb;
  color = vec4(texture(tDetail, vUv).rgb + c / 16.0 * uSpread, 1.0);
}
`;

// World, city and light meet here. Where the aperture is closed the picture
// keeps the flat colour of the 2D canvas, so the 2D-3D morph stays seamless.
export const finalFragment = /* glsl */`
${head}
${moodUniforms}
${hash}
uniform sampler2D tCity, tWorld, tBloom, tTile, tTrail;
uniform sampler2D tSketch[${sketchLayers.length}], tGlider;
uniform vec2 uLook;
uniform vec4 uPanorama; // Sketch weight, camera yaw and tilt components, arcade weight
uniform vec2 uFrame; // left and width of the visible diagram, in canvas widths
uniform vec2 uSize; // CSS pixels
uniform vec4 uAperture; // centre, radius, softness, in screen heights
uniform vec4 uFinish; // bloom, vignette, aberration, grain
uniform vec3 uPage;
uniform float uTime, uWorld;

// Blinking 8-bit stars at the edges of the sky.
vec3 arcadeStars(vec2 px) {
  float unit = max(2., floor(uSize.y / 215.));
  vec2 q = floor(px / unit);
  float side = smoothstep(.16, .42, abs(vUv.x - .5));
  vec2 r = random(ivec2(floor(q / 28.)));
  vec2 star = abs(mod(q, 28.) - floor(6. + r * 15.));
  float reach = floor(1.6 + 1.42 * sin(uTime * 3.2 + r.x * 27.));
  float light = step(max(star.x,star.y), reach) * step(min(star.x,star.y), .1);
  return vec3(1.35,1.,.56) * light * step(.41,r.y) * side;
}

vec3 glider(vec3 c, vec2 p, vec2 anchor, float side, float t) {
  float bob = sin(t * .47);
  vec2 offset = vec2(.016 * sin(t * .28) * side, .012 * bob);
  float scale = min(uSize.x * mix(.4, 1., uFrame.y) / 1580., uSize.y * .00118);
  vec2 v = (p - anchor - offset) * uSize * vec2(side, 1.) / scale;
  float roll = .085 * cos(t * .47) + .13 * uLook.y + .07 * side * uLook.x;
  v = mat2(1., roll, -roll, 1.) * v;
  vec2 uv = (v + vec2(330., 48.)) / vec2(384., 208.);
  if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1)))) return c;
  vec4 paper = textureLod(tGlider, vec2(uv.x, 1. - uv.y), 0.);
  return mix(c, paper.rgb, paper.a * smoothstep(0., .12, uv.x));
}

// Each sheet has a small border beyond the frame for a full sweep from corner to corner.
vec3 sheet(vec3 behind, sampler2D paper, vec2 p, vec2 move, float top, float bottom, float travel) {
  p += (move - (p - .5) * vec2(${2 * sketchMargin.x}, ${2 * sketchMargin.y})) * travel;
  if (p.y < top || p.y > bottom) return behind;
  vec4 ink = textureLod(paper, vec2(p.x, (bottom - p.y) / (bottom - top)), 0.);
  return behind * (1. - ink.a) + ink.rgb;
}

vec3 panorama(vec2 uv, float night) {
  vec2 p = vec2(uv.x, 1. - uv.y);
  vec2 look = clamp(uLook, -1., 1.) * vec2(1., .6);
  vec2 breeze = vec2(.1 * sin(uTime * .13), .05 * cos(uTime * .22));
  vec2 drift = clamp((uPanorama.yz - vec2(.65, .42)) * vec2(1.2, 1.6), vec2(-.14), vec2(.14));
  vec2 wind = breeze + drift;
  // Pull the contour, hatching and wash down together under the pointer.
  vec2 cloud = p;
  cloud.y -= textureLod(tTrail, p, 0.).g * mix(.052, .079, smoothstep(.45, .75, p.y));
  vec3 paint = vec3(0.);
  // GLSL ES needs a constant sampler index. Match the crops in drawSketchSky.
${sketchLayers.map(({ top, bottom, travel, clouds }, i) =>
  `  paint = sheet(paint, tSketch[${i}], ${clouds ? 'cloud, look + wind' : 'p, look'}, ${top.toFixed(3)}, ${bottom.toFixed(3)}, ${travel});`
).join('\n')}
  if (night > .0) {
    float sun = smoothstep(.39, .58, paint.r - paint.b);
    float value = dot(paint, vec3(.3, .55, .15));
    float dusk = exp(-pow(abs(uv.y - .615) * 8., 2.));
    vec3 ink = mix(vec3(.07, .076, .15), vec3(.27, .23, .36), 1. - smoothstep(.29, .64, uv.y));
    vec3 dark = ink * value * value + vec3(.37, .14, .095) * dusk * value;
    dark += vec3(.07, .06, .08) * (1. - value);
    float stars = step(.9985, random(ivec2(gl_FragCoord.xy)).y) * smoothstep(.74, .98, uv.y);
    dark += vec3(.78, .64, .5) * stars * (.65 + .35 * sin(uTime * 1.6 + uv.x * 31.));
    paint = mix(paint, mix(dark, paint * vec3(1., .8, .82), sun), night);
  }
  if (uSize.x > uSize.y * .93) {
    float inset = uFrame.y < .94 ? 1. : 0.;
    vec2 turn = look * vec2(uFrame.y, 1.);
    paint = glider(paint, p + turn * .056, vec2(uFrame.x + uFrame.y * .136, .368 - inset * .08), 1., uTime);
    paint = glider(paint, p + turn * .046, vec2(uFrame.x + uFrame.y * .873, .34 - inset * .08), -1., uTime + 13.);
  }
  // The canvas uses display colours. Convert back to linear before combining
  // with the street, compensating for the shoulder of the display curve.
  vec3 c = pow((paint + .055) / 1.055, vec3(2.4));
  return mix(c, .78 - .42 * log(max((1. - c) / .22, vec3(.02))), step(.78, c));
}

// Sample only the model, so labels painted on roofs stay as crisp as the
// scenery. No additional render target, and no reads for the other skins.
vec3 pencil(vec3 shown, vec4 city, vec2 px, float open) {
  if (max(uMedium.x, uMedium.z) <= 0.0) return shown;
  float paper = mediumAt(swept(length((vUv - 0.5) * vec2(uSize.x / uSize.y, 1.0)) * 18.0)).x;
  vec2 texel = 1.0 / vec2(textureSize(tCity, 0));
  float tooth = grain(floor(px * 1.32)) - 0.5;
  float shade = dot(shown, vec3(.24, .64, .12));
  float hatch = smoothstep(.58, .99, sin((px.x + px.y * .81 + tooth * .63) * 1.52));
  float lines = hatch * (1.0 - smoothstep(.32, .74, shade)) * .14 * city.a;
  if (city.a > .01) {
    vec2 delta = texel * (1.08 + tooth * .55);
    vec4 dx = texture(tCity, vUv + vec2(delta.x, 0.)) - texture(tCity, vUv - vec2(delta.x, 0.));
    vec4 dy = texture(tCity, vUv + vec2(0., delta.y)) - texture(tCity, vUv - vec2(0., delta.y));
    float edge = dot(dx, dx) + dot(dy, dy);
    lines += smoothstep(.06, .72, edge) * (.43 + .18 * tooth) * city.a;
  }
  return mix(shown, mix(shown, vec3(.135, .08, .055), lines) + tooth * .052, paper * max(open, city.a));
}

float veil(vec2 p) {
  float broad = textureLod(tTile, p * 0.2 + vec2(uTime * 0.0036, -uTime * 0.0021), 2.5).a;
  float puffs = textureLod(tTile, p * 0.55 - vec2(uTime * 0.0052, 0.0), 1.0).r;
  return broad * 0.55 + puffs * 0.42 - 0.5;
}
float aperture(vec2 px) {
  if (uWorld <= 0.0) return 0.0;
  vec2 p = px / uSize.y;
  float n = veil(p);
  float open = smoothstep(0.0, uAperture.w, uAperture.z - length((p - uAperture.xy) * vec2(0.92, 1.12)) + n * 0.62);
  return open * uWorld;
}
vec3 encode(vec3 c) {
  // Keep the paints exact, then let the light roll off.
  vec3 soft = 1.0 - exp(-(c - 0.78) / 0.42) ;
  c = mix(c, 0.78 + 0.22 * soft, step(0.78, c));
  return mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 px = vec2(vUv.x, 1.0 - vUv.y) * uSize;
  vec4 city = texture(tCity, vUv);
  float open = aperture(px);
  vec3 world = vec3(0.0);
  if (open > 0.0) {
    vec2 away = (vUv - 0.5) * uFinish.z;
    world = texture(tWorld, vUv).rgb;
    if (uFinish.z > 0.0) world = vec3(texture(tWorld, vUv + away).r, world.g, texture(tWorld, vUv - away).b);
    float lens = length((vUv - 0.5) * vec2(1.0, 0.85));
    world *= 1.0 - uFinish.y * smoothstep(0.3, 0.86, lens);
    if (uPanorama.x > 0. || uPanorama.w > 0.) {
      float front = swept(13. + 92. * length((px - uSize * .5) / uSize.y));
      float page = uPanorama.x * mediumAt(front).x;
      float retro = uPanorama.w * manner(front).w;
      if (retro > 0.) world += arcadeStars(px) * retro;
      if (page > 0.) world = mix(world, panorama(vUv, smoothstep(.03, 1., manner(front).x)), page);
    }
    // The page condenses into mist, then the mist parts. Light catches the
    // rim on its way through.
    float clear = smoothstep(0.34, 0.96, open);
    world = mix(uPage, world, clear) + tint(HALO, 1.0) * clear * (1.0 - clear) * 0.5;
  }
  vec3 under = mix(uPage, world, open);
  vec3 glow = texture(tBloom, vUv).rgb * uFinish.x;
  vec3 shown = encode(city.rgb + under * (1.0 - city.a) + glow);
  shown = pencil(shown, city, px, open);
  float noise = (grain(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5) * uFinish.w;
  color = vec4(max(shown + noise * max(open, city.a), 0.0), 1.0);
}
`;
