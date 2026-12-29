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

import { useLayoutEffect } from 'react'
import { useActiveTheme } from '../../themes/active'
import { useThemeNoticeStore } from '../../stores/themeNoticeStore'
import { interfaceColors } from '../../themes/interfaceColors'

/** The active diagram outlives the editor view. Keep its palette on all
 * workspace pages and portals, then restore the original styles on exit. */
export function ThemeColors() {
  const { skin, mode, requested } = useActiveTheme()

  useLayoutEffect(() => {
    // A new selection or a fresh revision can retry a previously failed theme.
    const runtime = useThemeNoticeStore.getState()
    if (runtime.activation?.status === 'failed' && runtime.activation.skin !== requested) runtime.setFailedSkin(null)
  }, [requested])

  useLayoutEffect(() => {
    const root = document.documentElement.style
    const previous = Object.entries(interfaceColors(skin, mode)).map(([key, color]) => {
      const value = root.getPropertyValue(key)
      const priority = root.getPropertyPriority(key)
      root.setProperty(key, color)
      return { key, value, priority }
    })
    return () => {
      for (const { key, value, priority } of previous) root.setProperty(key, value, priority)
    }
  }, [skin, mode])

  return null
}
