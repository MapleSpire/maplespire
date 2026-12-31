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
import { drawNeonSign } from '../../../skins/neonSigns';

export type Billboard = {
  x: number; z: number; top: number; yaw: number; width: number; offset: number;
  campaign: number; phase: number;
};

// Four original campaigns. The top row sits on the glass, the bottom row
// projects out from it. This atlas is uploaded once, never redrawn per frame.
function artwork() {
  const sheet = document.createElement('canvas');
  sheet.width = sheet.height = 1024;
  const ctx = sheet.getContext('2d')!;
  for (const i of [0, 1, 2, 3] as const) {
    drawNeonSign(ctx, i, true);
    ctx.translate(256, 0);
  }
  const texture = new THREE.CanvasTexture(sheet);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

const vertexShader = /* glsl */`
${moodUniforms}
uniform vec4 uView, uLights;
attribute vec4 aAnchor, aBoard;
varying vec2 vUv;
varying vec4 vArt;
varying float vDay;
void main() {
  float layer = float(gl_InstanceID % 2);
  float clock = uLights.z + aBoard.w * 13.;
  float width = aBoard.x;
  float along = dot(aAnchor.xz, uView.xy);
  vec4 style = manner(swept(length(aAnchor.xz)));
  float power = style.z;
  vDay = 1. - style.x;
  float yaw = aAnchor.w;
  vec3 normalOut = vec3(sin(yaw), 0., cos(yaw));
  vec3 right = vec3(normalOut.z, 0., -normalOut.x);
  // A second sheet of light floats just beyond the emitter.
  vec3 p = aAnchor.xyz + normalOut * (aBoard.y + layer * (.21 + .065 * sin(clock * 2.1)));
  vec2 local = position.xy * 1.25;
  vUv = local + .5;
  p += right * width * local.x;
  p.y += width * ((local.y - .5) * 1.96 + .05 + layer * (.047 * sin(clock * 2.6) + .056));
  p.y -= 14. * (1. - smoothstep(-12., 4., along)) + (1. - power) * 24.;
  vArt = vec4(aBoard.z, layer, clock, power * (1. - .66 * smoothstep(13., 26., length(aAnchor.xz))));
  gl_Position = power > .001 && along > -14. ? projectionMatrix * viewMatrix * vec4(p, 1.) : vec4(2., 2., 2., 1.);
}
`;

const fragmentShader = /* glsl */`
uniform sampler2D uArt;
varying vec2 vUv;
varying vec4 vArt;
varying float vDay;
void main() {
  float id = vArt.x, layer = vArt.y, t = vArt.z;
  vec2 uv = vUv;
  vec3 neon = id < .5 ? vec3(1., .004, .14) : id < 1.5 ? vec3(.002, .81, 1.)
    : id < 2.5 ? vec3(.48, .04, 1.) : vec3(1., .22, .005);
  // The print and the projected product share a moving bar of light.
  float beam = fract(.27 * t) * 1.4 - .2;
  float scan = exp(-abs(uv.y - beam) * 37.);
  float slip = smoothstep(.9, 1., sin(t * 1.5)) * sin(floor(uv.y * 26.) * 31. + floor(t * 14.));
  uv.x += .024 * slip;
  // Individual spots run off the same clock as the cars and pause button.
  vec3 extra = vec3(0.);
  if (layer > .5) {
    if (id < .5) {
      // A pair of laser glints trace the fox's eyes.
      vec2 eye = vec2(abs(uv.x - .5) - .18, uv.y - .58);
      extra = vec3(3., 1.6, .08) * exp(-length(eye * vec2(7., 110.))) * pow(max(0., sin(t * 2.4)), 4.);
    } else if (id < 1.5) {
      // The can rocks as its charge rises.
      vec2 q = (uv - vec2(.5, .68)) * vec2(1., 2.);
      float a = .17 * sin(t * 2.);
      uv = vec2(.5, .68) + mat2(cos(a), sin(a), -sin(a), cos(a)) * q * vec2(1., .5);
    } else if (id < 2.5) {
      // A scanning pupil and a quick eyelid closure.
      float blink = .9 * smoothstep(.97, 1., cos(t * 1.53));
      vec2 eye = vec2(.5, .642);
      uv.y = eye.y + (uv.y - eye.y) / (1. - blink);
      float radius = length((uv - eye) * vec2(1., 2.));
      uv.x += .076 * sin(t * 2.) * (1. - smoothstep(.12, .28, radius));
    } else {
      // Steam drifts up from the bowl.
      float h = clamp((uv.y - .63) * 3.3, 0., 1.);
      vec2 steam = vec2(uv.x - .26, uv.x - .7) + h * .072 * sin(vec2(0., 1.7) + h * 10. - t * 4.);
      extra = vec3(1.6, .85, .53) * sin(3.14159 * h) * exp(-min(abs(steam.x), abs(steam.y)) * 22.);
    }
  }
  vec2 edge = abs(uv - .5) - .5;
  float cover = 1. - smoothstep(-.006, .002, max(edge.x, edge.y));
  vec2 cell = vec2(id, 1. - layer);
  vec2 at = (clamp(uv, .016, .984) + cell) * vec2(.25, .5);
  vec4 art = texture2D(uArt, at);
  vec3 halo = neon * (.19 + .3 * scan) * exp(-length(max(edge, 0.) * vec2(21., 42.)));
  float stripes = .84 + .16 * sin(uv.y * 285. + t * 4.) * (1. - smoothstep(.008, .022, fwidth(uv.y)));
  float opacity = cover * art.a * vArt.w;
  vec3 light = art.rgb * (1.72 + 1.14 * layer + scan * 2.2) * stripes;
  light += neon * (scan * .74 + .035 * sin(t * 2.) + .04);
  vec3 glow = mix(halo, extra, layer);
  // In sunlight the backing of the sign is opaque. Keep its floating
  // hologram translucent, with less glare than at night.
  float alpha = mix(.69 + layer * .24, .98, vDay);
  gl_FragColor = vec4((light * opacity + glow * vArt.w) * (1. - .38 * vDay), opacity * alpha);
}
`;

export function createBillboards(shared: Record<string, THREE.IUniform>, signs: Billboard[]) {
  const geometry = new THREE.InstancedBufferGeometry(), plane = new THREE.PlaneGeometry();
  geometry.setIndex(plane.index);
  geometry.setAttribute('position', plane.attributes.position);
  const anchors: number[] = [], panels: number[] = [];
  for (const { x, top, z, yaw, width, offset, campaign, phase } of signs) {
    anchors.push(x, top, z, yaw);
    panels.push(width, offset, campaign, phase);
  }
  geometry.instanceCount = 2 * signs.length;
  geometry.setAttribute('aAnchor', new THREE.InstancedBufferAttribute(new Float32Array(anchors), 4, false, 2));
  geometry.setAttribute('aBoard', new THREE.InstancedBufferAttribute(new Float32Array(panels), 4, false, 2));
  const uArt = { value: null as THREE.Texture | null };
  const mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
    uniforms: { ...shared, uArt }, vertexShader, fragmentShader,
    transparent: true, premultipliedAlpha: true, depthWrite: false,
  }));
  mesh.name = 'Neon City holograms';
  mesh.frustumCulled = false;
  mesh.onBeforeRender = () => { uArt.value ??= artwork(); };
  return { mesh, dispose() { uArt.value?.dispose(); } };
}
