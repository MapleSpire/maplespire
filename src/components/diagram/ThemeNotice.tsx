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

import { useEffect } from 'react'
import { cn } from '../../lib/utils'
import { useThemeNoticeStore } from '../../stores/themeNoticeStore'
import { BAR_MESSAGE } from './barMessage'

export const THEME_NOTICE_MS = 6_000

/** Says that a community theme was turned off, or could not be turned on. */
export function ThemeNotice() {
  const notice = useThemeNoticeStore((s) => s.notice)
  const clear = useThemeNoticeStore((s) => s.clear)
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(clear, THEME_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice, clear])
  // Left with the editor: it must not come back with it, minutes later.
  useEffect(() => clear, [clear])
  // The live region stays mounted: one that appears with its text is not read.
  return (
    <div role="status" aria-live="polite" className="pointer-events-none">
      {notice && (
        <p data-testid="theme-notice" className={cn(BAR_MESSAGE, 'bg-warning text-center text-on-inverse')}>
          {notice.text}
        </p>
      )}
    </div>
  )
}
