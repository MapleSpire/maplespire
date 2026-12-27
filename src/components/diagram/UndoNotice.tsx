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

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { undoHistory } from '../../lib/history/undoHistory'
import type { Direction } from '../../lib/history/applyDiff'

/** Long enough to read the sentence twice. */
export const UNDO_NOTICE_MS = 8_000

/** Says that an undo or a redo was refused, wholly or in part (`planApply`): a
 * colleague changed or deleted what it was about, or it touched another diagram
 * than the one on screen. It used to be dropped silently. */
export function UndoNotice() {
  const { t } = useTranslation()
  const [notice, setNotice] = useState<{ direction: Direction } | null>(null)
  useEffect(() => undoHistory.onNotApplied((_skipped, direction) => setNotice({ direction })), [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), UNDO_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  // The live region stays mounted: one that appears with its text is not read.
  return (
    <div role="status" aria-live="polite" className="pointer-events-none absolute left-1/2 top-[70px] z-30 -translate-x-1/2">
      {notice && (
        <p data-testid="undo-notice" className="w-max max-w-[min(90vw,30rem)] rounded-lg bg-info-bg px-3 py-2 text-center text-[12.5px] font-medium text-info-text shadow-md">
          {t(notice.direction === 'undo' ? 'diagramChrome.toolPill.undoRefused' : 'diagramChrome.toolPill.redoRefused')}
        </p>
      )}
    </div>
  )
}
