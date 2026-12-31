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
import type { Theme } from './types'
import { defaultDefinition } from './default'
import { studioDefinition } from './studio'
import { mapleSpireDefinition } from './maplespire'
import { slateDefinition } from './slate'
import { cyberpunkDefinition } from './cyberpunk'
import { eightbitDefinition } from './eightbit'
import { graffitiDefinition } from './graffiti'
import { c4Definition } from './c4'

/**
 * Every theme the app knows, built-in and community: the one place the canvas,
 * the 3D board, the shop and the pickers read. To add a built-in, create its
 * folder and list it here; to retire one, delete both.
 *
 * Community themes come and go through `community.ts`, never through
 * `addTheme`/`deleteTheme` directly.
 */
export const builtinThemes: readonly Theme[] = [
  studioDefinition,
  mapleSpireDefinition,
  defaultDefinition,
  slateDefinition,
  cyberpunkDefinition,
  eightbitDefinition,
  graffitiDefinition,
  c4Definition,
]

/** What a diagram falls back to when its theme is not here. */
export const DEFAULT_THEME = studioDefinition
export const DEFAULT_THEME_ID = DEFAULT_THEME.plugin.meta.id

const themes = new Map(builtinThemes.map((theme) => [theme.plugin.meta.id, theme]))

export function getTheme(id: string): Theme | undefined {
  return themes.get(id)
}

// A stable snapshot lets an open picker observe additions, replacements and
// removals even when the selected id and the default have not changed.
let snapshot: readonly Theme[] = builtinThemes
const listeners = new Set<() => void>()

export function getThemes(): readonly Theme[] {
  return snapshot
}

export function subscribeThemes(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function emitThemes() {
  snapshot = [...themes.values()]
  for (const listener of listeners) listener()
}

/** A custom copy may reuse an official id with its own colours and metrics. */
export function canvasVariant(skin: SkinConfig, theme = getTheme(skin.id)) {
  if (theme && !isCommunityTheme(theme) && theme[skin.appearance ?? 'light'] === skin) return theme.canvas2d
}

/** Ignore copied ids and community code, just as for the artwork. */
export function connectionMotionFor(skin: SkinConfig) {
  const theme = getTheme(skin.id)
  const mode = skin.appearance ?? 'light'
  if (theme && !isCommunityTheme(theme) && theme[mode] === skin) return theme.plugin.connectionMotion?.[mode]
}

export function isCommunityTheme(theme: Theme): boolean {
  return theme.plugin.meta.trust === 'community'
}

/** The look of a theme in a light or a dark app, or the default theme's. */
export function themeSkin(id: string, appearance: 'light' | 'dark'): SkinConfig {
  return (themes.get(id) ?? DEFAULT_THEME)[appearance]
}

export function addTheme(theme: Theme): void {
  themes.set(theme.plugin.meta.id, theme)
  emitThemes()
}

export function deleteTheme(id: string): void {
  if (themes.delete(id)) emitThemes()
}
