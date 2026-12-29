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

import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { get, set } from 'idb-keyval'
import type { SkinConfig } from '../skins/types'
import { builtinThemes, DEFAULT_THEME_ID, getTheme, themeSkin } from '../themes/registry'
import { useThemeStore, type ResolvedTheme } from './themeStore'

// Themes installed out of the box = every built-in.
const builtinSkinIds = builtinThemes.map((theme) => theme.plugin.meta.id)

interface SkinState {
  installedSkinIds: string[]
  /** Community themes removed from here: installing them again is free. */
  ownedSkinIds: string[]
  defaultSkinId: string
  currency: number
  featuredSkinIds: string[]
  dailySkinIds: string[]
  rotationExpiresAt: number

  /** The store's half of `removeCommunityTheme`; call that instead. */
  dropSkin: (skinId: string) => void
  setDefaultSkin: (skinId: string) => void
  spendCurrency: (amount: number) => boolean
  earnCurrency: (amount: number) => void
  refreshRotation: () => void
  getResolvedSkin: (diagramSkinId?: string, appTheme?: ResolvedTheme) => SkinConfig
}

// Deterministic seeded random for rotation
function seededRandom(seed: string): () => number {
  let s = 0
  for (let i = 0; i < seed.length; i++) {
    s = (s << 5) - s + seed.charCodeAt(i)
    s |= 0
  }
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

function getRotationSeed(): string {
  const now = new Date()
  const year = now.getFullYear()
  const day = now.getDate()
  const week = Math.floor((now.getTime() - new Date(year, 0, 1).getTime()) / (7 * 24 * 60 * 60 * 1000))
  return `${year}-${week}-${day % 2}` // Rotate every 2 days
}

function computeRotation(): { featured: string[]; daily: string[]; expiresAt: number } {
  const seed = getRotationSeed()
  const rng = seededRandom(seed)
  const shopSkins = builtinSkinIds.filter((id) => id !== DEFAULT_THEME_ID)
  const shuffled = [...shopSkins].sort(() => rng() - 0.5)
  const featured = shuffled.slice(0, 2)
  const daily = shuffled.slice(2, 6)
  const now = new Date()
  const expiresAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (2 - (now.getDate() % 2)), 0, 0, 0).getTime()
  return { featured, daily, expiresAt }
}

const idbStorage = {
  getItem: async (name: string) => {
    const value = await get(name)
    return value ?? null
  },
  setItem: async (name: string, value: string) => {
    await set(name, value)
  },
  removeItem: async (name: string) => {
    await set(name, undefined)
  },
}

export const useSkinStore = create<SkinState>()(
  persist(
    (setState, getState) => {
      const rotation = computeRotation()
      return {
        installedSkinIds: builtinSkinIds,
        ownedSkinIds: [],
        defaultSkinId: DEFAULT_THEME_ID,
        currency: 5000,
        featuredSkinIds: rotation.featured,
        dailySkinIds: rotation.daily,
        rotationExpiresAt: rotation.expiresAt,

        dropSkin: (skinId: string) => {
          setState((s) => ({
            installedSkinIds: s.installedSkinIds.filter((id) => id !== skinId),
            ownedSkinIds: [...s.ownedSkinIds.filter((id) => id !== skinId), skinId],
            defaultSkinId: s.defaultSkinId === skinId ? DEFAULT_THEME_ID : s.defaultSkinId,
          }))
        },

        setDefaultSkin: (skinId: string) => {
          const state = getState()
          if (!state.installedSkinIds.includes(skinId)) return
          setState({ defaultSkinId: skinId })
        },

        spendCurrency: (amount: number) => {
          const state = getState()
          if (state.currency < amount) return false
          setState({ currency: state.currency - amount })
          return true
        },

        earnCurrency: (amount: number) => {
          const state = getState()
          setState({ currency: state.currency + amount })
        },

        refreshRotation: () => {
          const state = getState()
          const now = Date.now()
          if (now < state.rotationExpiresAt) return
          const rotation = computeRotation()
          setState({
            featuredSkinIds: rotation.featured,
            dailySkinIds: rotation.daily,
            rotationExpiresAt: rotation.expiresAt,
          })
        },

        getResolvedSkin: (diagramSkinId?: string, appTheme?: ResolvedTheme) => {
          const state = getState()
          const skinId = diagramSkinId && state.installedSkinIds.includes(diagramSkinId) && getTheme(diagramSkinId)
            ? diagramSkinId
            : state.defaultSkinId
          // Follow the app theme: a dark app uses the skin's dark variant (and
          // vice-versa). Callers may pass an explicit theme (e.g. the
          // canvas, so it re-resolves reactively when the theme flips).
          const theme = appTheme ?? useThemeStore.getState().resolved
          return themeSkin(skinId, theme)
        },
      }
    },
    {
      name: 'maplespire-skins',
      storage: createJSONStorage(() => idbStorage),
      version: 1,
      // Prior installs saved 'default' even when the user never picked a theme.
      // Only upgrade that initial preference. Diagram-level choices stay intact.
      migrate: (value, version) => {
        const state = value as SkinState
        if (version !== 0 || !state) return state
        return {
          ...state,
          defaultSkinId: state.defaultSkinId === 'default' ? DEFAULT_THEME_ID : state.defaultSkinId,
          rotationExpiresAt: 0,
        }
      },
      // Built-in skins are free and ship with the app, so a returning user must
      // always have them installed — including any added after they first persisted
      // (e.g. the original "Slate" theme). Union builtinSkinIds into the restored set
      // instead of letting the stored list (captured before a new built-in existed)
      // hide it. Other persisted fields keep their stored values.
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<SkinState>
        const installedSkinIds = Array.from(
          new Set([...(p.installedSkinIds ?? []), ...builtinSkinIds])
        )
        return { ...current, ...p, installedSkinIds }
      },
    }
  )
)
