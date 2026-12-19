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


"""Compile small, repeated models into indexed, coloured templates for the scene batches.

blender --background --factory-startup --python-exit-code 1 --python scripts/blender/miniatures.py

Use the engine's right-handed Y-up space throughout. The Blender meshes are never
rendered separately. The street, instruments and surrounding city each submit a
single buffer per batch, including the repeating details. See miniatureMesh.ts.
"""

import base64
import json
import math
import random
import struct
import sys
from pathlib import Path

import bmesh
from mathutils import Matrix, Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from canopy import bake_foliage, sprays  # noqa: E402


OUT = Path(__file__).resolve().parents[2] / 'src/canvas3d/decor/miniatures.json'
TAU = math.tau


class Model:
    """Split vertices on hard normals and material boundaries, weld the rest."""

    def __init__(self, seed=0):
        self.rng = random.Random(seed)
        self.vertices = {}
        self.faces = []
        self.leaves = {}

    def append(self, bm, centre, tint, soft=False, relief=0):
        bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method='FIXED')
        bm.normal_update()
        base = [int(tint[i:i+2], 16) for i in (0, 2, 4)]
        for face in bm.faces:
            for vert in face.verts:
                n = vert.normal if soft else face.normal
                p = vert.co + Vector(centre)
                # Darken the underside of the branches.
                k = 1 - relief * (1 - n.y) * .5
                v = struct.pack('<3h3b3B',
                                *(round(x * 512) for x in p),
                                *(round(x * 127) for x in n),
                                *(min(255, round(x * k)) for x in base))
                self.faces.append(self.vertices.setdefault(v, len(self.vertices)))
        bm.free()

    def plate(self, at, width, depth, color, yaw=0):
        bm = bmesh.new()
        bm.faces.new([bm.verts.new((i*width/2, 0, j*depth/2))
                      for i, j in [(-1, 1), (1, 1), (1, -1), (-1, -1)]])
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(yaw, 3, 'Y'))
        self.append(bm, at, color)

    def box(self, at, size, color, bevel=0, yaw=0):
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1)
        bmesh.ops.scale(bm, vec=size, verts=bm.verts[:])
        if bevel:
            bmesh.ops.bevel(bm, geom=bm.edges[:], offset=bevel, segments=1, affect='EDGES')
        if yaw:
            bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(yaw, 3, 'Y'))
        self.append(bm, at, color)

    def drum(self, at, r, top, height, color, sides=10, closed=True):
        bm = bmesh.new()
        bmesh.ops.create_cone(bm, cap_ends=closed, cap_tris=False, segments=sides,
                              radius1=r, radius2=top, depth=height,
                              matrix=Matrix.Rotation(-TAU / 4, 4, 'X'))
        self.append(bm, at, color)

    def data(self):
        def encode(data):
            return base64.b64encode(data).decode('ascii')
        print(f'{len(self.vertices)} vertices, {len(self.faces)//3} triangles')
        mask = bytes(self.leaves.get(i, 0) for i in range(len(self.vertices)))
        return {**({'sprays': encode(mask)} if self.leaves else {}),
                'vertices': encode(b''.join(self.vertices)),
                'indices': encode(struct.pack(f'<{len(self.faces)}H', *self.faces))}


def crown(m, at, r, h, colour, count, pine=False):
    phase = m.rng.uniform(0, TAU)
    tint = [int(colour[i:i+2], 16) for i in (0, 2, 4)]
    for corners in sprays(m.rng, count, pine, phase):
        face = []
        reverse = m.rng.random() < .5
        for j, (p, n, shade) in enumerate(corners):
            pos = (at[0] + r*p.x, max(0., at[1] + h*p.z), at[2] - r*p.y)
            norm = (n.x, n.z, -n.y)
            vertex = struct.pack('<3h3b3B', *(round(x * 512) for x in pos),
                                 *(round(x * 127) for x in norm),
                                 *(min(255, round(v * math.sqrt(shade))) for v in tint))
            i = m.vertices.setdefault(vertex, len(m.vertices))
            # Low bit is horizontal, bit 1 vertical, bit 2 selects needles.
            m.leaves[i] = 1 + 4*int(pine) + ((0, 1, 3, 2)[j] ^ int(reverse))
            face.append(i)
        m.faces.extend(face[i] for i in (0, 1, 2, 0, 2, 3))


def branch(m, start, end, radius, sides=4):
    bm = bmesh.new()
    path = Vector(end) - Vector(start)
    align = path.to_track_quat('Z', 'Y').to_matrix().to_4x4()
    bmesh.ops.create_cone(bm, cap_ends=False, segments=sides, radius1=radius, radius2=radius*.39,
                          depth=path.length, matrix=align)
    if start[1] == 0:
        # A tilted trunk still has a level cut where it meets the soil.
        for v in bm.verts:
            if v.co.y < 0:
                v.co.y = -path.y*.5
    m.append(bm, Vector(start) + path*.5, '74533c', soft=True, relief=.3)


def tree(city=False, street=False):
    m = Model(74)
    branch(m, (0, 0, 0), (.39, 20, -.5), 1.16, 5)
    for i in range(3 if city or street else 7):
        a = i * 2.4
        x, z = math.cos(a), math.sin(a)
        y = 5.9 + 1.1*i
        branch(m, (0, y, 0), (x*5.9, y+7, z*5.9), .58, 3 if city else 5)
    if city or street:
        crown(m, (0, 6.5, 0), 10.2 if city else 8.6, 22, 'ffffff', 12 if city else 17)
    else:
        for i in range(8):
            a = i * 2.4
            r = 5.1 - i * .23
            crown(m, (r * math.cos(a), 7.7 + 1.18*i, r * math.sin(a)), 6.8, 11.2,
                  ['758936', '5b792d', '92a347', '678039'][i % 4], 7)
        crown(m, (.4, 19, .6), 7.4, 11.5, '92a847', 9)
        bed(m, 10)
    return m


def fir(city=False):
    m = Model(45)
    branch(m, (0, 0, 0), (0, 26, 0), .95)
    if city:
        crown(m, (0, 1.3, 0), 9, 28.5, 'ffffff', 8, True)
    else:
        bed(m, 7.5)
        for i in range(4):
            crown(m, (0, 3 + i*7.2, 0), 10.3 - 1.81*i, 19.1 - 1.44*i,
                  ['426237', '517340', '648b49', '7c984b'][i], 8, True)
    return m


def bed(m, r):
    m.drum((0, 1.2, 0), r*.94, r, 2.4, 'b8a288', 10)
    m.drum((0, 2.46, 0), r*.93, r*.9, .33, '584638', 10)
    for i in range(5):
        a = i * TAU / 5
        crown(m, (.59*r*math.cos(a), 2.45, .59*r*math.sin(a)), r*.37, 3.7,
              '8c923d' if i % 2 else '5f7e2c', 5)


def hedge():
    m = Model(76)
    crown(m, (0, 0, 0), 3.7, 5.8, 'ffffff', 10)
    return m


def shrub():
    m = Model(84)
    bed(m, 9.3)
    crown(m, (-1.5, 2.2, 0), 5.5, 9.7, '799c3b', 14)
    crown(m, (3, 2.4, 2), 4, 6.5, 'a2a447', 8)
    return m



def cabinet():
    m = Model()
    m.box((0, 1.3, 0), (26, 2.6, 19), 'e4cfb0', .5)
    m.box((0, 14.4, 0), (21, 25, 13), '515565', .65)
    for x in (-5, 5):
        m.box((x, 26.96, 0), (7, .4, 9), '141720')
        for i in range(-2, 3):
            m.box((x, 27.22, i*1.6), (6, .2, .58), '777579')
        for sign in (-1, 1):
            for i in range(6):
                y = 4.5 + i*3.7
                m.box((x, y, sign*6.67), (8.8, 3.15, .65), '575960' if i != 4 else '838791')
                m.box((x, y, sign*7.02), (5.4, 1.3, .13), '151d27')
                m.box((x+3.35*sign, y, sign*7.04), (1.3, 1.6, .14), 'ffb637' if i%4==0 else '64ffeb')
    return m


def crate():
    m = Model()
    m.box((0, 5.7, 0), (16, 11, 13), '906340', .9)
    m.box((0, 11, 0), (16.5, 1.2, 13.4), 'd4a56a', .35)
    for x in (-5.6, 5.6):
        m.box((x, 6, 0), (1.5, 11.8, 13.7), '4a413c')
    for s in (-1, 1):
        m.box((0, 7, s*6.54), (6, 3.8, .2), 'f0d09a')
        m.box((0, 7, s*6.68), (4, .89, .13), '342e2a')
    return m


def spool():
    m = Model()
    for y in (.85, 9.65):
        m.drum((0, y, 0), 10, 10, 1.7, 'ab874f', 14)
    for i in range(4):
        m.drum((0, 2.5+i*1.85, 0), 8.3, 8.07, 1.68, '236579', 14)
    m.drum((0, 10.72, 0), 3.6, 3.6, .65, '342f31', 12)
    return m


def dial():
    m = Model()
    m.drum((0, 1, 0), 10, 9.8, 2, '242025', 12)
    m.drum((0, 4, 0), 7.7, 7.7, 6, '998b7c', 16, closed=False)
    m.drum((0, 7.65, 0), 7.7, 6.9, 1.3, 'e1d3c2', 16)
    # Only the exposed face of the recessed dial insert is visible.
    bm = bmesh.new()
    bmesh.ops.create_circle(bm, segments=14, radius=6.4, cap_ends=True,
                            matrix=Matrix.Rotation(-TAU / 4, 4, 'X'))
    m.append(bm, (0, 8.5, 0), '494149')
    m.box((1.42, 8.62, -3.7), (1.25, .36, 4.4), 'ffe9bb', yaw=-.365)
    for i in range(-5, 6):
        a = i * TAU / 14
        m.plate((10.9*math.sin(a), .18, -10.9*math.cos(a)), .68, 2.6 if i in (0,5,-5) else 1.55,
              'e46747' if i >= 4 else 'cdbba3', yaw=-a)
    return m


def patch_bay():
    # Wear strip, machined brass jacks, black rubber plugs and enamel caps.
    m = Model()
    m.box((0, .58, 0), (60, 1.1, 14), '232233', .35)
    for i in range(4):
        x = (i - 1.5)*14
        m.drum((x, 1.6, 0), 5.25, 4.7, 1.45, 'e4b77f', 8)
        m.drum((x, 2.57, 0), 4.1, 4.1, 1.26, '29262f', 8)
        m.drum((x, 4.1, 0), 3, 2.86, 2.4, ['c95945', '6a969b', 'd5943a', 'f5dba1'][i], 8)
    return m


def scale_rule():
    m = Model()
    m.box((0, 2, 0), (116, 4, 13), 'b78a54', .65)
    m.plate((0, 4.04, 0), 113, 9.4, 'efd9a1')
    for i in range(51):
        size = 5.5 if i % 5 == 0 else 2.85
        m.plate((i*2.15 - 53.75, 4.12, 4.6 - size/2), .5, size, '443932')
    return m


def exterior_stair():
    """Eight treads rise to a landing at Y=4. Outside is +Z. The risers
    share their borders with the treads, with an open space under the run."""
    m = Model()
    bm = bmesh.new()
    edge = []
    for i in range(8):
        x = -5.6 + i
        edge.extend([(x, .5*i), (x, .5*(i+1))])
    edge.append((5.2, 4.))
    a, b = [[bm.verts.new((x, y, z)) for x, y in edge] for z in (-1.3, 1.3)]
    for i in range(1, len(edge)):
        bm.faces.new((a[i-1], b[i-1], b[i], a[i]))
    m.append(bm, (0, 0, 0), '817269')
    for side in (-1, 1):
        z = side*1.26
        # The wall carries the inside of the landing. The outside has a post.
        m.box((3.8, 3.8, z), (2.9, .35, .21), '494241')
        for y, thickness, color in [(2.18, .39, '413c39'), (4.22, .145, '302a27')]:
            bm = bmesh.new()
            bmesh.ops.create_cube(bm, size=1)
            bmesh.ops.scale(bm, vec=(math.sqrt(80), thickness, .16), verts=bm.verts[:])
            bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.atan(.5), 3, 'Z'))
            m.append(bm, (-1.6, y, z), color)
        for i in (0, 4, 8):
            m.box((i-5.6, 1.11+i*.5, z), (.15, 2.22, .15), '353431')
    m.box((5.05, 3.1, 1.25), (.22, 6.2, .22), '302c2a')
    m.box((3.77, 6.18, 1.25), (2.95, .15, .15), '3c322b')
    return m


def radio_mast():
    """Concrete socket, stacked steel tapers, collar, whip and beacon."""
    m = Model()
    m.box((0, .5, 0), (4.7, 1, 4.7), 'a0927b', .16)
    m.drum((0, 1.38, 0), 1.7, 1.4, .8, '625f5a', 10)
    m.drum((0, 5.4, 0), .83, .44, 7.4, 'd6d3c9', 10, False)
    m.drum((0, 9, 0), .76, .76, .56, '786851', 10)
    m.drum((0, 12.35, 0), .37, .16, 6.4, 'e8dfd1', 8, False)
    m.drum((0, 15.65, 0), .32, .24, .5, 'e74129', 8)
    return m


def air_handler():
    """Low roof duct with a folded elbow and raised collars."""
    m = Model()
    m.box((0, .34, 0), (10, .68, 3.65), '635f56', .12)
    m.box((0, 1.57, 0), (9.6, 1.85, 2.9), 'b6b5ac', .26)
    for x in (-3.85, -.9, 2.04):
        m.box((x, 1.58, 0), (.21, 1.95, 3.05), '7a7973')
    m.box((3.32, 1.26, 2.35), (2.84, 2.46, 2.74), 'a7a69e', .28)
    return m


models = {'staircase': exterior_stair(), 'mast': radio_mast(), 'duct': air_handler(),
          'patchBay': patch_bay(), 'rule': scale_rule(), 'cityTree': tree(city=True), 'cityFir': fir(city=True), 'streetTree': tree(street=True),
          'maple': tree(), 'fir': fir(), 'hedge': hedge(), 'planter': shrub(), 'cabinet': cabinet(), 'crate': crate(),
          'spool': spool(), 'dial': dial()}
bake_foliage()
OUT.write_text(json.dumps({key: mesh.data() for key, mesh in models.items()}, indent=2) + '\n', encoding='utf-8', newline='\n')
