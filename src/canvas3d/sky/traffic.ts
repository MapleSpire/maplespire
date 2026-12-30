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
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { paintFragment } from './land';
import { reflectionLayer } from './neon/wetStreet';

// Small cars go round the block in both directions, on the right-hand side.
// They switch their lights on at dusk.
const laneOffset = 0.145;

// A lap along a rectangle with rounded corners, clockwise seen from above.
export function lap(distance: number, halfX: number, halfZ: number, radius: number) {
  const sides = [2 * (halfX - radius), 2 * (halfZ - radius)], arc = Math.PI / 2 * radius;
  const length = 2 * (sides[0] + sides[1]) + 4 * arc;
  let s = THREE.MathUtils.euclideanModulo(distance, length);
  let quarter = 0;
  while (quarter < 3 && s >= sides[quarter % 2] + arc) s -= sides[quarter++ % 2] + arc;
  const side = sides[quarter % 2];
  // the first quarter runs along the far edge, each next one is turned by 90 degrees
  const [a, b] = quarter % 2 ? [halfZ, halfX] : [halfX, halfZ];
  let x: number, z: number, heading: number;
  if (s < side) [x, z, heading] = [radius - a + s, -b, 0];
  else {
    heading = (s - side) / radius;
    x = a - radius + Math.sin(heading) * radius;
    z = -b + radius - Math.cos(heading) * radius;
  }
  const turn = quarter * Math.PI / 2, c = Math.round(Math.cos(turn)), n = Math.round(Math.sin(turn));
  return { x: x * c - z * n, z: x * n + z * c, heading: heading + turn, length };
}

function part(geometry: THREE.BufferGeometry, kind: number) {
  const shape = geometry.index ? geometry.toNonIndexed() : geometry;
  shape.deleteAttribute('uv');
  shape.setAttribute('aPart', new THREE.BufferAttribute(new Float32Array(shape.attributes.position.count).fill(kind), 1));
  return shape;
}
const block = (kind: number, x: number, y: number, z: number, w: number, h: number, d: number) =>
  part(new THREE.BoxGeometry(w, h, d).translate(x, y, z), kind);

function carShape() {
  return mergeGeometries([
    part(new RoundedBoxGeometry(0.47, 0.12, 0.2, 2, 0.036).translate(0, 0.105, 0), 0),
    part(new RoundedBoxGeometry(0.27, 0.1, 0.168, 2, 0.03).translate(-0.02, 0.18, 0), 1),
    block(0, -0.025, 0.23, 0, 0.2, 0.022, 0.15),
    ...[-0.145, 0.145].map(x => block(2, x, 0.055, 0, 0.088, 0.085, 0.206)),
    ...[-0.062, 0.062].map(z => block(3, 0.234, 0.108, z, 0.012, 0.03, 0.044)),
    ...[-0.066, 0.066].map(z => block(4, -0.234, 0.115, z, 0.012, 0.026, 0.044)),
  ]);
}

const vertexShader = /* glsl */`
attribute float aPart;
attribute vec3 aStudio, aNeon, aRetro;
varying vec3 vPlace, vPaint, vStudio, vNeon, vRetro, vNormalWorld;
varying float vLight;
uniform vec4 uPlace; // centre of the board and size of one unit of the landscape
void main() {
  mat4 place = modelMatrix * instanceMatrix;
  vec4 p = place * vec4(position, 1.0);
  vPlace = (p.xyz - uPlace.xyz) / uPlace.w;
  vNormalWorld = normalize(mat3(place) * normal);
  vStudio = aStudio; vNeon = aNeon; vRetro = aRetro;
  vPaint = vec3(0.0);
  vLight = aPart;
  gl_Position = projectionMatrix * viewMatrix * p;
}
`;
const fragmentShader = /* glsl */`
${paintFragment}
varying vec3 vStudio, vNeon, vRetro, vNormalWorld;
void main() {
  float s = swept(length(vPlace.xz));
  vec4 style = manner(s);
  vec3 body = vStudio * (1.0 - style.z - style.w) + vNeon * style.z + vRetro * style.w;
  int kind = int(vLight + 0.5);
  vec3 paint = kind == 0 ? body : kind == 1 ? vec3(0.05, 0.09, 0.12) : kind == 2 ? vec3(0.05, 0.05, 0.06)
    : kind == 3 ? vec3(0.95, 0.9, 0.78) : vec3(0.62, 0.04, 0.03);
  vec3 c = shine(paint, normalize(vNormalWorld), s);
  if (kind == 3) c += mix(vec3(3.4, 2.7, 1.7), vec3(1.6, 3.2, 3.8), style.z) * style.x;
  if (kind == 4) c += vec3(3.0, 0.2, 0.12) * style.x;
  gl_FragColor = vec4(c, 1.0);
}
`;

const beamVertex = /* glsl */`
varying vec2 vBeam;
varying vec3 vPlace;
uniform vec4 uPlace;
void main() {
  vBeam = vec2(uv.x - float(position.x < 0.), uv.y);
  vec4 p = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vPlace = (p.xyz - uPlace.xyz) / uPlace.w;
  gl_Position = projectionMatrix * viewMatrix * p;
}
`;
const beamFragment = /* glsl */`
${paintFragment}
varying vec2 vBeam;
void main() {
  vec4 style = manner(swept(length(vPlace.xz)));
  // The short, paired pools under the rear lights turn with the car.
  if (vBeam.x < 0.) {
    float line = abs(abs(vBeam.y - .5) - .16);
    float wet = (.28 + .72 * exp(-line * 19.)) * (1. - smoothstep(.25, .5, line));
    wet *= (1. - smoothstep(.01, 1., -vBeam.x)) * smoothstep(0., .11, -vBeam.x);
    gl_FragColor = vec4(vec3(1., .014, .042) * wet * style.z * .93, 0.);
    return;
  }
  // multisampling reads a little outside of the quad, where pow() has no value
  float along = clamp(vBeam.x, 0.0, 1.0), across = abs(vBeam.y - 0.5) * 2.0;
  float cone = smoothstep(0.3 + 0.7 * along, 0.0, across) * pow(1.0 - along, 1.7) * smoothstep(0.0, 0.05, along);
  gl_FragColor = vec4(mix(vec3(1.0, 0.74, 0.42), vec3(0.4, 0.85, 1.0), style.z) * cone * style.x * 0.62, 0.0);
}
`;

const paints = {
  aStudio: ['#c8532d', '#fff9ed', '#446778', '#e2a13f', '#6f8f6c', '#d9c3a8'],
  aNeon: ['#fe1038', '#d1fbff', '#fcee0a', '#00f0ff', '#435565', '#ffc213'],
  aRetro: ['#ec5656', '#fff6cc', '#1b57a6', '#ffb72f', '#1fb377', '#fedc70'],
};

/** Cars on a ring street. `half` is the centre line of the street, in units of
 * the street itself; the caller scales and places `root`. */
export function createTraffic(shared: Record<string, THREE.IUniform>, half: { x: number; z: number }) {
  // as dense as on the site: twelve cars for a street of 47 units
  const count = 2 * Math.min(24, Math.max(3, Math.round((half.x + half.z) / 2)));
  const root = new THREE.Group();
  const uniforms = {
    ...shared,
    uPlace: { value: new THREE.Vector4(0, 0, 0, 1) },
    uKey: { value: new THREE.Vector3(0, 1, 0) }, uLights: { value: new THREE.Vector4(2.5, 1.4, 0, 0) },
  };
  const shape = carShape();
  for (const [name, colors] of Object.entries(paints)) {
    const data = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const { r, g, b } = new THREE.Color(colors[(i * 5) % colors.length]);
      data.set([r, g, b], i * 3);
    }
    shape.setAttribute(name, new THREE.InstancedBufferAttribute(data, 3));
  }
  const cars = new THREE.InstancedMesh(shape, new THREE.ShaderMaterial({ vertexShader, fragmentShader, uniforms }), count);
  cars.layers.enable(reflectionLayer);
  const beams = new THREE.InstancedMesh(
    mergeGeometries([
      new THREE.PlaneGeometry(1.25, 0.62).rotateX(-Math.PI / 2).translate(0.86, 0.034, 0),
      new THREE.PlaneGeometry(.55, .4).rotateX(-Math.PI / 2).translate(-.5, .034, 0),
    ]),
    new THREE.ShaderMaterial({
      vertexShader: beamVertex, fragmentShader: beamFragment, uniforms, transparent: true, depthWrite: false,
      // Add light and keep the coverage of the street underneath.
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor,
    }), count);
  cars.frustumCulled = beams.frustumCulled = false;
  root.add(cars, beams);

  const matrix = new THREE.Matrix4(), turn = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const position = new THREE.Vector3(), scale = new THREE.Vector3();
  function update({ time, key, lights, amount, night, place }: { place: THREE.Vector4; time: number; key: THREE.Vector3; lights: [number, number]; amount: number; night: number }) {
    root.visible = amount > 0.01;
    if (!root.visible) return;
    beams.visible = night > 0.05;
    uniforms.uKey.value.copy(key);
    uniforms.uPlace.value.copy(place);
    uniforms.uLights.value.set(lights[0], lights[1], time, 0);
    for (let i = 0; i < count; i++) {
      // Clockwise traffic keeps to the inner lane, so that both keep right.
      const outer = i % 2, lane = outer ? laneOffset : -laneOffset, radius = outer ? 0.44 : 0.32;
      const { length } = lap(0, half.x + lane, half.z + lane, radius);
      const n = (i - outer) / 2, queue = count / 2;
      const s = time * (outer ? 0.62 : 0.54) + (n + 0.32 * Math.sin(n * 7.1 + outer)) / queue * length + 0.35 * Math.sin(time * 0.23 + i * 1.7);
      const spot = lap(outer ? -s : s, half.x + lane, half.z + lane, radius);
      turn.setFromAxisAngle(up, -spot.heading + (outer ? Math.PI : 0));
      const van = i % 5 === 3;
      scale.set(van ? 1.16 : 1, van ? 1.28 : 1, van ? 1.06 : 1).multiplyScalar(amount);
      matrix.compose(position.set(spot.x, 0, spot.z), turn, scale);
      cars.setMatrixAt(i, matrix);
      beams.setMatrixAt(i, matrix);
    }
    cars.instanceMatrix.needsUpdate = beams.instanceMatrix.needsUpdate = true;
  }
  function dispose() {
    for (const mesh of [cars, beams]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
      mesh.dispose();
    }
  }
  return { root, update, dispose };
}
