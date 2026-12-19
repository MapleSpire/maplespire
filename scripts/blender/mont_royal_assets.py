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

"""Mont-Royal in October, for the Montréal city ring.

    blender --background --factory-startup --python scripts/blender/mont_royal_assets.py -- \
        --out src/canvas3d/decor/assets [--preview reports/view3d-quality/blender/<run>]

An elongated ridge carries three summits, from Westmount across Outremont
to the Colline de la Croix. The downtown face drops below the chalet's
limestone lookout. The Olmsted road, paths and Beaver Lake shoreline are
constraints in the terrain triangulation. The trees sit on the resulting
surface, with more detail for specimens at the edge of the woods. Local
occlusion is baked onto the joined mesh before export.

Contract with the engine (decor/backgrounds.ts): the mesh is merged into the
CITY's one material (vertex colours over the facade atlas), so it carries
COLOR_0 for each tone. UVs are packed into the same material.
At v = 0.5, U selects neutral stone (0.1), water (0.5) or bright
steel (0.9). Leaf clusters sample their own tile using u = 0.06..0.14,
v = 0.64..0.96 in glTF. Blender flips v at export.

Units: the nominal mountain radius is R = 100 at the origin, the downtown
face (escarpment, belvedere) toward Blender -Y = glTF +Z; the engine scales
R onto its mount radius and yaws that face toward the iso camera. The lawn
skirt reaches APRON_R (< 1.2 R); nothing reaches farther, and nothing dips
under the street (z >= 0). Deterministic: one seeded numpy generator, no
wall clock.
"""

import json
import math
import os
from pathlib import Path
import struct
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt

sys.dont_write_bytecode = True  # no __pycache__ beside the scripts
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import canadiana_assets as ca  # noqa: E402  (helpers; its __main__ does not run)
from canopy import bake_tree, sprays  # noqa: E402

R = 100.0
LAWN_H = 1.4          # the park's lawn at the mountain's foot
SKIRT = 1.06          # the lawn skirt's outer edge, × the foot radius …
SKIRT_H = 0.3         # … and its height there: UNDER the city's lawn pads
                      # (0.95 maquette, backgrounds.ts fillCellBuilt), so the
                      # park runs on into the city's park cells with no seam —
                      # montroyal-m1/city-mont-royal.png: a round sidewalk ring
                      # with a curb made the whole landmark a cake on a plate.
                      # Its faces carry UP normals (custom normals, set after
                      # the join), and the foothills' own normals bend to UP
                      # over their last 18 % (montroyal4: a lit rim where the
                      # wooded slope met the lawn)

# The three summits (plan x, y; Blender -Y = the downtown face, +X = the
# ridge's east end), strung ALONG an elongated ridge seen broadside from the
# city, each its own peak with a saddle on either side of it.
CROIX = (44.0, -6.0)        # Colline de la Croix, 233 m — the cross, highest
OUTREMONT = (-6.0, 19.0)    # 211 m, set back
WESTMOUNT = (-64.0, 2.0)    # 201 m, the lowest, the west end

# the ridge's spine, west to east: the crest line the summits sit on
SPINE = [(-92.0, 4.0), (-64.0, 2.0), (-36.0, 8.0), (-6.0, 17.0), (20.0, 5.0), (44.0, -6.0), (74.0, -12.0),
         (94.0, -14.0)]


def _wrap(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


def _foot_raw(theta):
    """An elongated, lobed foot: an ellipse longer along the ridge (X), the
    downtown face (-Y) nearer the crest than the back slope (+Y), lobes
    toward the two ends, Outremont's back and two spurs, a few harmonics."""
    c, s = math.cos(theta), math.sin(theta)
    a, b = 1.0, (0.66 if s < 0 else 0.78)
    ell = a * b / math.sqrt((b * c) ** 2 + (a * s) ** 2)
    lobes = (0.10 * math.exp(-(_wrap(theta - math.pi) / 0.32) ** 2)
             + 0.07 * math.exp(-(_wrap(theta + 0.22) / 0.30) ** 2)
             + 0.07 * math.exp(-(_wrap(theta - 1.62) / 0.40) ** 2)
             + 0.05 * math.exp(-(_wrap(theta + 2.25) / 0.28) ** 2)
             + 0.04 * math.exp(-(_wrap(theta - 0.75) / 0.25) ** 2))
    harm = 1 + 0.035 * math.sin(3 * theta + 0.4) + 0.025 * math.sin(5 * theta + 1.7) + 0.015 * math.sin(7 * theta + 0.3)
    return (ell + lobes) * harm


_FOOT_MAX = max(_foot_raw(2 * math.pi * k / 720) for k in range(720))
FOOT_MAX = 1.10  # the foot's farthest lobe (the west end), × R


def foot(theta):
    """The mountain's irregular foot (plan radius at bearing theta),
    normalised so the farthest lobe stands at FOOT_MAX."""
    return R * FOOT_MAX * _foot_raw(theta) / _FOOT_MAX


APRON_R = max(foot(2 * math.pi * k / 720) for k in range(720)) * SKIRT   # the asset's plan radius
PARK_R = 1.08 * R    # the park trees off the foot stop here (the city's own start at 1.12)

UV_PLAIN = (0.1, 0.5)
# Keep both tree tiles inside the plain material's U band. V separates
# them from paving after glTF's vertical flip. See montRoyalGeometry.
LEAF_CORNERS = ((0, 0), (1, 0), (1, 1), (0, 1), (.5, .5))
UV_WATER = (0.5, 0.5)
UV_LIT = (0.9, 0.5)

RNG = np.random.default_rng(1876)  # the year Olmsted's park opened


def lin(h):
    return ca.srgb_to_linear(ca.hex_rgb(h))


# palette (sRGB authored, stored linear)
# the open ground between sparse trees: a late-October dry grass, the same
# family as the meadows and the lawn so the foothills fade into the park
# (#93925A, a khaki, lit as a bare brown mound in the app between crowns:
# tp8-montroyal4-m2/city-mont-royal.png)
OPEN = lin("#71824F")
MEADOW = lin("#9DAD6B")
# the park at the foot: EXACTLY the city's park lawn (backgrounds.ts
# CITY.lawn #97A97E × the park's 0.96 tone, fillCellBuilt's mount branch),
# so the skirt and the city's park pads are one lawn
LAWN = lin("#97A97E") * 0.96
GRAVEL = lin("#D8C092")
# grey limestone: the escarpment's bare band must read as ROCK, not as a
# bare brown slope (#8B8173 did, tp8-montroyal4-m3/city-mont-royal.png)
ROCK = lin("#8F8B83")
ROCK_DARK = lin("#79766F")
STONE = lin("#E8DFC6")          # chalet / belvedere limestone
STONE_SHADE = lin("#BFB49A")
ROOF = lin("#AC4E2F")
WINDOW = lin("#24343A")
CORNICE = lin("#633D2B")
SASH = lin("#BB8855")
# the cross: warm white steel (B >= 0.6 linear, so the GLB test's
# near-white check holds); the engine adds MONT_ROYAL_LIT_GAIN on top
CROSS = lin("#FFF1D4")
CONCRETE = lin("#B3AEA4")
WATER = lin("#367D81")
SHALLOWS = lin("#79BAB1")
BARK = lin("#584639")
BIRCH_BARK = lin("#C8B895")
BIRCH_GOLD = [lin("#c28728"), lin("#9e7022"), lin("#bc9f44")]
EVERGREEN = [lin("#355B3E"), lin("#496333"), lin("#294D3A"), lin("#365536")]

# Mixed October woods. The brighter colours trace the exposed spurs.
LEAF_RAMP = [(0.00, lin("#3F652E")), (0.14, lin("#5C762B")), (0.28, lin("#868421")), (0.42, lin("#BD8A1F")),
             (0.55, lin("#DB8D1D")), (0.67, lin("#DE641C")), (0.79, lin("#C64320")), (0.90, lin("#A3261A")),
             (1.00, lin("#832023"))]

def leaf_tone(h):
    h = min(1.0, max(0.0, h))
    for (h0, c0), (h1, c1) in zip(LEAF_RAMP, LEAF_RAMP[1:]):
        if h <= h1:
            f = (h - h0) / (h1 - h0)
            return c0 + (c1 - c0) * f
    return LEAF_RAMP[-1][1]


# ── the bmesh builder ─────────────────────────────────────────────────────────

class Mesh:
    """A bmesh with the UVMap + Color corner layers and a face flag for the
    ground (1 the lawn skirt, 2 the terrain: their normals are bent UP after
    the join). One part per instance; `finish` makes an object whose shading
    the caller sets."""

    def __init__(self):
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")
        self.col = self.bm.loops.layers.float_color.new("Color")
        self.flag = self.bm.faces.layers.int.new("mr_ground")

    def v(self, co):
        return self.bm.verts.new(co)

    def face(self, verts, rgbs, uv=UV_PLAIN, ground=0):
        try:
            f = self.bm.faces.new(verts)
        except ValueError:
            return None
        if not isinstance(rgbs, list):
            rgbs = [rgbs] * len(verts)
        for loop, rgb in zip(f.loops, rgbs):
            loop[self.uv].uv = uv
            loop[self.col] = (float(rgb[0]), float(rgb[1]), float(rgb[2]), 1.0)
        f[self.flag] = ground
        return f

    def finish(self, name, smooth_angle=None):
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)
        self.bm.free()
        obj = bpy.data.objects.new(name, me)
        bpy.context.collection.objects.link(obj)
        me.color_attributes.active_color = me.color_attributes["Color"]
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        if smooth_angle is None:
            bpy.ops.object.shade_flat()
        else:
            # marks sharp edges as an attribute (no modifier), so it survives
            # the join below
            bpy.ops.object.shade_smooth_by_angle(angle=math.radians(smooth_angle))
        return obj


def smoothstep(a, b, x):
    t = min(1.0, max(0.0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


# ── the terrain ──────────────────────────────────────────────────────────────
# Four terms, each readable on its own:
#   apron    a broad, low swell over the whole foot whose slope dies to zero
#            AT the foot (the long gentle foothills: no rim on the lawn);
#   plateau  the mass raised behind the escarpment along the downtown face,
#            fading out over the back slope and toward the west end;
#   ridge    a low crest along the spine;
#   summits  three peaks elongated along the ridge, far enough apart that
#            their tails meet in SADDLES well under each of them.
# montroyal4: the earlier massif summed a tall continuous ridge term (18.5)
# and a big base swell under three round bumps, so the saddles sat within a
# few units of the side summits and the whole read as one dome.

APRON_H = 9.5
RIDGE_H = 6.0
RIDGE_SIG_FRONT = 13.0    # the downtown (-Y) flank: steep
RIDGE_SIG_BACK = 26.0     # the back (+Y) slope: long and gentle
SUMMITS = [  # x, y, height, sigma along, sigma on the downtown (-Y) side, sigma behind
    (CROIX[0], CROIX[1], 31.0, 19.0, 16.0, 17.0),
    (OUTREMONT[0], OUTREMONT[1], 18.0, 16.0, 13.0, 16.0),
    (WESTMOUNT[0], WESTMOUNT[1], 28.0, 16.5, 13.5, 16.0),
]
# the escarpment: the plateau's front edge, a line across the downtown face
# (x, y), and the plateau's height behind it
# (under the Croix it runs well in front of the summit: at y -21 it lay
# right under the Olmsted road and, with the road and the summit meadow,
# left the Croix's whole face bare, montroyal4 it2 preview)
ESC = [(-50.0, -12.0), (-30.0, -22.0), (-10.0, -28.0), (6.0, -29.5), (22.0, -31.0), (38.0, -32.0),
       (54.0, -31.0), (70.0, -29.0), (90.0, -27.0)]
ESC_X = np.array([p[0] for p in ESC])
ESC_Y = np.array([p[1] for p in ESC])
ESC_H = 8.5
ESC_W = 3.0
# on the downtown shoulder between the Croix and Outremont, facing downtown,
# on the escarpment's lip
CHALET = (6.0, -6.0)
CHALET_W, CHALET_D = 20.0, 8.6
BELV = (6.0, -15.0)           # the belvedere's centre (its half-moon faces -Y)
BELV_R = 10.5
LAKE = (-30.0, 13.0)          # Beaver Lake on the west saddle
LAKE_R = 8.0
# a lookout on the Olmsted road's upper bend (the Camillien-Houde side),
# facing out over the east foot
LOOKOUT = (78.5, -22.5)
LOOKOUT_R = 4.6
LOOKOUT_FACE = math.atan2(-0.4, 0.92)

_SP = np.array(SPINE)
_SP_LENS = [float(np.hypot(*(_SP[i + 1] - _SP[i]))) for i in range(len(_SP) - 1)]
_SP_TOTAL = sum(_SP_LENS)


def spine_d(x, y):
    """Signed plan distance to the spine (negative on the downtown side) and
    the along-ridge fraction 0 (west end) … 1 (east end)."""
    best = (1e9, 0.0, 0.0)
    run = 0.0
    for i in range(len(_SP) - 1):
        p0, p1 = _SP[i], _SP[i + 1]
        d = p1 - p0
        u = max(0.0, min(1.0, ((x - p0[0]) * d[0] + (y - p0[1]) * d[1]) / (d[0] ** 2 + d[1] ** 2)))
        qx, qy = p0[0] + u * d[0], p0[1] + u * d[1]
        dist = math.hypot(x - qx, y - qy)
        if dist < best[0]:
            # side: the spine runs west → east, so its left (+Y) is the back
            side = d[0] * (y - qy) - d[1] * (x - qx)
            best = (dist, 1.0 if side >= 0 else -1.0, (run + u * _SP_LENS[i]) / _SP_TOTAL)
        run += _SP_LENS[i]
    return best[0] * best[1], best[2]


def foot_t(x, y):
    """How far out along its bearing a point lies: 1 at the foot."""
    return math.hypot(x, y) / foot(math.atan2(y, x))


def esc_y(x):
    return float(np.interp(x, ESC_X, ESC_Y))


def esc_window(x):
    return smoothstep(-52.0, -24.0, x) * smoothstep(96.0, 70.0, x)


def esc_band(x, y):
    """1 on the escarpment's face (within ~2 units of its line), 0 off it."""
    return smoothstep(4.5, 1.5, abs(y - esc_y(x))) * esc_window(x)


def plateau(x, y, sd):
    """The mass behind the escarpment: ESC_H behind its lip, 0 in front,
    fading over the back slope and toward the two ends."""
    win = esc_window(x)
    if win <= 0.0:
        return 0.0
    z = (y - esc_y(x)) / ESC_W
    front = 1.0 / (1.0 + math.exp(-max(-40.0, min(40.0, z))))
    back = math.exp(-0.5 * (max(0.0, sd) / 30.0) ** 2)
    return ESC_H * win * front * back


def raw_h(x, y):
    t = foot_t(x, y)
    if t >= 1:
        return 0.0
    # the apron: (1 - t^2)^2 has zero slope AT the foot, so the foothills run
    # out flat onto the lawn
    h = APRON_H * (1 - t * t) ** 2
    sd, along = spine_d(x, y)
    inner = smoothstep(1.0, 0.5, t)
    sg = RIDGE_SIG_FRONT if sd < 0 else RIDGE_SIG_BACK
    h += inner * RIDGE_H * (0.75 + 0.25 * math.sin(math.pi * along)) * math.exp(-0.5 * (sd / sg) ** 2)
    h += inner * plateau(x, y, sd)
    for sx, sy, sh, sa, sf, sb in SUMMITS:
        gy = sf if y < sy else sb
        h += inner * sh * math.exp(-0.5 * (((x - sx) / sa) ** 2 + ((y - sy) / gy) ** 2))
    # A spur below each shoulder, broken by folds in the escarpment.
    rough = smoothstep(0.95, 0.5, t)
    h += rough * (1.9 * math.sin(0.085 * x + 0.6) * math.cos(0.075 * y - 0.4)
                  + 1.45 * math.sin(0.16 * x + 0.11 * y + 1.1)
                  + 0.8 * math.cos(0.28 * x - 0.13 * y))
    h += inner * (5.0 * math.exp(-((x + 44) / 13) ** 2 - ((y + 14) / 9) ** 2)
                  + 6.5 * math.exp(-((x - 66) / 14) ** 2 - ((y + 16) / 11) ** 2))
    return max(0.0, h)


SHELF_H = raw_h(BELV[0], BELV[1] + 4.0)
LAKE_H = raw_h(*LAKE) - 1.0


def terrain_h(x, y):
    """Height over the lawn: the massif, the belvedere shelf, the lake
    basin, the lookout's pad."""
    h = raw_h(x, y)
    # the belvedere shelf: flat round the terrace and the chalet
    # — the chalet's footprint and the half-moon, and a few units round
    # them: a wide round shelf cut a dark rock wall into the Croix's west
    # flank (tp7-montroyal3-f/city-mont-royal.png), a narrow round one left
    # the terrace's front on a tall pale retaining wall (tp7-montroyal3-g);
    # in front of the terrace the escarpment drops straight off it
    d_box = math.hypot(max(abs(x - CHALET[0]) - CHALET_W / 2, 0.0), max(abs(y - CHALET[1]) - CHALET_D / 2, 0.0))
    d_belv = max(0.0, math.hypot(x - BELV[0], y - BELV[1]) - BELV_R)
    reach = 5.5 if y > BELV[1] else 3.0
    w = smoothstep(reach, 0.8, min(d_box, d_belv))
    h = h + (SHELF_H - h) * w
    # Beaver Lake's basin and the Camillien-Houde turnout
    d_lake = math.hypot(x - LAKE[0], y - LAKE[1])
    h += (LAKE_H - h) * smoothstep(LAKE_R + 6.0, LAKE_R + 1.5, d_lake)
    d_turn = math.hypot(x - LOOKOUT[0], y - LOOKOUT[1])
    if d_turn < LOOKOUT_R + 3:
        h += (raw_h(*LOOKOUT) - h) * smoothstep(LOOKOUT_R + 3, LOOKOUT_R - 0.2, d_turn)
    return max(0.0, h)


def ground_z(x, y):
    t = foot_t(x, y)
    if t < 1:
        return LAWN_H + terrain_h(x, y)
    # the lawn skirt sloping down under the city's pads
    return LAWN_H + (SKIRT_H - LAWN_H) * min(1.0, (t - 1) / (SKIRT - 1))


def grad(x, y, e=1.5):
    gx = (ground_z(x + e, y) - ground_z(x - e, y)) / (2 * e)
    gy = (ground_z(x, y + e) - ground_z(x, y - e)) / (2 * e)
    return gx, gy


def slope(x, y, e=1.5):
    return math.hypot(*grad(x, y, e))


def downhill(x, y, e=2.0):
    gx, gy = grad(x, y, e)
    n = math.hypot(gx, gy) + 1e-9
    return -gx / n, -gy / n


# ── paths: Catmull-Rom polylines over the terrain ───────────────────────────

PATHS = [
    # the Olmsted road (chemin Olmsted): from the east foot at avenue des
    # Pins up the east face in two long hairpins, round under the summit, to
    # the chalet's east end — wide and light, the one road that must read.
    # Its upper reach runs along the escarpment's lip, well under the cross
    # (at y -15 it crossed the Croix's face half-way up and, with the summit
    # meadow, left that face bare: tp8-montroyal4-m2/city-mont-royal.png)
    ([(101, -30), (86, -38), (70, -49), (54, -54), (42, -50), (44, -43), (62, -39), (73, -31), (75, -23),
      (68, -22), (57, -27), (40, -28), (26, -22), (17, -13)], 2.55),
    # summit path from the chalet to the cross
    ([(17, -13), (20, -6), (25, -1), (33, 0), (40, -5)], 1.7),
    # the stair up the escarpment from the foot (Peel street's stair) to the
    # terrace's west end
    ([(-8, -76), (-5, -60), (-9, -47), (-3, -36), (-6, -27), (-5, -14)], 1.9),
    # from the chalet's west end over the saddle to the lake
    ([(-5, -14), (-8, -6), (-12, 2), (-18, 6), (-21, 8)], 1.9),
    # the lake path, from the west foot along Westmount's front to the lake
    ([(-116, -6), (-98, -10), (-82, -15), (-66, -18), (-50, -12), (-43, -4), (-39, 7)], 1.9),
    # round Beaver Lake
    ([(-30, 24), (-20, 20), (-19, 8), (-29, 2), (-41, 6), (-41, 18), (-30, 24)], 1.55),
    # from the north foot (Outremont) over the back slope to the lake
    ([(-8, 90), (-2, 72), (-12, 56), (-6, 42), (-18, 30), (-26, 24)], 2.2),
]


def catmull(pts, step=3.3):
    out = []
    P = [pts[0]] + list(pts) + [pts[-1]]
    for i in range(1, len(P) - 2):
        p0, p1, p2, p3 = (np.array(P[j], dtype=float) for j in (i - 1, i, i + 1, i + 2))
        n = max(2, int(np.linalg.norm(p2 - p1) / step))
        for k in range(n):
            t = k / n
            t2, t3 = t * t, t * t * t
            q = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
            out.append(q)
    out.append(np.array(pts[-1], dtype=float))
    return out


PATH_PTS = [(catmull(p), w) for p, w in PATHS]
PATH_ARR = np.concatenate([np.array(p) for p, _ in PATH_PTS])
PATH_W = np.concatenate([np.full(len(p), w) for p, w in PATH_PTS])


def path_clear(x, y):
    """Distance to the nearest path's EDGE (negative on the path)."""
    d = np.hypot(PATH_ARR[:, 0] - x, PATH_ARR[:, 1] - y) - PATH_W / 2
    return float(d.min())


# ── clearings around the landmarks ──────────────────────────────────────────

CROSS_AT = None  # the summit, found on the terrain


def meadow_shapes():
    cx, cy, _ = CROSS_AT
    return [
        # the summit meadow round the cross, reaching west toward the path
        # (8.5 left the summit a bald dome under the cross, tp7-final-dpr1)
        ((cx - 1.5, cy + 0.5), lambda a: 5.8 * (1 + 0.13 * math.sin(3 * a + 0.5) + 0.07 * math.sin(5 * a + 2.1)
                                                   + 0.18 * math.exp(-(_wrap(a - math.pi) / 0.6) ** 2)), 0.0),
        # the chalet's lawn: a rounded rectangle round the chalet and terrace
        ((CHALET[0], (CHALET[1] + BELV[1]) / 2 + 1.5), lambda a: _superellipse(a, 14.0, 9.0, 4.0), 0.0),
        # the lake's shore
        (LAKE, lambda a: (LAKE_R + 5.0) * (1 + 0.08 * math.sin(3 * a + 1.0)), 0.0),
    ]


def _superellipse(a, hx, hy, p):
    c, s = abs(math.cos(a)), abs(math.sin(a))
    return 1.0 / (((c / hx) ** p + (s / hy) ** p) ** (1.0 / p))


def in_meadow(x, y, margin=0.0):
    """How far inside the nearest meadow outline a point lies (> 0 inside)."""
    best = -1e9
    for (mx, my), rad, _ in MEADOWS:
        a = math.atan2(y - my, x - mx)
        best = max(best, rad(a) - math.hypot(x - mx, y - my) - margin)
    return best


MEADOWS = None


def find_summit():
    best = (-1.0, 0.0, 0.0)
    sx, sy = CROIX
    for dx in np.linspace(-10, 10, 41):
        for dy in np.linspace(-10, 10, 41):
            z = ground_z(sx + dx, sy + dy)
            if z > best[0]:
                best = (z, sx + dx, sy + dy)
    return best[1], best[2], best[0]


ROCK_SLOPE = 1.9        # the slope where bare rock starts to show …
TREELESS_SLOPE = 3.4    # … and where no crown holds any more


def clearing(x, y):
    """Where no crown grows: the meadows, the belvedere, the lookout, the
    lake, the steepest rock (the escarpment's face)."""
    if in_meadow(x, y) > -1.0:
        return "meadow"
    if math.hypot(x - BELV[0], y - BELV[1]) < BELV_R + 3:
        return "shelf"
    if math.hypot(x - LOOKOUT[0], y - LOOKOUT[1]) < LOOKOUT_R + 2.5:
        return "lookout"
    s = slope(x, y)
    if s > TREELESS_SLOPE or (s > 2.0 and abs(x - BELV[0]) < BELV_R and esc_band(x, y) > 0.75):
        return "cliff"
    return None


# The engine's key light (lit/lighting.ts: azimuth -55°, elevation 38°, in
# three's frame (cos el sin az, sin el, cos el cos az)), carried into this
# asset's frame: the engine yaws the maquette +40° (backgrounds.ts
# MONT_ROYAL_YAW), so undo that yaw, then three (x, y, z) -> Blender
# (x, -z, y).
def _key_light():
    az, el, yaw = math.radians(-55), math.radians(38), math.radians(-40)
    lx, ly, lz = math.cos(el) * math.sin(az), math.sin(el), math.cos(el) * math.cos(az)
    x2 = lx * math.cos(yaw) + lz * math.sin(yaw)
    z2 = -lx * math.sin(yaw) + lz * math.cos(yaw)
    return np.array([x2, -z2, ly])


KEY = _key_light()


def hillshade(x, y, e=3.0):
    """Baked relief: a crown takes the light its SLOPE would get, relative to
    flat ground (1). Every crown's own dome faces up, so under the engine's
    light a forested slope away from the sun shaded exactly like one toward
    it, and from the iso camera the mountain read flat (tp5-montroyal-m2/
    city-mont-royal.png). The city bakes its own sun ramp the same way. The
    floor is 0.72, not 0.62: the deepest shade read as dark blotches on the
    back slopes (montroyal4)."""
    gx, gy = grad(x, y, e)
    n = np.array([-gx, -gy, 1.0])
    n /= np.linalg.norm(n)
    shade = float(np.dot(n, KEY)) / KEY[2]
    return min(1.2, max(0.72, 1 + 0.55 * (shade - 1)))


# ── slow noise: the fields the woods are drawn from ─────────────────────────

_NPH = RNG.random((6, 4)) * 2 * math.pi


def noise(x, y, k, f=1.0):
    """A smooth pseudo-noise in about [-1, 1], wavelengths ~50-110 units at
    f = 1: one field per k (species, hue, groves …)."""
    p = _NPH[k]
    a = math.sin(0.061 * f * x + 0.023 * f * y + p[0]) * math.cos(0.052 * f * y - 0.017 * f * x + p[1])
    b = math.sin(0.113 * f * x - 0.087 * f * y + p[2]) * math.cos(0.071 * f * x + 0.094 * f * y + p[3])
    return 0.75 * a + 0.55 * b


# ── the woods: a planned list, then its crowns ──────────────────────────────
# The trees are PLANNED first (where, which species, how big, which tone),
# so the terrain under them can take their colour; then each is built.

def elevation(x, y):
    return (ground_z(x, y) - LAWN_H) / max(1.0, CROSS_AT[2] - LAWN_H)


def exposure(x, y):
    """-1 a slope turned from the key light … +1 one turned to it."""
    return max(-1.0, min(1.0, (hillshade(x, y) - 1.0) / 0.16))


def summit_near(x, y):
    """1 on a summit top, falling to 0 a dozen units away (the summit
    meadows the woods thin toward)."""
    cx, cy, _ = CROSS_AT
    best = 0.0
    for (sx, sy), rr in (((cx, cy), 12.0), (OUTREMONT, 9.0), (WESTMOUNT, 9.0)):
        best = max(best, smoothstep(rr, rr * 0.4, math.hypot(x - sx, y - sy)))
    return best


def maple_hue(x, y, e, expo, back, t):
    """Where on the leaf ramp a maple stands: greens at the foot, reds and
    oranges on the slopes, golds up high; redder on the sunny faces, yellower
    on the cool back slope; a slow noise and a per-tree spread so no slope is
    one colour."""
    h = 0.14 + 0.31 * smoothstep(0.06, 0.35, e)
    h += (0.26 - h) * smoothstep(0.57, 0.97, e)
    h += 0.09 * expo - 0.08 * back
    h += 0.34 * noise(x, y, 1) + 0.12 * noise(x, y, 2, 2.9)
    h += 0.31 * (RNG.random() - 0.5)
    if t > 1.0:
        h = 0.05 + 0.72 * RNG.random()
    # Olive and yellow-green stands dominate. Keep individual copper
    # groups on exposed, early-turning shoulders.
    return .055 + .36 * h + .38 * smoothstep(.54, .9, h)


def pick_kind(x, y, e, back, t):
    pc = 0.065 + 0.08 * smoothstep(0.35, 0.9, e) + 0.04 * back + 0.095 * noise(x, y, 3)
    pc = min(0.20, max(0.024, pc if t < 0.9 else min(pc, 0.1)))
    pb = 0.03 + 0.045 * smoothstep(0.3, 0.85, e) + 0.025 * noise(x, y, 4)
    u = RNG.random()
    if u < pc:
        return "conifer"
    if u < pc + pb:
        return "birch"
    return "maple"


TRUNK_START = 0.83   # fraction of the foot radius where the canopy opens onto the lawn


def plan_woods(budget):
    """Plant groves by exposure, with closer spacing on steep slopes.
    Save detailed trunks and lobed crowns for the lawn and near ridges."""
    trees = []
    placed = np.zeros((0, 3))
    tris = 0
    tries = 0
    while tries < 150000 and tris < budget - 32:
        tries += 1
        # Draw from the shoulder patches first to avoid leaving bare
        # ground between the hairpins. Then scatter into the denser
        # grove centres and soften their edges with isolated park trees.
        if tris < 0.33 * budget and tries <= 12000:
            x = RNG.uniform(-89, -40) if RNG.random() < 0.4 else RNG.uniform(19, 74)
            y = RNG.uniform(-42.0, -5.0)
        else:
            a = RNG.random() * math.tau
            d = math.sqrt(RNG.random()) * min(PARK_R, foot(a) * 1.11)
            x, y = d * math.cos(a), d * math.sin(a)
        t = foot_t(x, y)
        sd, _ = spine_d(x, y)
        back = smoothstep(8.0, 40.0, sd)
        e = elevation(x, y) if t < 1 else 0.0
        sn = summit_near(x, y)
        grove = max(0.0, min(1.0, 0.5 + 0.56 * noise(x, y, 5, 2.2)))
        dens = (1 - 0.6 * sn) * (1 - 0.85 * back)
        dens *= (1 - smoothstep(0.64, 1.1, t) * (1 - 0.46 * grove ** 3))
        if RNG.random() > dens or clearing(x, y) is not None:
            continue
        kind = pick_kind(x, y, e, back, t)
        # sizes: many small, a few big; smaller up high, bigger on the
        # lower slopes (montroyal4: every crown 4.6-7.4 across)
        big = (1.06 - 0.22 * smoothstep(0.3, 0.95, e)) if t < 1.0 else 0.72
        u = RNG.random()
        if kind == "maple":
            r = (3.6 + 3.05 * u ** 1.1) * big
            form = "oval" if RNG.random() < 0.28 else ("spread" if RNG.random() < 0.3 else "round")
            cr = r
        elif kind == "conifer":
            r = (1.5 + 1.6 * u) * (0.9 + 0.2 * big)
            form = "tall"
            cr = r
        else:
            r = (2.0 + 1.2 * u) * big
            form = "birch"
            cr = 0.72 * r
        # keep the trees in front of (below) the terrace short: the chalet
        # and its lookout stay in view from the city
        if y < BELV[1] and abs(x - BELV[0]) < 24 and y > BELV[1] - 26:
            r *= 0.72
            cr *= 0.72
        if t > 0.88:
            r *= 0.78
            cr *= 0.78
        if path_clear(x, y) < 0.49 * cr + 0.25:
            continue
        if len(placed):
            stretch = math.sqrt(1 + min(1.35, slope(x, y)) ** 2) if t < 1 else 1.0
            k = 0.57 if kind == "conifer" else 0.65
            dd = np.hypot(placed[:, 0] - x, placed[:, 1] - y) - k * (placed[:, 2] + cr) / stretch
            if dd.min() < 0:
                continue
        if kind == "maple":
            tone = leaf_tone(maple_hue(x, y, e, exposure(x, y), back, t)) * (0.94 + 0.12 * RNG.random())
            n = 6 if r < 4.7 else 7
        elif kind == "conifer":
            tone = EVERGREEN[int(RNG.random() * len(EVERGREEN))] * (0.9 + 0.25 * RNG.random())
            n = 5 if r > 2.4 else 4
        else:
            tone = BIRCH_GOLD[int(RNG.random() * len(BIRCH_GOLD))] * (0.94 + 0.12 * RNG.random())
            n = 5
        # Overlapping boughs plus a tapered trunk on trees clear of the ground.
        cost = 2 * n + (6 if t > TRUNK_START or kind == "birch" else 0)
        placed = np.vstack([placed, [x, y, cr]])
        trees.append({"kind": kind, "x": x, "y": y, "r": r, "cr": cr, "form": form, "n": n, "tone": tone, "t": t})
        tris += cost
    counts = {}
    for tr in trees:
        counts[tr["kind"]] = counts.get(tr["kind"], 0) + 1
    sizes = np.array([tr["cr"] for tr in trees])
    print(f"[mont-royal] woods: {counts}  {tris} tris  ({tries} darts); crown radius "
          f"p10 {np.percentile(sizes, 10):.1f} p50 {np.percentile(sizes, 50):.1f} p90 {np.percentile(sizes, 90):.1f}; "
          f"{sum(1 for tr in trees if tr['t'] >= 1)} on the lawn")
    return trees


def plant(m, tr, ground):
    x, y, r = tr["x"], tr["y"], tr["cr"]
    fir = tr["kind"] == "conifer"
    birch = tr["kind"] == "birch"
    raised = tr["t"] > TRUNK_START or birch
    height = {"birch": 3.06, "oval": 2.26, "spread": 1.75, "round": 2.02, "tall": 3.87}[tr["form"]]
    h = r * height * RNG.uniform(.91, 1.12)
    base = ground + r * ((.91 if birch else .55) if raised else -.36)
    width = r * (1.11 if raised else 1.36)
    if raised:
        trunk(m, x, y, max(0., ground-.65), base+h*.54, r*.107, BIRCH_BARK if birch else BARK)
    colour = tr["tone"] * hillshade(x, y)
    phase = RNG.random() * math.tau
    radial = m.bm.verts.layers.float_vector.get("mr_radial")
    # Reallocate two quads to one curved leader without changing the budget.
    count = tr["n"] if fir else tr["n"] - 1
    for fan in sprays(RNG, count, fir, phase, arched=not fir):
        pts, tones = [], []
        for p, _, light in fan:
            v = m.v((x + width*p.x, y + width*p.y, max(.04, base + h*p.z)))
            v[radial] = Vector((p.x, p.y, (p.z-.34)*2.06)).normalized()
            pts.append(v)
            tones.append(colour * light)
        flip = RNG.random() < .5
        faces = [(0, 1, 2, 3)] if len(pts) == 4 else [(i, (i+1) % 4, 4) for i in range(4)]
        for ids in faces:
            face = m.face([pts[i] for i in ids], [tones[i] for i in ids], ground=3)
            for loop, i in zip(face.loops, ids):
                u, v = LEAF_CORNERS[i]
                loop[m.uv].uv = (.06 + .04 * (int(fir) + (1-u if flip else u)), .36 - .32*v)


def trunk(m, x, y, z0, z1, w, rgb):
    """A 3-sided trunk (6 triangles)."""
    ph = RNG.random() * 6.283
    lo = [m.v((x + w * math.cos(ph + 2.094 * k), y + w * math.sin(ph + 2.094 * k), z0)) for k in range(3)]
    hi = [m.v((x + 0.7 * w * math.cos(ph + 2.094 * k), y + 0.7 * w * math.sin(ph + 2.094 * k), z1)) for k in range(3)]
    for k in range(3):
        k2 = (k + 1) % 3
        m.face((lo[k], lo[k2], hi[k2], hi[k]), [rgb * 0.8, rgb * 0.8, rgb, rgb])


def surface_z(terrain, x, y):
    # Seat trunks on the rendered triangles. The lawn pads outside the
    # apron belong to the city.
    point, *_ = terrain.ray_cast(Vector((x, y, 120)), Vector((0, 0, -1)))
    return max(0.95, point.z) if point else 0.95


def build_canopy(m, trees, plan):
    points, faces, _ = plan
    terrain = BVHTree.FromPolygons(points, faces, all_triangles=True)
    m.bm.verts.layers.float_vector.new("mr_radial")
    for tr in trees:
        ground = surface_z(terrain, tr["x"], tr["y"])
        plant(m, tr, ground)


# ── the terrain mesh ─────────────────────────────────────────────────────────

def terrain_plan():
    """Use a single triangulation for the land, paths, shoreline and water.
    A shared edge at every crossing keeps the gravel on the slope even at
    grazing angles. Grade each road across the slope by giving both sides
    of its cross-section the centre-line elevation."""
    xy, level, regions = [], {}, []

    def point(x, y, z=None):
        if z is not None:
            level[len(xy)] = z
        xy.append(Vector((x, y)))
        return len(xy) - 1

    def outline(center, radius, count):
        return [point(center[0] + radius(a) * math.cos(a), center[1] + radius(a) * math.sin(a))
                for a in np.linspace(0, math.tau, count, endpoint=False)]

    # The outermost constraint clips the triangulation to the lawn apron.
    regions.append(outline((0, 0), lambda a: SKIRT * foot(a), 64))
    outline((0, 0), foot, 64)
    regions.append(outline(LAKE, lambda a: LAKE_R * (0.91 + 0.14 * math.sin(3 * a + 0.6)
                                                     + 0.08 * math.cos(5 * a)), 28))
    point(*LAKE)
    outline(LAKE, lambda a: 0.5 * LAKE_R, 7)
    for center, radius, _ in MEADOWS:
        regions.append(outline(center, radius, 18))
    outline(BELV, lambda a: BELV_R + 0.35, 22)
    outline(LOOKOUT, lambda a: LOOKOUT_R, 10)
    point(*CROSS_AT[:2])
    point(*WESTMOUNT)
    point(*OUTREMONT)
    for pts, width in PATH_PTS:
        prev = None
        for i, p in enumerate(pts):
            if foot_t(*p) > 1.0:
                continue
            delta = pts[min(i + 1, len(pts) - 1)] - pts[max(i - 1, 0)]
            offset = np.array([-delta[1], delta[0]]) * (0.5 * width / np.linalg.norm(delta))
            z = ground_z(*p)
            row = [point(*(p + side * offset), z) for side in (1, -1)]
            if prev:
                regions.append(prev + row[::-1])
            prev = row

    # Regular spacing at the foot, denser near the lip of the escarpment.
    for i, y in enumerate(np.arange(-88, 95, 6.3)):
        for x in np.arange(-110 + 3.5 * (i % 2), 110, 7.0):
            if foot_t(x, y) < 0.97 and path_clear(x, y) > 1.4:
                point(x, y)
    for x in np.arange(-38, 78, 4):
        for y in (esc_y(x) - 3, esc_y(x) + 3):
            if foot_t(x, y) < 0.95 and path_clear(x, y) > 1:
                point(x, y)

    coords, _, faces, sources, _, labels = delaunay_2d_cdt(xy, [], regions, 1, 0.035)
    points = []
    for p, indices in zip(coords, sources):
        heights = [level[j] for j in indices if j in level]
        z = sum(heights) / len(heights) if heights else ground_z(*p)
        points.append((p.x, p.y, z))
    return points, faces, labels


class FloorField:
    """The ground's colour under the woods: the crowns' own tones, in shade,
    weighted by how near and how big each crown is — so a gap between two
    red crowns is a deeper red, not a brown hole (montroyal4: litter lanes
    and a #5E4A30 floor read as dark brown blotches between the stands)."""

    def __init__(self, trees):
        self.xy = np.array([[tr["x"], tr["y"]] for tr in trees])
        self.r = np.array([tr["cr"] for tr in trees])
        cols = []
        for tr in trees:
            c = np.array(tr["tone"], dtype=float)
            if tr["kind"] == "conifer":
                c = c * 1.45   # a conifer's floor: needles, not a black hole
            cols.append(c)
        self.c = np.array(cols)

    def at(self, x, y):
        d2 = (self.xy[:, 0] - x) ** 2 + (self.xy[:, 1] - y) ** 2
        w = np.exp(-d2 / (1.25 * self.r) ** 2)
        s = float(w.sum())
        if s < 1e-4:
            return None, 0.0
        return (w[:, None] * self.c).sum(0) / s, min(1.0, s)


def build_terrain(m, trees, plan):
    points, faces, labels = plan
    floor = FloorField(trees)

    def tone(x, y):
        t = foot_t(x, y)
        if t > 0.96:
            return LAWN
        edge = smoothstep(0.58, 0.96, t)
        grass = OPEN + (LAWN - OPEN) * edge
        colour, density = floor.at(x, y)
        if colour is not None:
            shade = colour * 0.29 + grass * 0.89
            grass += (shade - grass) * (density * (1 - edge))
        s = slope(x, y)
        rock = 0.85 * smoothstep(ROCK_SLOPE, TREELESS_SLOPE + 0.3, s) * (1 - edge)
        rock = max(rock, 0.7 * esc_band(x, y) * smoothstep(1.2, 1.9, s))
        rk = ROCK if s < 2.2 else ROCK_DARK
        hs = 1 + 0.33 * (1 - edge) * (hillshade(x, y) - 1)
        return (grass * (1 - rock) + rk * rock) * hs

    verts = [m.v(p) for p in points]
    tones = [tone(x, y) for x, y, _ in points]
    radius = [foot_t(x, y) for x, y, _ in points]

    def lake_tone(i):
        x, y, _ = points[i]
        f = smoothstep(3, LAKE_R, math.hypot(x - LAKE[0], y - LAKE[1]))
        return WATER + (SHALLOWS - WATER) * f

    for face, label in zip(faces, labels):
        assert 0 in label
        region = max(label)
        uv = UV_PLAIN
        if 1 in label:
            uv = UV_WATER
            colours = [lake_tone(i) for i in face]
        elif region > len(MEADOWS) + 1:
            colours = GRAVEL
        elif region > 1:
            colours = MEADOW
        else:
            colours = [tones[i] for i in face]
        flag = 1 if all(radius[i] >= 0.999 for i in face) else 2
        m.face([verts[i] for i in face], colours, uv=uv, ground=flag)


# ── the escarpment rocks and the outcrops ───────────────────────────────────

def build_rocks(m):
    """Faceted limestone ledges strung along the escarpment's face (a crest
    row on its lip and a lower staggered row), and rock OUTCROPS on the
    other steep faces — Croix's east face, Westmount's front, Outremont's
    shoulder. Each slab hugs the slope: its top a little proud of the
    UPHILL ground, its face down to the downhill ground, so the face is the
    slope's own drop, never a column (montroyal-1/mont-royal-front.png: a
    13-unit stone bastion)."""
    # Broken horizontal strata under the lookout.
    for row in range(3):
        seam = []
        for x0 in (-1.8, 0.2, 3.5, 6.1, 8.8, 10.8, 13.5):
            x = x0 + RNG.uniform(-0.8, 0.8)
            # Find the contour independently at each end of a ledge.
            z = LAWN_H + SHELF_H - 3.5 - row * 5.0 + RNG.uniform(-1.4, 0.75)
            low, high = -41.0, -20.0
            for _ in range(10):
                y = (low + high) * 0.5
                if ground_z(x, y) > z:
                    high = y
                else:
                    low = y
            lip = m.v((x, y - RNG.uniform(0.9, 1.7), z))
            back = m.v((x, y + 2.4, z + 0.6))
            base = m.v((x + 0.8, y - 1.9, max(0.0, z - 8.0)))
            seam.append((base, lip, back))
        for a, b in zip(seam, seam[1:]):
            dark = ROCK_DARK * RNG.uniform(0.55, 0.79)
            light = ROCK * RNG.uniform(0.76, 1.08)
            m.face((a[0], b[0], b[1], a[1]), [dark, dark, light, light])
            m.face((a[1], b[1], b[2], a[2]), [light, light, dark, dark])
    for x0 in np.arange(-24.0, 70.0, 5.5):
        for row, (dy, proud) in enumerate(((1.2, 0.1), (-3.8, 0.3))):
            if RNG.random() < 0.3:
                continue
            x = x0 + (RNG.random() - 0.5) * 3.0
            y = esc_y(x) + dy + (RNG.random() - 0.5) * 1.6
            if path_clear(x, y) < 3.0 or abs(x - BELV[0]) < BELV_R + 1.0 and row == 0:
                continue
            nx, ny = downhill(x, y)
            build_rock(m, x, y, nx, ny, 1.2 + RNG.random() * 1.4, 0.9 + RNG.random() * 0.8, proud)
    for (ox, oy, k) in ((66, -8, 2), (72, -2, 2), (-58, -12, 3), (-70, -8, 2),
                        (8, 36, 2), (-46, -2, 2), (50, 10, 2)):
        for j in range(k):
            x = ox + (RNG.random() - 0.5) * 7
            y = oy + (RNG.random() - 0.5) * 7
            if path_clear(x, y) < 2.5:
                continue
            nx, ny = downhill(x, y)
            build_rock(m, x, y, nx, ny, 1.3 + RNG.random() * 1.4, 1.0 + RNG.random() * 0.8, 0.5)


def build_rock(m, cx, cy, nx, ny, hw, dp, proud):
    tx, ty = -ny, nx                          # along the contour
    top = ground_z(cx - nx * dp, cy - ny * dp) + proud + RNG.random() * 0.6
    bot = max(0.0, ground_z(cx + nx * (dp + 1.2), cy + ny * (dp + 1.2)) - 0.8)
    corners = []
    # (along, out) — (t, n) is a LEFT-handed pair in plan, so this order
    # runs counter-clockwise seen from above: every side faces outward
    for (s, o) in ((-1, -1), (-1, 1), (1, 1), (1, -1)):
        jx = (RNG.random() - 0.5) * 0.8
        px = cx + tx * s * hw + nx * o * dp + jx
        py = cy + ty * s * hw + ny * o * dp + jx
        corners.append((px, py))
    lo = [m.v((px, py, bot)) for px, py in corners]
    # the downhill top edge (corners 1, 2) drops a little: a ledge tilted
    # with the slope, its face leaning back, the top drawn in toward the
    # slab's middle and uphill: a weathered, leaning slab, not a stone
    # column (montroyal-9 chalet close-up: square-topped pillars read as a
    # castle wall)
    hi = [m.v((px - nx * 0.9 - (px - cx) * 0.22, py - ny * 0.9 - (py - cy) * 0.22,
               top - (0.5 + 0.8 * RNG.random() if 1 <= k <= 2 else 0)))
          for k, (px, py) in enumerate(corners)]
    t = 0.9 + 0.2 * RNG.random()
    face_t, side_t, top_t = ROCK * t, ROCK_DARK * t, ROCK * 1.27 * t
    for k in range(4):
        k2 = (k + 1) % 4
        col = face_t if k == 1 else side_t  # side 1 is the downhill face
        m.face((lo[k], lo[k2], hi[k2], hi[k]), col)
    m.face((hi[0], hi[1], hi[2], hi[3]), top_t)


# ── the chalet, the belvedere and the lookout ───────────────────────────────

def box(m, x0, x1, y0, y1, z0, z1, rgb, top=None, uv=UV_PLAIN, caps=True):
    v = [m.v((x, y, z)) for z in (z0, z1) for (x, y) in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]
    sides = [(0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    for s in sides:
        m.face([v[i] for i in s], rgb, uv=uv)
    if caps:
        m.face([v[4], v[5], v[6], v[7]], top if top is not None else rgb, uv=uv)
    return v


def build_chalet(m):
    """The Chalet du Mont-Royal (1932): a long limestone hall under a broad
    hipped red-brown roof, five tall arched windows on the downtown face,
    behind the Kondiaronk belvedere's half-moon terrace and its balustrade —
    the lookout over the city."""
    cx, cy = CHALET
    z0 = SHELF_H + LAWN_H - 2.0
    zt = SHELF_H + LAWN_H + 7.0
    hx, hy = CHALET_W / 2, CHALET_D / 2
    box(m, cx - hx, cx + hx, cy - hy, cy + hy, z0, zt, STONE)
    # Dark fascia with a pale limestone cornice beneath it.
    box(m, cx - hx - 0.3, cx + hx + 0.3, cy - hy - 0.3, cy + hy + 0.3,
        zt - 0.84, zt - 0.42, STONE_SHADE, caps=False)
    box(m, cx - hx - 0.66, cx + hx + 0.66, cy - hy - 0.66, cy + hy + 0.66,
        zt - 0.42, zt, CORNICE, caps=False)

    # The hall has a row of glazed arched doors, recessed in masonry surrounds.
    zf = SHELF_H + LAWN_H + 0.4
    front = cy - hy

    def pane(x, y, z, width, height, colour):
        a, b = x - width / 2, x + width / 2
        m.face([m.v((a, y, z)), m.v((b, y, z)), m.v((b, y, z + height)), m.v((a, y, z + height))], colour)

    for i in range(5):
        wx = cx - hx + CHALET_W * (i + 0.5) / 5
        ww = 1.23
        arc = [m.v((wx + ww * math.cos(a), front - 0.05, zf + 3.8 + ww * math.sin(a)))
               for a in np.linspace(0, math.pi, 7)]
        m.face([m.v((wx - ww, front - 0.05, zf)), m.v((wx + ww, front - 0.05, zf))] + arc, WINDOW)
        moulding = [m.v((wx + 1.5 * math.cos(a), front - 0.31, zf + 3.8 + 1.5 * math.sin(a)))
                    for a in np.linspace(0, math.pi, 7)]
        for j in range(6):
            m.face([arc[j], moulding[j], moulding[j + 1], arc[j + 1]], STONE_SHADE)
        pane(wx, front - 0.09, zf + 0.32, 2.14, 3.23,
             [WINDOW, WINDOW, lin("#D59650") if i % 2 else lin("#6B8C8C"), lin("#789B9A")])
        pane(wx, front - 0.15, zf, 0.16, 4.9, SASH)
        for h in (1.06, 2.31, 3.74):
            pane(wx, front - 0.16, zf + h, 2.46, 0.13, SASH)
    for i in range(6):
        x = cx - hx + CHALET_W * i / 5
        box(m, x - 0.23, x + 0.23, front - 0.39, front + 0.16,
            zf - 0.4, zf + 4.05, STONE_SHADE, STONE)
    for side in (-1, 1):
        wall = cx + side * (hx + 0.07)
        for y in (cy - 2.15, cy, cy + 2.15):
            v = [m.v((wall, y + side * dy, zf + dz)) for dy, dz in
                 ((-0.67, 1.1), (0.67, 1.1), (0.67, 4.45), (-0.67, 4.45))]
            m.face(v, [WINDOW, WINDOW, lin("#628585"), lin("#628585")])

    # the hipped roof
    rz = 5.2
    ins = 4.4
    p = [m.v((x, y, zt)) for (x, y) in ((cx - hx - 0.7, cy - hy - 0.7), (cx + hx + 0.7, cy - hy - 0.7),
                                         (cx + hx + 0.7, cy + hy + 0.7), (cx - hx - 0.7, cy + hy + 0.7))]
    q = [m.v((cx - hx + ins, cy, zt + rz)), m.v((cx + hx - ins, cy, zt + rz))]
    m.face((p[0], p[1], q[1], q[0]), [ROOF * 0.80, ROOF, ROOF * 1.28, ROOF * 1.1])
    m.face((p[2], p[3], q[0], q[1]), ROOF * 0.80)
    m.face((p[1], p[2], q[1]), ROOF)
    m.face((p[3], p[0], q[0]), ROOF)
    # Cap tiles on ridge and hips, chimneys with stone copings.
    box(m, cx - hx + ins - 0.25, cx + hx - ins + 0.25, cy - 0.28, cy + 0.28,
        zt + rz - 0.35, zt + rz + 0.2, CORNICE, ROOF * 1.3)
    for j, corner in enumerate(p):
        member(m, corner.co, q[int(j in (1, 2))].co, 0.22, ROOF * 1.22, uv=UV_PLAIN)
    # Low tile courses follow the pitch of the sunlit roof.
    for k in range(1, 8):
        vertices = []
        for j, t in ((0, 0), (1, 0), (1, 0.016), (0, 0.016)):
            co = p[j].co.lerp(q[j].co, k / 8 + t)
            vertices.append(m.v((co.x, co.y - 0.035, co.z + 0.03)))
        m.face(vertices, ROOF * 0.64)
    for x in (cx - 6.85, cx + 6.85):
        box(m, x - 0.66, x + 0.66, cy - 0.55, cy + 0.55, zt + 1.9, zt + 5.4, STONE_SHADE)
        box(m, x - 0.82, x + 0.82, cy - 0.75, cy + 0.75, zt + 5.4, zt + 5.82, STONE, CORNICE)
    # the belvedere: a half-moon terrace of pale stone over the escarpment
    bx, by = BELV
    zb = SHELF_H + LAWN_H + 0.4
    n = 14
    c = m.v((bx, by + 1.0, zb))
    rim = []
    for k in range(n + 1):
        a = math.pi + math.pi * k / n  # the half toward -Y
        rim.append(m.v((bx + BELV_R * math.cos(a), by + 1.0 + BELV_R * math.sin(a), zb)))
    # Radial joints meet a copper compass rose at the centre of the terrace.
    inner = [m.v((bx + 2.3 * math.cos(a), by + 1.0 + 2.3 * math.sin(a), zb))
             for a in np.linspace(math.pi, math.tau, n + 1)]
    for k in range(n):
        m.face((c, inner[k], inner[k + 1]), SASH if k % 2 else CORNICE)
        m.face((inner[k], rim[k], rim[k + 1], inner[k + 1]), STONE * (0.80 if k % 2 else 0.95))
        if k % 2 == 0:
            x, y, _ = rim[k].co
            box(m, x - 0.41, x + 0.41, y - 0.41, y + 0.41, zb - 0.36, zb + 1.33, STONE_SHADE, STONE)
    # the terrace's straight back edge up to the chalet front
    back = [m.v((bx - BELV_R, by + 1.0, zb)), m.v((bx + BELV_R, by + 1.0, zb)),
            m.v((bx + BELV_R, cy - hy, zb)), m.v((bx - BELV_R, cy - hy, zb))]
    m.face(back, STONE * 0.97)
    parapet_and_wall(m, bx, by + 1.0, BELV_R, math.pi, n, zb)

    # Two brass lamps mark the ends of the promenade.
    for x in (bx - 8.25, bx + 8.25):
        box(m, x - 0.12, x + 0.12, by - 1.12, by - 0.88, zb, zb + 2.3, CORNICE, caps=False)
        box(m, x - 0.34, x + 0.34, by - 1.34, by - 0.66, zb + 2.3, zb + 3.05, lin("#FFCE88"), CORNICE)


def parapet_and_wall(m, bx, by, rad, a_start, n, zb):
    """A low balustrade round a half-moon (from a_start, half a turn) and its
    retaining wall dropping to the ground below it."""
    for k in range(n):
        a0 = a_start + math.pi * k / n
        a1 = a_start + math.pi * (k + 1) / n
        pts = []
        for rr in (rad, rad - 0.45):
            for a in (a0, a1):
                pts.append((bx + rr * math.cos(a), by + rr * math.sin(a)))
        lo = [m.v((x, y, zb - 0.1)) for x, y in pts]
        hi = [m.v((x, y, zb + 0.95)) for x, y in pts]
        m.face((lo[0], lo[1], hi[1], hi[0]), STONE_SHADE)          # outer face
        m.face((hi[0], hi[1], hi[3], hi[2]), STONE * 1.05)         # coping
        m.face((lo[3], lo[2], hi[2], hi[3]), STONE)                # inner face
        p0, p1 = pts[0], pts[1]
        g0 = min(ground_z(*p0), zb) - 1.2
        g1 = min(ground_z(*p1), zb) - 1.2
        m.face((m.v((p0[0], p0[1], g0)), m.v((p1[0], p1[1], g1)), m.v((p1[0], p1[1], zb - 0.1)), m.v((p0[0], p0[1], zb - 0.1))),
               STONE_SHADE * 0.92)


def build_jetty(m):
    """A low timber landing on Beaver Lake's southern shore."""
    x, y = LAKE
    z = LAKE_H + LAWN_H
    box(m, x - 1.6, x + 1.6, y - 10.45, y - 4.0, z - 0.4, z + 0.38, CORNICE, SASH)
    for offset in (-1.55, 1.55):
        for dy in (-5.0, -8.7):
            x0, y0 = x + offset, y + dy
            box(m, x0 - 0.22, x0 + 0.22, y0 - 0.22, y0 + 0.22, z, z + 0.9, CORNICE, STONE)


def build_lookout(m):
    """A small stone lookout on the Olmsted road's upper bend: a half-moon
    pad facing out over the east foot, level with the road, its parapet and
    its retaining wall (~70 triangles)."""
    lx, ly = LOOKOUT
    zb = ground_z(lx, ly) + 0.55
    n = 7
    a_start = LOOKOUT_FACE - math.pi / 2
    c = m.v((lx, ly, zb))
    rim = [m.v((lx + LOOKOUT_R * math.cos(a_start + math.pi * k / n), ly + LOOKOUT_R * math.sin(a_start + math.pi * k / n), zb))
           for k in range(n + 1)]
    for k in range(n):
        m.face((c, rim[k], rim[k + 1]), STONE * (0.95 if k % 2 else 1.0))
    parapet_and_wall(m, lx, ly, LOOKOUT_R, a_start, n, zb)


# ── the cross ────────────────────────────────────────────────────────────────

def member(m, p0, p1, t, rgb, caps=False, uv=UV_LIT):
    """A square-section member from p0 to p1, `t` across."""
    p0 = np.array(p0, dtype=float)
    p1 = np.array(p1, dtype=float)
    ax = p1 - p0
    ax /= np.linalg.norm(ax)
    ref = np.array([0.0, 0.0, 1.0]) if abs(ax[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u = np.cross(ax, ref)
    u /= np.linalg.norm(u)
    w = np.cross(ax, u)
    h = t / 2
    offs = [(-h, -h), (h, -h), (h, h), (-h, h)]
    a = [m.v(tuple(p0 + u * ou + w * ow)) for ou, ow in offs]
    b = [m.v(tuple(p1 + u * ou + w * ow)) for ou, ow in offs]
    for k in range(4):
        k2 = (k + 1) % 4
        m.face((a[k], a[k2], b[k2], b[k]), rgb, uv=uv)
    if caps:
        m.face((b[0], b[1], b[2], b[3]), rgb, uv=uv)
        m.face((a[3], a[2], a[1], a[0]), rgb, uv=uv)


def build_cross(m):
    """The Mont-Royal cross (1924): a tall square steel LATTICE post with
    lattice arms high up — the arms at 0.72 of the height, spanning ~0.55 of
    it, so the silhouette is a cross before it is a tower (tp5-final-dpr1:
    arms at 0.66 spanning 0.6 of a 27-unit post read as a utility pylon).
    Four chords per member, X-bracing on every face, warm white and lit,
    on a small concrete footing in the summit meadow."""
    sx, sy, sz = CROSS_AT
    z0 = sz - 0.6
    box(m, sx - 3.0, sx + 3.0, sy - 3.0, sy + 3.0, z0 - 1.0, z0 + 1.0, CONCRETE)
    zb = z0 + 1.0
    HC = 36.0
    HW = 1.7           # chord centres at ±HW: a 3.4 square section
    CH = 0.78          # chord section
    DG = 0.38          # bracing section
    hi, lo = CROSS * 1.0, CROSS * 0.94  # bracing a shade under the chords, still near-white (B > 0.6 linear)
    # the post: four chords, zig-zag bracing on each face
    for sx_, sy_ in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        member(m, (sx + sx_ * HW, sy + sy_ * HW, zb), (sx + sx_ * HW, sy + sy_ * HW, zb + HC), CH, hi, caps=True)
    panels = 10
    for k in range(panels):
        za = zb + HC * k / panels
        zc = zb + HC * (k + 1) / panels
        f = 1 if k % 2 == 0 else -1
        for yy in (-HW, HW):
            member(m, (sx - f * HW, sy + yy, za), (sx + f * HW, sy + yy, zc), DG, lo)
        for xx in (-HW, HW):
            member(m, (sx + xx, sy - f * HW, za), (sx + xx, sy + f * HW, zc), DG, lo)
    # the arms: high on the post, 8.2 out each side of it
    za = zb + HC * 0.72
    reach = 8.2
    for side in (-1, 1):
        x0 = sx + side * HW
        x1 = sx + side * (HW + reach)
        for dy, dz in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            member(m, (x0, sy + dy * HW, za + dz * HW), (x1, sy + dy * HW, za + dz * HW), CH, hi, caps=True)
        ap = 3
        for k in range(ap):
            xa = x0 + side * reach * k / ap
            xb = x0 + side * reach * (k + 1) / ap
            f = 1 if k % 2 == 0 else -1
            for yy in (-HW, HW):          # front/back faces: diagonals in z
                member(m, (xa, sy + yy, za - f * HW), (xb, sy + yy, za + f * HW), DG, lo)
            for zz in (-HW, HW):          # top/bottom faces: diagonals in y
                member(m, (xa, sy - f * HW, za + zz), (xb, sy + f * HW, za + zz), DG, lo)
        # end frame closing the arm
        for (a0, a1) in (((-1, -1), (1, -1)), ((1, -1), (1, 1)), ((1, 1), (-1, 1)), ((-1, 1), (-1, -1))):
            member(m, (x1, sy + a0[0] * HW, za + a0[1] * HW), (x1, sy + a1[0] * HW, za + a1[1] * HW), DG, hi)
    # cap frame on the post's top
    for (a0, a1) in (((-1, -1), (1, -1)), ((1, -1), (1, 1)), ((1, 1), (-1, 1)), ((-1, 1), (-1, -1))):
        member(m, (sx + a0[0] * HW, sy + a0[1] * HW, zb + HC), (sx + a1[0] * HW, sy + a1[1] * HW, zb + HC), DG, hi)


# ── measurements printed for the record ─────────────────────────────────────

def report_shape():
    """The silhouette's numbers: the crest profile along the spine (three
    summits, two saddles), and the ridge's plan proportions — the extent of
    the ground over 40 % of the summit's height along the ridge's principal
    axis against across it."""
    prof = []
    for s in np.linspace(0.0, 1.0, 41):
        # walk the spine; at each point take the highest ground within 14
        # units across it (Outremont stands off the spine)
        run = s * _SP_TOTAL
        i = 0
        while i < len(_SP_LENS) - 1 and run > _SP_LENS[i]:
            run -= _SP_LENS[i]
            i += 1
        p = _SP[i] + (_SP[i + 1] - _SP[i]) * min(1.0, run / _SP_LENS[i])
        d = _SP[i + 1] - _SP[i]
        nrm = np.array([-d[1], d[0]]) / np.linalg.norm(d)
        prof.append(max(ground_z(*(p + nrm * o)) for o in np.linspace(-14, 14, 15)) - LAWN_H)
    print("[mont-royal] crest profile W→E: " + " ".join(f"{h:.0f}" for h in prof))
    hmax = CROSS_AT[2] - LAWN_H
    pts = []
    for x in np.arange(-115, 116, 2.0):
        for y in np.arange(-90, 100, 2.0):
            if ground_z(x, y) - LAWN_H > 0.4 * hmax:
                pts.append((x, y))
    P = np.array(pts)
    P0 = P - P.mean(0)
    w, V = np.linalg.eigh(np.cov(P0.T))
    major, minor = V[:, 1], V[:, 0]
    L = np.ptp(P0 @ major)
    W = np.ptp(P0 @ minor)
    print(f"[mont-royal] ridge over 40 % height: length {L:.0f} × width {W:.0f} = {L / W:.2f}:1, "
          f"axis bearing {math.degrees(math.atan2(major[1], major[0])):.0f}° from +X")


# ── assembly ─────────────────────────────────────────────────────────────────

TRIS_MAX = 11950     # the landmark budget (glbAssets.test.ts MOUNT_TRIS_MAX 12 000)


def pack_woodland(path):
    """Quantise normals, UVs and colours of the single Blender primitive.

    Leave positions untouched so the bridge from the lake to the shore and
    the custom ground normals are independent of scene-node transforms.
    A signed-byte glTF VEC3 has a four-byte vertex stride.
    """
    raw = path.read_bytes()
    length, kind = struct.unpack_from("<I4s", raw, 12)
    assert kind == b'JSON'
    doc = json.loads(raw[20:20+length])
    start = 28 + length
    views = doc["bufferViews"]
    primitive, = doc["meshes"][0]["primitives"]
    attributes = primitive["attributes"]
    blocks = [raw[start+v.get("byteOffset", 0):start+v.get("byteOffset", 0)+v["byteLength"]] for v in views]

    def quantize(name, dtype, gltf_type, maximum, pad=None):
        acc = doc["accessors"][attributes[name]]
        j = acc["bufferView"]
        channels = {"VEC2": 2, "VEC3": 3}[acc["type"]]
        assert acc["componentType"] == 5126 and not acc.get("byteOffset") and "byteStride" not in views[j]
        data = np.frombuffer(blocks[j], dtype="<f4").reshape((acc["count"], channels))
        values = np.rint(np.clip(data, -1 if name == "NORMAL" else 0, 1) * maximum).astype(dtype)
        if pad is not None:
            values = np.pad(values, ((0, 0), (0, 1)), constant_values=pad)
            if name == "COLOR_0":
                acc["type"] = "VEC4"
            else:
                views[j]["byteStride"] = 4
        blocks[j] = values.tobytes()
        acc.update(componentType=gltf_type, normalized=True)
        for key in ("min", "max"):
            acc.pop(key, None)

    quantize("NORMAL", "i1", 5120, 127, 0)
    quantize("TEXCOORD_0", "<u2", 5123, 65535)
    quantize("COLOR_0", "u1", 5121, 255, 255)
    for name in ("extensionsRequired", "extensionsUsed"):
        doc.setdefault(name, []).append("KHR_mesh_quantization")
    binary = bytearray()
    for view, block in zip(views, blocks):
        view.update(byteOffset=len(binary), byteLength=len(block))
        binary.extend(block)
        binary.extend(bytes(-len(binary) % 4))
    doc["buffers"][0]["byteLength"] = len(binary)
    meta = json.dumps(doc, separators=(",", ":")).encode()
    meta += b' ' * (-len(meta) % 4)
    path.write_bytes(struct.pack("<4sIII4s", b'glTF', 2, len(meta)+len(binary)+28, len(meta), b'JSON')
                     + meta + struct.pack("<I4s", len(binary), b'BIN\0') + binary)
    print(f"[mont-royal] packed {path.stat().st_size} bytes")


def tri_count(obj):
    return sum(len(p.vertices) - 2 for p in obj.data.polygons)


def ground_normals(obj):
    """The lawn skirt's corners get UP normals, and the terrain's corners
    bend toward UP over the foothills. Curve the canopy normals. Every other
    corner keeps the normal Blender computed — so the foot is lit exactly
    like the city's flat park pad it slides under, with no rim of light or
    shade where the slope meets the lawn."""
    me = obj.data
    attr = me.attributes.get("mr_ground")
    radial = me.attributes["mr_radial"]
    flags = [0] * len(me.polygons)
    attr.data.foreach_get("value", flags)
    normals = [tuple(cn.vector) for cn in me.corner_normals]
    n_up = n_bent = 0
    for p in me.polygons:
        fl = flags[p.index]
        if not fl:
            continue
        if fl == 3:
            # Treat a spray as a soft volume when lighting it from the side.
            for li in p.loop_indices:
                outward = radial.data[me.loops[li].vertex_index].vector
                normals[li] = tuple((outward + Vector((0, 0, .47))).normalized())
            continue
        for li in p.loop_indices:
            if fl == 1:
                normals[li] = (0.0, 0.0, 1.0)
                n_up += 1
                continue
            co = me.vertices[me.loops[li].vertex_index].co
            w = smoothstep(0.82, 1.0, foot_t(co.x, co.y))
            if w <= 0.0:
                continue
            nv = np.array(normals[li]) * (1 - w) + np.array([0.0, 0.0, 1.0]) * w
            normals[li] = tuple(nv / np.linalg.norm(nv))
            n_bent += 1
    me.normals_split_custom_set(normals)
    me.attributes.remove(radial)
    me.attributes.remove(me.attributes["mr_ground"])
    print(f"[mont-royal] ground: {n_up} skirt corners UP, {n_bent} foothill corners bent toward UP")


def bake_sky_occlusion(obj):
    """Bake shelter under the canopy and in masonry recesses onto COLOR_0.
    Use one deterministic hemisphere of sky rays per vertex. Keep the lit
    steel, the glossy water and the park seam on their authored colours."""
    mesh = obj.data
    bvh = BVHTree.FromPolygons([v.co for v in mesh.vertices], [p.vertices[:] for p in mesh.polygons])
    sky = []
    samples = 40
    for i in range(samples):
        z = (i + 0.5) / samples
        r = math.sqrt(1 - z * z)
        theta = i * math.pi * (3 - math.sqrt(5))
        sky.append(Vector((r * math.cos(theta), r * math.sin(theta), z)))
    colours = mesh.color_attributes["Color"].data
    uv = mesh.uv_layers.active.data
    visibility = {}
    for loop in mesh.loops:
        if uv[loop.index].uv.x > 1 / 3:
            continue
        i = loop.vertex_index
        if i not in visibility:
            v = mesh.vertices[i]
            pos = v.co
            if pos.z < LAWN_H + 0.01 and foot_t(pos.x, pos.y) > 0.96:
                visibility[i] = 1.0
            else:
                blocked = 0
                for d in sky:
                    _, _, _, distance = bvh.ray_cast(pos + d * 0.08, d, 14.0)
                    if distance is not None:
                        blocked += 1 - smoothstep(2.0, 14.0, distance)
                visibility[i] = 1 - 0.28 * blocked / len(sky)
        col = colours[loop.index]
        col.color = (*(min(1.0, channel * visibility[i]) for channel in col.color[:3]), 1.0)


def build():
    global CROSS_AT, MEADOWS
    ca.reset_scene()
    CROSS_AT = find_summit()
    MEADOWS = meadow_shapes()
    print(f"[mont-royal] summit at ({CROSS_AT[0]:.1f}, {CROSS_AT[1]:.1f}) z {CROSS_AT[2]:.1f}; shelf {SHELF_H:.1f}; "
          f"foot {min(foot(2 * math.pi * k / 360) for k in range(360)):.1f}-{max(foot(2 * math.pi * k / 360) for k in range(360)):.1f}; apron {APRON_R:.1f}")
    for name, (x, y) in (("outremont", OUTREMONT), ("westmount", WESTMOUNT), ("saddle W-O", (-36, 8)),
                         ("saddle O-C", (18, 6)), ("lake", LAKE), ("belvedere", BELV),
                         ("escarpment foot", (6, -36)), ("lookout", LOOKOUT)):
        print(f"[mont-royal] {name} z {ground_z(x, y):.1f}")
    report_shape()
    parts = []
    for fn, name in ((build_rocks, "mr-rocks"), (build_chalet, "mr-chalet"), (build_lookout, "mr-lookout"),
                     (build_cross, "mr-cross"), (build_jetty, "mr-jetty")):
        m = Mesh()
        fn(m)
        parts.append(m.finish(name))
    plan = terrain_plan()
    fixed = sum(tri_count(o) for o in parts) + len(plan[1])
    trees = plan_woods(TRIS_MAX - fixed - 10)
    m = Mesh()
    build_terrain(m, trees, plan)
    parts.insert(0, m.finish("mr-terrain", smooth_angle=60))
    print(f"[mont-royal] fixed parts {fixed} tris: " + ", ".join(f"{o.name} {tri_count(o)}" for o in parts))
    m = Mesh()
    build_canopy(m, trees, plan)
    parts.append(m.finish("mr-canopy", smooth_angle=180))
    bpy.ops.object.select_all(action="DESELECT")
    for o in parts:
        o.select_set(True)
    bpy.context.view_layer.objects.active = parts[0]
    bpy.ops.object.join()
    obj = bpy.context.view_layer.objects.active
    obj.name = "mont-royal"
    obj.data.name = "mont-royal"
    obj.data.color_attributes.active_color = obj.data.color_attributes["Color"]
    ground_normals(obj)
    bake_sky_occlusion(obj)
    obj.data.materials.append(vertex_colour_material())
    co = np.array([v.co[:] for v in obj.data.vertices])
    tris = tri_count(obj)
    print(f"[mont-royal] plan radius {np.hypot(co[:, 0], co[:, 1]).max():.1f}  height {co[:, 2].max():.1f}  {tris} tris")
    assert tris <= TRIS_MAX, tris
    assert np.isfinite(co).all() and np.min(co[:, 2]) >= 0
    assert np.max(np.hypot(co[:, 0], co[:, 1])) <= APRON_R + 0.01
    return obj


def material(name):
    mat = bpy.data.materials.new(name)
    if mat.node_tree is None:
        mat.use_nodes = True
    return mat


def vertex_colour_material():
    """COLOR_0 as the base colour (the engine reads only the vertex colours;
    this keeps the preview honest)."""
    mat = material("mont-royal")
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    vc = nt.nodes.new("ShaderNodeVertexColor")
    vc.layer_name = "Color"
    nt.links.new(vc.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.88
    bsdf.inputs["Metallic"].default_value = 0.0
    mat.use_backface_culling = True
    return mat


def preview_leaves(obj):
    """Apply the runtime leaf cutouts to the optional Blender proof renders.
    The GLB is already written. Its neutral UV codes must stay intact."""
    if not ca.PREVIEW:
        return
    values = np.hstack([bake_tree(False), bake_tree(True)])
    height, width = values.shape
    image = bpy.data.images.new("woodland", width, height, alpha=True, float_buffer=True)
    pixels = np.empty((height, width, 4), dtype=np.float32)
    pixels[:, :, :3] = (.32 + values / 12.)[:, :, None]
    pixels[:, :, 3] = values > 0
    image.pixels.foreach_set(pixels.ravel())
    image.update()
    mat = vertex_colour_material()
    obj.data.materials.append(mat)
    nt = mat.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    colour = bsdf.inputs["Base Color"]
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = image
    mix = nt.nodes.new("ShaderNodeMixRGB")
    mix.blend_type = "MULTIPLY"
    mix.inputs[0].default_value = 1.0
    nt.links.new(colour.links[0].from_socket, mix.inputs[1])
    nt.links.new(tex.outputs["Color"], mix.inputs[2])
    nt.links.new(mix.outputs[0], colour)
    nt.links.new(tex.outputs["Alpha"], bsdf.inputs["Alpha"])
    uv = obj.data.uv_layers.active.data
    for face in obj.data.polygons:
        if uv[face.loop_start].uv.y < .4:
            face.material_index = 1
            for i in face.loop_indices:
                u, v = uv[i].uv
                uv[i].uv = ((u - .06) / .08, (.36 - v) / .32)


def street_ground():
    """AFTER export only: the city's park lawn round the mountain, then the
    street tone (contrast)."""
    if not ca.PREVIEW or "street" in bpy.data.objects:
        return
    bpy.ops.mesh.primitive_plane_add(size=900, location=(0, 0, -0.05))
    g = bpy.context.active_object
    g.name = "street"
    mat = material("street")
    mat.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value = (*lin("#8A7F6C"), 1.0)
    g.data.materials.append(mat)
    bpy.ops.mesh.primitive_plane_add(size=250, location=(0, 0, 0.95))
    p = bpy.context.active_object
    p.name = "park"
    pm = material("park")
    pm.node_tree.nodes.get("Principled BSDF").inputs["Base Color"].default_value = (*LAWN, 1.0)
    p.data.materials.append(pm)


def preview(obj, filename, cam_loc, target, **kw):
    for o in list(bpy.data.objects):
        if o.name.startswith(("cam", "sun")):
            bpy.data.objects.remove(o, do_unlink=True)
    ca.preview(obj, filename, cam_loc, target, **kw)


if __name__ == "__main__":
    mr = build()
    ca.export(mr, "mont-royal.glb")
    pack_woodland(Path(ca.OUT) / "mont-royal.glb")
    preview_leaves(mr)
    street_ground()
    # the engine's iso camera looks straight at the downtown face (-Y) from
    # ~35-40° over the horizon; the low shot is the skyline silhouette
    preview(mr, "mont-royal-iso.png", (0, -290, 210), (0, 0, 18))
    preview(mr, "mont-royal-front.png", (0, -320, 50), (0, 0, 26))
    preview(mr, "mont-royal-side.png", (320, 40, 70), (0, 0, 24))
    preview(mr, "mont-royal-top.png", (0, -1, 420), (0, 0, 0))
    preview(mr, "mont-royal-cross.png", (CROSS_AT[0] + 42, CROSS_AT[1] - 73, CROSS_AT[2] + 40), (CROSS_AT[0], CROSS_AT[1], CROSS_AT[2] + 16))
    preview(mr, "mont-royal-chalet.png", (CHALET[0] + 30, CHALET[1] - 80, SHELF_H + 42), (CHALET[0], CHALET[1] - 6, SHELF_H))
    preview(mr, "mont-royal-far.png", (235, -500, 350), (0, 0, 20), size=(500, 400))
