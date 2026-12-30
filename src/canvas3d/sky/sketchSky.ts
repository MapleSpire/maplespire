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

// Each sheet is a slice of the same drawing, in fractions of the viewport.
// Crop unused rows, keeping enough overlap for the entire pointer travel.
// The sun barely moves, the pines pass the ridges and the clouds pass both.
export const sketchLayers = [
  { top: 0, bottom: 1, travel: .008 },      // sky and sun
  { top: .1, bottom: .68, travel: .021 },  // birds, wisps and mountains
  { top: .20, bottom: .75, travel: .034 }, // pine forest
  { top: .36, bottom: .94, travel: .047, clouds: 'far' },
  { top: .5, bottom: 1, travel: .066, clouds: 'near' },
];
// In units of travel, leave room for the pointer and the wind on each edge.
export const sketchMargin = { x: 1.3, y: .85 };

type Point = [number, number];
const turn = 2 * Math.PI;

function pen(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  ctx.lineJoin = ctx.lineCap = 'round';

  function stroke(points: Point[], ink: string, width: number, fill?: string | CanvasGradient) {
    ctx.beginPath();
    for (const [x, y] of points) ctx.lineTo(x, y);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    ctx.strokeStyle = ink;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function line(x: number, y: number, u: number, v: number, ink: string, width: number) {
    stroke([[x, y], [u, v]], ink, width);
  }

  function wash(top: number, bottom: number, ...colors: string[]) {
    const gradient = ctx.createLinearGradient(0, top, 0, bottom);
    colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
    return gradient;
  }

  function glow(x: number, y: number, radius: number, color: string) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, color);
    gradient.addColorStop(1, color.slice(0, 7) + '00');
    ctx.fillStyle = gradient;
    ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
  }

  return { ctx, stroke, line, wash, glow };
}

// Frame the sun and the flocks over the diagram, clear of the side panels.
// Keep painting to the edges of the canvas for the gaps around the panels.
export function drawSketchSky(w: number, h: number, left: number, span: number) {
  const sheets = sketchLayers.map(({ top, bottom }) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = Math.ceil(h * (bottom - top));
    const brush = pen(canvas);
    brush.ctx.setTransform(h / 1000, 0, 0, h / 1000, 0, -top * h);
    return brush;
  });
  let { ctx, stroke, line, wash, glow } = sheets[0];
  const width = 1000 * w / h;
  const frame = (x: number) => width * (left + span * x);
  const tall = width < 850;
  const inset = !tall && span < .94;
  let seed = 41019;
  const roll = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);

  ctx.fillStyle = wash(0, 1000, '#fae4bf', '#fff3d7', '#ffd496', '#ffc894', '#ffedca');
  ctx.fillRect(0, 0, width, 1000);
  const sunX = frame(tall ? .192 : inset ? .19 : .164), sunY = tall ? 386 : inset ? 285 : 328;
  const radius = Math.min(77, width * span * .104);
  glow(sunX, sunY, 310, '#fff499ff');
  glow(width * .51, 126, width * .4, '#fff7e4ee');
  ctx.save();
  ctx.translate(sunX, sunY);
  for (let i = 0; i < 33; i++) {
    ctx.rotate(turn / 33);
    line(0, radius + 9, 0, radius + 18 + roll() * 45, '#e9914d99', .6 + roll() * 1.3);
  }
  ctx.restore();
  ctx.beginPath();
  ctx.arc(sunX, sunY, radius, 0, turn);
  ctx.fillStyle = wash(sunY - radius, sunY + radius, '#ffb84c', '#ff973b', '#ff6736');
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#e0772e';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(sunX - 1, sunY + 1, radius + 3, 0, turn);
  ctx.strokeStyle = '#df883580';
  ctx.lineWidth = .9;
  ctx.stroke();

  ({ ctx, stroke, line, wash, glow } = sheets[1]);
  function wisp(x: number, y: number, a: number, b: number) {
    ctx.fillStyle = '#fffdf3eb';
    ctx.beginPath();
    ctx.ellipse(x, y, a, b, -.027, 0, turn);
    ctx.fill();
    line(x - a - 4, y + b + 3, x + a * .9, y - 2, '#bc744538', .8);
  }
  for (let i = 0; i < width / 74; i++) {
    const x = roll() * width;
    if (Math.abs(x / width - .5) > .23) {
      const y = 185 + roll() * 150, span = 28 + roll() * 127, pen = 1.6 + roll() * 2.7;
      if (!tall || y > 296) wisp(x, y, span, pen);
    }
  }
  for (const [x, y, length, weight] of [[-.23, -.81, 1.9, 2], [-.8, -.53, 1.2, 4.8], [.52, -.33, 1.58, 3], [-.77, .22, .91, 2.6]]) {
    wisp(sunX + radius * x, sunY + radius * y, radius * length, weight);
  }

  // Subdivide each slope, then draw a second, slightly displaced contour.
  function ridge(floor: number, color: string, edge: string, rise: number) {
    const path: Point[] = [];
    function crag(x: number, y: number, u: number, v: number, depth: number) {
      if (!depth) {
        path.push([x, y]);
        return;
      }
      const mid = (x + u) / 2, height = (y + v) / 2 + (roll() - .5) * depth * 5;
      crag(x, y, mid, height, depth - 1);
      crag(mid, height, u, v, depth - 1);
    }
    let x = -70, y = floor;
    for (let peak = 0; peak < width + 140; peak += 140) {
      // Leave a saddle under the sun even when the aspect ratio changes.
      const valley = Math.min(1, .23 + Math.abs(peak - sunX) / (radius * 1.65));
      const slope = Math.min(1, Math.abs(peak - frame(.5)) * 2 / (width * span));
      const height = floor - rise * (.37 + roll() * .63) * Math.pow(slope, .55) * valley;
      crag(x, y, peak, height, 4);
      x = peak + 64 + roll() * 24;
      y = floor + roll() * 24;
      crag(peak, height, x, y, 4);
    }
    stroke([...path, [width, 670], [0, 670]], edge, 1.25, color);
    for (const [x, y] of path) {
      if (roll() < .7) line(x, y + 4, x - 6 - roll() * 12, y + 12 + roll() * 22, edge, .8);
      if (roll() < .25) line(x, y + 2, x + 10, y + 2 + roll() * 17, edge, .52);
    }
    stroke(path.map(([x, y]) => [x - 1, y + 5 * roll()]), edge, .62);
  }
  const lift = tall ? 62 : inset ? -38 : 0;
  ridge(386 + lift, '#fbd6a0', '#ca844c85', 135);
  ridge(423 + lift, '#eebd87', '#a8654066', 116);
  ridge(464 + lift, '#dfa379', '#925e3a6e', 116);
  ({ ctx, stroke, line, wash, glow } = sheets[2]);
  for (let layer = 0; layer < 2; layer++) {
    const ink = layer ? '#954f37a8' : '#aa613bb5';
    for (let x = -20; x < width + 10; x += 4 + roll() * 10) {
      const y = 445 + lift + layer * 54 - 40 * Math.cos(x * 7 / width) + 16 * Math.sin(x * .018) + roll() * 16;
      const h = (38 + roll() * 69) * (layer ? .88 : .62);
      line(x, y + 12, x, y - h, ink, 1.25);
      for (let k = 0; k < 9; k++) {
        const a = h * (.04 + k * .017), t = y - h + h * .092 * k;
        stroke([[x - a, t + h * .25], [x, t], [x + a, t + h * .25]], ink, 1, ink);
      }
    }
  }
  ctx.fillStyle = wash(350 + lift, 622 + lift, '#fff8e000', '#ffe6beed', '#ffdda3');
  ctx.fillRect(0, 350 + lift, width, 320);

  // Trace only the envelope of each bank. The hatching follows the shaded
  // slope of each lobe and is clipped against the scalloped edge.
  function clouds(y: number, size: number, outline: string, amplitude: number) {
    const lobes: [number, number, number][] = [];
    for (let x = -size; x < width + size;) {
      const r = size * (.31 + .69 * roll());
      lobes.push([x, y + amplitude * Math.sin(x * .009 + .014 * y) + roll() * size * .29, r]);
      x += r * (.49 + roll() * .62);
    }
    const points: Point[] = [];
    let start = 0;
    for (let x = -10; x <= width + 12; x += 2) {
      while (lobes[start]?.[0] < x - size) start++;
      let edge = y + size;
      for (let j = start; j < lobes.length && lobes[j][0] < x + size; j++) {
        const [u, t, r] = lobes[j], d = u - x;
        if (Math.abs(d) < r) edge = Math.min(edge, t - Math.sqrt(r * r - d * d) * .81);
      }
      points.push([x, edge + roll() * .9]);
    }
    ctx.save();
    stroke([...points, [width + 10, 1004], [-10, 1004]], outline, 1.5,
      wash(y - size * .9, y + size * 1.25, '#fff5d8', '#ffe9bf', '#eaba91'));
    ctx.clip();
    for (const [x, u, r] of lobes) glow(x - r * .24, u - r * .57, r * 1.19, '#fffef3bf');
    for (let j = 2; j < points.length; j += 2) {
      const [x, u] = points[j];
      if (points[j - 2][1] < u - .6 && roll() < .72) line(x + 4, u + 6, x - roll() * 18, u + 12 + roll() * 20, '#ad5f2d66', 1);
      if (j % 27 === 0) stroke(points.slice(j, j + 14).map(([a, b]) => [a + 2, b + 4]), '#c5804566', .9);
    }
    ctx.restore();
  }
  ({ ctx, stroke, line, wash, glow } = sheets[3]);
  clouds(548 + lift, 60, '#b66b3999', 18);
  clouds(628 + lift, 100, '#be794db5', 34);
  ({ ctx, stroke, line, wash, glow } = sheets[4]);
  clouds(765, 143, '#c67c4ab7', 52);
  clouds(926, 167, '#c28256c9', 61);
  clouds(1100, 194, '#c28256ba', 76);
  ctx.save();
  ctx.translate(frame(.5), tall ? 785 : 864);
  ctx.scale(1, .24);
  glow(0, 0, Math.min(520, width * span * .53), '#7c331882');
  ctx.restore();

  ctx = sheets[1].ctx;
  for (const [cx, cy] of tall ? [[frame(.85), 351]] : [[frame(.085), 212 + lift], [frame(.82), 231 + lift]]) {
    for (let k = 0; k < 5; k++) {
      const x = cx + (roll() - .5) * 98, y = cy + (roll() - .5) * 42, a = 3 + 7 * roll();
      ctx.beginPath();
      ctx.moveTo(x - a, y - a * .33);
      ctx.quadraticCurveTo(x - a * .3, y - a * .4, x, y + a * .28);
      ctx.quadraticCurveTo(x + a * .25, y - a * .48, x + a, y - a * .55);
      ctx.strokeStyle = '#613e2def';
      ctx.lineWidth = a * .25;
      ctx.stroke();
    }
  }
  return sheets.map(sheet => sheet.ctx.canvas);
}

// Both gliders use the same drawing. Put the nose and the dashed trail on
// one piece of paper so that the trail never detaches during a bank.
export function drawGlider(canvas: HTMLCanvasElement) {
  canvas.width = 768;
  canvas.height = 416;
  const { ctx, stroke, line } = pen(canvas);
  ctx.scale(2, 2);
  ctx.translate(330, 48);
  ctx.strokeStyle = '#9b4c2bdc';
  ctx.lineWidth = 2;
  ctx.setLineDash([8, 7]);
  ctx.beginPath();
  ctx.moveTo(-340, 138);
  ctx.bezierCurveTo(-220, 101, -67, 131, -86, 72);
  ctx.bezierCurveTo(-106, 17, -167, 121, -32, 5);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.rotate(-.18);
  const ink = '#634134';
  stroke([[-53, -12], [43, -23], [-19, 8], [-53, -12]], ink, 2, '#fffcdf');
  stroke([[-19, 8], [43, -23], [-11, 31], [-19, 8]], ink, 2, '#a14d28');
  stroke([[-11, 31], [-9, 13], [43, -23], [-11, 31]], ink, 2, '#e89956');
  stroke([[-13, 9], [43, -23], [19, 23], [-13, 9]], ink, 2, '#fff6da');
  for (let i = 0; i < 5; i++) line(-39 + i * 5, -9, -29 + i * 4, -4, '#ba753c', .97);
  line(-51, -16, 45, -26, '#7d4129b3', 1.1);
}
