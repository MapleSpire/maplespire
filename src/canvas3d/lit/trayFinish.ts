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

import * as THREE from 'three'
import type { TrayVariant } from './boards'

export type TrayFinish = TrayVariant | 'paper-grid' | 'console'

/** Large-scale joinery over the existing fine-grain colour and roughness
 * maps. No extra texture per board size. All distances are in board units. */
const finishes: Record<TrayFinish, string> = {
  wood: /* glsl */ `
    float row = floor(p.y / 147.);
    vec2 stock = p + vec2(hashTray(vec2(row,7.))*515.,0.);
    vec2 plank = floor(stock/vec2(515.,147.));
    vec2 joints = abs(fract(stock/vec2(515.,147.)+.5)-.5) * vec2(515.,147.);
    float tone = hashTray(plank);
    // Uneven growth rings bow around a knot in the long grain.
    vec2 sap = mod(stock, vec2(515.,147.))-vec2(81.+tone*305.,36.+tone*76.);
    float knot = length(sap*vec2(.42,1.));
    float ring = sap.y + 2.4*sin(sap.x*.019+tone*14.) + 8.*exp(-knot*.041);
    float fibre = .045*sin(ring*1.2) + .033*sin(3.32*ring+.8*sin(.08*sap.x));
    float seam = min(joints.x,joints.y);
    float bands = .078*sin(.32*ring + .12*sin(.2*sap.x));
    diffuseColor.rgb *= mix(vec3(.55,.48,.53),vec3(.24,.20,.26),trayDark) * (.77+.46*tone + bands + fibre*closeUp - .22*exp(-knot*.13));
    diffuseColor.rgb *= 1.-.61*trayLine(seam,.85,aa);
    float seamGlint = trayLine(seam-1.75,.56,aa)*.58;
    float gold = max(trayLine(border-10.,.88,aa), trayLine(border-15.,.36,aa));
    gold = max(gold, seamGlint);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.95,.59,.19), gold*.91);
    polish = gold;
  `,
  'paper-grid': /* glsl */ `
    // An architect's sheet. The measured border is permanent, the linework
    // underneath the objects follows the user's grid visibility.
    vec2 uvPlan = mod(p,vec2(366.,252.))-vec2(183.,126.);
    vec2 sheet = floor(p/vec2(366.,252.));
    if (hashTray(sheet) > .5) uvPlan.x *= -1.;
    if (hashTray(sheet+19.) > .5) uvPlan.y *= -1.;
    vec2 q = abs(uvPlan);
    float walls = max(trayLine(q.x-143.,1.2,aa)*step(q.y,89.),trayLine(q.y-89.,1.2,aa)*step(q.x,143.));
    float doors = 1. - step(18.,abs(q.y-41.));
    walls = max(walls,trayLine(uvPlan.x-44.,1.,aa)*step(q.y,89.)*(1.-doors));
    walls = max(walls,trayLine(uvPlan.y-12.,1.,aa)*step(q.x,143.)*step(52.,q.x));
    vec2 door = vec2(uvPlan.x-44.,q.y-23.);
    float swing = trayLine(length(door)-36.,.65,aa)*step(0.,min(door.x,door.y));
    float stairs = step(73.,-uvPlan.x)*step(q.x,129.)*step(26.,uvPlan.y)*step(q.y,77.);
    float stair = trayLine(mod(uvPlan.y,6.)-3.,.47,aa)*stairs;
    float dims = trayLine(q.y-103.,.38,aa) * step(q.x,152.)*step(4.,mod(q.x,12.));
    vec3 blue = mix(vec3(.065,.161,.224),vec3(.55,.78,.91),trayDark);
    float plan = max(max(walls,swing),max(stair,dims)) * trayGrid;
    diffuseColor.rgb = mix(diffuseColor.rgb,blue, mix(.34,.19,trayDark)*plan);
    float line = max(trayLine(border-14.,.8,aa),trayLine(border-18.,.35,aa));
    float mark = trayLine(mod(along,10.)-5.,.45,aa) * step(border, mix(10.,14.,step(40.,mod(along,50.))));
    diffuseColor.rgb = mix(diffuseColor.rgb,blue, max(line,mark)*.68);
  `,
  museum: /* glsl */ `
    // Honed limestone with a fine blue-grey vein and a recessed steel fillet.
    float drift = p.y*.054 + p.x*.017 + sin(p.x*.024 + .38*sin(p.y*.032)) + sin(p.x*.067)*.19;
    float phase = drift + .28*sin(drift*2.) + .16*sin(p.y*.041+p.x*.013);
    float vein = trayLine(sin(phase),.052,max(.032,.65*fwidth(phase)));
    vec3 stone = diffuseColor.rgb * (.95+.021*cos(drift*3.)-.083*vein);
    vec3 slate = stone * vec3(.08,.095,.12) + vec3(.052,.047,.042) * vein;
    diffuseColor.rgb = mix(stone, slate, trayDark);
    float steel = max(trayLine(border-13.,1.93,aa),trayLine(border-19.,.57,aa));
    diffuseColor.rgb *= 1. - .21*trayLine(border-10.,1.1,aa);
    diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.245,.365,.42),steel);
    polish = steel;
  `,
  clay: /* glsl */ `
    // Low-relief fired tiles. Alternate the diagonal and break the glaze
    // along the edges of the grooves.
    vec2 cell = floor(p/128.);
    vec2 q = mod(p,128.)-64.;
    float gap = 64. - max(abs(q.x),abs(q.y));
    float diagonal = abs(q.x+mix(q.y,-q.y,mod(cell.x+cell.y,2.)))*.707;
    float join = trayLine(gap,.96,aa);
    diffuseColor.rgb *= (.91 + .18*hashTray(cell) - .39*join - .07*trayLine(diagonal,.85,aa))*mix(1.,.65,trayDark);
    diffuseColor.rgb += vec3(.14,.058,.02)*trayLine(gap-1.88,.59,aa);
    float dotRow = abs(mod(along,20.)-10.);
    float stamp = abs(dotRow + abs(border-14.) - 5.);
    diffuseColor.rgb = mix(diffuseColor.rgb,vec3(.93,.54,.24),trayLine(stamp,.77,aa)*.8);
    polish = .29 * (1.-join);
  `,
  console: /* glsl */ `
    vec2 d = abs(fract(p/160.+.5)-.5)*160.;
    float groove = min(d.x,d.y);
    float seam = trayLine(groove,.98,aa);
    float etch = min(abs(mod(p.x+10.,20.)-10.),abs(mod(p.y+10.,20.)-10.));
    diffuseColor.rgb *= 1. - trayGrid*.32*trayLine(etch,.67,aa);
    diffuseColor.rgb += vec3(.035,.022,.015)*trayGrid*trayLine(etch-1.22,.52,aa);
    float tick = trayLine(max(d.x,d.y)-8.,.72,aa) * step(min(d.x,d.y),7.);
    diffuseColor.rgb *= 1. - trayGrid*.32*seam;
    diffuseColor.rgb += vec3(.07,.095,.12)*trayGrid*(.42*trayLine(groove-1.6,.46,aa) + tick);
    polish = max(.28,1.-smoothstep(4.,19.,border));
  `,
}

export function finishTray(mat: THREE.MeshPhysicalMaterial | THREE.MeshBasicMaterial, variant: TrayFinish,
  w: number, h: number, dark: boolean, grid: THREE.IUniform<number>) {
  const physical = mat instanceof THREE.MeshPhysicalMaterial
  mat.customProgramCacheKey = () => 'inlay-' + variant
  mat.onBeforeCompile = shader => {
    shader.uniforms.traySize = new THREE.Uniform(new THREE.Vector2(w,h))
    shader.uniforms.trayGrid = grid
    shader.uniforms.trayDark = new THREE.Uniform(dark ? 1 : 0)
    const coord = 'varying vec2 vTray;\n'
    shader.vertexShader = coord + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vTray = position.xz;`)
    const anchor = physical ? '#include <metalnessmap_fragment>' : '#include <color_fragment>'
    shader.fragmentShader = coord + /* glsl */ `
      uniform float trayGrid;
      uniform vec2 traySize;
      uniform float trayDark;
      float hashTray(vec2 p) {
        vec3 a = fract(p.xyx * vec3(.1031,.1030,.0973));
        a += dot(a,a.yzx + 33.33);
        return fract((a.x+a.y)*a.z);
      }
      float trayLine(float d, float r, float aa) {
        return clamp((r+aa-abs(d))/(2.*aa),0.,min(1.,r/aa));
      }
    ` + shader.fragmentShader.replace(anchor, `
      ${anchor}
      float polish = 0.;
      {
        vec2 p = vTray;
        vec2 inset = min(p,traySize-p);
        vec2 corner = 30.-inset;
        float border = 30.-length(max(corner,0.))-min(max(corner.x,corner.y),0.);
        float along = inset.x > inset.y ? p.x : p.y;
        float aa = max(.1, max(fwidth(p.x),fwidth(p.y))*.54);
        float closeUp = 1.-smoothstep(.3,1.6,aa);
        ${finishes[variant]}
        diffuseColor.rgb *= 1.-.22*exp(-.18*max(border,0.));
      }
      ${physical ? 'roughnessFactor = mix(roughnessFactor,.24,polish); metalnessFactor += .42 * polish;' : ''}
    `)
  }
}
