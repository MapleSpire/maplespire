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

const vertexShader = /* glsl */`
${moodUniforms}
uniform float uTime;
uniform vec4 uRain; // inverse render size, strength, camera distance in landscape units
uniform vec4 uPlace; // board centre and scale
attribute vec4 aDrop;
varying vec2 vStroke;
varying vec3 vLight;
void main() {
  // Individual terminal velocities, with the same crosswind for the
  // whole block. Positions stay in world space throughout an orbit.
  float speed = 10. + 6. * aDrop.w;
  float y = 14. - 24. * fract(aDrop.y + uTime * (speed / 24.));
  vec2 wind = vec2(.246 + .055 * sin(.73 * uTime), -.091);
  vec2 at = aDrop.xz + wind * y;
  vec3 p = vec3(at.x, y, at.y);
  float size = fract(71.7 * aDrop.w);
  float exposure = .014 + .016 * size;
  vec3 streak = vec3(wind.x, 1., wind.y) * speed * exposure;
  vec4 centre = viewMatrix * vec4(p * uPlace.w + uPlace.xyz, 1.);
  vec4 clip = projectionMatrix * centre;
  vec2 screen = .5 + .5 * clip.xy / max(.01, clip.w);
  float depth = -centre.z / uPlace.w;
  float near = 1. - smoothstep(4., 22., depth);
  float along = depth - uRain.w;
  float fade = smoothstep(3., 6., depth) * (1. - smoothstep(-2., 8., along));
  fade *= smoothstep(-10., -7., y) * (1. - smoothstep(11., 14., y));
  fade *= .38 + .62 * smoothstep(.03, .33, screen.y);
  float power = uRain.z * fade * manner(swept(length(at))).z;
  // A pixel-wide core at distance and a softer, brighter streak near
  // the eye. Keep the board quieter than the surrounding streets.
  float edge = smoothstep(.14, .48, length((screen - vec2(.5, .47)) * vec2(1.32, 1.)));
  float light = (.072 + .128 * near) * (.42 + size * size) * (.62 + .81 * edge);
  vec3 tintDrop = mix(vec3(.21, .65, 1.), vec3(.7, .93, 1.), aDrop.w);
  vLight = tintDrop * light * power;
  vStroke = uv * 2. - 1.;
  vec2 slope = (mat3(viewMatrix) * streak).xy;
  vec2 side = vec2(slope.y, -slope.x) / max(.001, length(slope));
  vec3 tip = p + streak * position.y;
  vec4 projected = projectionMatrix * viewMatrix * vec4(tip * uPlace.w + uPlace.xyz, 1.);
  projected.xy += side * vStroke.x * uRain.xy * (1.55 + 1.85 * near * size) * projected.w;
  gl_Position = power > .001 ? projected : vec4(2., 2., 2., 1.);
}
`;

const fragmentShader = /* glsl */`
varying vec2 vStroke;
varying vec3 vLight;
void main() {
  float core = 1. - smoothstep(.06, 1., abs(vStroke.x));
  float taper = smoothstep(-1., -.72, vStroke.y) * (1. - smoothstep(-.6, 1., vStroke.y));
  gl_FragColor = vec4(vLight * core * taper, 0.);
}
`;

// A single batch shares the board's depth buffer. The roof hides a drop
// behind it, while the drops closer to the lens can catch the light.
export function createRain(shared: Record<string, THREE.IUniform>, random: () => number, count: number) {
  const geometry = new THREE.InstancedBufferGeometry();
  const quad = new THREE.PlaneGeometry();
  geometry.setIndex(quad.index);
  geometry.setAttribute('position', quad.attributes.position);
  geometry.setAttribute('uv', quad.attributes.uv);
  const drops = new Float32Array(count * 4);
  for (let i = 0; i < drops.length; i += 4) {
    drops[i] = (random() - .5) * 40;
    drops[i + 1] = random();
    drops[i + 2] = (random() - .5) * 40;
    drops[i + 3] = random();
  }
  geometry.setAttribute('aDrop', new THREE.InstancedBufferAttribute(drops, 4));
  geometry.instanceCount = count;
  const uRain = { value: new THREE.Vector4() };
  const uPlace = { value: new THREE.Vector4(0, 0, 0, 1) };
  const material = new THREE.ShaderMaterial({
    vertexShader, fragmentShader, uniforms: { ...shared, uRain, uPlace },
    transparent: true, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Neon City rain';
  mesh.frustumCulled = false;
  mesh.renderOrder = 10;
  function update(width: number, height: number, amount: number, distance: number, center: { x: number; z: number }, scale: number) {
    mesh.visible = amount > .001;
    uRain.value.set(1 / width, 1 / height, amount, distance);
    uPlace.value.set(center.x, 0, center.z, scale);
  }
  function dispose() {
    mesh.removeFromParent();
    geometry.dispose();
    material.dispose();
  }
  return { mesh, update, dispose };
}
