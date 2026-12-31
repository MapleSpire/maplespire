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
import { moodUniforms } from '../glsl';
import { createBillboards, type Billboard } from './billboards';
import { createAirTraffic, flightRadii } from './airTraffic';

// The two large projections flank the opening. The shorter signs are
// visible further up the street, including through a portrait lens.
const shopfronts = new Map<number, [number, number, number]>([
  // tower, campaign, width, parapet height
  [1, [3, 2.25, 2.5]], [4, [1, 2.75, 3.4]], [7, [0, 2.24, 2.9]],
  [10, [1, 3.12, 4.85]], [12, [2, 2.24, 4.29]],
  [20, [3, 2.24, 3.62]], [22, [0, 3.22, 4.45]], [25, [2, 1.96, 2.9]],
]);

// A belt of actual buildings surrounds the model. One draw call for both
// the stepped silhouettes and the small fittings on the roofs.
export function skylineGeometry(random: () => number, signs: Billboard[] = []) {
  const origin: number[] = [], size: number[] = [];
  const box = (x: number, z: number, y: number, w: number, d: number, h: number, seed: number, kind = 0) => {
    origin.push(x, y, z, kind);
    size.push(w, h, d, seed);
  };
  for (const [radius, count] of [[13, 26], [18, 34], [24, 42], [32, 48], [45, 58], [64, 78], [88, 86]]) {
    const step = 2 * Math.PI / count;
    for (let i = 0; i < count; i++) {
      const seed = random(), angle = (i + seed * .48) * step;
      const r = radius * (.97 + random() * .06);
      const x = Math.sin(angle) * r, z = Math.cos(angle) * r;
      let w = radius * step * (.38 + random() * .42), d = w * (.61 + random() * .65);
      // Keep the initial diagonal clear behind the board.
      const side = THREE.MathUtils.smoothstep(Math.abs(x - z) / r, .12, 1.2);
      let h = -2.3 + random() ** 2 * (radius < 16 ? 4.7 : 7) + side * 2.3 - radius * .024;
      const front = radius === 13 ? shopfronts.get(i) : undefined;
      const alongX = Math.abs(x) > Math.abs(z);
      if (front) {
        h = front[2];
        [w, d] = alongX ? [1.52, front[1]] : [front[1], 1.52];
      }
      // Reserve a continuous airway, including space for the service decks.
      if (radius <= 24) {
        const gap = Math.min(...flightRadii.map(lane => Math.abs(lane - r)));
        const fit = Math.min(1, (gap - .62) / Math.hypot(.59 * w, .65 * d));
        w *= fit;
        d *= fit;
      }
      const width = alongX ? d : w, depth = alongX ? w : d;
      if (front || (radius === 24 && i % 4 === 2 && h > .8 && width > 1.9)) {
        signs.push({
          x, z, top: h, width, offset: depth * (alongX ? .59 : .65) + .07,
          yaw: alongX ? -Math.sign(x) * Math.PI / 2 : z < 0 ? 0 : Math.PI,
          campaign: front?.[0] ?? Math.floor(seed * 4), phase: seed,
        });
      }
      box(x, z, -14, w, d, h + 14, seed);
      box(x - w * .29, z + d * .25, -14, w * .56, d * .79, h + 13 - random() * 3, seed + .31);
      box(x + w * .13, z, h, w * .48, d * .67, .12 + seed * .54, seed, 1);
      if (seed > .32 && radius <= 45) {
        // Lift machinery, projecting service decks and a recessed top floor.
        box(x + .49 * w, z, -12, w * .18, d * .34, h + 12.28, seed + .37);
        box(x, z, h - 1.4, w * 1.14, d * 1.09, .16, seed, 1);
      }
      if (seed > .43) {
        const high = h + .86 + random() * 1.5;
        box(x, z, h, .055, .055, high - h, seed, 1);
        box(x, z, high, .095, .095, .12, seed, 2);
      }
    }
  }
  const geometry = new THREE.InstancedBufferGeometry();
  const unit = new THREE.BoxGeometry();
  geometry.setIndex(unit.index);
  for (const [key, attribute] of Object.entries(unit.attributes)) geometry.setAttribute(key, attribute);
  geometry.setAttribute('aOrigin', new THREE.InstancedBufferAttribute(new Float32Array(origin), 4));
  geometry.setAttribute('aSize', new THREE.InstancedBufferAttribute(new Float32Array(size), 4));
  geometry.instanceCount = origin.length / 4;
  return geometry;
}

const vertexShader = /* glsl */`
${moodUniforms}
uniform vec4 uView;
attribute vec4 aOrigin, aSize;
varying vec3 vPlace, vPanel;
varying vec4 vDetail;
varying float vDay;
void main() {
  vec2 centre = aOrigin.xz;
  // The skyline falls away on the near side, no matter where the user turns.
  float along = dot(centre, uView.xy);
  float sink = 14. * (1. - smoothstep(-12., 4., along));
  vec4 style = manner(swept(length(centre)));
  float power = style.z;
  vDay = 1. - style.x;
  vec3 p = aOrigin.xyz + (position + vec3(0., .5, 0.)) * aSize.xyz;
  p.y -= sink + (1. - power) * 24.;
  float width = abs(normal.x) > .5 ? aSize.z : aSize.x;
  vDetail = vec4(uv, aSize.w + .17 * abs(normal.x), aOrigin.w);
  vPanel = vec3(uv.x * width, (1. - uv.y) * aSize.y, normal.y);
  vPlace = p;
  gl_Position = power > .001 && along > -14. ? projectionMatrix * viewMatrix * vec4(p, 1.) : vec4(2., 2., 2., 1.);
}
`;

const fragmentShader = /* glsl */`
uniform vec4 uLights;
varying vec3 vPlace, vPanel;
varying vec4 vDetail;
varying float vDay;
float hash(vec2 p) {
  vec3 q = fract(p.xyx * vec3(.1031, .103, .0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
void main() {
  float seed = fract(vDetail.z);
  float time = uLights.z;
  vec3 blue = vec3(.002, .63, .86), gold = vec3(1., .71, .006), red = vec3(1., .012, .038);
  vec3 lamp = seed < .57 ? blue : seed < .9 ? gold : red;
  vec3 c = vec3(.003, .011, .021) * (.42 + seed + .6 * vPanel.z);
  // White cladding on the sunward faces, cool glass in the shade. The
  // parapets catch more of the sky than the lower floors of a tower.
  float face = fract(vDetail.z * 3.7);
  float height = smoothstep(-8., 4., vPlace.y);
  vec3 glass = mix(vec3(.015, .092, .22), vec3(.32, .75, .91), .08 + .52 * face + .36 * height);
  glass = mix(glass, vec3(1., .84, .69), .72 * smoothstep(.65, .93, face) * height);
  glass *= .36 + .64 * smoothstep(.03, .78, seed);
  if (vPanel.z > .5) glass = vec3(.95, .95, .92);
  c = mix(c, glass, vDay);
  // Floors recede into continuous lines below a pixel, then into glass.
  vec2 at = vPanel.xy * vec2(5., 5.7);
  vec2 aa = fwidth(at);
  if (vDetail.w > 1.5) c = red * (.84 + 2. * pow(max(0., cos(time * 2.5 + seed * 25.)), 14.));
  else if (vPanel.z == 0. && vDetail.w < .5) {
    vec2 cell = floor(at);
    float light = hash(cell + floor(seed * 120.));
    vec2 panes = 1. - smoothstep(vec2(.31, .11), vec2(.4, .25), abs(fract(at) - .5));
    panes = mix(panes, vec2(.7, .36), smoothstep(.42, 1.3, aa));
    float lit = smoothstep(.75, .94, light) * (1. - smoothstep(.46, 1.6, aa.y));
    c *= 1. - vDay * panes.x * panes.y * (.2 + .48 * light);
    c += mix(blue, gold, step(.77, seed)) * lit * panes.x * panes.y * (.12 + .48 * light);
    // Vertical neon, moving elevator lamps and backlit diagonal signage.
    float edge = abs(vDetail.x - .11);
    float strip = 1. - smoothstep(.012, .045, edge);
    float lift = exp(-abs(fract(time * .098 + seed) - vDetail.y) * 74.);
    if (seed > .29) c += lamp * (.48 + lift * 1.7) * strip + lamp * exp(-edge * 12.) * .085;
    if (seed > .58 && vPanel.y > .4 && vPanel.y < 3.7 && vDetail.x > .36 && vDetail.x < .86) {
      float bar = step(.42, fract(vPanel.y * 1.7 - vDetail.x * 1.6));
      float arrows = step(.64, fract(vPanel.y * 1.06 - abs(vDetail.x - .61) * 1.8));
      float bars = step(.72, fract(vDetail.x * 8.)) * step(.5, fract(vPanel.y * .64));
      float mark = seed < .66 ? arrows : seed < .87 ? bars : bar;
      float scan = smoothstep(.84, 1., fract(vPanel.y * .32 + time * .31));
      c = lamp * (.012 + .44 * mark + .12 * scan) + glass * .42 * vDay;
    }
    if (vPanel.y < .09 && seed < .58) c += lamp * .63;
  }
  // Aerial perspective separates the distant stacks from the model.
  float r = length(vPlace.xz);
  float mist = smoothstep(9., 79., r);
  vec3 smog = mix(vec3(.008, .042, .064), vec3(.044, .26, .31), mist);
  smog = mix(smog, mix(vec3(.31, .65, .81), vec3(.89, .86, .87), mist), vDay);
  c = mix(c, smog, .08 + .88 * mist) + vec3(.001, .005, .012) * smoothstep(-3., 4., vPlace.y);
  gl_FragColor = vec4(c, 1.);
}
`;

export function createSkyline(uniforms: Record<string, THREE.IUniform>, random: () => number) {
  const signs: Billboard[] = [];
  const mesh = new THREE.Mesh(skylineGeometry(random, signs), new THREE.ShaderMaterial({ uniforms, vertexShader, fragmentShader }));
  mesh.frustumCulled = false;
  mesh.name = 'Neon City skyline';
  const ads = createBillboards(uniforms, signs);
  const traffic = createAirTraffic(uniforms);
  mesh.add(ads.mesh, traffic.cars, traffic.trails);
  // Land owns the geometries and materials. The atlas is a separate texture.
  return { mesh, disposeAtlas: ads.dispose };
}
