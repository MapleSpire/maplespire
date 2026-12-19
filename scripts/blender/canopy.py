# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Olivier Albertini
#
# This file is part of MapleSpire.
# MapleSpire is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published
# by the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# MapleSpire is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU Affero General Public License for more details.


"""Shared Blender crown construction and offline leaf relief bake.

Run miniatures.py to bake the two leaf tiles. Mont Royal and the smaller
templates sample the same tiles. Each outward spray has its own orientation,
depth and light exposure. Coordinates below are right handed, Z up.
"""

import base64
import json
import math
from pathlib import Path

import numpy as np
from mathutils import Vector


def sprays(rng, count, fir=False, phase=0., arched=False):
    """Yield the corners, local normals and shade of each branch cluster.
    The crown has unit radius, with its base at 0 and its top at 1."""
    def fan(angle, depth, height, width, length, tilt, twist, shade):
        radial = Vector((math.cos(angle), math.sin(angle), 0.))
        across = Vector((-radial.y, radial.x, 0.))
        rise = Vector((0, 0, 1))
        slope = rise * math.cos(tilt) - radial * math.sin(tilt)
        right = across * math.cos(twist) + slope * math.sin(twist)
        up = slope * math.cos(twist) - across * math.sin(twist)
        centre = radial * depth + rise * height
        normal = across.cross(slope)
        # Bend the shading normals toward the outside of the branch.
        corners = []
        for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            p = centre + right * (u * width / 2) + up * (v * length / 2)
            n = (normal + right * (u * .84) + up * (v * .68) + rise * .28).normalized()
            corners.append((p, n, shade * (1 + .36 * v)))
        return corners

    if fir:
        # Stagger the tips and lean the boughs back into the central leader.
        for i in range(count):
            angle = phase + i * 2.39996
            q = i / count
            yield fan(angle, .24 - .14*q, .44 + .17*q, 1.96 - .58*q,
                      1.02 - .18*q, .66 + .19*q, rng.uniform(-.11, .11), .80 + .37*q)
    else:
        outer = count - (1 if arched else max(1, count // 3))
        for i in range(count):
            top = i >= outer
            angle = phase + (i - outer + .43) * math.tau / (count - outer) if top else phase + i * math.tau / outer
            angle += rng.uniform(-.15, .15)
            if i == outer:
                # A raised leader closes the central hollow when seen from above.
                tilt = rng.uniform(1.18, 1.44)
                roll = rng.uniform(-.9, .9)
                if arched:
                    cap = fan(angle, .03, .64, 1.74, 1.05, tilt, roll, .87)
                    # A high, asymmetric whorl. Its four facets use the same
                    # radial lighting field as the branches underneath.
                    peak = Vector((.11*math.sin(roll), .09*math.cos(angle), rng.uniform(.753, .808)))
                    yield cap + [(peak, Vector((0, 0, 1)), .98)]
                else:
                    yield fan(angle, .06, .74, 1.38, .85, tilt, roll, .99)
            elif arched:
                high = i % 2 == 0
                yield fan(angle, rng.uniform(.34, .475), rng.uniform(.464, .542) if high else rng.uniform(.37, .46),
                          rng.uniform(1.68, 1.86), rng.uniform(.99, 1.135), rng.uniform(.6, .95),
                          rng.uniform(-.45, .45), rng.uniform(.78, 1.03))
            elif top:
                yield fan(angle, rng.uniform(.26, .42), rng.uniform(.63, .76), rng.uniform(1.32, 1.57),
                          .91, rng.uniform(.95, 1.23), rng.uniform(-.6, .6), rng.uniform(.98, 1.14))
            else:
                yield fan(angle, rng.uniform(.33, .51), rng.uniform(.39, .53),
                          rng.uniform(1.53, 1.82), rng.uniform(.92, 1.15),
                          rng.uniform(.49, .92), rng.uniform(-.44, .44), rng.uniform(.74, 1.02))


SIZE = 256


def bake_tree(fir):
    """Orthographically rasterise twigs and curved leaf blades in Blender's
    Python runtime. Height in the z-buffer drives soft contact shading.
    Values 1..15 encode luminance, zero means air between the leaves."""
    rng = np.random.default_rng(117 if fir else 335)
    parts = []

    def leaves(origin, size, count, bearing=0.):
        offsets = rng.normal(size=(count, 3))
        offsets /= np.linalg.norm(offsets, axis=1, keepdims=True)
        offsets *= (rng.random((count, 1)) ** .38) * size
        points = offsets + origin
        light = .94 + .46 * offsets[:, 1] / size[1] + .21 * offsets[:, 2] / size[2]
        light *= rng.uniform(.68, 1.28, count)
        angles = rng.normal(bearing, .49 if fir else 1.9, count)
        lengths = rng.uniform(2.4, 5.7, count) if fir else rng.uniform(1.2, 3.2, count)
        parts.append((points, angles, light, lengths))

    if fir:
        for layer in range(13):
            t = layer / 13
            width = (1 - t) ** .74 * .42
            for side in [-1, 1]:
                for k in range(5):
                    tip = rng.uniform(.5, 1.07) * width
                    phase = rng.uniform(0, math.tau)
                    for j in range(10):
                        f = (j + .5) / 10
                        pos = (.5 + side*tip*f, .19 + .77*t - width*f*.31 + .043*math.sin(phase+3*f),
                               .09 * math.cos(phase) + .18 * (1-f))
                        leaves(pos, (.043, .034, .027), 14, side*.33)
        leaves((.5, .90, .02), (.033, .08, .05), 150, math.pi/2)
    else:
        # Nested lobes keep irregular gaps all the way to the rim. Vary
        # depth as well as projected size to light the overlapping tufts.
        for i in range(29):
            theta = i * 2.39996
            r = .39 * math.sqrt(i / 29)
            z = math.sqrt(.42**2 - r*r)
            branch = np.array([.5 + r*math.cos(theta), .5 + r*math.sin(theta), z])
            for j in range(7):
                angle = j * 2.39996 + theta
                distance = rng.uniform(.01, .090)
                pos = branch + [distance*math.cos(angle), distance*math.sin(angle), rng.uniform(-.04,.044)]
                size = rng.uniform(.024, .065) * (1.13 - .48*r)
                leaves(pos, (size, size*1.08, size*.9), rng.integers(22, 60))

    points, angles, light, lengths = [np.concatenate(q) for q in zip(*parts)]
    points *= SIZE
    step = np.arange(-6, 7)
    dx, dy = np.meshgrid(step, step)
    ix = points[:, 0, None].astype(int) + dx.ravel()
    iy = points[:, 1, None].astype(int) + dy.ravel()
    dx = ix - points[:, 0, None]
    dy = iy - points[:, 1, None]
    cs, sn = np.cos(angles[:, None]), np.sin(angles[:, None])
    a = (cs*dx + sn*dy) / lengths[:, None]
    b = (cs*dy - sn*dx) / (lengths[:, None] * (.29 if fir else .65))
    inside = (a*a + b*b + .34*np.abs(a*b) < 1) & (ix > 2) & (iy > 2) & (ix < SIZE-3) & (iy < SIZE-3)
    px = (iy * SIZE + ix)[inside]
    depth = (points[:, 2, None] + 1.6 * (1 - np.abs(b)))[inside]
    z = np.full(SIZE*SIZE, -1000.)
    np.maximum.at(z, px, depth)
    front = z[px] == depth
    value = np.zeros_like(z)
    value[px[front]] = (light[:, None] * (1.04 + .25*b - .14*np.abs(a)))[inside][front]
    z = z.reshape(SIZE, SIZE)
    shadow = np.zeros_like(z)
    for offset in [3, 8, 17]:
        for d in (0, 1):
            for delta in (-offset, offset):
                shadow += np.clip((np.roll(z, delta, axis=d) - z) / offset, 0, 1)
    value = value.reshape(SIZE, SIZE) * np.exp(-.118*shadow)
    return np.where(value > 0, np.clip(np.rint(value * 9.8), 1, 15), 0).astype('uint8')


def bake_foliage():
    plane = np.hstack([bake_tree(False), bake_tree(True)]).ravel()
    data = plane[::2] | (plane[1::2] << 4)
    output = Path(__file__).resolve().parents[2] / 'src/canvas3d/decor/canopy.json'
    output.write_text(json.dumps({'size': SIZE, 'leaves': base64.b64encode(data).decode('ascii')}) + '\n',
                      encoding='utf-8', newline='\n')
