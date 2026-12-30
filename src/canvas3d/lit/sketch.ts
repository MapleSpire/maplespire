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

/** Registration marks and two separately wobbling pen strokes on the ivory
 * cover. Use board coordinates, so zoom and the camera cannot slide the ink.
 * Filtering the strokes keeps distant labels from turning into black boxes. */
export function penFinish(material: THREE.Material, dark: boolean, w: number, h: number, radius: number, side = false) {
  material.customProgramCacheKey = () => side ? 'book-edge' : 'pen-and-ink'
  material.onBeforeCompile = shader => {
    shader.uniforms.paper = new THREE.Uniform(new THREE.Vector3(w * .5, h * .5, radius))
    shader.uniforms.ink = new THREE.Uniform(new THREE.Color(dark ? '#ECD8B3' : '#3E271E'))
    const v = 'varying vec3 vPage;\n'
    shader.vertexShader = v + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vPage = position;`)
    shader.fragmentShader = v + `
      uniform vec3 paper;
      uniform vec3 ink;
      float nib(float d, float r, float aa) {
        return 1. - smoothstep(max(0.,r - aa), r + aa, abs(d));
      }
    ` + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 p = vPage.xz - paper.xy;
      float wav = .26 * sin(p.x * .22 + p.y * .29) + .13 * sin(p.x * .51 - p.y * .38);
      ${side ? `
        float y = vPage.y + .48 * wav;
        float aa = max(.12, fwidth(y) * .65);
        float cover = min(y, paper.z - y);
        float edge = nib(cover - 1.2, .72, aa);
        float leaves = nib(fract(y * .37) - .5, .12, aa * .33) * (1. - smoothstep(.45, 2.4, aa));
        float hatch = sin(dot(vPage, vec3(1.4, -1.8, 1.4))) * .044;
        diffuseColor.rgb *= 1. - .18 * leaves + hatch * (1. - smoothstep(.25, 1.5, aa));
        diffuseColor.rgb = mix(diffuseColor.rgb, ink, .73 * edge);` : `
        vec2 inset = paper.xy - abs(p);
        vec2 q = paper.z - inset;
        float d = paper.z - length(max(q, 0.)) - min(max(q.x,q.y), 0.);
        float aa = max(.13, .53 * fwidth(d));
        float contour = nib(d - 1.05 + wav, .73, aa);
        float pencil = nib(d - 3.25 - .72 * wav, .23, aa);
        float bleed = (1. - smoothstep(0., 5., d)) * .12;
        float line = max(contour * .88, pencil * .64 * (1. - smoothstep(.4,1.5,aa)));
        vec2 tick = inset - vec2(11., 10.);
        float crosshair = nib(min(abs(tick.x), abs(tick.y)), .5, aa) * (1. - smoothstep(2.1, 3.6, length(tick)));
        line = max(line, crosshair * .75 * (1. - smoothstep(1., 3., aa)));
        diffuseColor.rgb = mix(diffuseColor.rgb, ink, min(1., line + bleed));`}
    `)
  }
}

/** The short and full plates share their centre even when labels reflow. */
export function penLabel(material: THREE.Material, dark: boolean, w: number, h: number) {
  const bounds = new THREE.Vector4(w / 2, h / 2, w / 2, h / 2)
  material.customProgramCacheKey = () => 'ink-caption'
  material.onBeforeCompile = shader => {
    shader.uniforms.pageBounds = new THREE.Uniform(bounds)
    shader.uniforms.pen = new THREE.Uniform(new THREE.Color(dark ? '#DCBA94' : '#503220'))
    const pos = 'varying vec2 vLabel;\n'
    shader.vertexShader = pos + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vLabel = position.xz;`)
    shader.fragmentShader = pos + 'uniform vec4 pageBounds; uniform vec3 pen;\n'
      + shader.fragmentShader.replace('#include <color_fragment>', `
        #include <color_fragment>
        vec2 p = vLabel - pageBounds.xy;
        vec2 q = abs(p) - pageBounds.zw + 5.;
        float d = 5. - length(max(q, 0.)) - min(max(q.x,q.y), 0.);
        float line = 1. - smoothstep(.6, 1.1 + .4 * fwidth(d), d + .15 * sin(.4 * p.x));
        diffuseColor.rgb = mix(diffuseColor.rgb, pen, line * .90);`)
  }
  return (width: number, height = h) => bounds.set(w / 2, h / 2, width / 2, height / 2)
}

/** The town uses world-anchored graphite hatching. Both the ground and the
 * architecture use the same ramp, including on devices without a post pass. */
export const graphite = /* glsl */ `
  float graphiteStroke(float u) {
    float width = max(.01, fwidth(u));
    return (1. - smoothstep(.028, .08 + width * .42, abs(fract(u) - .5)))
      * (1. - smoothstep(.13, .55, width));
  }
  vec3 drawTown(vec3 lit, vec3 p, float night) {
    float l = sqrt(max(0., dot(lit, vec3(.24, .64, .12))));
    float tone = smoothstep(.035, .61, l);
    vec3 paperTone = mix(vec3(.98,.87,.69), vec3(.118,.104,.09), night);
    vec3 pigment = mix(vec3(.041,.024,.018), vec3(.009,.007,.006), night);
    float wobble = .046 * sin(dot(p, vec3(.28, .25, .14)));
    float slash = graphiteStroke(dot(p, vec3(.105,.11,.069)) + wobble);
    float crossLine = graphiteStroke(dot(p, vec3(-.06,.12,.086)) - wobble);
    float stroke = slash * (1. - tone) + crossLine * max(0., .6 - tone);
    float wash = clamp(.17 + .92*tone - .56*stroke, .02, 1.);
    return mix(pigment, paperTone, wash);
  }
`
