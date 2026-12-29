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
import { useModelStore } from '../stores/modelStore'
import { useSkinStore } from '../stores/skinStore'
import { useThemeStore, type ResolvedTheme } from '../stores/themeStore'
import { useThemeNoticeStore, type ThemeActivation } from '../stores/themeNoticeStore'
import { DEFAULT_THEME } from './registry'

function activeTheme(requestedId: string, requested: SkinConfig, mode: ResolvedTheme, activation: ThemeActivation) {
  const current = activation?.skin === requested ? activation : null
  const fallback = current?.status === 'failed'
  const skin = fallback ? DEFAULT_THEME[mode] : requested
  const unavailable = requestedId !== requested.id
  return {
    requestedId, requested, mode, skin, fallback, unavailable,
    loading: current?.status === 'loading',
    reason: fallback ? current.reason : undefined,
  }
}

/** Selection follows the active diagram on every workspace page. A worker
 * failure changes the display only, leaving the user's saved choice intact. */
export function useActiveTheme() {
  const mode = useThemeStore((s) => s.resolved)
  const override = useModelStore((s) => s.getCurrentDiagram()?.skinId)
  const requested = useSkinStore((s) => s.getResolvedSkin(override, mode))
  const requestedId = useSkinStore((s) => override ?? s.defaultSkinId)
  const activation = useThemeNoticeStore((s) => s.activation)
  return activeTheme(requestedId, requested, mode, activation)
}

/** Re-read after the asynchronous WebGL import, before painting its first frame. */
export function readActiveTheme() {
  const { resolved } = useThemeStore.getState()
  const override = useModelStore.getState().getCurrentDiagram()?.skinId
  const store = useSkinStore.getState()
  return activeTheme(override ?? store.defaultSkinId, store.getResolvedSkin(override, resolved), resolved, useThemeNoticeStore.getState().activation)
}
