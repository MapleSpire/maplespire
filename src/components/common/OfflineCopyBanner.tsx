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

import { WifiOff } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import type { OfflineCopyStamp } from '../../lib/modelQuery/diagramListOffline'

/**
 * the banner of a page answered by the COMPLETE offline
 * copy — "complete at generation G, taken on D" — the counterpart of the
 * "partial" banner a working set shows. The two are never shown together:
 * one says the page is the whole model at a known point, the other that it
 * is not.
 */
export function OfflineCopyBanner({ stamp, testId, className }: {
  stamp: OfflineCopyStamp
  testId: string
  className?: string
}) {
  const { t, i18n } = useTranslation()
  const text = stamp.completedAt !== undefined
    ? t('diagramChrome.addShape.completeOffline', {
      generation: stamp.generation,
      date: new Date(stamp.completedAt).toLocaleString(i18n?.language, {
        day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
      }),
    })
    : t('diagramChrome.addShape.completeOfflineUndated', { generation: stamp.generation })
  return (
    <p
      data-testid={testId}
      data-copy-generation={stamp.generation}
      data-copy-completed-at={stamp.completedAt ?? ''}
      role="status"
      className={cn(
        'flex items-center gap-2 rounded-md border border-line bg-surface-50 px-3 py-2 text-center text-[11.5px] text-fg-secondary',
        className,
      )}
    >
      <WifiOff className="h-3.5 w-3.5 shrink-0" />
      {/* Two lines: on one, the longer text slides under the side panel. */}
      {stamp.outdated
        ? <span><span className="block">{text} </span><span className="block">{t('diagramChrome.addShape.completeOfflineOutdated')}</span></span>
        : text}
    </p>
  )
}
