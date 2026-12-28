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
import type { ConnectionAnimationColors } from '../../skins/connectionAnimation'

/** Slate / Blueprint — cool blues + violets (the theme's accent + app-icon violet). */
export const SLATE_ANIM: ConnectionAnimationColors = {
  color: '#3B82F6',
  highlight: '#C4B5FD',
  strands: ['#3B82F6', '#7C3AED', '#38BDF8', '#A78BFA'],
  electric: '#67E8F9',
}

// The original pre-redesign "Clean" default skin, preserved as a selectable theme
// (id 'slate') so the cool slate/blue palette stays available after the default
// shifted to the warm-stone + orange redesign. Its warm counterpart is `defaultSkin`.
export const slateSkin: SkinConfig = {
  id: 'slate',
  name: 'Slate',
  description: 'The original MapleSpire look — soft shadows, rounded corners, and a refined cool-slate palette.',
  rarity: 'common',
  appearance: 'light',
  canvas: {
    bg: '#F8FAFC',
    grid: '#E2E8F0',
  },
  objects: {
    actor: {
      fill: '#FFFFFF',
      fillExternal: '#EEF2F7',
      stroke: '#E2E8F0',
      strokeWidth: 1,
      strokeSelected: '#3B82F6',
      strokeHover: '#94A3B8',
      strokeConnected: '#3B82F6',
      icon: '#64748B',
      iconExternal: '#7B8798',
      text: '#0F172A',
      textExternal: '#475569',
      description: '#6B7584',
      descriptionExternal: '#636D7B',
      badgeBg: '#F1F5F9',
      badgeText: '#475569',
      shadowColor: 'rgba(0, 0, 0, 0.06)',
      shadowColorExternal: 'rgba(0, 0, 0, 0.03)',
      shadowBlur: 6,
      shadowBlurHover: 12,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 8,
      cylinderLine: 'rgba(255,255,255,0.5)',
      cylinderLineExternal: 'rgba(255,255,255,0.3)',
    },
    system: {
      fill: '#FFFFFF',
      fillExternal: '#EEF2F7',
      stroke: '#E2E8F0',
      strokeWidth: 1,
      strokeSelected: '#3B82F6',
      strokeHover: '#94A3B8',
      strokeConnected: '#3B82F6',
      icon: '#0F172A',
      iconExternal: '#7B8798',
      text: '#0F172A',
      textExternal: '#475569',
      description: '#6B7584',
      descriptionExternal: '#636D7B',
      badgeBg: '#F1F5F9',
      badgeText: '#475569',
      shadowColor: 'rgba(0, 0, 0, 0.06)',
      shadowColorExternal: 'rgba(0, 0, 0, 0.03)',
      shadowBlur: 6,
      shadowBlurHover: 12,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 8,
      cylinderLine: 'rgba(255,255,255,0.5)',
      cylinderLineExternal: 'rgba(255,255,255,0.3)',
    },
    app: {
      fill: '#FFFFFF',
      fillExternal: '#EEF2F7',
      stroke: '#E2E8F0',
      strokeWidth: 1,
      strokeSelected: '#3B82F6',
      strokeHover: '#94A3B8',
      strokeConnected: '#3B82F6',
      icon: '#334155',
      iconExternal: '#7B8798',
      text: '#0F172A',
      textExternal: '#475569',
      description: '#6B7584',
      descriptionExternal: '#636D7B',
      badgeBg: '#F1F5F9',
      badgeText: '#475569',
      shadowColor: 'rgba(0, 0, 0, 0.06)',
      shadowColorExternal: 'rgba(0, 0, 0, 0.03)',
      shadowBlur: 6,
      shadowBlurHover: 12,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 8,
      cylinderLine: 'rgba(255,255,255,0.5)',
      cylinderLineExternal: 'rgba(255,255,255,0.3)',
    },
    store: {
      fill: '#F5F3FF',
      fillExternal: '#EFEEF8',
      stroke: '#C4B5FD',
      strokeWidth: 1.5,
      strokeSelected: '#3B82F6',
      strokeHover: '#A78BFA',
      strokeConnected: '#3B82F6',
      icon: '#7C3AED',
      iconExternal: '#7B8798',
      text: '#1E1B4B',
      textExternal: '#475569',
      description: '#716B89',
      descriptionExternal: '#636D7B',
      badgeBg: '#EDE9FE',
      badgeText: '#5B21B6',
      shadowColor: 'rgba(76, 29, 149, 0.10)',
      shadowColorExternal: 'rgba(0, 0, 0, 0.03)',
      shadowBlur: 6,
      shadowBlurHover: 12,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 8,
      // Lid seam + highlight for the database cylinder (store only).
      cylinderLine: 'rgba(124, 58, 237, 0.30)',
      cylinderLineExternal: 'rgba(148, 163, 184, 0.4)',
    },
    component: {
      fill: '#FFFFFF',
      fillExternal: '#EEF2F7',
      stroke: '#CBD5E1',
      strokeWidth: 1,
      strokeSelected: '#3B82F6',
      strokeHover: '#94A3B8',
      strokeConnected: '#3B82F6',
      icon: '#F59E0B',
      iconExternal: '#7B8798',
      text: '#0F172A',
      textExternal: '#475569',
      description: '#6B7584',
      descriptionExternal: '#636D7B',
      badgeBg: '#F1F5F9',
      badgeText: '#475569',
      shadowColor: 'rgba(0, 0, 0, 0.06)',
      shadowColorExternal: 'rgba(0, 0, 0, 0.03)',
      shadowBlur: 6,
      shadowBlurHover: 12,
      shadowOffsetY: 1,
      shadowOffsetYHover: 3,
      cornerRadius: 8,
      cylinderLine: 'rgba(255,255,255,0.5)',
      cylinderLineExternal: 'rgba(255,255,255,0.3)',
    },
  },
  groups: {
    parentWrapperFill: 'rgba(248, 250, 252, 0.35)',
    standardFillAlpha: 0.3,
    standardStrokeAlpha: 0.5,
    standardStrokeSelectedAlpha: 0.9,
    label: '#546174',
    labelAlpha: 1,
    icon: '#64748B',
    description: '#627288',
    typeLabel: '#697483',
    navColor: '#64748B',
    navColorHover: '#3B82F6',
    expandColor: '#64748B',
    expandColorHover: '#3B82F6',
    linkColor: '#7B8798',
    backText: '#3B82F6',
  },
  connections: {
    normal: '#828FA2',
    lower: '#B0B8C3',
    highlight: '#3B82F6',
    hover: '#546174',
    strokeWidth: 1.5,
    strokeWidthHighlight: 2.5,
    strokeWidthActive: 2.5,
    labelBg: '#FFFFFF',
    labelStroke: '#E2E8F0',
    labelText: '#475569',
  },
  selection: {
    stroke: '#3B82F6',
    glow: 'rgba(59, 130, 246, 0.12)',
    glowAlpha: 0.12,
    shadowBlur: 10,
  },
  flow: {
    introduction: '#22C55E',
    message: '#3B82F6',
    process: '#3B82F6',
    information: '#8B5CF6',
    conclusion: '#EF4444',
  },
  flowBadgeFallback: '#3B82F6',
  comments: {
    question: { bg: '#FEF3C7', border: '#D97706', text: '#D97706' },
    inaccuracy: { bg: '#FEE2E2', border: '#DC2626', text: '#DC2626' },
    idea: { bg: '#F3E8FF', border: '#7C3AED', text: '#7C3AED' },
  },
  resizeHandles: {
    fill: '#FFFFFF',
    stroke: '#3B82F6',
    strokeHover: '#2563EB',
  },
  anchors: {
    color: '#828FA2',
    colorHover: '#546174',
    colorHighlighted: '#3B82F6',
    colorLower: '#B0B8C3',
    stroke: '#FFFFFF',
  },
  copyCursor: {
    sizeColor: '#3B82F6',
    styleColor: '#8B5CF6',
    text: '#ffffff',
  },
  bottomBar: {
    height: 4,
    cornerRadius: 8,
    opacity: 1,
    technology: {
      React: '#61DAFB',
      'Node.js': '#339933',
      'Socket.io': '#010101',
      'Firebase Auth': '#FFCA28',
      S3: '#FF9900',
      PostgreSQL: '#336791',
      Redis: '#DC382D',
      'Pub/Sub': '#4285F4',
      Go: '#00ADD8',
      'Cloud Scheduler': '#4285F4',
    },
    status: {
      live: '#22C55E',
      draft: '#94A3B8',
      down: '#EF4444',
      unstable: '#F97316',
    },
    tagColorMode: 'original',
    tagColors: [],
  },
  connectionAnimation: SLATE_ANIM,
  // the paper board, the brick buildings and the warm light of its 3D view
  three: {
    // Warm DRAFTING PAPER for the lit board — the 2D canvas token is a cool
    // stone grey and reads as concrete next to the reference maquette. The
    // paper is deliberately darker than near-white: near-white rides the top
    // of the ACES tone-mapping shoulder, so the lamp pool has no headroom. This
    // cream lands open paper ~190 display, giving the lamp pool a range to own.
    floorBg: '#CFC0A0',
    floorGrid: '#A8946F',
    environment: {
      background: { top: '#F3EBDD', bottom: '#E2D3BC' },
      lighting: {
        preset: 'studio',
        exposure: 1.12,
        // key + fill sit LOW on purpose: at 2.3/0.65 the open paper rode the
        // top of the ACES shoulder (~230+ display) and the desk lamp's pool had
        // no headroom to read against. This tune lands open paper ~190 display
        // and leaves the pool the top of the range (the lamp spot in Scene3D
        // owns 250+). A low ambient keeps the fill from flattening the frame:
        // the lamp pool + corner vignette own the exposure hierarchy, for a
        // single dominant warm key.
        sun: { color: '#FFDDB0', intensity: 2.1, azimuthDeg: -55, elevationDeg: 38 },
        ambient: { skyColor: '#FFF3E2', groundColor: '#CDB394', intensity: 0.48 },
        ibl: { intensity: 0.35 },
        shadows: { enabled: true, opacity: 0.63, mapSize: 2048 },
        material: { roughness: 0.62, metalness: 0, clearcoat: 0.22 },
        // threshold 0.9 → 1 (the theme contract's ceiling, specs.ts): the
        // composer's scene buffer is linear and untoned, and the white card
        // faces sat just over 0.9 — every card bloomed, and the veil lifted
        // the INK printed on it. Measured (view3d quality loop 4 r3, ink probe
        // on the run.mjs board, DPR 1, labels close-up): the #1E1D1B title's
        // darkest pixel read (106,101,94) under the high/medium post stacks
        // and (30,29,27) composer-less; at 1 it reads (33,31,29). The lamp's
        // specular glints still bloom.
        bloom: { strength: 0.35, threshold: 1 },
      },
    },
    board: {
      home: 'city',
      cityLight: true,
      avenue: true,
      plants: 'natural',
      cards: 'building',
      cable: { jacket: '#976444', signal: '#ff983a', leader: '#8D603A' },
    },
  },
  renderStyle: {
    solidExternal: true, // quieter colours, not a fade: see contrast.test.ts
    fontFamily: 'Inter',
  },
}
