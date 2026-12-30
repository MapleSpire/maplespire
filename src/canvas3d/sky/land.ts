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
import { SimplexNoise } from 'three/addons/math/SimplexNoise.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { airGlsl, moodUniforms } from './glsl';
import { createSkyline } from './neon/skyline';
import { palettes, type Finish } from './paints';
import { sequence } from './sequence';

// The opening looks at the city along this diagonal. Everything that
// belongs to the scenery is placed relative to it.
const right = new THREE.Vector3(Math.SQRT1_2, 0, -Math.SQRT1_2);
const back = new THREE.Vector3(-Math.SQRT1_2, 0, -Math.SQRT1_2);
export const place = (x: number, y: number, z: number) =>
  new THREE.Vector3().addScaledVector(right, x).addScaledVector(back, z).setY(y);
export const bearing = (azimuth: number, elevation: number, out = new THREE.Vector3()) => {
  const a = THREE.MathUtils.degToRad(azimuth), e = THREE.MathUtils.degToRad(elevation);
  return out.set(0, 0, 0).addScaledVector(right, Math.sin(a) * Math.cos(e))
    .addScaledVector(back, Math.cos(a) * Math.cos(e)).setY(Math.sin(e));
};

export const seaLevel = -2.55;
const inner = 30, outer = 185;
export function createRelief() {
  const random = sequence(1867);
  const noise = new SimplexNoise({ random });
  return (x: number, z: number) => {
    const r = Math.hypot(x, z);
    const shore = THREE.MathUtils.smoothstep(r, inner, 66);
    let ridges = 0, gain = 0.55, scale = 0.017;
    for (let i = 0; i < 4; i++) {
      const n = 1 - Math.abs(noise.noise(x * scale + i * 7.3, z * scale - i * 3.1));
      ridges += n * n * gain;
      gain *= 0.46;
      scale *= 2.15;
    }
    const broad = 0.5 + 0.5 * noise.noise(x * 0.0095 + 40, z * 0.0095);
    // Open the view behind the title. Taller peaks frame it on both sides.
    const angle = Math.atan2(x * right.x + z * right.z, x * back.x + z * back.z);
    const frame = 0.5 + 0.5 * THREE.MathUtils.smoothstep(Math.abs(angle), 0.16, 0.72);
    return -7.4 + shore * (3 + ridges * ridges * 17 * (0.42 + broad * 0.85) * frame + r * 0.028);
  };
}

const headVertex = /* glsl */`
uniform vec4 uView; // horizontal view direction, camera distance, unused
uniform float uTime;
varying vec3 vPlace;
varying vec3 vPaint;
varying float vLight;
// Peaks on the visitor's side sink into the clouds, so that turning the
// city never puts a mountain in front of it.
float standing(vec2 p) {
  float along = dot(p, uView.xy);
  float room = max(uView.z * 0.16, 2.0);
  return smoothstep(-room, 14.0, along);
}
`;

export const paintFragment = /* glsl */`
${moodUniforms}
uniform vec3 uKey;
uniform vec4 uLights; // key, fill, time, unused
varying vec3 vPlace;
varying vec3 vPaint;
varying float vLight;
vec3 facet() {
  vec3 n = normalize(cross(dFdx(vPlace), dFdy(vPlace)));
  return n;
}
vec3 shine(vec3 paint, vec3 n, float s) {
  float key = max(dot(n, uKey), 0.0);
  float wrap = max((dot(n, uKey) + 0.45) / 1.45, 0.0);
  vec3 ambient = mix(tint(GROUND, s), tint(SKY, s), 0.5 + 0.5 * n.y);
  return paint * (tint(SUN, s) * (key * 0.72 + wrap * 0.28) * uLights.x + ambient * uLights.y) * 0.318;
}
`;

const sceneryFragment = /* glsl */`
${paintFragment}
${airGlsl}
// Every surface fades into the air by itself, which keeps outlines clean.
vec4 outdoors(vec3 c, float s) {
  vec3 ray = vPlace - cameraPosition;
  float dist = length(ray);
  ray /= dist;
  vec2 medium = mediumAt(s);
  float value = dot(c, vec3(.25, .6, .15));
  // Ochre wash with a dry-brush edge; icy blue on technical drawings.
  vec3 wash = mix(vec3(.15,.081,.056), vec3(1.,.72,.37), value);
  float edge = smoothstep(.15,.47, length(fwidth(value)));
  c = mix(c, wash * (1. - edge * .66), medium.x * .65);
  c = mix(c, vec3(.035,.26,.51) * (value + .22) + vec3(.38,.73,1.) * value, medium.y * .72);
  // Mist gathers at the foot of the slopes.
  float foot = smoothstep(${(seaLevel + 5).toFixed(2)}, ${(seaLevel + 0.4).toFixed(2)}, vPlace.y) * 0.6 * smoothstep(20.0, 34.0, length(vPlace.xz));
  return vec4(mix(haze(c, ray, dist, s), haze(tint(LIT, s), ray, dist, s), foot), 1.0);
}
`;

function buildGround(relief: (x: number, z: number) => number) {
  const around = 260, across = 52;
  const position = new Float32Array((around + 1) * (across + 1) * 3);
  const index: number[] = [];
  const random = sequence(77);
  for (let j = 0; j <= across; j++) {
    const base = inner + (outer - inner) * (j / across) ** 1.45;
    for (let i = 0; i <= around; i++) {
      const wobble = i % around === 0 ? 0 : (random() - 0.5);
      const a = (i + wobble * 0.55) / around * Math.PI * 2;
      const r = base + (random() - 0.5) * (j && j < across ? 1.1 + base * 0.012 : 0);
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      const k = (j * (around + 1) + i) * 3;
      if (i === around) {
        for (let n = 0; n < 3; n++) position[k + n] = position[j * (around + 1) * 3 + n];
      } else position.set([x, relief(x, z), z], k);
      if (i < around && j < across) {
        const p = j * (around + 1) + i, q = p + around + 1;
        if ((i + j) % 2) index.push(p, q, p + 1, p + 1, q, q + 1);
        else index.push(p, q, q + 1, p, q + 1, p + 1);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setIndex(index);
  return geometry;
}

const groundVertex = /* glsl */`
${headVertex}
uniform float uSteps;
void main() {
  vec3 p = position;
  float up = standing(p.xz);
  p.y = mix(-9.0, p.y, up);
  p.y = mix(p.y, floor(p.y / 1.15 + 0.5) * 1.15, uSteps);
  vPlace = p;
  vPaint = vec3(0.0);
  vLight = up;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

const groundFragment = /* glsl */`
${sceneryFragment}
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  vec3 n = facet();
  float slope = n.y;
  float h = vPlace.y;
  float grainy = fract(sin(dot(floor(vPlace.xz * 0.6), vec2(12.9898, 78.233))) * 43758.5453);
  vec3 moss = mix(vec3(0.19, 0.17, 0.055), vec3(0.42, 0.17, 0.045), grainy * 0.75);
  vec3 rock = mix(vec3(0.33, 0.25, 0.225), vec3(0.45, 0.375, 0.34), grainy);
  vec3 snow = vec3(0.93, 0.92, 0.92);
  vec3 studio = mix(rock, moss, smoothstep(0.62, 0.8, slope) * smoothstep(12.0, 7.0, h));
  studio = mix(studio, snow, smoothstep(9.4, 12.2, h + (grainy - 0.5) * 2.0) * smoothstep(0.38, 0.62, slope));
  vec3 c = shine(studio, n, s);
  if (style.z > 0.0) {
    // Contour lines, like a map that switched on.
    float level = h * 0.92 + 0.04 * uLights.z;
    float w = fwidth(level);
    float line = 1.0 - smoothstep(0.0, w * 1.5 + 0.015, abs(fract(level) - 0.5) );
    float major = 1.0 - smoothstep(0.0, w * 1.8 + 0.02, abs(fract(level * 0.2) - 0.5) * 5.0);
    float close = smoothstep(150.0, 30.0, length(vPlace.xz));
    vec3 dark = shine(vec3(0.008, 0.022, 0.036), n, s);
    vec3 beam = mix(vec3(0.0, 0.82, 1.0), vec3(1.0, 0.8, 0.002), smoothstep(-2.0, 12.0, h));
    dark += beam * (line * 0.5 + major * 1.5) * (0.22 + 0.78 * close) / (1.0 + w * 3.0);
    c = mix(c, dark, style.z);
  }
  if (style.w > 0.0) {
    vec3 field = h < -0.6 ? vec3(0.92, 0.74, 0.36) : h < 3.4 ? vec3(0.12, 0.52, 0.22)
      : h < 6.8 ? vec3(0.05, 0.36, 0.25) : h < 10.4 ? vec3(0.42, 0.22, 0.19) : vec3(1.0, 0.93, 0.72);
    c = mix(c, shine(field, n, s), style.w);
  }
  gl_FragColor = outdoors(c, s);
}
`;

const treeVertex = /* glsl */`
${headVertex}
attribute vec4 aTree; // paint in studio, seed
varying vec4 vTree;
void main() {
  vec3 base = instanceMatrix[3].xyz;
  float up = standing(base.xz);
  vec3 p = (instanceMatrix * vec4(position, 1.0)).xyz;
  p.xz += (position.y + 0.5) * 0.045 * vec2(sin(uTime * 1.3 + aTree.w * 40.0), cos(uTime * 1.1 + aTree.w * 31.0));
  p = base + (p - base) * smoothstep(0.02, 0.5, up);
  p.y += mix(-9.0 - base.y, 0.0, up);
  vPlace = p;
  vPaint = aTree.rgb;
  vTree = vec4(position.y, aTree.w, up, 0.0);
  vLight = up;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;

const treeFragment = /* glsl */`
${sceneryFragment}
varying vec4 vTree;
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  vec3 n = facet();
  // Leaves let the light through on their upper side.
  float crown = 0.62 + 0.38 * smoothstep(-0.7, 0.8, vTree.x);
  vec3 c = shine(vPaint * crown, n, s);
  if (style.z > 0.0) {
    vec3 dark = shine(vec3(0.008, 0.038, 0.06), n, s);
    float lamp = step(0.93, vTree.y) * smoothstep(0.1, 0.5, vTree.x) * (0.55 + 0.45 * sin(uLights.z * 1.7 + vTree.y * 900.0));
    dark += mix(vec3(1.0, 0.82, 0.002), vec3(0.0, 0.8, 1.0), step(0.5, fract(vTree.y * 37.0))) * lamp;
    c = mix(c, dark, style.z);
  }
  if (style.w > 0.0) c = mix(c, shine(mix(vec3(0.03, 0.36, 0.2), vec3(0.9, 0.2, 0.16), step(0.72, vTree.y)), n, s), style.w);
  gl_FragColor = outdoors(c, s);
}
`;

const autumn = ['#c8472a', '#dd6b2f', '#e9973a', '#efb64a', '#b8402c', '#d8803a', '#8d9a4e'];
const evergreen = ['#3d6450', '#4b7355', '#355a4b', '#577c56'];

function plantForest(relief: (x: number, z: number) => number, count: number, material: THREE.Material) {
  const random = sequence(20261);
  const maples: THREE.Matrix4[] = [], pines: THREE.Matrix4[] = [];
  const mapleInk: number[] = [], pineInk: number[] = [];
  const ink = new THREE.Color(), turn = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const patches = new SimplexNoise({ random });
  for (let i = 0; i < count * 5 && maples.length + pines.length < count; i++) {
    const a = random() * Math.PI * 2;
    const r = inner + 6 + (118 - inner) * random() ** 1.25;
    const x = Math.cos(a) * r, z = Math.sin(a) * r;
    const y = relief(x, z);
    if (y < -3.4 || y > 9.2 + random() * 2.2) continue;
    const slope = Math.hypot(relief(x + 0.8, z) - y, relief(x, z + 0.8) - y) / 0.8;
    if (slope > 1.25) continue;
    const grove = patches.noise(x * 0.034, z * 0.034);
    if (grove < -0.42 && random() > 0.24) continue;
    const pine = random() < 0.24 + THREE.MathUtils.smoothstep(y, 3, 9) * 0.5;
    const size = (0.8 + random() * 0.8) * (0.86 + r * 0.006);
    turn.setFromAxisAngle(up, random() * 7);
    const scale = pine ? new THREE.Vector3(size * 0.72, size * 1.55, size * 0.72)
      : new THREE.Vector3(size * 0.95, size * 1.12, size * 0.95);
    const matrix = new THREE.Matrix4().compose(new THREE.Vector3(x, y + scale.y * 0.42, z), turn, scale);
    const palette = pine ? evergreen : autumn;
    // Neighbouring trees turn at about the same time.
    const shade = pine ? random() : THREE.MathUtils.euclideanModulo(0.5 + grove * 0.55 + (random() - 0.5) * 0.5, 1);
    ink.set(palette[Math.min(palette.length - 1, Math.floor(shade * palette.length))]);
    ink.multiplyScalar(0.86 + random() * 0.3);
    (pine ? pines : maples).push(matrix);
    (pine ? pineInk : mapleInk).push(ink.r, ink.g, ink.b, random());
  }
  const crown = mergeGeometries([
    new THREE.IcosahedronGeometry(0.5, 0),
    new THREE.IcosahedronGeometry(0.32, 0).translate(0.24, -0.16, 0.14),
  ]);
  const needle = mergeGeometries([
    new THREE.ConeGeometry(0.5, 0.62, 7).translate(0, -0.16, 0).toNonIndexed(),
    new THREE.ConeGeometry(0.36, 0.6, 7).translate(0, 0.2, 0).toNonIndexed(),
  ]);
  return ([[crown, maples, mapleInk], [needle, pines, pineInk]] as const).map(([geometry, matrices, colors]) => {
    const mesh = new THREE.InstancedMesh(geometry, material, matrices.length);
    matrices.forEach((matrix, i) => mesh.setMatrixAt(i, matrix));
    geometry.setAttribute('aTree', new THREE.InstancedBufferAttribute(new Float32Array(colors), 4));
    mesh.frustumCulled = false;
    return mesh;
  });
}

// Neighbouring systems of the landscape: the icons that surrounded the
// title now float in the same air as the city.
// The scenery shader blends three named channels. Paper and blueprint
// are applied separately by the atmosphere pass.
type Paint = { aStudio: string; aNeon: string; aRetro: string; light?: number };
const districtPaint = (name: Finish): Paint => ({
  aStudio: palettes.daylight.finishes[name], aNeon: palettes.neon.finishes[name], aRetro: palettes.retro.finishes[name],
});
const solid = (color: string, light = 0): Paint => ({ aStudio: color, aNeon: color, aRetro: color, light });
const paints = {
  paper: solid('#fff7e3', .18),
  crease: solid('#c67e43'),
  blue: solid('#0752ad', .16),
  wood: districtPaint('base'),
  rim: districtPaint('rim'),
  ground: districtPaint('ground'),
  face: { aStudio: '#df8250', aNeon: '#007a96', aRetro: '#e65852' },
  side: { aStudio: '#a15232', aNeon: '#123b4c', aRetro: '#703546' },
  icon: { aStudio: '#fff5de', aNeon: '#00f0ff', aRetro: '#fff6cf', light: 1 },
  lit: { aStudio: '#ffca91', aNeon: '#fcee0a', aRetro: '#ffc64d', light: 0.7 },
  sage: { aStudio: '#78968a', aNeon: '#007b89', aRetro: '#3a8f7a' },
  pine: districtPaint('pine'),
  maple: districtPaint('maple'),
  gold: districtPaint('gold'),
} satisfies Record<string, Paint>;

const toyVertex = /* glsl */`
uniform vec4 uView;
uniform float uTime;
attribute vec3 aStudio, aNeon, aRetro;
attribute float aGlow;
varying vec3 vPlace, vPaint, vStudio, vNeon, vRetro, vNormalWorld;
varying float vLight;
void main() {
  vec4 p = modelMatrix * vec4(position, 1.0);
  vPlace = p.xyz;
  vNormalWorld = normalize(mat3(modelMatrix) * normal);
  vStudio = aStudio; vNeon = aNeon; vRetro = aRetro;
  vPaint = vec3(0.0);
  vLight = aGlow;
  gl_Position = projectionMatrix * viewMatrix * p;
}
`;

const toyFragment = /* glsl */`
${sceneryFragment}
varying vec3 vStudio, vNeon, vRetro, vNormalWorld;
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  vec3 paint = vStudio * (1.0 - style.z - style.w) + vNeon * style.z + vRetro * style.w;
  vec3 n = normalize(vNormalWorld);
  if (!gl_FrontFacing) n = -n;
  vec3 c = shine(paint, n, s);
  c += paint * vLight * (style.x * 0.9 + style.z * 1.4);
  gl_FragColor = outdoors(c, s);
}
`;

function paint(geometry: THREE.BufferGeometry, name: keyof typeof paints) {
  const shape = geometry.index ? geometry.toNonIndexed() : geometry;
  shape.deleteAttribute('uv');
  const { light = 0, ...colors }: Paint = paints[name];
  const count = shape.attributes.position.count;
  for (const [key, value] of Object.entries(colors)) {
    const c = new THREE.Color(value);
    const data = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) data.set([c.r, c.g, c.b], i * 3);
    shape.setAttribute(key, new THREE.BufferAttribute(data, 3));
  }
  shape.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(count).fill(light), 1));
  return shape;
}

// Folded from four faces, or suspended under an envelope. Both travel
// through the landscape pass, behind the editable district and its labels.
function aircraft(paper: boolean) {
  const parts: THREE.BufferGeometry[] = [];
  if (paper) {
    const nose = [1.64, .18, 0];
    for (const side of [-1, 1]) {
      const fold = [-.89, .01, side * .14];
      for (const [corner, ink] of [[[-1.09, .26, side * .94], 'paper'], [[-.83, -.39, 0], 'crease']] as const) {
        const wing = new THREE.BufferGeometry();
        wing.setAttribute('position', new THREE.Float32BufferAttribute([...nose, ...fold, ...corner], 3));
        wing.computeVertexNormals();
        parts.push(paint(wing, ink));
      }
    }
    // A broken red pencil line in the wake.
    for (let i = 0; i < 11; i++) {
      const x = i * .33;
      parts.push(paint(new THREE.BoxGeometry(.18, .032, .04).translate(-1.24 - x, -.17 - .16 * Math.sin(x), 0), 'maple'));
    }
  } else {
    parts.push(paint(new THREE.SphereGeometry(1, 28, 16).scale(1.57, .62, .62), 'paper'));
    parts.push(paint(new THREE.SphereGeometry(1, 24, 6, 0, Math.PI * 2, 1.41, .32).scale(1.59, .635, .635), 'blue'));
    for (const x of [-.89, .89]) {
      parts.push(paint(new THREE.TorusGeometry(.51, .021, 5, 28).rotateY(Math.PI / 2).translate(x, 0, 0), 'blue'));
    }
    for (const a of [0, Math.PI / 2]) {
      const fin = new THREE.BoxGeometry(.47, 1.47, .074).rotateX(a).translate(-1.27, 0, 0);
      parts.push(paint(fin, 'blue'));
    }
    parts.push(paint(new RoundedBoxGeometry(.78, .35, .46, 2, .08).translate(0, -.68, 0), 'blue'));
    for (const x of [-.23, 0, .23]) parts.push(paint(new THREE.BoxGeometry(.125, .103, .475).translate(x, -.71, 0), 'lit'));
  }
  return mergeGeometries(parts);
}

function slab(w: number, h: number, r: number) {
  return new RoundedBoxGeometry(w, h, w, 3, Math.min(r, h / 2));
}

function islet(size: number, trees: [number, number, number, keyof typeof paints][]) {
  const parts = [
    paint(slab(size, 0.36, 0.14).translate(0, -0.42, 0), 'wood'),
    paint(slab(size * 1.02, 0.2, 0.08).translate(0, -0.16, 0), 'rim'),
    paint(slab(size * 0.97, 0.12, 0.05).translate(0, -0.03, 0), 'ground'),
  ];
  for (const [x, z, height, leaf] of trees) {
    parts.push(paint(new THREE.CylinderGeometry(0.04, 0.05, height * 0.6, 6).translate(x, height * 0.3, z), 'side'));
    const crown = leaf === 'pine' ? new THREE.ConeGeometry(height * 0.27, height * 0.8, 7).translate(x, height * 0.75, z)
      : new THREE.DodecahedronGeometry(height * 0.31, 0).translate(x, height * 0.8, z);
    parts.push(paint(crown, leaf));
  }
  return mergeGeometries(parts);
}

function stroke(points: [number, number][], width: number, depth: number) {
  return points.slice(1).map(([x, y], i) => {
    const [a, b] = points[i];
    const length = Math.hypot(x - a, y - b);
    return new RoundedBoxGeometry(length + width, width, depth, 2, width * 0.32)
      .rotateZ(Math.atan2(y - b, x - a)).translate((x + a) / 2, (y + b) / 2, 0);
  });
}

function symbols() {
  // A browser window.
  const browser = [
    paint(new RoundedBoxGeometry(2.5, 1.8, 0.34, 4, 0.16), 'face'),
    paint(new RoundedBoxGeometry(2.14, 1.08, 0.1, 3, 0.05).translate(0, -0.2, 0.16), 'icon'),
    ...[-0.94, -0.7, -0.46].map(x => paint(new THREE.SphereGeometry(0.075, 12, 8).translate(x, 0.62, 0.18), 'icon')),
    paint(new RoundedBoxGeometry(0.86, 0.15, 0.06, 2, 0.03).translate(-0.46, 0.08, 0.22), 'face'),
    paint(new RoundedBoxGeometry(1.5, 0.15, 0.06, 2, 0.03).translate(-0.14, -0.2, 0.22), 'lit'),
    paint(new RoundedBoxGeometry(1.1, 0.15, 0.06, 2, 0.03).translate(-0.34, -0.48, 0.22), 'sage'),
  ];
  // A stack of data.
  const data = [0, 1, 2].flatMap(i => [
    paint(new THREE.CylinderGeometry(0.98, 0.98, 0.42, 40).translate(0, i * 0.56 - 0.56, 0), 'face'),
    paint(new THREE.CylinderGeometry(0.9, 0.9, 0.05, 40).translate(0, i * 0.56 - 0.33, 0), 'lit'),
    paint(new THREE.CylinderGeometry(0.93, 0.93, 0.12, 40).translate(0, i * 0.56 - 0.82, 0), 'side'),
  ]);
  // Source code.
  const code = [
    paint(new RoundedBoxGeometry(2.3, 1.72, 0.36, 4, 0.17), 'face'),
    ...[
      ...stroke([[-0.42, 0.36], [-0.8, 0], [-0.42, -0.36]], 0.17, 0.16),
      ...stroke([[0.42, 0.36], [0.8, 0], [0.42, -0.36]], 0.17, 0.16),
      ...stroke([[0.13, 0.48], [-0.13, -0.48]], 0.17, 0.16),
    ].map(shape => paint(shape.translate(0, 0, 0.22), 'icon')),
  ];
  // Layers of a model.
  const layers = [0, 1, 2].flatMap(i => [
    paint(new RoundedBoxGeometry(1.75, 0.2, 1.75, 3, 0.08).translate(0, i * 0.52 - 0.52, 0), i === 2 ? 'lit' : i ? 'face' : 'sage'),
  ]);
  return [browser, data, code, layers].map(parts => mergeGeometries(parts));
}

const arcVertex = /* glsl */`
uniform vec4 uView;
uniform float uTime;
varying vec3 vPlace, vPaint;
varying float vLight;
varying float vAlong;
void main() {
  vAlong = uv.x;
  vPlace = position;
  vPaint = vec3(0.0);
  vLight = 1.0;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}
`;
const arcFragment = /* glsl */`
${sceneryFragment}
uniform float uGrow;
varying float vAlong;
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  if (vAlong > uGrow) discard;
  float dash = smoothstep(0.42, 0.48, abs(fract(vAlong * 26.0 - uLights.z * 0.55) - 0.5));
  float pulse = pow(1.0 - fract(vAlong - uLights.z * 0.17), 22.0);
  if (dash < 0.5 && pulse < 0.04) discard;
  vec3 c = mix(tint(ACCENT, s) * (0.62 + 0.9 * style.x), vec3(1.0, 0.95, 0.85) * 2.0, pulse);
  gl_FragColor = outdoors(c + tint(ACCENT, s) * pulse * 3.0, s);
}
`;

const birdVertex = /* glsl */`
uniform vec4 uView;
uniform float uTime;
attribute vec4 aBird; // offset in the flock, phase
varying vec3 vPlace, vPaint;
varying float vLight;
void main() {
  float beat = sin(uTime * 5.2 + aBird.w * 6.0);
  vec3 p = position;
  p.y += abs(p.x) * (0.18 + 0.62 * beat);
  p.x *= 1.0 - 0.16 * abs(beat);
  p *= 0.95;
  p += aBird.xyz + vec3(0.0, 0.22 * sin(uTime * 0.7 + aBird.w * 9.0), 0.0);
  vec4 w = modelMatrix * vec4(p, 1.0);
  vPlace = w.xyz;
  vPaint = vec3(0.12, 0.1, 0.1);
  vLight = 0.0;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;
const birdFragment = /* glsl */`
${sceneryFragment}
void main() {
  float s = swept(length(vPlace.xz));
  gl_FragColor = outdoors(mix(vPaint * 0.6, tint(ACCENT, s), manner(s).z * 0.8), s);
}
`;

export type LandOptions = { trees: number };
type LandFrame = {
  time: number; camera: THREE.PerspectiveCamera;
  key: THREE.Vector3; lights: [number, number]; retro: number;
  grow: number; still: boolean; neon: number; islands: number;
};
const { smoothstep } = THREE.MathUtils;

export function createLand(shared: Record<string, THREE.IUniform>, { trees }: LandOptions) {
  // The systems float above the clouds, in a layer of their own.
  const scene = new THREE.Scene(), near = new THREE.Scene();
  scene.matrixAutoUpdate = near.matrixAutoUpdate = false;
  const relief = createRelief();
  const uniforms = {
    ...shared,
    uView: { value: new THREE.Vector4(0, -1, 22, 0) },
    uLights: { value: new THREE.Vector4(2.5, 1.4, 0, 0) },
    uKey: { value: new THREE.Vector3(0, 1, 0) },
    uSteps: { value: 0 },
  };
  const make = (vertexShader: string, fragmentShader: string, side: THREE.Side = THREE.FrontSide, own = {}) =>
    new THREE.ShaderMaterial({ vertexShader, fragmentShader, uniforms: { ...uniforms, ...own }, side });
  const ground = new THREE.Mesh(buildGround(relief), make(groundVertex, groundFragment, THREE.DoubleSide));
  ground.frustumCulled = false;
  const wood = make(treeVertex, treeFragment);
  const forest = plantForest(relief, trees, wood);
  scene.add(ground, ...forest);
  let skyline: ReturnType<typeof createSkyline> | undefined;

  const toy = make(toyVertex, toyFragment);
  const icons = symbols();
  const sites = [
    { at: place(-14.6, 1.7, 3.2), size: 3.5, turn: 0.32, lift: 1.75, trees: [[-1.2, 1.1, 1.05, 'maple'], [1.2, 1.15, 0.8, 'gold'], [1.25, -0.9, 1.1, 'pine']] },
    { at: place(-12.4, -1.5, -6.6), size: 3.1, turn: 0.1, lift: 1.65, trees: [[1.1, 1.05, 0.95, 'gold'], [-1.15, 0.7, 1.05, 'pine']] },
    { at: place(14.4, 2.5, 4.4), size: 3.4, turn: -0.34, lift: 1.7, trees: [[-1.2, 1.15, 1, 'pine'], [1.2, 0.95, 1.1, 'maple']] },
    { at: place(12.8, -0.9, -5.8), size: 3, turn: 0.55, lift: 1.35, trees: [[-1.05, 1.05, 0.9, 'maple'], [1.05, -0.8, 1.05, 'pine'], [1.1, 0.95, 0.72, 'gold']] },
  ] satisfies { at: THREE.Vector3; size: number; turn: number; lift: number; trees: [number, number, number, keyof typeof paints][] }[];
  const facing = Math.PI / 4;
  const islands = sites.map((site, i) => {
    const group = new THREE.Group();
    const base = new THREE.Mesh(islet(site.size, site.trees), toy);
    const icon = new THREE.Mesh(icons[i], toy);
    icon.position.y = site.lift;
    icon.rotation.y = site.turn;
    group.add(base, icon);
    group.position.copy(site.at);
    group.rotation.y = facing;
    group.traverse(o => { o.frustumCulled = false; });
    near.add(group);
    return { ...site, group, icon, link: { value: 1 } };
  });

  // Relationships between systems, drawn as light.
  const arcs = islands.map(({ at, link }) => {
    const end = at.clone().setY(at.y + 0.15);
    const start = at.clone().setY(0).normalize().multiplyScalar(7.4).setY(-0.1);
    const middle = start.clone().lerp(end, 0.5).setY(Math.max(start.y, end.y) + 2.2);
    const mesh = new THREE.Mesh(new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(start, middle, end), 56, 0.042, 5),
      make(arcVertex, arcFragment, THREE.DoubleSide, { uGrow: link }));
    mesh.frustumCulled = false;
    near.add(mesh);
    return mesh;
  });

  // Canada geese on their way south.
  const wing = new THREE.BufferGeometry();
  wing.setAttribute('position', new THREE.Float32BufferAttribute([
    0, 0, -0.42, 0, 0, 0.3, -1.1, 0, 0.12, 0, 0, 0.3, 0, 0, -0.42, 1.1, 0, 0.12,
    0, 0.02, -0.95, 0.09, 0, 0.4, -0.09, 0, 0.4,
  ], 3));
  const flock: number[] = [];
  for (let i = 0; i < 11; i++) {
    const side = i % 2 ? 1 : -1, row = Math.ceil(i / 2);
    flock.push(side * row * 1.75, (i % 3) * 0.16, row * 1.55 + (i % 2) * 0.4, i * 0.37);
  }
  const birds = new THREE.InstancedMesh(wing, make(birdVertex, birdFragment, THREE.DoubleSide), 11);
  wing.setAttribute('aBird', new THREE.InstancedBufferAttribute(new Float32Array(flock), 4));
  birds.frustumCulled = false;
  scene.add(birds);
  const skin = make(toyVertex, toyFragment, THREE.DoubleSide);
  const flyers = [new THREE.Mesh(aircraft(true), skin), new THREE.Mesh(aircraft(false), skin)];
  scene.add(...flyers);
  const travel = new THREE.Vector3(), heading = new THREE.Vector3();

  function update({ time, camera, key, lights, retro, grow, still, neon, islands: islandShare }: LandFrame) {
    const e = camera.matrixWorld.elements;
    const x = -e[8], z = -e[10], length = Math.hypot(x, z) || 1;
    uniforms.uView.value.set(x / length, z / length, camera.position.length(), 0);
    uniforms.uLights.value.set(lights[0], lights[1], time, 0);
    uniforms.uKey.value.copy(key);
    uniforms.uSteps.value = retro;
    // Keep both sets of silhouettes until the wave has crossed the horizon.
    const city = shared.uStyleFrom.value.z > 0 || shared.uStyleTo.value.z > 0;
    if (city && !skyline) {
      skyline = createSkyline(uniforms, sequence(2077));
      scene.add(skyline.mesh);
    }
    if (skyline) skyline.mesh.visible = city;
    ground.visible = birds.visible = neon < 1;
    for (const trees of forest) trees.visible = ground.visible;
    islands.forEach((island, i) => {
      const { group, icon, at, lift, turn, link } = island;
      const sway = time * 0.42 + i * 1.9;
      const arrive = islandShare * (still ? 1 : smoothstep(grow, i * 0.08, 0.68 + i * 0.08));
      group.visible = arrive > 0.01;
      link.value = islandShare * (still ? 1 : THREE.MathUtils.clamp(grow * 1.6 - 0.6, 0, 1));
      group.position.set(at.x, at.y + Math.sin(sway) * 0.2 - (1 - arrive) * 9, at.z);
      group.rotation.z = Math.sin(sway * 0.8) * 0.018;
      icon.position.y = lift + Math.sin(sway * 1.35 + 1) * 0.13;
      icon.rotation.y = turn + Math.sin(sway * 0.6) * 0.22;
    });
    arcs.forEach((arc, i) => { arc.visible = islands[i].link.value > 0.01; });
    near.visible = islands.some(({ group }, i) => group.visible || arcs[i].visible);
    const medium: THREE.Vector4 = shared.uMedium.value;
    const wave: THREE.Vector4 = shared.uWave.value;
    flyers.forEach((body, i) => {
      const phase = (time / (i ? 48 : 32) + (i ? .17 : .48)) % 1;
      const x = THREE.MathUtils.lerp(-24, 24, phase);
      body.position.copy(place(x, 3.35 + .62 * Math.sin(phase * 12), 11 + 2 * Math.cos(phase * 8)));
      const pass = 1 - smoothstep(Math.hypot(body.position.x, body.position.z), wave.x - wave.y, wave.x);
      const weight = THREE.MathUtils.lerp(medium.getComponent(i), medium.getComponent(i + 2), pass);
      const size = grow * weight * smoothstep(Math.min(phase, 1 - phase), 0, .12);
      body.visible = size > .01;
      body.scale.setScalar(size * (i ? 1.16 : 1.08));
      body.rotation.set(i ? 0 : -.33 + .19 * Math.sin(phase * 18), Math.PI / 4 + .27 * Math.sin(phase * 8),
        (i ? .035 : .19) * Math.cos(phase * 12), 'YZX');
    });
    // One crossing takes about a minute and a half.
    const f = (time / 88 + 0.3) % 1;
    travel.copy(place(THREE.MathUtils.lerp(78, -92, f), 10.5 + Math.sin(f * 9) * 0.8, 62 - f * 20));
    heading.copy(place(-170, 0, -20)).normalize();
    birds.position.copy(travel);
    birds.rotation.y = Math.atan2(-heading.x, -heading.z);
  }

  function dispose() {
    skyline?.disposeAtlas();
    for (const root of [scene, near]) root.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      object.material.dispose();
      if (object instanceof THREE.InstancedMesh) object.dispose();
    });
  }
  return { scene, near, update, dispose };
}
