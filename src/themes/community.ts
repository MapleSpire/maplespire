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


import { del, get, set } from 'idb-keyval'
import type { SkinConfig } from '../skins/types'
import type { ThemePlugin } from '../plugins/sdk/contract'
import { isSdkCompatible } from '../plugins/sdk/version'
import { validateAssetManifest } from '../canvas3d/assetLimits'
import { validateTheme } from '../plugins/schema'
import { useSkinStore } from '../stores/skinStore'
import { addTheme, deleteTheme, getTheme } from './registry'

/**
 * The life of a community theme in this browser: install (or update), remove,
 * and restore at boot. Nothing else adds or deletes a theme at runtime.
 *
 * The skin store persists only the installed IDS; the code and base look of
 * each theme are kept here, one entry per theme in the same device-level
 * database, so themes also come back offline. The ids are the index, with the
 * skin store's own limit: every tab writes the whole store, so another open tab
 * can write back an older list, and a theme missing from it is not restored.
 */

interface StoredTheme {
  plugin: ThemePlugin
  baseConfig: SkinConfig
}

const PREFIX = 'community:'
const storageKey = (id: string) => `maplespire-community-theme:${id}`

/** Why this theme cannot be installed, or null when it can. */
export function communityThemeProblem(plugin: ThemePlugin, baseConfig: SkinConfig): string | null {
  // Anything else could take the place of a built-in in the registry.
  if (!plugin.meta.id.startsWith(PREFIX)) return `meta.id: must start with "${PREFIX}"`
  // This is what sends its hooks to the sandbox (`isCommunityTheme`).
  if (plugin.meta.trust !== 'community') return 'meta.trust: must be "community"'
  if (typeof plugin.code !== 'string' || !plugin.code) return 'code: required'
  if (plugin.meta.sdkVersion !== undefined && !isSdkCompatible(plugin.meta.sdkVersion)) {
    return 'meta.sdkVersion: incompatible SDK version'
  }
  const assets = validateAssetManifest(plugin.meta.assets)
  if (!assets.ok) return assets.reason ?? 'Invalid asset manifest'
  return validateTheme(plugin.meta, baseConfig)[0] ?? null
}

/** Throws, having registered nothing, when the theme is invalid. */
function register(plugin: ThemePlugin, baseConfig: SkinConfig): void {
  const problem = communityThemeProblem(plugin, baseConfig)
  if (problem) throw new Error(`theme "${plugin.meta.id}" refused — ${problem}`)
  // A look copied from a built-in keeps its colors, not the parts of the 3D board
  // the engine reads without a check (`BoardStyle3D`).
  // A code-only update also needs a distinct identity to reactivate the worker.
  const look = { ...baseConfig, name: plugin.meta.name }
  if (look.three?.board) look.three = { ...look.three, board: undefined }
  addTheme({ plugin, light: look, dark: look })
  // Always a new array: an update or a restore changes what an already installed
  // id resolves to, and the store's subscribers must look again.
  const { id } = plugin.meta
  useSkinStore.setState((s) => ({ installedSkinIds: [...s.installedSkinIds.filter((other) => other !== id), id] }))
}

/** Resolves once the skin store has READ its persisted ids. */
function installedIdsRead(): Promise<void> {
  if (useSkinStore.persist.hasHydrated()) return Promise.resolve()
  return new Promise((resolve) => {
    const stop = useSkinStore.persist.onFinishHydration(() => { stop(); resolve() })
  })
}

/**
 * Install a community theme, or update it when its id is already there. Rejects
 * when the theme is invalid. `kept: false`: it works now, but this browser could
 * not store it, so it will be gone after a reload.
 */
export async function installCommunityTheme(plugin: ThemePlugin, baseConfig: SkinConfig): Promise<{ kept: boolean }> {
  register(plugin, baseConfig)
  try {
    await set(storageKey(plugin.meta.id), { plugin, baseConfig } satisfies StoredTheme)
    return { kept: true }
  } catch (err) {
    console.warn(`[theme] "${plugin.meta.id}" could not be stored`, err)
    return { kept: false }
  }
}

/**
 * Remove a community theme: diagrams that use it show the default theme, and
 * find it again if it is reinstalled. Reinstalling is free (`ownedSkinIds`).
 */
export async function removeCommunityTheme(id: string): Promise<void> {
  if (!id.startsWith(PREFIX)) return
  // The store first: its subscribers must stop resolving to this id.
  useSkinStore.getState().dropSkin(id)
  deleteTheme(id)
  try {
    await del(storageKey(id))
  } catch (err) {
    // Harmless: without its id in the store, the entry is never read again.
    console.warn(`[theme] the stored copy of "${id}" could not be deleted`, err)
  }
}

/**
 * Register again every installed community theme this browser saved. A theme
 * that cannot come back is skipped with a warning: its diagrams use the default
 * theme, and the others are unaffected.
 */
export async function restoreCommunityThemes(): Promise<void> {
  await installedIdsRead()
  const installed = () => useSkinStore.getState().installedSkinIds
  await Promise.all(installed().filter((id) => id.startsWith(PREFIX)).map(async (id) => {
    try {
      const stored = await get<StoredTheme>(storageKey(id))
      // Changed while this read was in flight: installed (that copy is newer),
      // or removed.
      if (getTheme(id) || !installed().includes(id)) return
      if (!stored) throw new Error('its code is not stored in this browser')
      register(stored.plugin, stored.baseConfig)
    } catch (err) {
      console.warn(`[theme] "${id}" could not be restored`, err)
    }
  }))
}

/** Dev builds: ship the sample theme, so the sandbox is testable from the picker.
 * Not when it was removed. */
export async function installSampleTheme(): Promise<void> {
  const { sampleCommunityTheme, sampleCommunityBaseConfig } = await import('../plugins/sandbox/sampleCommunityTheme')
  await installedIdsRead()
  const { installedSkinIds, ownedSkinIds } = useSkinStore.getState()
  if (installedSkinIds.includes(sampleCommunityTheme.meta.id) || ownedSkinIds.includes(sampleCommunityTheme.meta.id)) return
  await installCommunityTheme(sampleCommunityTheme, sampleCommunityBaseConfig)
}
