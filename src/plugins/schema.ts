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

import type { SkinConfig } from '../skins/types'
import type { ThemePlugin } from './sdk/contract'
import { isSafeColor } from './color'
import { builtinThemes } from '../themes/registry'

/**
 * Lightweight, dependency-free validation for theme plugins (data part).
 *
 * Built-in plugins are trusted and skip this; it guards community installs
 * (`installCommunityTheme`) so a malformed or hostile config never reaches the
 * canvas engine. The gallery server checks only the envelope and sizes
 * (`server/src/themes.ts`), so this is the one check of the config's content.
 *
 * NOTE: this is intentionally a hand-rolled validator to avoid adding a runtime
 * dependency.
 */

export interface ValidationResult {
  ok: boolean
  errors: string[]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

// Field names that must hold a safe color string when present. We walk the
// config recursively and validate by key so new color fields are covered without
// enumerating the whole SkinConfig shape.
const COLOR_KEY = /(color|colour|fill|stroke|bg|grid|text|icon|badge|glow|shadow(?!blur)|gap|reveal|label|description|background)/i
// Numeric fields that must be >= 0 when present.
const NON_NEGATIVE_KEY = /(width|blur|radius|height|offset|size|count|density|opacity|alpha|intensity|roughness|speed|duration|interval|segment)/i

// Strings whose name matches COLOR_KEY but which are not colors: the theme's own
// description, an enum, and an asset id (checked by `sanitizeEnvironment3d`).
const NOT_A_COLOR = new Set(['description', 'bottomBar.tagColorMode', 'three.environment.floorTexture'])
// Offsets along an axis go both ways.
const SIGNED_KEY = /offset[xy]$/i
// Renderers step through some sizes one by one: a huge one hangs the page.
const MAX_NUMBER = 100_000

function walk(node: unknown, path: string, errors: string[], depth: number): void {
  if (depth > 12) {
    errors.push(`${path}: nesting too deep`)
    return
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${path}[${i}]`, errors, depth + 1))
    return
  }
  if (node === null || typeof node !== 'object') return

  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const childPath = path ? `${path}.${key}` : key
    if (typeof value === 'string') {
      if (COLOR_KEY.test(key) && !NOT_A_COLOR.has(childPath) && !isSafeColor(value)) {
        errors.push(`${childPath}: unsafe color value "${value}"`)
      }
    } else if (typeof value === 'number') {
      if (!isFiniteNumber(value) || Math.abs(value) > MAX_NUMBER) {
        errors.push(`${childPath}: not a finite number within ${MAX_NUMBER}`)
      } else if (NON_NEGATIVE_KEY.test(key) && !SIGNED_KEY.test(key) && value < 0) {
        errors.push(`${childPath}: must be >= 0`)
      }
    } else if (value && typeof value === 'object') {
      walk(value, childPath, errors, depth + 1)
    }
  }
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

const SECTIONS = [
  'canvas', 'objects', 'groups', 'connections', 'connectionAnimation', 'selection', 'flow',
  'comments', 'resizeHandles', 'anchors', 'copyCursor', 'bottomBar', 'renderStyle',
] as const satisfies readonly (keyof SkinConfig)[]
// Optional although every built-in sets them. An optional field added to all the
// built-ins belongs here too, or themes made before it stop being accepted.
const OPTIONAL = new Set([
  'connectionAnimation', 'connectionAnimation.color', 'connectionAnimation.highlight',
  'connectionAnimation.strands', 'connectionAnimation.electric',
  'renderStyle.fontFamily', 'renderStyle.solidExternal', 'renderStyle.titleShadow.shadows[].alpha',
])
// Free-form maps: their keys are data.
const OPEN_MAPS = new Set(['bottomBar.technology'])

const BUILTINS: unknown[] = builtinThemes.flatMap((theme) => [theme.light, theme.dark])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const kindOf = (value: unknown): string => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value)

/**
 * Compare a value with what the built-in themes hold at the same place. The
 * renderers read these fields without a guard, and a throw inside the draw loop
 * stops the canvas for good, so: a field every built-in has is required, and a
 * field any of them has keeps its type (and stays a color if it is one).
 */
function checkShape(value: unknown, examples: unknown[], path: string, errors: string[]): void {
  const pattern = path.replace(/\[\d+\]/g, '[]')
  if (value === undefined) {
    if (!OPTIONAL.has(pattern) && examples.every((example) => example !== undefined)) errors.push(`${path}: required`)
    return
  }
  const known = examples.filter((example) => example !== undefined)
  if (!known.some((example) => kindOf(example) === kindOf(value))) {
    errors.push(`${path}: must be of type ${kindOf(known[0])}`)
  } else if (Array.isArray(value)) {
    const items = known.filter(Array.isArray).flat()
    if (items.length > 0) value.forEach((item, i) => checkShape(item, items, `${path}[${i}]`, errors))
  } else if (isRecord(value)) {
    if (OPEN_MAPS.has(path)) return
    const records = known.filter(isRecord)
    for (const key of new Set(records.flatMap(Object.keys))) {
      checkShape(value[key], records.map((record) => record[key]), `${path}.${key}`, errors)
    }
  } else if (
    // the keys COLOR_KEY knows are reported by `walk`
    typeof value === 'string' && (path.endsWith(']') || !COLOR_KEY.test(path.slice(path.lastIndexOf('.') + 1)))
    && known.every(isSafeColor) && !isSafeColor(value)
  ) {
    errors.push(`${path}: unsafe color value "${value}"`)
  }
}

/** Validate a base look. */
export function validateSkinConfig(config: unknown): ValidationResult {
  const errors: string[] = []
  if (!config || typeof config !== 'object') {
    return { ok: false, errors: ['config: must be an object'] }
  }
  const c = config as Partial<SkinConfig>
  if (typeof c.id !== 'string' || c.id.length === 0) errors.push('config.id: required')
  for (const section of SECTIONS) {
    checkShape(c[section], BUILTINS.map((skin) => (skin as SkinConfig)[section]), section, errors)
  }
  // 3D: every field is an optional color, but `environment`, which
  // `sanitizeEnvironment3d` cleans where it is used, and `board`, which a
  // community theme loses when it is installed (`installCommunityTheme`).
  for (const [key, value] of Object.entries(c.three ?? {})) {
    if (key !== 'environment' && key !== 'board' && value !== undefined && !isSafeColor(value) && !(typeof value === 'string' && COLOR_KEY.test(key))) {
      errors.push(`three.${key}: unsafe color value "${String(value)}"`)
    }
  }
  walk(config, '', errors, 0)
  return { ok: errors.length === 0, errors }
}

/** What is wrong with a theme (identity + base look); empty when it is valid. */
export function validateTheme(meta: ThemePlugin['meta'], config: SkinConfig): string[] {
  const errors: string[] = []
  if (typeof meta.name !== 'string' || !meta.name) errors.push('meta.name: required')
  if (!SEMVER.test(meta.version)) errors.push('meta.version: invalid semver')
  if (meta.sdkVersion !== undefined && !SEMVER.test(meta.sdkVersion)) errors.push('meta.sdkVersion: invalid semver')
  errors.push(...validateSkinConfig(config).errors)
  if (config && meta.id !== config.id) errors.push('meta.id and config.id must match')
  return errors
}
