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

"""Bake the Studio relief library with Blender 5.2, from the repository root.

blender --background --factory-startup --python-exit-code 1 --python scripts/blender/studio_architecture.py

The reusable pieces are modelled face-up in XY. Orthographic samples of the
bevelled Blender meshes give us a depth field for contact shading and normals.
No expanded per-window geometry, external files or GPU bake are needed.
"""

import base64
import json
import math
import zlib
from pathlib import Path

import bmesh
import numpy as np
from mathutils import Matrix, Vector

SIZE = 128
Y, X = np.mgrid[0:SIZE, 0:SIZE] + .5
OUT = Path(__file__).resolve().parents[2] / "src/canvas3d/decor/studioRelief.json"


class Tile:
    def __init__(self, base, depth=0.):
        self.h = np.full(X.shape, float(depth))
        self.value = np.full(X.shape, float(base))
        self.glass = np.zeros_like(X)
        self.rng = np.random.default_rng(287)

    def box(self, x, y, w, h, front, tone, bevel=.65, angle=0, glass=False):
        """Add a solid trim, reveal or pane. Sides extend behind the backing."""
        bm = bmesh.new()
        centre = Vector((x, y, (front-20)*.5))
        transform = Matrix.Translation(centre) @ Matrix.Rotation(angle, 4, 'Z')
        transform @= Matrix.Diagonal((w, h, front+20, 1.))
        bmesh.ops.create_cube(bm, size=1, matrix=transform)
        radius = min(bevel, min(w, h) * .45)
        if radius:
            # Bevel the four exposed edges only.
            top = [e for e in bm.edges if all(v.co.z > front-.01 for v in e.verts)]
            bmesh.ops.bevel(bm, geom=top, offset=radius, segments=2, affect='EDGES')
        bm.normal_update()
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
        for face in bm.faces:
            if face.normal.z > .001:
                self.triangle([v.co for v in face.verts], tone, glass)
        bm.free()

    def triangle(self, vertices, tone, glass):
        a, b, c = vertices
        l, t = np.floor(np.min(vertices, axis=0)[:2]).astype(int)
        r, u = np.ceil(np.max(vertices, axis=0)[:2]).astype(int)
        if l >= SIZE or t >= SIZE or r <= 0 or u <= 0:
            return
        area = np.s_[max(t, 0):u, max(l, 0):r]
        x, y = X[area] - a.x, Y[area] - a.y
        b, c = b-a, c-a
        det = b.x*c.y - c.x*b.y
        if abs(det) < 1.e-7:
            return
        i, j = (x*c.y - y*c.x) / det, (y*b.x - x*b.y) / det
        depth = a.z + i*b.z + j*c.z
        live = (i >= -1.e-6) & (j >= -1.e-6) & (i+j <= 1.000001) & (depth >= self.h[area])
        self.h[area][live] = depth[live]
        self.value[area][live] = tone
        self.glass[area][live] = float(glass)

    def courses(self, brick):
        height, length = (8, 32) if brick else (32, 64)
        level = Y // height
        dx = (X + level * length/2) % length
        dy = Y % height
        seam = np.minimum(np.minimum(dx, length-dx), np.minimum(dy, height-dy))
        joint = np.clip((1.7 - seam) * .73, 0., 1.)
        val = self.rng.uniform(.9, 1.08, (SIZE//height, SIZE//length))
        blocks = val[level.astype(int), ((X/length + level/2) % val.shape[1]).astype(int)]
        self.value *= blocks * (1 + (.19 if brick else -.22)*joint)
        self.h -= joint * .88

    def window(self, x, y, w, h, cols, rows, trim, depth=3.):
        # Recess with a dark gasket, low iron glass and thin dividing bars.
        self.box(x, y, w+4, h+4, depth, trim, 1.25)
        self.box(x, y, w, h, depth+.12, .24, 0)
        self.box(x, y, w-4, h-4, depth+.2, .57, 0, glass=True)
        for n in range(1, cols):
            self.box(x + (n/cols-.5)*w, y, 1.65, h, depth+1.8, trim)
        for n in range(1, rows):
            self.box(x, y + (n/rows-.5)*h, w, 1.9, depth+1.8, trim)
        # Lower the glazing after the Boolean cutout, keeping its gasket.
        self.h[self.glass > .5] = -3.

    def bake(self):
        # Integrate short-range occlusion over the surrounding hemisphere.
        z = self.h
        occ = np.zeros_like(z)
        for dist in (1, 3, 6, 12):
            for axis in (0, 1):
                for delta in (-dist, dist):
                    occ += np.clip((np.roll(z, delta, axis=axis) - z) / dist, 0, 1)
        shade = self.value * np.exp(-.089 * occ)
        shade += (self.rng.random(z.shape) - .5) * .032 * (1-self.glass)
        du = np.roll(z, 1, axis=1) - np.roll(z, -1, axis=1)
        dv = np.roll(z, 1, axis=0) - np.roll(z, -1, axis=0)
        k = .49 / np.sqrt(du*du + dv*dv + 6.25)
        # Four channels in one linear texture. Keep flat normals constant.
        rgba = np.stack([shade, .5+k*du, .5+k*dv, self.glass], axis=-1)
        return np.clip(np.rint(rgba * 63), 0, 63).astype('uint8')


def masonry(brick):
    tile = Tile(.73)
    tile.courses(brick)
    return tile


def walkup(brick):
    t = masonry(brick)
    if brick:
        t.window(64, 62, 76, 81, 3, 3, .61)
        for x in range(24, 105, 8):
            t.box(x, 108, 7.2, 10, 2.6, .79)
        t.box(64, 18, 92, 5, 6, .98)
        t.box(64, 15, 87, 2, 3, .66)
    else:
        t.window(64, 63, 78, 92, 2, 2, .48)
        for x in (19, 109):
            t.box(x, 61, 6, 97, 3, .96)
        t.box(64, 113, 98, 8, 4, .92)
        t.box(64, 118, 104, 3, 5, 1.)
        t.box(64, 14, 98, 6, 6, .94)
        for x in (27, 101):
            t.box(x, 8, 8, 7, 4, .82)
    return t


def curtain(tower):
    t = Tile(.72)
    if tower:
        # A pair of storeys for the landmark's slim anodised vertical fins.
        for y in (0, 64):
            t.window(64, y+34, 121, 44, 4, 1, .90)
            t.box(64, y+5, 128, 9, 3.8, .83)
            t.box(64, y+10, 128, 2.5, 5.5, .97)
            t.box(64, y+60.5, 128, 4, 3.6, .68)
        for x in (2, 34, 64, 94, 126):
            t.box(x, 64, 3, 128, 6.3, .97)
    else:
        t.window(64, 66, 120, 100, 3, 1, .63)
        t.box(64, 94, 120, 2, 4.5, .64)
        t.box(64, 10, 128, 6, 6., .92)
        for x in (3, 125):
            t.box(x, 64, 4, 128, 6, .8)
    return t


def roof():
    t = Tile(.62)
    # Bitumen seams, flashing, drainage and a zinc parapet.
    for i in range(0, SIZE, 16):
        t.box(i, 64, 1.4, 128, .35, .51)
    for i in (2, 126):
        t.box(i, 64, 4, 128, 5, .89)
        t.box(64, i, 128, 4, 5, .89)
    for i in (8, 120):
        t.box(i, 64, 1.2, 120, .7, .48)
    for y in (13, 115):
        for x in (13, 115):
            t.box(x, y, 5, 5, .3, .32)
            for j in (-1.5, 0, 1.5):
                t.box(x+j, y, .7, 5, .6, .6)
    for i in range(9):
        t.box(22+i*10, 65, 9, 8, .8, .7)
    return t


def skylight():
    t = Tile(.46)
    t.window(64, 64, 114, 114, 4, 3, .81)
    for i in (2, 126):
        t.box(i, 64, 4, 128, 7, .96)
        t.box(64, i, 128, 4, 7, .96)
    return t


def louvres():
    t = Tile(.24)
    for y in range(8, 124, 6):
        t.box(64, y, 116, 3, 5, .65)
    for x in (4, 64, 124):
        t.box(x, 64, 5, 128, 6, .86)
    for y in (3, 125):
        t.box(64, y, 128, 6, 7, .92)
    return t


def condenser():
    t = Tile(.83)
    r = np.hypot(X-64, Y-64)
    angle = np.arctan2(Y-64, X-64)
    t.value[r < 54] = .17
    t.h[r < 54] = -5
    blades = (np.cos(8*angle+r*.084) > -.2) & (r < 47)
    t.value[blades] = .51
    t.h[blades] = -3
    grill = ((r < 53) & (r % 6 < 1.5)) | (r < 10) | ((r > 51) & (r < 57))
    t.value[grill] = .75
    t.h[grill] = 1.8
    for i in range(4):
        t.box(64, 64, 109, 1.5, 2.5, .8, angle=i*math.pi/4)
    for x in (7, 121):
        for y in (7, 121):
            t.box(x, y, 5, 5, 2, .44)
    return t


def portico():
    t = Tile(.42)
    t.window(64, 58, 113, 108, 4, 1, .82)
    for x in (48, 80):
        t.box(x, 45, 2.7, 30, 7, .99)
    t.box(64, 92, 128, 5, 5, .83)
    t.box(64, 122, 128, 9, 6, .97)
    return t


def cornice():
    t = Tile(.58)
    for y, h, z, tone in [(14, 15, 2, .76), (28, 5, 4, .98), (64, 52, 2, .79),
                          (96, 9, 5, .95), (111, 4, 7, .47), (121, 14, 9, .98)]:
        t.box(64, y, 128, h, z, tone)
    for x in range(8, SIZE, 16):
        t.box(x, 76, 10, 30, 5, .91)
    return t


def shop():
    t = Tile(.76)
    t.window(64, 62, 106, 83, 3, 1, .56)
    t.box(64, 86, 108, 3.25, 6, .8)
    t.box(64, 10, 128, 18, 6.4, .74)
    t.box(64, 19, 120, 4, 7.5, .9)
    for x in (4, 124):
        t.box(x, 65, 8, 128, 7, .95)
    t.box(64, 114, 128, 12, 6, .43)
    t.box(64, 124, 128, 5, 8, .99)
    return t


def slate():
    t = Tile(.5)
    for row in range(8):
        for col in range(5):
            tone = t.rng.uniform(.68, .84)
            x = 16 + col*32 - row % 2 * 16
            t.box(x, row*16 + 8, 31.4, 15.8, 2, tone, 1.1)
            t.box(x, row*16 + 1, 31.3, 1.6, 3, tone*1.07)
    return t


def export():
    tiles = dict(plex=walkup(True), grey=walkup(False), office=curtain(False),
                 tower=curtain(True), brick=masonry(True), stone=masonry(False),
                 roof=roof(), skylight=skylight(), louvres=louvres(), fan=condenser(),
                 door=portico(), cornice=cornice(), slate=slate(), shop=shop())
    data = np.stack([tile.bake() for tile in tiles.values()])
    packed = base64.b64encode(zlib.compress(data.tobytes(), 9)).decode("ascii")
    layers = {name: i for i, name in enumerate(tiles)}
    OUT.write_text(json.dumps(dict(size=SIZE, layers=layers, data=packed)) + "\n", encoding="utf-8", newline="\n")
    print(f"{len(tiles)} layers, {SIZE} pixels each, {len(packed)} encoded bytes")


if __name__ == "__main__":
    export()
