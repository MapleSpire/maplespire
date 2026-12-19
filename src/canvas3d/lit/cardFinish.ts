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

/** A satin enamel face with a rolled edge. The coordinates belong to the
 * plate, so the grain follows a moved or rotated card. Glyphs and badges
 * sit on their own planes. Fade the grain before it aliases on zoom-out. */
export function finishLabelPlate(mat: THREE.Material, w: number, h: number, radius: number, blueprint = false): void {
  if (!(mat instanceof THREE.MeshPhysicalMaterial)) return
  mat.roughness = .54
  mat.clearcoat = .28
  mat.clearcoatRoughness = .34
  mat.customProgramCacheKey = () => blueprint ? 'blueprint' : 'satin-enamel'
  mat.onBeforeCompile = shader => {
    shader.uniforms.uRim = new THREE.Uniform(new THREE.Vector3(.5 * w, .5 * h, Math.min(radius, w * .5, h * .5)))
    const position = 'varying vec2 vEnamel;\n'
    shader.vertexShader = position + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vEnamel = position.xz;`)
    shader.fragmentShader = position + 'uniform vec3 uRim;\n' + shader.fragmentShader.replace('#include <roughnessmap_fragment>', `
      #include <roughnessmap_fragment>
      vec2 p = vEnamel - uRim.xy;
      vec2 q = abs(p) - uRim.xy + uRim.z;
      float inset = uRim.z - (length(max(q, vec2(0.))) + min(max(q.x,q.y),0.));
      float footprint = max(fwidth(p.x),fwidth(p.y));
      float line = 1. - smoothstep(.04,.23 + footprint*.43,abs(inset - 1.12));
      float edge = 1. - smoothstep(0.,3.,inset);
      vec3 speck = fract(floor(vEnamel.xyx * 4.) * vec3(.1031,.1030,.0973));
      speck += dot(speck,speck.yxz + 33.33);
      float grain = (fract((speck.x + speck.y)*speck.z) - .5) * (1. - smoothstep(.12,.52,footprint));
      float satin = dot(p / uRim.xy,vec2(-.029,-.034));
      diffuseColor.rgb *= 1. + satin + grain*.086 - .07 * edge;
      diffuseColor.rgb *= 1. - vec3(.103,.129,.158) * line * (1. - smoothstep(.3,1.,footprint));
      roughnessFactor += grain*.11 - edge*.2;
      ${blueprint ? `
        // Isometric facets only near the corners. Leave the text well clean.
        vec2 corner = uRim.xy - abs(p);
        float edgeBand = 1. - smoothstep(.10,.44,dot(corner / uRim.xy, vec2(1.)));
        vec3 uvw = vec3(p.x, .5*p.x+p.y, .5*p.x-p.y) / 9.;
        vec3 axis = abs(fract(uvw) - .5);
        float graph = 1. - smoothstep(.02,.05 + footprint*.045,min(axis.x,min(axis.y,axis.z)));
        vec3 cell = floor(uvw);
        float facet = fract((cell.x + cell.y + cell.z) * .325);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.52,.82,1.),
          (.19*graph + .21*facet) * edgeBand * (1. - smoothstep(2.,6.,footprint)));
        diffuseColor.rgb += vec3(.06,.12,.17) * line;
      ` : ''}
    `)
  }
}

/** A technical dashed boundary follows the group, including when it moves.
 * Keep each corner solid and centre a whole number of dashes per side. */
export function blueprintBoundary(mat: THREE.Material, width: number, height: number) {
  // The translucent group wash draws later. Shield only the inked dashes.
  mat.depthWrite = !mat.transparent
  mat.customProgramCacheKey = () => 'blueprint-boundary'
  mat.onBeforeCompile = shader => {
    const vary = 'varying vec2 vPlan;\n'
    shader.uniforms.span = new THREE.Uniform(new THREE.Vector2(width, height))
    shader.vertexShader = vary + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vPlan = position.xz;`)
    shader.fragmentShader = vary + 'uniform vec2 span;\n' + shader.fragmentShader.replace('#include <color_fragment>', `
      #include <color_fragment>
      vec2 side = min(vPlan, span - vPlan);
      float lengthAlong = side.x > side.y ? span.x : span.y;
      float count = max(1., floor(lengthAlong / 19.));
      float along = max(side.x, side.y);
      if (along > 14. && fract(along * count / lengthAlong + .32) > .64) discard;`)
  }
}

/** The thin bronze gasket beds the label into the cornice below it. */
export function finishStudioLip(mat: THREE.Material, edge = '#fff5df'): void {
  if (!(mat instanceof THREE.MeshPhysicalMaterial)) return
  mat.transmission = 0
  mat.color.lerp(new THREE.Color(edge), .4)
  mat.roughness = .48
  mat.clearcoat = .23
  mat.customProgramCacheKey = () => 'studio-lip'
  mat.onBeforeCompile = shader => {
    const height = 'varying float vLip;\n'
    shader.vertexShader = height + shader.vertexShader.replace('#include <begin_vertex>', `
      #include <begin_vertex>
      vLip = position.y;`)
    shader.fragmentShader = height + shader.fragmentShader.replace('#include <roughnessmap_fragment>', `
      #include <roughnessmap_fragment>
      float aa = min(1.,fwidth(vLip)*.45);
      float seat = 1.-smoothstep(.48-aa,.68+aa,vLip);
      diffuseColor.rgb = mix(diffuseColor.rgb * (.88+.15*smoothstep(.6,7.8,vLip)),vec3(.27,.16,.083),seat);
      roughnessFactor -= .17 * seat;
    `)
  }
}
