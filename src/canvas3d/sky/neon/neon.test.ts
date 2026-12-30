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

import { PerspectiveCamera, Scene, Texture, Vector3 } from 'three'
import { describe, expect, it, vi } from 'vitest'
import { sequence } from '../sequence'
import { createAirTraffic, flightRadii } from './airTraffic'
import type { Billboard } from './billboards'
import { createRain } from './rain'
import { skylineGeometry } from './skyline'
import { createStreetMirror, reflectCamera, reflectionLayer } from './wetStreet'

describe('the wet road', () => {
  it.each([.015, .72, 2.4])('keeps lights aligned with their reflections during an orbit, even in an off-centre viewport at %f', (roadHeight) => {
    const eye = new PerspectiveCamera(36, 1.4, .4, 480);
    const mirror = new PerspectiveCamera();
    const lamp = new Vector3(1.74, .83, 5.3);
    for (const turn of [0, .64, 1.45, 2.95, 5.72]) {
      eye.position.set(18 * Math.sin(turn), 9, 18 * Math.cos(turn));
      eye.lookAt(0, .36, 0);
      eye.setViewOffset(765, 546, 38, -228, 1440, 900);
      eye.updateMatrixWorld();
      reflectCamera(eye, mirror, roadHeight);
      const t = (roadHeight - mirror.position.y) / (lamp.y - mirror.position.y);
      const wet = mirror.position.clone().lerp(lamp, t);
      expect(wet.y).toBeCloseTo(roadHeight, 7);
      const seen = wet.project(eye), reflected = lamp.clone().project(mirror);
      expect(seen.x).toBeCloseTo(reflected.x, 7);
      expect(seen.y).toBeCloseTo(-reflected.y, 7);
    }
  });

  it('does not sample the active target or lose pending shadows, even after a failed pass', () => {
    const mirror = createStreetMirror(new Texture(), 480)
    const { uniforms } = mirror
    const camera = new PerspectiveCamera()
    const scene = new Scene()
    const shadowMap = { needsUpdate: true }
    const renderer = {
      shadowMap, clear: vi.fn(), setRenderTarget: vi.fn(),
      render: vi.fn((_scene, eye) => {
        expect(eye.layers.isEnabled(reflectionLayer)).toBe(true)
        expect(eye.layers.isEnabled(0)).toBe(false)
        expect(uniforms.tReflection.value).toBeNull()
        expect(uniforms.uReflecting.value).toBe(true)
        expect(shadowMap.needsUpdate).toBe(false)
      }),
    }
    const draw = (amount: number) => mirror.draw(renderer, scene, camera, 2000, 1000, .72, amount)
    try {
      draw(0)
      expect(renderer.render).not.toHaveBeenCalled()
      draw(1)
      draw(1)
      expect(renderer.render).toHaveBeenCalledTimes(2)
      const texture = uniforms.tReflection.value
      expect(texture?.image).toMatchObject({ width: 480, height: 240 })
      renderer.render.mockImplementationOnce(() => { throw new Error('interrupted') })
      expect(() => draw(1)).toThrow('interrupted')
      expect(uniforms.tReflection.value).toBe(texture)
      expect(uniforms.uReflecting.value).toBe(false)
      expect(shadowMap.needsUpdate).toBe(true)
      draw(0)
      expect(uniforms.uWet.value.z).toBe(0)
      expect(renderer.render).toHaveBeenCalledTimes(3)
    } finally {
      mirror.dispose()
    }
  })
})

it('keeps rain anchored to the diagram through a resize, without writing on the model depth', () => {
  const { mesh, update, dispose } = createRain({}, sequence(2077), 120)
  const drops = mesh.geometry.getAttribute('aDrop')
  const original = drops.array.slice()
  try {
    update(390, 844, 1, 12, { x: 430, z: -70 }, 82)
    expect(mesh.material.uniforms.uPlace.value.toArray()).toEqual([430, 0, -70, 82])
    expect(mesh.material.depthTest).toBe(true)
    expect(mesh.material.depthWrite).toBe(false)
    expect(mesh.geometry.instanceCount).toBe(120)
    update(1440, 900, 0, 18, { x: 12, z: 20 }, 40)
    expect(drops.array).toEqual(original)
    expect(mesh.visible).toBe(false)
  } finally {
    dispose()
  }
})

it('leaves a clear flight path around the board and between towers and holograms', () => {
  const signs: Billboard[] = [];
  const skyline = skylineGeometry(sequence(2077), signs);
  const origin = skyline.getAttribute('aOrigin'), size = skyline.getAttribute('aSize');
  expect(origin.count).toBe(skyline.instanceCount);
  expect(size.count).toBe(skyline.instanceCount);
  // Radial bounds of every footprint, including projecting service decks.
  let clearance = flightRadii[0] - 6.5 * Math.SQRT2;
  function check(x: number, z: number, halfX: number, halfZ: number) {
    const min = Math.hypot(Math.max(0, Math.abs(x) - halfX), Math.max(0, Math.abs(z) - halfZ));
    const max = Math.hypot(Math.abs(x) + halfX, Math.abs(z) + halfZ);
    for (const radius of flightRadii) clearance = Math.min(clearance, Math.max(min - radius, radius - max));
  }
  for (let i = 0; i < origin.count; i++) {
    check(origin.getX(i), origin.getZ(i), size.getX(i) / 2, size.getZ(i) / 2);
  }
  expect(new Set(signs.map(sign => sign.campaign))).toEqual(new Set([0, 1, 2, 3]));
  for (const { x, z, yaw, offset, width } of signs) {
    const nx = Math.sin(yaw), nz = Math.cos(yaw);
    const reach = offset + .275; // furthest forward position of the product
    check(x + nx * reach, z + nz * reach, Math.abs(nz) * width / 2, Math.abs(nx) * width / 2);
  }
  expect(clearance).toBeGreaterThan(.60);
  skyline.dispose();
});

it('shares each air route with its light trails and spaces cars through every turn', () => {
  const { cars, trails } = createAirTraffic({});
  const path = cars.geometry.getAttribute('aFlight');
  expect(trails.geometry.getAttribute('aFlight')).toBe(path);
  expect(cars.geometry.instanceCount).toBe(path.count);
  const lanes = new Map<number, number>();
  let spacing = Infinity;
  for (let i = 0; i < path.count; i++) {
    const radius = path.getX(i), speed = path.getY(i);
    lanes.set(radius, speed);
    for (let j = 0; j < i; j++) {
      if (path.getX(j) !== radius) continue;
      expect(path.getY(j)).toBe(speed);
      spacing = Math.min(spacing, 2 * radius * Math.abs(Math.sin((path.getZ(i) - path.getZ(j)) / 2)));
    }
  }
  expect([...lanes.values()].map(Math.sign)).toEqual([-1, 1, -1]);
  expect(spacing).toBeGreaterThan(4.6); // two metres of body plus the wake
  for (const mesh of [cars, trails]) {
    mesh.geometry.dispose();
    mesh.material.dispose();
  }
});
