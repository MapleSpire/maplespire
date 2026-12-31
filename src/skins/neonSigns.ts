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

/** Original signs shared by the two views. A 2D sign is 256 × 512.
 * The WebGL atlas puts its hologram in a second row for parallax. */
export function drawNeonSign(ctx: CanvasRenderingContext2D, index: 0 | 1 | 2 | 3, separate = false) {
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
  const [name, slogan, light, mid, product] = campaigns[index];
  ctx.save();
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
  word(name, 406, 105, index === 1 ? gold : ice, 221);
  word(slogan, 453, 31, index === 2 ? cyan : light, 178);
  line(light, 5, 'M18 319H238 M32 474H224');
  if (separate) ctx.translate(0, 512);
  ctx.beginPath();
  ctx.rect(0, 0, 256, 512);
  ctx.clip();
  product();
  ctx.restore();
}
