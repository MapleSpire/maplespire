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
import { moodUniforms } from '../glsl';

// Lanes occupy the gaps between the first three rings of buildings.
// Cars in one lane take the same time per lap, so they never catch up.
const lanes = [
  { radius: 9.96, count: 5, speed: -3.65, height: 1.82 },
  { radius: 15.55, count: 7, speed: 4.7, height: 2.35 },
  { radius: 21.1, count: 9, speed: -5.9, height: 3.03 },
];
export const flightRadii = lanes.map(lane => lane.radius);

const routes = lanes.map(({ radius, count, speed, height }, lane) =>
  Array.from({ length: count }, (_, i) => ({
    radius, speed, angle: (i + .24 * Math.sin(i * 4.2) + .53 * lane) * Math.PI * 2 / count,
    altitude: height + Math.sin(i * 2.6 + lane) * 1.28,
  })));

function part(shape: THREE.BufferGeometry, kind: number) {
  const piece = shape.index ? shape.toNonIndexed() : shape;
  piece.setAttribute('aPart', new THREE.Float32BufferAttribute(new Float32Array(piece.attributes.position.count).fill(kind), 1));
  return piece;
}

// The nose points along +X. A raked canopy, split tail, armoured sills
// and four ducted thrusters make the silhouette legible from above.
function vehicle() {
  const box = (kind: number, x: number, y: number, z: number, w: number, h: number, d: number) =>
    part(new THREE.BoxGeometry(w, h, d).translate(x, y, z), kind);
  const canopy = new THREE.BoxGeometry(1.32, .29, .69);
  const vertices = canopy.attributes.position;
  for (let i = 0; i < vertices.count; i++) {
    if (vertices.getY(i) > 0) {
      vertices.setX(i, vertices.getX(i) * .53 - .12);
      vertices.setZ(i, vertices.getZ(i) * .84);
    }
  }
  canopy.computeVertexNormals();
  const parts = [
    box(2, -.02, -.12, 0, 1.85, .16, .74),
    box(0, 0, .006, 0, 2, .2, .78),
    part(canopy.translate(-.05, .244, 0), 1),
    box(0, -.17, .39, 0, .73, .05, .61),
    box(6, -.18, .443, 0, .14, .072, .35),
    box(2, .776, .114, 0, .28, .02, .19),
    box(2, -.92, .17, 0, .11, .09, .93),
    box(4, -1.012, .035, 0, .04, .074, .72),
    box(2, 1.008, 0, 0, .03, .11, .76),
  ];
  for (const sign of [-1, 1]) {
    parts.push(
      box(0, -.06, .225, sign * .319, .073, .32, .032),
      box(3, 1.027, .038, sign * .25, .032, .078, .222),
      box(5, 0, -.058, sign * .4, 1.94, .04, .028),
      box(5, -.606, .11, sign * .415, .044, .02, .165),
      box(2, .615, .11, sign * .415, .044, .02, .165),
      box(2, -.91, .09, sign * .3, .09, .18, .04),
    );
    for (const x of [-.64, .64]) {
      const z = sign * .395;
      parts.push(
        box(2, x, -.048, z, .47, .209, .212),
        box(0, x, .058, z, .39, .1, .223),
        box(5, x, -.162, z, .38, .06, .18),
      );
    }
  }
  return mergeGeometries(parts);
}

// Pairs of curved tail streaks, headlamp beams and the short vertical
// columns of light below the lift fans. They share the car's flight data.
function lights() {
  const quads: THREE.BufferGeometry[] = [];
  for (const z of [-.29, .29]) {
    quads.push(
      part(new THREE.PlaneGeometry(2.6, .32, 8).translate(-2.3, .035, z), 0),
      part(new THREE.PlaneGeometry(1.55, .44).rotateX(-Math.PI / 2).translate(1.8, .04, z), 1),
    );
    for (const x of [-.64, .64]) {
      quads.push(part(new THREE.PlaneGeometry(.46, .58).translate(x, -.48, z * 1.36), 2));
    }
  }
  return mergeGeometries(quads);
}

const vertexShader = /* glsl */`
${moodUniforms}
uniform vec4 uLights, uView;
attribute vec4 aFlight, aPaint;
attribute float aPart;
varying vec3 vPaint, vNormal;
varying vec2 vUv;
varying float vPart, vPower;
void main() {
  float radius = aFlight.x, speed = aFlight.y, signX = sign(speed);
  float scale = aPaint.w;
  float yaw = aFlight.z + uLights.z * speed / radius;
  vec3 local = position;
  float behind = 0.;
  #ifdef TRAILS
    if (aPart < .5) {
      // Sample the actual wake along the bend, instead of extending a
      // straight line through the next tower.
      behind = (local.x + 1.) * scale;
      local.x = -1.;
    }
  #endif
  float a = yaw + behind * signX / radius;
  vec3 radial = vec3(sin(a), 0., cos(a));
  float along = dot(radial.xz, uView.xy) * radius;
  float pass = manner(swept(radius)).z;
  float visible = dot(vec2(sin(yaw), cos(yaw)), uView.xy) * radius;
  float power = smoothstep(.1, .98, pass) * smoothstep(-9., -3., visible);
  float wave = 2. * a + aFlight.z;
  vec3 centre = radial * radius;
  centre.y = aFlight.w + .65 * sin(wave) - 3.4 * (1. - smoothstep(-10., 1., along));
  vec3 forward = normalize(vec3(radial.z, 1.3 * cos(wave) / radius, -radial.x)) * signX;
  vec3 side = radial * signX;
  vec3 up = cross(side, forward);
  float bank = -.13 * signX + .05 * sin(wave);
  mat3 axes = mat3(forward, up * cos(bank) + side * sin(bank), side * cos(bank) - up * sin(bank));
  vec3 p = centre + axes * local * scale * smoothstep(.0, .55, pass);
  vNormal = axes * normal;
  vPaint = aPaint.rgb;
  vPart = aPart;
  vUv = uv;
  vPower = power;
  gl_Position = power > .001 ? projectionMatrix * viewMatrix * vec4(p, 1.) : vec4(2., 2., 2., 1.);
}
`;

const bodyShader = /* glsl */`
varying vec3 vPaint, vNormal;
varying float vPart, vPower;
void main() {
  float light = .37 + .9 * max(0., dot(normalize(vNormal), normalize(vec3(.3, 1., .47))));
  vec3 paint = vPaint * light;
  if (vPart > .5) paint = vec3(.008, .042, .084) + vec3(.04, .28, .42) * pow(max(0., vNormal.y), 4.);
  if (vPart > 1.5) paint = vec3(.012, .024, .038);
  if (vPart > 2.5) paint = vec3(6., 9., 10.);
  if (vPart > 3.5) paint = vec3(9., .055, .12);
  if (vPart > 4.5) paint = vec3(.02, 4.3, 6.);
  if (vPart > 5.5) paint = vPaint.r > .8 && vPaint.g > .42 && vPaint.b < .1
    ? vec3(4.3, 2.7, .04) : vec3(.02, .24, .36);
  gl_FragColor = vec4(mix(vec3(.004, .013, .018), paint, vPower), 1.);
}
`;
const lightShader = /* glsl */`
varying vec2 vUv;
varying float vPart, vPower;
void main() {
  // Multisampling extrapolates at the outline. Clamp before fractional
  // powers so a negative sample cannot poison the bloom chain.
  vec2 uv = clamp(vUv, 0., 1.);
  float along = uv.x, across = abs(uv.y - .5);
  vec3 light;
  if (vPart < .5) {
    light = vec3(5., .015, .07) * along * along * exp(-across * 8.);
  } else if (vPart < 1.5) {
    light = vec3(1.28, 2.4, 2.68) * pow(1. - along, 1.9) * (1. - smoothstep(.01, .14 + .36 * along, across));
  } else {
    light = vec3(.01, 3., 5.) * pow(uv.y, 2.3) * (1. - smoothstep(.0, .5, abs(uv.x - .5)));
  }
  gl_FragColor = vec4(light * vPower, .0);
}
`;

export function createAirTraffic(uniforms: Record<string, THREE.IUniform>) {
  const flight: number[] = [], paint: number[] = [];
  const colors = [0xffc400, 0xebeefa, 0xf31a41, 0x00e2ff, 0xffdd13, 0x809eb2];
  routes.forEach((route, lane) => {
    route.forEach(({ radius, speed, angle, altitude }, i) => {
      flight.push(radius, speed, angle, altitude);
      const color = new THREE.Color(colors[(i + lane * 3) % colors.length]);
      paint.push(color.r, color.g, color.b, 1 - .077 * lane - .08 * (i % 2));
    });
  });
  const path = new THREE.InstancedBufferAttribute(new Float32Array(flight), 4);
  const tint = new THREE.InstancedBufferAttribute(new Float32Array(paint), 4);
  function batch(base: THREE.BufferGeometry, glow: boolean) {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(base.index);
    for (const [key, attr] of Object.entries(base.attributes)) geometry.setAttribute(key, attr);
    geometry.setAttribute('aFlight', path);
    geometry.setAttribute('aPaint', tint);
    geometry.instanceCount = flight.length / 4;
    const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      uniforms, vertexShader, fragmentShader: glow ? lightShader : bodyShader,
      ...(glow ? {
        defines: { TRAILS: 1 }, depthWrite: false, side: THREE.DoubleSide,
        transparent: true, forceSinglePass: true, blending: THREE.AdditiveBlending, premultipliedAlpha: true,
      } : {}),
    }));
    mesh.name = glow ? 'Neon City light trails' : 'Neon City air traffic';
    mesh.frustumCulled = false;
    return mesh;
  }
  return { cars: batch(vehicle(), false), trails: batch(lights(), true) };
}
