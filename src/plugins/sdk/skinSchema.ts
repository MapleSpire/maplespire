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

// SDK v1. Required fields are a contract with the renderers and must stay
// independent of the set of looks installed in this particular build.
type Field<T> =
  T extends string ? 'color' | 'string' :
  T extends number ? 'number' :
  T extends boolean ? 'boolean' :
  T extends (infer U)[] ? readonly [Field<U>] :
  string extends keyof T ? 'colorMap' : {
    [K in keyof T & string as undefined extends T[K] ? `${K}?` : K]-?: Field<NonNullable<T[K]>>
  }

const object = {
  fill: 'color', fillExternal: 'color', stroke: 'color', strokeWidth: 'number',
  strokeSelected: 'color', strokeHover: 'color', strokeConnected: 'color',
  icon: 'color', iconExternal: 'color', text: 'color', textExternal: 'color',
  description: 'color', descriptionExternal: 'color', badgeBg: 'color', badgeText: 'color',
  shadowColor: 'color', shadowColorExternal: 'color', shadowBlur: 'number', shadowBlurHover: 'number',
  shadowOffsetY: 'number', shadowOffsetYHover: 'number', cornerRadius: 'number',
  cylinderLine: 'color', cylinderLineExternal: 'color',
} as const
const comment = { bg: 'color', border: 'color', text: 'color' } as const

type DrawingConfig = Omit<SkinConfig, 'id' | 'name' | 'description' | 'rarity' | 'appearance' | 'three' | 'flowBadgeFallback'>

export const skinSchema = {
  canvas: { bg: 'color', grid: 'color' },
  objects: { actor: object, system: object, app: object, store: object, component: object },
  groups: {
    parentWrapperFill: 'color', standardFillAlpha: 'number', standardStrokeAlpha: 'number',
    standardStrokeSelectedAlpha: 'number', label: 'color', labelAlpha: 'number', icon: 'color',
    description: 'color', typeLabel: 'color', navColor: 'color', navColorHover: 'color',
    expandColor: 'color', expandColorHover: 'color', linkColor: 'color', backText: 'color',
  },
  connections: {
    normal: 'color', lower: 'color', highlight: 'color', hover: 'color', strokeWidth: 'number',
    strokeWidthHighlight: 'number', strokeWidthActive: 'number', labelBg: 'color', labelStroke: 'color',
    labelText: 'color', 'doubleOuterColor?': 'color', 'doubleInnerColor?': 'color',
  },
  'connectionAnimation?': { 'color?': 'color', 'highlight?': 'color', 'strands?': ['color'], 'electric?': 'color' },
  selection: { stroke: 'color', glow: 'color', glowAlpha: 'number', shadowBlur: 'number' },
  flow: { introduction: 'color', message: 'color', process: 'color', information: 'color', conclusion: 'color' },
  comments: { question: comment, inaccuracy: comment, idea: comment },
  resizeHandles: { fill: 'color', stroke: 'color', strokeHover: 'color' },
  anchors: { color: 'color', colorHover: 'color', colorHighlighted: 'color', colorLower: 'color', stroke: 'color' },
  copyCursor: { sizeColor: 'color', styleColor: 'color', text: 'color' },
  bottomBar: {
    height: 'number', cornerRadius: 'number', opacity: 'number', technology: 'colorMap',
    status: { live: 'color', draft: 'color', down: 'color', unstable: 'color' },
    tagColorMode: 'string', tagColors: ['color'],
    'categoryColors?': ['color'],
    'indicator?': { span: 'number', inset: 'number', height: 'number', outline: 'color', 'reserveEnd?': 'number' },
  },
  renderStyle: {
    'solidExternal?': 'boolean', 'actorShape?': 'string', 'pixelSize?': 'number', 'monochrome?': 'boolean',
    'fontFamily?': 'string', 'titleFontFamily?': 'string', 'groupTitleFontFamily?': 'string',
    'titleSize?': { base: 'number', min: 'number' },
    'titleShadow?': { enabled: 'boolean', shadows: [{ color: 'color', offsetX: 'number', offsetY: 'number', 'alpha?': 'number' }] },
    'doubleStroke?': { enabled: 'boolean', outerWidth: 'number', innerWidth: 'number', 'outerColor?': 'color', 'innerColor?': 'color', 'offset?': 'number' },
    'chromaticAberration?': { enabled: 'boolean', offset: 'number', secondaryColor: 'color' },
    'scanLines?': { enabled: 'boolean', density: 'number', opacity: 'number', speed: 'number' },
    'neonGlow?': { enabled: 'boolean', pulseSpeed: 'number', intensity: 'number' },
    'imperfectShapes?': { enabled: 'boolean', roughness: 'number', segmentCount: 'number' },
    'scratchPaint?': { enabled: 'boolean', scratchCount: 'number', scratchOpacity: 'number', scratchWidth: 'number', revealColor: 'color' },
    'glitch?': { enabled: 'boolean', interval: 'number', duration: 'number', intensity: 'number' },
    'groupHudFill?': 'color', 'groupHudStroke?': 'color', 'scanLineColor?': 'color',
  },
} as const satisfies Field<DrawingConfig>
