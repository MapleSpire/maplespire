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
import type { Finish, SkyTheme } from './paints';

type Add = (geometry: THREE.BufferGeometry, paint: Finish, x: number, y: number, z: number) => void;

export function hasLandmark(theme: SkyTheme): theme is 'sketch' | 'atlas' {
  return theme === 'sketch' || theme === 'atlas';
}

// All dimensions here are in street units. Leave the entire carriageway
// clear of fittings, even on narrow or asymmetric boards.
export function trim(theme: SkyTheme, X: number, Z: number, add: Add) {
  if (theme === 'neon') return safetyRails(X, Z, add);
  if (!hasLandmark(theme)) return;
  const box = (paint: Finish, x: number, y: number, z: number, w: number, h: number, d: number) =>
    add(new THREE.BoxGeometry(w, h, d), paint, x, y, z);
  if (theme === 'sketch') {
    // Black wire binding, eyelets punched into the paper and exposed pages.
    const n = Math.min(32, Math.floor((2 * X - 1) / .58));
    for (let i = 0; i < n; i++) {
      const x = ((i + .5) / n - .5) * (2 * X - 1);
      add(new THREE.CylinderGeometry(.092, .092, .028, 12), 'timber', x, .003, Z - .135);
      const wire = new THREE.TorusGeometry(.255, .039, 6, 20).rotateY(Math.PI / 2);
      add(wire, 'metal', x, -.12, Z + .09);
    }
    for (const side of [-1, 1]) {
      for (const y of [-.115, -.21, -.47, -.57, -.67]) {
        const w = y < -.3 ? .042 : 0;
        const nx = Math.ceil(X / 1.7), nz = Math.ceil(Z / 1.7);
        const dx = (2 * X - 1) / nx, dz = (2 * Z - 1) / nz;
        for (let i = 0; i < nx; i++) box('white', dx * (i + .5 - nx / 2), y, side * (Z - w), dx, .023, .014);
        for (let i = 0; i < nz; i++) box('white', side * (X - w), y, dz * (i + .5 - nz / 2), .014, .023, dz);
      }
    }
  } else {
    // Dashed system boundary with registration squares at each corner.
    for (const side of [-1, 1]) {
      const x = X - 1.13, z = Z - 1.13;
      for (const along of [true, false]) {
        const length = 2 * (along ? x : z);
        const count = Math.max(1, Math.min(96, Math.round(length / .49)));
        for (let i = 0; i < count; i++) {
          const t = length * ((i + .5) / count - .5);
          const dash = .62 * length / count;
          if (along) box('roof', t, .014, side * z, dash, .017, .062);
          else box('roof', side * x, .014, t, .062, .017, dash);
        }
      }
      for (const sign of [-1, 1]) {
        box('api', sign * x, .024, side * z, .2, .042, .2);
        box('pulse', sign * x, .05, side * z, .114, .02, .114);
      }
    }
  }
}

// In a free plot, a flag on a cedar tank or a glazed observation deck.
export function landmark(theme: 'sketch' | 'atlas', x: number, z: number, add: Add) {
  const drum = (paint: Finish, y: number, h: number, r: number, tip = r) =>
    add(new THREE.CylinderGeometry(tip, r, h, 16), paint, x, y + h / 2, z);
  if (theme === 'sketch') {
    for (const a of [-1, 1]) for (const b of [-1, 1]) {
      add(new THREE.BoxGeometry(.087, 1.4, .087), 'metal', x + a * .26, .8, z + b * .26);
      const brace = new THREE.BoxGeometry(.046, 1.06, .046).rotateZ(a * .49);
      add(brace, 'timber', x, .75, z + b * .26);
    }
    drum('metal', 1.32, .13, .54);
    drum('timber', 1.45, .94, .47);
    for (const y of [1.54, 1.98, 2.28]) drum('frame', y, .048, .486);
    drum('maple', 2.39, .42, .61, .025);
    drum('metal', 2.74, .81, .026);
    add(new THREE.BoxGeometry(.56, .34, .045), 'api', x + .29, 3.35, z);
    add(new THREE.BoxGeometry(.14, .35, .052), 'white', x + .19, 3.35, z);
  } else {
    drum('roof', .11, .18, .5, .34);
    drum('white', .29, 1.93, .28, .115);
    drum('api', 2.22, .2, .18, .53);
    drum('pulse', 2.42, .07, .53);
    drum('glass', 2.49, .23, .51);
    drum('white', 2.72, .14, .54, .34);
    drum('roof', 2.86, .37, .21, .09);
    drum('metal', 3.23, .57, .041);
    drum('edge', 3.80, .19, .05, .014);
  }
}

// Size the site's striped barriers and kerb lights to each side separately.
// The lamps stand inside the road, the hazard stripes on the outer rim.
function safetyRails(X: number, Z: number, add: Add) {
  for (const across of [true, false]) {
    const length = across ? X : Z, edge = across ? Z : X;
    const span = Math.min(2, (length - .8) * .64);
    const light = across ? 'beacon' : 'pulse';
    for (const side of [-1, 1]) for (const end of [-1, 1]) {
      const mount = (paint: Finish, along: number, y: number, inset: number, w: number, h: number, d: number, yaw = 0) => {
        const shape = new THREE.BoxGeometry(w, h, d).rotateY(yaw);
        const a = end * along, b = side * (edge - inset);
        if (across) add(shape, paint, a, y, b);
        else add(shape.rotateY(Math.PI / 2), paint, b, y, a);
      };
      const at = length - .72 - span / 2;
      mount('metal', at, .08, .145, span, .16, .132);
      for (let i = 0; i < 7; i++) {
        mount('stripe', at + (i - 3) * span / 7.5, .17, .145, span * .068, .025, .14, .51);
      }
      mount('stripe', at, -.14, .013, span * .84, .2, .052);
      mount('pulse', .46 * at, -.13, .01, span * .68, .08, .034);
      const lamp = length * .46;
      mount('metal', lamp, .15, .96, span * .84, .21, .092);
      mount(light, lamp - .11 * span, .2, .904, span * .48, .078, .033);
      for (let i = 0; i < 3; i++) mount(light, lamp + (.2 + i * .08) * span, .16, .904, .04 * span, .149, .033);
    }
  }
}
