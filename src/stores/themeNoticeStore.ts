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
import type { SkinConfig } from '../skins/types'

/** Transient state belongs to a specific loaded revision in this browser. */
export type ThemeActivation =
  | { status: 'loading'; skin: SkinConfig }
  | { status: 'failed'; skin: SkinConfig; reason?: string }
  | null

export const useThemeNoticeStore = create<{
  /** A new object each time: the same words said twice stay as long as new ones. */
  notice: { text: string } | null
  activation: ThemeActivation
  setFailedSkin: (skin: SkinConfig | null, reason?: string) => void
  beginLoading: (skin: SkinConfig) => () => void
  say: (text: string) => void
  clear: () => void
}>()((set) => ({
  notice: null,
  activation: null,
  setFailedSkin: (skin, reason) => set({ activation: skin ? { status: 'failed', skin, reason } : null }),
  beginLoading: (skin) => {
    // Two canvases can mount successively with the same revision. Only the
    // current worker may dismiss its loading state.
    const activation: ThemeActivation = { skin, status: 'loading' }
    set({ activation })
    return () => set((s) => s.activation === activation ? { activation: null } : s)
  },
  say: (text) => set({ notice: { text } }),
  clear: () => set({ notice: null }),
}))
