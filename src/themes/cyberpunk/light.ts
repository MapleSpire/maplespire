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
import { neonColors } from '../../skins/neonColors'
import { CYBERPUNK_ANIM } from './dark'

/**
 * Light variant of "Neon City" — clean techwear cyberpunk (think the bright
 * cyan/white editorial look, not the dark night-city). Crisp white cards with
 * thin near-black frames on a soft cyan-grey canvas, magenta (#FF1B6D) as the
 * action/selection accent and cyan (#16C0E0) as the secondary, with mono data
 * chips. The glitchy effects (chromatic aberration, scan-lines, imperfect edges)
 * are dialled right down so it reads sharp and airy.
 */
export const cyberpunkSkinLight: SkinConfig = {
  id: 'cyberpunk',
  name: 'Neon City',
  description: 'A legendary cyberpunk aesthetic with neon cyan and yellow glows, chromatic aberration, and scan-line overlays against a deep dark canvas.',
  rarity: 'legendary',
  appearance: 'light',
  canvas: {
    bg: '#E4F1F4',
    grid: '#CBE2E9',
  },
  // Light instrument panel under a soft cyan-white gradient sky.
  three: {
    board: {
      home: 'sky',
      scenery: 'neon',
      town: 'neon',
      desk: 'console',
      backdrop: neonColors.sunrise.haze,
    },
    // the finish of the cables
    environment: { lighting: { preset: 'studio', material: { roughness: .47, metalness: .1, clearcoat: .36 } } },
  },
  objects: {
    actor: {
      fill: '#FFFFFF',
      fillExternal: '#E9EEF1',
      stroke: '#1A1C24',
      strokeWidth: 1.5,
      strokeSelected: '#FF1B6D',
      strokeHover: '#16C0E0',
      strokeConnected: '#FF1B6D',
      icon: '#1A1C24',
      iconExternal: '#6B737D',
      text: '#1A1C24',
      textExternal: '#4A535E',
      description: '#6B7480',
      descriptionExternal: '#636970',
      badgeBg: '#1A1C24',
      badgeText: '#16C0E0',
      shadowColor: 'rgba(26, 28, 36, 0.12)',
      shadowColorExternal: 'rgba(26, 28, 36, 0.06)',
      shadowBlur: 8,
      shadowBlurHover: 16,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 2,
      cylinderLine: 'rgba(26,28,36,0.3)',
      cylinderLineExternal: 'rgba(26,28,36,0.15)',
    },
    system: {
      fill: '#FFFFFF',
      fillExternal: '#E9EEF1',
      stroke: '#1A1C24',
      strokeWidth: 1.5,
      strokeSelected: '#FF1B6D',
      strokeHover: '#16C0E0',
      strokeConnected: '#FF1B6D',
      icon: '#1A1C24',
      iconExternal: '#6B737D',
      text: '#1A1C24',
      textExternal: '#4A535E',
      description: '#6B7480',
      descriptionExternal: '#636970',
      badgeBg: '#1A1C24',
      badgeText: '#16C0E0',
      shadowColor: 'rgba(26, 28, 36, 0.12)',
      shadowColorExternal: 'rgba(26, 28, 36, 0.06)',
      shadowBlur: 8,
      shadowBlurHover: 16,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 2,
      cylinderLine: 'rgba(26,28,36,0.3)',
      cylinderLineExternal: 'rgba(26,28,36,0.15)',
    },
    app: {
      fill: '#FFFFFF',
      fillExternal: '#E9EEF1',
      stroke: '#1A1C24',
      strokeWidth: 1.5,
      strokeSelected: '#FF1B6D',
      strokeHover: '#16C0E0',
      strokeConnected: '#FF1B6D',
      icon: '#1A1C24',
      iconExternal: '#6B737D',
      text: '#1A1C24',
      textExternal: '#4A535E',
      description: '#6B7480',
      descriptionExternal: '#636970',
      badgeBg: '#1A1C24',
      badgeText: '#16C0E0',
      shadowColor: 'rgba(26, 28, 36, 0.12)',
      shadowColorExternal: 'rgba(26, 28, 36, 0.06)',
      shadowBlur: 8,
      shadowBlurHover: 16,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 2,
      cylinderLine: 'rgba(26,28,36,0.3)',
      cylinderLineExternal: 'rgba(26,28,36,0.15)',
    },
    store: {
      fill: '#FFFFFF',
      fillExternal: '#E9EEF1',
      stroke: '#1A1C24',
      strokeWidth: 1.5,
      strokeSelected: '#FF1B6D',
      strokeHover: '#16C0E0',
      strokeConnected: '#FF1B6D',
      icon: '#FF1B6D',
      iconExternal: '#6B737D',
      text: '#1A1C24',
      textExternal: '#4A535E',
      description: '#6B7480',
      descriptionExternal: '#636970',
      badgeBg: '#1A1C24',
      badgeText: '#16C0E0',
      shadowColor: 'rgba(26, 28, 36, 0.12)',
      shadowColorExternal: 'rgba(26, 28, 36, 0.06)',
      shadowBlur: 8,
      shadowBlurHover: 16,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 2,
      cylinderLine: 'rgba(26,28,36,0.3)',
      cylinderLineExternal: 'rgba(26,28,36,0.15)',
    },
    component: {
      fill: '#FFFFFF',
      fillExternal: '#E9EEF1',
      stroke: '#1A1C24',
      strokeWidth: 1.5,
      strokeSelected: '#FF1B6D',
      strokeHover: '#16C0E0',
      strokeConnected: '#FF1B6D',
      icon: '#0E8CA8',
      iconExternal: '#6B737D',
      text: '#1A1C24',
      textExternal: '#4A535E',
      description: '#6B7480',
      descriptionExternal: '#636970',
      badgeBg: '#1A1C24',
      badgeText: '#16C0E0',
      shadowColor: 'rgba(26, 28, 36, 0.1)',
      shadowColorExternal: 'rgba(26, 28, 36, 0.05)',
      shadowBlur: 7,
      shadowBlurHover: 14,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 2,
      cylinderLine: 'rgba(26,28,36,0.3)',
      cylinderLineExternal: 'rgba(26,28,36,0.15)',
    },
  },
  groups: {
    parentWrapperFill: 'rgba(22, 192, 224, 0.05)',
    standardFillAlpha: 0.14,
    standardStrokeAlpha: 0.8,
    standardStrokeSelectedAlpha: 1,
    label: '#0C758C',
    labelAlpha: 1,
    icon: '#0E8CA8',
    description: '#5A6470',
    typeLabel: '#676D74',
    navColor: '#0E8CA8',
    navColorHover: '#FF1B6D',
    expandColor: '#0E8CA8',
    expandColorHover: '#FF1B6D',
    linkColor: '#676D74',
    backText: '#0C758C',
  },
  connections: {
    normal: '#7B828B',
    lower: '#ABB0B5',
    highlight: '#FF1B6D',
    hover: '#0C758C',
    strokeWidth: 1.5,
    strokeWidthHighlight: 2.5,
    strokeWidthActive: 2.5,
    labelBg: '#FFFFFF',
    labelStroke: '#1A1C24',
    labelText: '#1A1C24',
    // Same double-line connection design as the dark variant, adapted to the
    // light techwear palette: cyan structural outer + magenta accent inner
    // (instead of dark's yellow + cyan). Shapes stay single-bordered.
    doubleOuterColor: '#1194AC',
    doubleInnerColor: '#FF1B6D',
  },
  selection: {
    stroke: '#FF1B6D',
    glow: 'rgba(255, 27, 109, 0.18)',
    glowAlpha: 0.18,
    shadowBlur: 10,
  },
  flow: {
    introduction: '#00A86B',
    message: '#0E8CA8',
    process: '#0E8CA8',
    information: '#C2185B',
    conclusion: '#FF1B6D',
  },
  flowBadgeFallback: '#0E8CA8',
  comments: {
    question: { bg: '#FFFFFF', border: '#0E8CA8', text: '#0E8CA8' },
    inaccuracy: { bg: '#FFF0F5', border: '#FF1B6D', text: '#C2185B' },
    idea: { bg: '#F3F0FF', border: '#7C4DFF', text: '#6A3FD6' },
  },
  resizeHandles: {
    fill: '#FFFFFF',
    stroke: '#FF1B6D',
    strokeHover: '#16C0E0',
  },
  anchors: {
    color: '#7B828B',
    colorHover: '#0C758C',
    colorHighlighted: '#FF1B6D',
    colorLower: '#ABB0B5',
    stroke: '#FFFFFF',
  },
  copyCursor: {
    sizeColor: '#16C0E0',
    styleColor: '#FF1B6D',
    text: '#FFFFFF',
  },
  bottomBar: perspectiveBar(
    ['#B47000', '#007B9B', '#D0005D', '#008660', '#7443D7', '#D65000', '#1263D8', '#525981'],
    { span: 0.49, inset: 5, height: 6, outline: '#EFFAFF', reserveEnd: 56 }, 0,
  ),
  connectionAnimation: CYBERPUNK_ANIM,
  renderStyle: {
    solidExternal: true, // quieter colours, not a fade: see contrast.test.ts
    fontFamily: '"Blender Pro", Inter, sans-serif',
    titleFontFamily: 'Refinery, Inter, sans-serif',
    titleSize: { base: 17, min: 11 },
    titleShadow: {
      enabled: false,
      shadows: [],
    },
    doubleStroke: {
      // Shapes stay single-bordered (enabled: false). `offset` / widths below are
      // still read by the connection double-curve, which is driven by the
      // `connections.doubleOuterColor/InnerColor` pair above.
      enabled: false,
      outerWidth: 1.5,
      innerWidth: 1,
      outerColor: '#1A1C24',
      innerColor: '#1A1C24',
      offset: 1.5,
    },
    chromaticAberration: {
      enabled: false,
      offset: 0.5,
      secondaryColor: '#FF1B6D',
    },
    scanLines: {
      enabled: true,
      density: 10,
      opacity: 0.012,
      speed: 0,
    },
    neonGlow: {
      enabled: false,
      pulseSpeed: 4000,
      intensity: 0.4,
    },
    imperfectShapes: {
      enabled: false,
      roughness: 0.6,
      segmentCount: 10,
    },
    scratchPaint: {
      enabled: true,
      scratchCount: 8,
      scratchOpacity: 0.34,
      scratchWidth: 1.1,
      revealColor: '#16C0E0',
    },
    glitch: {
      enabled: false,
      interval: 20,
      duration: 0.15,
      intensity: 1,
    },
    groupHudFill: 'rgba(22, 192, 224, 0.07)',
    groupHudStroke: '#FF1B6D',
    scanLineColor: '#0E8CA8',
  },
}
