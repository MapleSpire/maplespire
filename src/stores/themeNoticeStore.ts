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

/** What the canvas engine has to say about a theme it could not keep. The
 * engine says it; the tool bar shows it (`ThemeNotice`). */
export const useThemeNoticeStore = create<{
  /** A new object each time: the same words said twice stay as long as new ones. */
  notice: { text: string } | null
  say: (text: string) => void
  clear: () => void
}>()((set) => ({
  notice: null,
  say: (text) => set({ notice: { text } }),
  clear: () => set({ notice: null }),
}))
