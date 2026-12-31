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

// The mirror sees lit windows, lamps and moving cars. The street itself
// must never sample the texture we are currently writing to.
export const reflectionLayer = 1;


// Reflect the eye, then invert its local up axis to keep a right-handed
// camera. The offset of the board within the viewport must flip as well.
export function reflectCamera(eye: THREE.PerspectiveCamera, mirror: THREE.PerspectiveCamera, roadHeight: number) {
  mirror.position.copy(eye.position);
  mirror.position.y = 2 * roadHeight - eye.position.y;
  const { x, y, z, w } = eye.quaternion;
  mirror.quaternion.set(-x, y, -z, w);
  mirror.projectionMatrix.copy(eye.projectionMatrix);
  mirror.projectionMatrix.elements[9] *= -1;
  mirror.projectionMatrixInverse.copy(mirror.projectionMatrix).invert();
  mirror.updateMatrixWorld();
}

export function streetUniforms() {
  return {
    tReflection: { value: null as THREE.Texture | null },
    tAsphalt: { value: null as THREE.Texture | null },
    uWet: { value: new THREE.Vector3() },
    uReflecting: { value: false },
  };
}
type MirrorRenderer = Pick<THREE.WebGLRenderer, 'setRenderTarget' | 'clear' | 'render'> & {
  shadowMap?: { needsUpdate: boolean };
};

export function createStreetMirror(tile: THREE.Texture, maxSide: number) {
  const camera = new THREE.PerspectiveCamera();
  camera.layers.set(reflectionLayer);
  const uniforms = streetUniforms();
  uniforms.tAsphalt.value = tile;
  let target: THREE.WebGLRenderTarget | undefined;

  // The calling stage owns the render target switch. Do not consume a
  // pending shadow update on a camera that only sees the luminous pieces.
  function draw(renderer: MirrorRenderer, scene: THREE.Scene, eye: THREE.PerspectiveCamera,
    width: number, height: number, roadHeight: number, amount: number) {
    uniforms.uWet.value.set(1 / width, 1 / height, amount);
    if (amount <= .001) return;
    target ??= new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    const scale = Math.min(.65, maxSide / Math.max(width, height));
    target.setSize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    reflectCamera(eye, camera, roadHeight);
    const shadows = renderer.shadowMap;
    const pending = shadows?.needsUpdate;
    if (shadows) shadows.needsUpdate = false;
    // The district batches windows and asphalt in the same material.
    // Disconnect its sampler while the mirror is the active target.
    uniforms.tReflection.value = null;
    uniforms.uReflecting.value = true;
    try {
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, camera);
    } finally {
      uniforms.uReflecting.value = false;
      uniforms.tReflection.value = target.texture;
      if (shadows && pending !== undefined) shadows.needsUpdate = pending;
    }
  }
  return { uniforms, draw, dispose() { target?.dispose(); } };
}

// The broad puddles stay anchored to the ground. Small impacts travel
// outwards, bending the reflected image as each ring passes under it.
export const wetSurface = /* glsl */`
uniform sampler2D tReflection, tAsphalt;
uniform vec3 uWet; // viewport texel, amount

vec3 wetSurface(vec3 paint, float facing, float gloss, float day) {
  vec2 p = vPlace.xz;
  vec4 film = texture2D(tAsphalt, p * .145);
  float puddle = smoothstep(.24, .76, film.g + .25 * (film.a - .5));
  vec2 cell = p * 3.46;
  vec3 seed = fract(floor(cell).xyx * vec3(.1031, .103, .0973));
  seed += dot(seed, seed.yzx + 33.33);
  seed = fract((seed.xxy + seed.yzz) * seed.zyx);
  vec2 offset = fract(cell) - .31 - .38 * seed.xy;
  float r = length(offset);
  float t = min(1., 4.7 * fract(uTime * (.48 + seed.y * .53) + seed.z));
  float wave = (r - .30 * t) * 19.;
  float ring = exp(-wave * wave) * (1. - t);
  vec2 grit = texture2D(tAsphalt, p * .87 + vec2(.026, -.037) * uTime).ba - .5;
  vec2 jitter = grit * (1. - .56 * puddle) + .54 * ring * offset / max(r, .01);
  vec2 uv = gl_FragCoord.xy * uWet.xy;
  uv.y = 1. - uv.y;
  uv += jitter * vec2(.006, .018);
  // A wider lobe along the wet road breaks pin-sharp reflections into
  // short streaks while keeping the edges of the markings dry.
  vec2 lobe = vec2(0., .0022 + .0036 * (1. - puddle));
  vec3 image = texture2D(tReflection, uv).rgb * .32
    + (texture2D(tReflection, uv + lobe).rgb + texture2D(tReflection, uv - lobe).rgb) * .22
    + (texture2D(tReflection, uv + 2.6 * lobe).rgb + texture2D(tReflection, uv - 2.6 * lobe).rgb) * .12;
  float fresnel = .32 + .68 * (1. - clamp(facing, 0., 1.));
  float strength = (.32 + .62 * puddle) * fresnel * (.95 + grit.y * .6);
  vec3 sky = mix(vec3(.009, .042, .088), vec3(.08, .26, .34), day) * (.22 + .37 * film.b + ring);
  strength *= 1. + .64 * day * puddle;
  return .53 * paint + (image * gloss + sky) * strength + vec3(.03, .11, .18) * ring;
}
`;
