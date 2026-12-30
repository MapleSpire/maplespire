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
  const ink = '#040917', ice = '#f1ffff', cyan = '#18fcff', gold = '#ffed0b', pink = '#ff175b';
  const fill = (color: string, path: string) => {
    ctx.fillStyle = color;
    ctx.fill(new Path2D(path));
  };
  const line = (color: string, width: number, path: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke(new Path2D(path));
  };
  const oval = (color: string, x: number, y: number, rx: number, ry = rx) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  const word = (text: string, y: number, size: number, color: string, width = 210) => {
    ctx.save();
    ctx.translate(128, y);
    ctx.font = '900 ' + size + 'px Arial, sans-serif';
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.transform(width / ctx.measureText(text).width, 0, -.13, 1, -size * .05, 0);
    ctx.fillText(text, 0, 0);
    ctx.restore();
  };

  function fox() {
    for (const direction of [1, -1]) {
      ctx.save();
      ctx.translate(128, 0);
      ctx.scale(direction, 1);
      fill(ink, 'M-2 119 40 123 108 54 105 198 88 249 0 318Z');
      fill(ice, 'M-1 128 42 135 99 72 97 181 76 240 0 308Z');
      fill(pink, 'M58 139 92 99 84 165Z M0 134 28 166 0 202 10 167Z M9 294 75 224 60 248Z');
      fill(ink, 'M12 229 87 177 67 216 35 236Z M0 254 21 254 0 277Z');
      fill(gold, 'M27 225 68 198 53 221Z');
      line(pink, 8, 'M32 161 53 174 79 160 M23 244 47 238');
      ctx.restore();
    }
  }
  function charge() {
    ctx.translate(128, 163);
    ctx.rotate(.31);
    fill(ink, 'M-51 -117H51L60 -97V102L49 122H-49L-60 102V-97Z');
    fill(cyan, 'M-43 -112H43L53 -94V99L44 115H-44L-53 99V-94Z');
    fill('#0084b7', 'M27 -110 48 -96V100L38 113H16Z');
    fill(ice, 'M-44 -92H-31V99H-44Z M-49 -116H49V-105H-49Z M-49 111H49V119H-49Z');
    fill(ink, 'M-53 -51 53 -91V54L-53 96Z');
    fill(gold, 'M-9 -60H35L5 -10H38L-30 71 -10 14H-41Z');
    line(ice, 5, 'M-48 97H36 M-43 -89 12 -108');
  }
  function iris() {
    fill(ice, 'M5 185Q125 34 251 185Q125 324 5 185Z');
    oval(ink, 128, 183, 72);
    oval(cyan, 128, 183, 58);
    oval('#5a38ff', 128, 183, 43);
    oval(ink, 128, 183, 30);
    oval(ice, 149, 163, 14);
    line(cyan, 10, 'M17 144Q129 14 239 144 M17 222Q129 352 239 222 M128 45V8 M128 310V348');
  }
  function ramen() {
    line(ink, 19, 'M82 119 240 49 M88 122 253 89');
    line(ice, 9, 'M82 119 240 49 M88 122 253 89');
    for (let i = 0; i < 4; i++) {
      ctx.save();
      ctx.translate(90 + i * 16, -i * 3);
      line(gold, 9, 'M0 112C-17 150 19 151 0 203');
      ctx.restore();
    }
    fill(ink, 'M5 181H251Q240 290 128 295Q22 289 5 181Z');
    fill('#ff352a', 'M18 202H238Q209 280 128 280Q48 280 18 202Z');
    line(ice, 12, 'M5 184H250 M81 293H175');
    line(gold, 9, 'M40 216H215 M65 237H111 M144 237H190');
    oval(ice, 128, 236, 24);
    oval('#ff352a', 128, 236, 13);
  }

  const campaigns = [
    ['KITSU', 'SYNTH // 09', pink, '#670333', fox],
    ['VOLT', 'OVERDRIVE', cyan, '#00448b', charge],
    ['IRIS', 'OPTICS  /  24', '#bd66ff', '#3a067f', iris],
    ['RAMEN', 'NIGHT  BAR', '#ff7d14', '#880f15', ramen],
  ] as const;
  campaigns.forEach(([name, slogan, light, mid, product], i) => {
    ctx.save();
    ctx.translate(i * 256, 0);
    const gradient = ctx.createLinearGradient(0, 0, 0, 512);
    gradient.addColorStop(0, mid);
    gradient.addColorStop(.59, ink);
    gradient.addColorStop(1, mid);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 256, 512);
    oval(light, 128, 187, 107);
    for (let k = 0; k < 8; k++) {
      ctx.fillStyle = mid;
      ctx.fillRect(0, 183 + k * 17, 256, 3 + k);
    }
    line(light, 6, 'M4 85V5H109 M149 507H251V420 M5 432V506H49 M251 66V6H201');
    for (let k = 0; k < 7; k++) line(ice, 6, 'M' + (25 + k * 13) + ' 39l10 -15');
    word(name, 406, 105, i === 1 ? gold : ice, 221);
    word(slogan, 453, 31, i === 2 ? cyan : light, 178);
    line(light, 5, 'M18 319H238 M32 474H224');
    ctx.translate(0, 512);
    ctx.beginPath();
    ctx.rect(0, 0, 256, 512);
    ctx.clip();
    product();
    ctx.restore();
  });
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
void main() {
  float layer = float(gl_InstanceID % 2);
  float clock = uLights.z + aBoard.w * 13.;
  float width = aBoard.x;
  float along = dot(aAnchor.xz, uView.xy);
  float power = manner(swept(length(aAnchor.xz))).z;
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
  gl_FragColor = vec4(light * opacity + glow * vArt.w, opacity * (.69 + layer * .24));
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
