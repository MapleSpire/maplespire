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
import type { PublishedMetadata, ThemePlugin } from '../plugins/sdk/contract'
import { compareSemver, isSdkCompatible, SDK_VERSION } from '../plugins/sdk/version'
import { communityThemeProblem, installCommunityTheme } from '../themes/community'
import { useSkinStore } from '../stores/skinStore'
import { getTheme } from '../themes/registry'
import { apiFetch } from './api/http'

export { compareSemver, isSdkCompatible } from '../plugins/sdk/version'

/**
 * Client for the community theme gallery. Publish/browse/install
 * community themes via the server. Theme `code` is only ever executed in the
 * worker sandbox — never trusted here or on the server.
 */

import { API_BASE } from './api/base'

const API_BASE_URL = API_BASE

export interface GalleryTheme extends PublishInput {
  sdkVersion: string
  /** List rows omit the manifest. Get it on install, before charging. */
  hasAssets?: boolean
  installs: number
  createdAt: string
  updatedAt: string
}

export interface PublishInput extends PublishedMetadata {
  id: string
  name: string
  author: string
  code: string
  baseConfig: SkinConfig
  price: number
}

export async function fetchGalleryThemes(): Promise<GalleryTheme[]> {
  const res = await apiFetch(`${API_BASE_URL}/api/themes`)
  if (!res.ok) throw new Error(`Gallery unavailable (${res.status})`)
  const data = (await res.json()) as { themes?: GalleryTheme[] }
  return data.themes ?? []
}

export async function publishGalleryTheme(input: PublishInput): Promise<GalleryTheme> {
  const payload = { ...input, sdkVersion: input.sdkVersion ?? SDK_VERSION }
  const issue = galleryThemeProblem(payload)
  if (issue) throw new Error(issue)
  const res = await apiFetch(`${API_BASE_URL}/api/themes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(err.error ?? `Publish failed (${res.status})`)
  }
  return ((await res.json()) as { theme: GalleryTheme }).theme
}

/** A gallery theme as the runtime ThemePlugin the sandbox/preview consume. */
export function galleryThemeToPlugin(theme: PublishInput): ThemePlugin {
  return {
    code: theme.code,
    meta: { id: theme.id, name: theme.name, version: theme.version, trust: 'community', sdkVersion: theme.sdkVersion, assets: theme.assets },
  }
}

/** Why this gallery theme cannot be installed, or null when it can. */
export function galleryThemeProblem(theme: PublishInput): string | null {
  if (!theme.sdkVersion) return 'sdkVersion: required'
  if (!Number.isInteger(theme.price) || theme.price < 0) return 'price: invalid'
  return communityThemeProblem(galleryThemeToPlugin(theme), theme.baseConfig)
}

/** Both the gallery and the installed card make the same decision. */
export function galleryOffer(theme: GalleryTheme) {
  if (!isSdkCompatible(theme.sdkVersion)) return 'incompatible'
  const installed = getTheme(theme.id)?.plugin
  if (!installed) return 'install'
  return compareSemver(theme.version, installed.meta.version) > 0 ? 'update' : 'installed'
}

export function galleryPrice(theme: GalleryTheme, installed: string[], owned: string[]) {
  return installed.includes(theme.id) || owned.includes(theme.id) ? 0 : theme.price
}

/** Install (or update) a gallery theme here and count the install. See
 * `installCommunityTheme` for `kept` and for when it rejects. */
export async function installGalleryTheme(theme: GalleryTheme): Promise<{ kept: boolean }> {
  const issue = galleryThemeProblem(theme)
  if (issue) throw new Error(issue)
  if (theme.hasAssets && !theme.assets) {
    const current = getTheme(theme.id)
    const response = await apiFetch(`${API_BASE_URL}/api/themes/${encodeURIComponent(theme.id)}`)
    if (!response.ok) throw new Error(`Theme unavailable (${response.status})`)
    const { theme: detail } = await response.json() as { theme: GalleryTheme }
    if (!detail?.assets || detail.id !== theme.id || detail.version !== theme.version || detail.updatedAt !== theme.updatedAt ||
        detail.price !== theme.price || detail.sdkVersion !== theme.sdkVersion || detail.code !== theme.code ||
        current !== getTheme(theme.id)) throw new Error('Theme changed while loading its assets')
    theme = { ...theme, assets: detail.assets }
    const problem = galleryThemeProblem(theme)
    if (problem) throw new Error(problem)
  }
  const store = useSkinStore.getState()
  const price = galleryPrice(theme, store.installedSkinIds, store.ownedSkinIds)
  if (price > 0 && !store.spendCurrency(price)) throw new Error('Insufficient balance')
  const result = await installCommunityTheme(galleryThemeToPlugin(theme), theme.baseConfig)
  void apiFetch(`${API_BASE_URL}/api/themes/${encodeURIComponent(theme.id)}/install`, { method: 'POST' }).catch(() => {})
  return result
}

/** Report a theme for moderation (auto-hidden server-side past a threshold). */
export async function reportGalleryTheme(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE_URL}/api/themes/${encodeURIComponent(id)}/report`, { method: 'POST' })
  if (!res.ok) throw new Error(`Report failed (${res.status})`)
}
