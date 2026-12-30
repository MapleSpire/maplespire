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
import { paintFragment } from './land';
import { sequence } from './sequence';

// Maple leaves cross the scene on the wind and make way for the pointer.

// Right half of a leaf, from the tip to the stem.
const half = [
  [0, 1], [0.17, 0.62], [0.34, 0.7], [0.27, 0.34], [0.7, 0.46], [0.55, 0.22],
  [0.66, 0.1], [0.26, -0.12], [0.28, -0.26], [0.03, -0.2], [0.02, -0.62],
];
export function leafShape() {
  const outline = [...half, ...half.slice(1).reverse().map(([x, y]) => [-x, y])].map(([x, y]) => new THREE.Vector2(x, y));
  const faces = THREE.ShapeUtils.triangulateShape(outline, []);
  const position: number[] = [], block: number[] = [];
  for (const { x, y } of outline) {
    // Folded along the main vein, so both halves catch the light.
    position.push(x, y, -Math.abs(x) * 0.42 + 0.1 * y * y);
    const size = Math.max(Math.abs(x), Math.abs(y - 0.12));
    block.push(x / size * 0.52, (y - 0.12) / size * 0.52);
  }
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute('aBlock', new THREE.Float32BufferAttribute(block, 2));
  geometry.setIndex(faces.flat());
  return geometry;
}

const vertexShader = /* glsl */`
uniform float uTime, uAmount, uPush, uBlock, uSize;
uniform vec3 uRayFrom, uRayTo;
uniform vec4 uPlace; // centre of the board and size of one unit of the landscape
attribute vec4 aHome; // place in the air, seed
attribute vec3 aPaint;
attribute vec2 aBlock;
varying vec3 vPlace, vPaint;
varying float vLight;
varying float vLeaf; // seed

vec3 turn(vec3 p, vec3 axis, float a) {
  return p * cos(a) + cross(axis, p) * sin(a) + axis * dot(axis, p) * (1.0 - cos(a));
}
void main() {
  float seed = aHome.w;
  vec4 dice = fract(seed * vec4(17.31, 71.93, 131.17, 311.71));
  vec3 axis = normalize(dice.xyz - 0.5 + 0.01);
  float spin = uTime * (0.7 + dice.w * 1.3) + seed * 60.0;
  float size;
  vec3 p;
  {
    const vec3 room = vec3(50.0, 19.0, 50.0);
    vec3 air = fract(aHome.xyz + vec3(0.95, -0.34, -0.62) * uTime * (0.6 + 0.7 * dice.x) / room);
    vec3 edge = smoothstep(0.0, 0.12, air) * smoothstep(1.0, 0.88, air);
    p = (air - 0.5) * room + vec3(0.0, 5.4, 0.0);
    p += vec3(sin(uTime * 0.8 + seed * 40.0), 0.6 * sin(uTime * 1.3 + seed * 70.0), cos(uTime * 0.7 + seed * 55.0)) * 0.7;
    size = (0.15 + 0.2 * dice.y) * edge.x * edge.y * edge.z * uAmount;
    // Nothing brushes the lens.
    size *= smoothstep(4.0, 9.0, length(p - uRayFrom));
  }
  // Leaves drift away from the line of sight under the pointer.
  vec3 sight = normalize(uRayTo - uRayFrom);
  vec3 away = p - uRayFrom - sight * dot(p - uRayFrom, sight);
  float d = length(away);
  float push = exp(-d * d / 5.0) * uPush;
  p += away / max(d, 0.05) * push * 2.0 + axis * push * 0.7;
  spin += push * 5.0;

  vec3 leaf = mix(position, vec3(aBlock, 0.0), uBlock) * size * uSize;
  p += turn(leaf, axis, spin);
  vPlace = p;
  vPaint = aPaint;
  vLight = 1.0;
  vLeaf = seed;
  gl_Position = size > 0.004 ? projectionMatrix * viewMatrix * vec4(p * uPlace.w + uPlace.xyz, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}
`;

const fragmentShader = /* glsl */`
${paintFragment}
uniform vec3 uRayFrom;
varying float vLeaf;
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  vec3 n = facet();
  vec3 view = normalize(vPlace - uRayFrom);
  if (dot(n, view) > 0.0) n = -n;
  vec3 c = shine(vPaint, n, s);
  // The low sun shines through the blade.
  c += vPaint * tint(SUN, s) * pow(max(dot(view, uKey) * 0.5 + 0.5, 0.0), 4.0) * 0.55;
  c = mix(c, mix(tint(ACCENT, s), tint(GLOW, s), step(0.5, fract(vLeaf * 13.0))) * 1.7, style.z);
  vec2 medium = mediumAt(s);
  float face = .5 + .5 * dot(n, uKey);
  c = mix(c, mix(vec3(.025,.21,.71), vec3(.51,.96,1.), face), medium.y);
  c *= 1.0 - medium.x * (.08 + .15 * step(.6, sin(dot(gl_FragCoord.xy, vec2(1.6)))));
  gl_FragColor = vec4(c, 1.0);
}
`;

const windy = ['#c8472a', '#dd6b2f', '#e9973a', '#efb64a', '#b8402c'];
export type LeafFrame = {
  time: number; dt: number; camera: THREE.PerspectiveCamera;
  key: THREE.Vector3; lights: [number, number]; retro: number;
  amount: number; sight?: THREE.Vector3; place: THREE.Vector4; size: number;
};

export function createLeaves(shared: Record<string, THREE.IUniform>, count: number) {
  const random = sequence(1965);
  const geometry = leafShape();
  const home = new Float32Array(count * 4), paint = new Float32Array(count * 3);
  const ink = new THREE.Color();
  for (let i = 0; i < count; i++) {
    home.set([random(), random(), random(), random()], i * 4);
    ink.set(windy[Math.floor(random() * windy.length)]).multiplyScalar(0.85 + random() * 0.3);
    paint.set([ink.r, ink.g, ink.b], i * 3);
  }
  geometry.setAttribute('aHome', new THREE.InstancedBufferAttribute(home, 4));
  geometry.setAttribute('aPaint', new THREE.InstancedBufferAttribute(paint, 3));
  geometry.instanceCount = count;
  const uniforms = {
    ...shared,
    uAmount: { value: 0 }, uPush: { value: 0 }, uBlock: { value: 0 }, uSize: { value: 1 }, uPlace: { value: new THREE.Vector4(0, 0, 0, 1) },
    uRayFrom: { value: new THREE.Vector3() }, uRayTo: { value: new THREE.Vector3(0, 0, 1) },
    uKey: { value: new THREE.Vector3(0, 1, 0) }, uLights: { value: new THREE.Vector4(2.5, 1.4, 0, 0) },
  };
  const material = new THREE.ShaderMaterial({ vertexShader, fragmentShader, uniforms, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.visible = false;
  const aim = new THREE.Vector3(0, 0, -1);

  function update({ time, dt, camera, key, lights, retro, amount, sight, place, size }: LeafFrame) {
    mesh.visible = amount > 0.01;
    if (!mesh.visible) return;
    uniforms.uAmount.value = amount;
    uniforms.uBlock.value = retro;
    uniforms.uPlace.value.copy(place);
    uniforms.uSize.value = size;
    uniforms.uKey.value.copy(key);
    uniforms.uLights.value.set(lights[0], lights[1], time, 0);
    uniforms.uRayFrom.value.copy(camera.position);
    // Follow the pointer with a little weight, and let go gently.
    if (sight) aim.lerp(sight, uniforms.uPush.value < 0.02 ? 1 : 1 - Math.exp(-dt * 11)).normalize();
    uniforms.uRayTo.value.copy(camera.position).add(aim);
    uniforms.uPush.value = THREE.MathUtils.damp(uniforms.uPush.value, sight ? 1 : 0, sight ? 5 : 2.2, dt);
  }
  function dispose() {
    geometry.dispose();
    material.dispose();
  }
  return { mesh, update, dispose };
}
