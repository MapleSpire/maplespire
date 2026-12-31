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

import type { SkinConfig } from '../../skins/types'
import { perspectiveBar } from '../perspectives'
import type { ConnectionAnimationColors } from '../../skins/connectionAnimation'

/** Neon City — the theme's exact neon trio (red / cyan / yellow) + a hot magenta. */
export const CYBERPUNK_ANIM: ConnectionAnimationColors = {
  color: '#00F0FF',
  highlight: '#FCEE0A',
  strands: ['#FF003C', '#00F0FF', '#FCEE0A', '#FF2CF1'],
  electric: '#00F0FF', // the theme's own neon cyan
}

/**
 * "Neon City" — Cyberpunk 2077 night city (dark). Solid CP2077-yellow (#FCEE0A)
 * shapes whose border is the SAME yellow as the fill (a glowing yellow block, not
 * a yellow shape ringed in another colour), on a near-black canvas. Cyan (#00F0FF)
 * is the data/group accent (groups read as cyan-bracketed zones), red (#FF003C)
 * is the selection/danger accent. Yellow neon glow + chromatic aberration + scan
 * lines.
 */
export const cyberpunkSkin: SkinConfig = {
  id: 'cyberpunk',
  name: 'Neon City',
  description: 'A legendary cyberpunk aesthetic with neon cyan and yellow glows, chromatic aberration, and scan-line overlays against a deep dark canvas.',
  rarity: 'legendary',
  appearance: 'dark',
  canvas: {
    bg: '#0B0B0F',
    grid: '#1A1A22',
  },
  // A graphite instrument panel with warm key light and cool reflections.
  three: {
    board: {
      home: 'sky',
      scenery: 'neon',
      town: 'neon',
      desk: 'console',
      backdrop: '#0a2937',
    },
    // the finish of the cables
    environment: { lighting: { preset: 'studio', material: { roughness: .48, metalness: .12, clearcoat: .35 } } },
  },
  objects: {
    actor: {
      fill: '#FCEE0A',
      fillExternal: '#D9CC00',
      stroke: '#FCEE0A',
      strokeWidth: 2,
      strokeSelected: '#FF003C',
      strokeHover: '#FFFA70',
      strokeConnected: '#FFFA70',
      icon: '#0A0A0A',
      iconExternal: '#4A4A2E',
      text: '#0A0A0A',
      textExternal: '#3A3A20',
      description: '#2A2A16',
      descriptionExternal: '#4A4A2E',
      badgeBg: '#0A0A0F',
      badgeText: '#FCEE0A',
      shadowColor: 'rgba(252, 238, 10, 0.4)',
      shadowColorExternal: 'rgba(252, 238, 10, 0.15)',
      shadowBlur: 14,
      shadowBlurHover: 26,
      shadowOffsetY: 0,
      shadowOffsetYHover: 0,
      cornerRadius: 2,
      cylinderLine: 'rgba(10,10,10,0.5)',
      cylinderLineExternal: 'rgba(10,10,10,0.35)',
    },
    system: {
      fill: '#FCEE0A',
      fillExternal: '#D9CC00',
      stroke: '#FCEE0A',
      strokeWidth: 2,
      strokeSelected: '#FF003C',
      strokeHover: '#FFFA70',
      strokeConnected: '#FFFA70',
      icon: '#0A0A0A',
      iconExternal: '#4A4A2E',
      text: '#0A0A0A',
      textExternal: '#3A3A20',
      description: '#2A2A16',
      descriptionExternal: '#4A4A2E',
      badgeBg: '#0A0A0F',
      badgeText: '#FCEE0A',
      shadowColor: 'rgba(252, 238, 10, 0.4)',
      shadowColorExternal: 'rgba(252, 238, 10, 0.15)',
      shadowBlur: 14,
      shadowBlurHover: 26,
      shadowOffsetY: 0,
      shadowOffsetYHover: 0,
      cornerRadius: 2,
      cylinderLine: 'rgba(10,10,10,0.5)',
      cylinderLineExternal: 'rgba(10,10,10,0.35)',
    },
    app: {
      fill: '#FCEE0A',
      fillExternal: '#D9CC00',
      stroke: '#FCEE0A',
      strokeWidth: 2,
      strokeSelected: '#FF003C',
      strokeHover: '#FFFA70',
      strokeConnected: '#FFFA70',
      icon: '#0A0A0A',
      iconExternal: '#4A4A2E',
      text: '#0A0A0A',
      textExternal: '#3A3A20',
      description: '#2A2A16',
      descriptionExternal: '#4A4A2E',
      badgeBg: '#0A0A0F',
      badgeText: '#FCEE0A',
      shadowColor: 'rgba(252, 238, 10, 0.4)',
      shadowColorExternal: 'rgba(252, 238, 10, 0.15)',
      shadowBlur: 14,
      shadowBlurHover: 26,
      shadowOffsetY: 0,
      shadowOffsetYHover: 0,
      cornerRadius: 2,
      cylinderLine: 'rgba(10,10,10,0.5)',
      cylinderLineExternal: 'rgba(10,10,10,0.35)',
    },
    store: {
      fill: '#FCEE0A',
      fillExternal: '#D9CC00',
      stroke: '#FCEE0A',
      strokeWidth: 2,
      strokeSelected: '#FF003C',
      strokeHover: '#FFFA70',
      strokeConnected: '#FFFA70',
      icon: '#0A0A0A',
      iconExternal: '#4A4A2E',
      text: '#0A0A0A',
      textExternal: '#3A3A20',
      description: '#2A2A16',
      descriptionExternal: '#4A4A2E',
      badgeBg: '#0A0A0F',
      badgeText: '#FCEE0A',
      shadowColor: 'rgba(252, 238, 10, 0.4)',
      shadowColorExternal: 'rgba(252, 238, 10, 0.15)',
      shadowBlur: 14,
      shadowBlurHover: 26,
      shadowOffsetY: 0,
      shadowOffsetYHover: 0,
      cornerRadius: 2,
      cylinderLine: 'rgba(10,10,10,0.5)',
      cylinderLineExternal: 'rgba(10,10,10,0.35)',
    },
    component: {
      fill: '#FCEE0A',
      fillExternal: '#D9CC00',
      stroke: '#FCEE0A',
      strokeWidth: 2,
      strokeSelected: '#FF003C',
      strokeHover: '#FFFA70',
      strokeConnected: '#FFFA70',
      icon: '#0A0A0A',
      iconExternal: '#4A4A2E',
      text: '#0A0A0A',
      textExternal: '#3A3A20',
      description: '#2A2A16',
      descriptionExternal: '#4A4A2E',
      badgeBg: '#0A0A0F',
      badgeText: '#FCEE0A',
      shadowColor: 'rgba(252, 238, 10, 0.25)',
      shadowColorExternal: 'rgba(252, 238, 10, 0.1)',
      shadowBlur: 11,
      shadowBlurHover: 20,
      shadowOffsetY: 0,
      shadowOffsetYHover: 0,
      cornerRadius: 2,
      cylinderLine: 'rgba(10,10,10,0.5)',
      cylinderLineExternal: 'rgba(10,10,10,0.35)',
    },
  },
  groups: {
    parentWrapperFill: 'rgba(0, 240, 255, 0.05)',
    standardFillAlpha: 0.1,
    standardStrokeAlpha: 0.85,
    standardStrokeSelectedAlpha: 1,
    label: '#00F0FF',
    labelAlpha: 1,
    icon: '#00F0FF',
    description: '#7FA8B2',
    typeLabel: '#727C85',
    navColor: '#00F0FF',
    navColorHover: '#FCEE0A',
    expandColor: '#00F0FF',
    expandColorHover: '#FCEE0A',
    linkColor: '#727C85',
    backText: '#00F0FF',
  },
  connections: {
    normal: '#3E4A52',
    lower: '#4B5A64',
    highlight: '#00F0FF',
    hover: '#FCEE0A',
    strokeWidth: 1.6,
    strokeWidthHighlight: 3,
    strokeWidthActive: 3,
    labelBg: 'rgba(11, 11, 15, 0.92)',
    labelStroke: '#00F0FF',
    labelText: '#CFF9FF',
    doubleOuterColor: '#FCEE0A',
    doubleInnerColor: '#52BEDC',
  },
  selection: {
    stroke: '#FF003C',
    glow: 'rgba(255, 0, 60, 0.35)',
    glowAlpha: 0.35,
    shadowBlur: 16,
  },
  flow: {
    introduction: '#00FF9C',
    message: '#00F0FF',
    process: '#00F0FF',
    information: '#FCEE0A',
    conclusion: '#FF003C',
  },
  flowBadgeFallback: '#00F0FF',
  comments: {
    question: { bg: 'rgba(11, 11, 15, 0.92)', border: '#00F0FF', text: '#7FE9F5' },
    inaccuracy: { bg: 'rgba(28, 8, 12, 0.92)', border: '#FF003C', text: '#FF8095' },
    idea: { bg: 'rgba(28, 26, 6, 0.92)', border: '#FCEE0A', text: '#FCEE0A' },
  },
  resizeHandles: {
    fill: '#0B0B0F',
    stroke: '#FCEE0A',
    strokeHover: '#FF003C',
  },
  anchors: {
    color: '#3E4A52',
    colorHover: '#00F0FF',
    colorHighlighted: '#00F0FF',
    colorLower: '#4B5A64',
    stroke: '#0B0B0F',
  },
  copyCursor: {
    sizeColor: '#00F0FF',
    styleColor: '#FF003C',
    text: '#0A0A0A',
  },
  bottomBar: perspectiveBar(
    ['#FCEE0A', '#00F0FF', '#FF467A', '#00FF9C', '#C46BFF', '#FF8A00', '#649EFF', '#AABBDD'],
    { span: 0.49, inset: 5, height: 6, outline: '#001325', reserveEnd: 56 }, 0,
  ),
  connectionAnimation: CYBERPUNK_ANIM,
  renderStyle: {
    solidExternal: true, // quieter colours, not a fade: see contrast.test.ts
    fontFamily: '"Blender Pro", Inter, sans-serif',
    titleFontFamily: 'Refinery, Inter, sans-serif',
    titleSize: { base: 17, min: 11 },
    titleShadow: {
      enabled: true,
      shadows: [
        { color: '#FF003C', offsetX: 0.5, offsetY: 0, alpha: 0.35 },
        { color: '#00F0FF', offsetX: -0.5, offsetY: 0, alpha: 0.35 },
      ],
    },
    doubleStroke: {
      enabled: true,
      outerWidth: 2.5,
      innerWidth: 1.5,
      outerColor: '#FCEE0A',
      innerColor: '#FCEE0A',
      offset: 1.5,
    },
    chromaticAberration: {
      enabled: true,
      offset: 1,
      secondaryColor: '#FF003C',
    },
    scanLines: {
      enabled: true,
      density: 8,
      opacity: 0.05,
      speed: 0,
    },
    neonGlow: {
      enabled: true,
      pulseSpeed: 4000,
      intensity: 1.4,
    },
    imperfectShapes: {
      enabled: true,
      roughness: 0.9,
      segmentCount: 10,
    },
    scratchPaint: {
      enabled: true,
      scratchCount: 8,
      scratchOpacity: 0.42,
      scratchWidth: 1.3,
      revealColor: '#0B0B0F',
    },
    glitch: {
      enabled: true,
      interval: 8,
      duration: 0.2,
      intensity: 2,
    },
    groupHudFill: 'rgba(255, 240, 0, 0.08)',
    groupHudStroke: '#fff000',
    scanLineColor: '#02D7F2',
  },
}
