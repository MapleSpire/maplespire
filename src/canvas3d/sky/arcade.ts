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
import type { panoramaFrame } from './shot';

// Group the small parts which move together into one draw, with the
// colours baked into vertices. All dimensions are local to each model.
type Point = [number, number, number];
const tau = Math.PI * 2;
function kit() {
  const pieces: THREE.BufferGeometry[] = [];
  function add(shape: THREE.BufferGeometry, hex: number) {
    const geo = shape.index ? shape.toNonIndexed() : shape;
    geo.deleteAttribute('uv');
    const { r, g, b } = new THREE.Color(hex);
    const paint = new Float32Array(geo.attributes.position.count * 3);
    for (let i = 0; i < paint.length; i += 3) {
      paint[i] = r; paint[i + 1] = g; paint[i + 2] = b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(paint, 3));
    pieces.push(geo);
    return geo;
  }
  function box(ink: number, at: Point, size: Point) {
    return add(new THREE.BoxGeometry(...size).translate(...at), ink);
  }
  function join() {
    const geometry = mergeGeometries(pieces);
    pieces.length = 0;
    return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true }));
  }
  return { add, box, join };
}

function arcade(right: boolean) {
  const root = new THREE.Group(), { box, join } = kit();
  // A voxel scout. The hull, cockpit and two nacelles bank as one.
  const colors: Record<string, number> = { a: 0x271535, b: right ? 0x009d94 : 0xe73953, c: 0xffd442, d: 0xfff6c9, e: 0x35e9f3 };
  const cells = [
    ' aa         ', ' abaa       ', ' acbbaa     ', ' aaddddaa   ', 'abbddeeeaa  ',
    'acbdddeeddaa', 'abbbbbbbbbba', ' aaaccccaaa ', '  abbbba    ', '  abaa      ', '  aa        ',
  ];
  cells.forEach((row, y) => [...row].forEach((c, x) => {
    if (c !== ' ') box(colors[c], [(x-5)*.11,(5-y)*.11,0], [.111,.111,c === 'e' ? .42 : c === 'a' ? .26 : .35]);
  }));
  const ship = join();
  for (let i = 0; i < 6; i++) {
    box(i < 2 ? 0xfff8ba : i < 4 ? 0xffbe25 : 0xff5c47, [-.08 - .14*i,0,0], [.14, i === 0 ? .33 : i < 3 ? .21 : .1,.15]);
  }
  const thrust = join();
  thrust.position.x = -.59;
  ship.add(thrust);
  for (let j = -3; j <= 3; j++) {
    const width = [7,7,5,3][Math.abs(j)];
    box(0x9a420f, [0,j*.09,0], [(width + 1)*.08,.091,.105]);
    box(0xffc320, [0,j*.09,0], [(width - .45)*.08,.091,.127]);
  }
  box(0xfff7ab, [-.04,.02,0], [.077,.32,.145]);
  const coin = join();
  for (let i = 0; i < 6; i++) {
    const a = i * tau / 6;
    box(i % 2 ? 0xffd52a : 0xfffce3, [.44*Math.cos(a),.44*Math.sin(a),0], [.11,.11,.11]);
  }
  const burst = join();
  root.add(ship, coin, burst);
  root.rotation.y = right ? Math.PI + .22 : -.22;
  function update(time: number, phase: number) {
    const t = Math.floor(time * 14) / 14;
    ship.position.set(-.24 + .19 * Math.sin(2.4 * t), .18 * Math.sin(t * 1.45), 0);
    ship.rotation.x = .3 * Math.sin(t * 1.24);
    ship.rotation.z = .15 * Math.cos(t * 1.45);
    thrust.scale.x = .66 + .29 * Math.sin(t * 28);
    const pick = THREE.MathUtils.clamp((phase - .68) * 6, 0, 1);
    coin.position.set(ship.position.x + 1.62 - 1.4 * phase, ship.position.y + .16 * Math.sin(t * 3.1), 0);
    coin.rotation.y = t * 4;
    coin.scale.setScalar(Math.min(1, phase * 6) * Math.max(0, 1 - pick * 7));
    burst.position.copy(coin.position);
    burst.scale.setScalar(Math.sin(Math.PI * pick) * 1.6);
    burst.rotation.z = pick;
  }
  return { root, update };
}

// Keep both scouts behind the board and in the visible canvas, including
// when a side panel moves the centre of projection.
export function createArcade() {
  const group = new THREE.Group();
  group.name = '8-Bit Retro scouts';
  const models = [arcade(false), arcade(true)];
  group.add(...models.map(model => model.root));

  function update(camera: THREE.PerspectiveCamera, depth: number, unit: number, time: number,
    amount: number, frame: ReturnType<typeof panoramaFrame>) {
    const { look } = frame;
    group.visible = amount > .002;
    if (!group.visible) return;
    group.position.copy(camera.position);
    group.quaternion.copy(camera.quaternion);
    const p = camera.projectionMatrix.elements;
    const portrait = THREE.MathUtils.smoothstep(p[0] / (p[5] * frame.span), .86, 1.55);
    const turn = camera.matrixWorld.elements;
    const bearing = (turn[8] - turn[10]) * Math.SQRT1_2;
    models.forEach(({ root, update }, i) => {
      const sign = i ? 1 : -1;
      const phase = (time / (3.7 * (i ? 1.17 : 1)) + .43 * i) % 1;
      const distance = depth + unit * (10 + i * 4 + Math.sin(time * .33 + i));
      const drift = Math.sin(time * .82 + 1.2 * i);
      const x = sign * .723 + (1 - .66 * portrait) * (.04 * drift + bearing * .045 - look.x * .024);
      const y = THREE.MathUtils.lerp(.46 + sign * .064, .54, portrait)
        + (.053 - .036 * portrait) * Math.sin(time * .53 + 2.1 * i) + .025 * look.y;
      const radius = Math.min(.175 / p[5], .145 * frame.span / p[0]) * distance * amount * .84;
      const visibleX = frame.left * 2 - 1 + (x + 1) * frame.span;
      root.position.set((visibleX + p[8]) * distance / p[0], (y + p[9]) * distance / p[5], -distance);
      root.scale.setScalar(radius);
      update(time, phase);
    });
  }
  function dispose() {
    group.removeFromParent();
    group.traverse(mesh => {
      if (mesh instanceof THREE.Mesh) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    });
  }
  return { group, update, dispose };
}
