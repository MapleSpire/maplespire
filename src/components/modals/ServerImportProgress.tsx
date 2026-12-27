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

/**
 * One server import's progress, as the server reports it: the phase,
 * a bar while the phase has a count (layout k/n diagrams, written entities,
 * projected rows), and the end state. Shared by the import modal and the
 * workspace banner, so both say the same thing.
 */

import { useTranslation } from 'react-i18next'
import type { ServerImportJob } from '../../lib/import/serverImport'
import { cn } from '../../lib/utils'

function serverImportPercent(job: ServerImportJob): number | null {
  if (job.state === 'applied') return 100
  const progress = job.progress
  if (!progress || progress.total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((progress.done / progress.total) * 100)))
}

export function ServerImportProgress({ job, compact = false }: { job: ServerImportJob; compact?: boolean }) {
  const { t } = useTranslation()
  const percent = serverImportPercent(job)
  const failed = job.state === 'failed'
  const applied = job.state === 'applied'
  const label = failed
    ? t('modalsCore.import.server.failed')
    : applied
      ? job.outcome?.projectionPending
        ? t('modalsCore.import.server.appliedIndexing')
        : t('modalsCore.import.server.applied', { count: job.outcome?.counts?.diagrams ?? 0 })
      : t(`modalsCore.import.server.phase.${job.phase}`)
  const counted = !failed && !applied && job.progress && job.progress.total > 0
    ? t('modalsCore.import.server.count', { done: job.progress.done, total: job.progress.total })
    : null

  return (
    <div
      data-testid="server-import-progress"
      data-state={job.state}
      data-phase={job.phase}
      role="status"
      aria-live="polite"
      className={cn('min-w-0', compact ? 'flex items-center gap-3' : 'space-y-2')}
    >
      <div className="flex min-w-0 items-baseline gap-2 text-[12.5px]">
        <span data-testid="server-import-phase" className={cn('font-medium', failed ? 'text-error-text' : 'text-fg')}>
          {label}
        </span>
        {counted && <span data-testid="server-import-count" className="text-fg-subtle tabular-nums">{counted}</span>}
      </div>
      {!failed && (
        <div
          className={cn('h-1.5 overflow-hidden rounded-full bg-surface-300', compact ? 'w-40 shrink-0' : 'w-full')}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
        >
          <div
            className={cn('h-full rounded-full bg-accent transition-[width] duration-300', percent === null && 'w-1/3 animate-pulse')}
            style={percent === null ? undefined : { width: `${percent}%` }}
          />
        </div>
      )}
      {failed && job.lastError && (
        <div data-testid="server-import-error" className="text-[11.5px] text-fg-subtle break-words">{job.lastError}</div>
      )}
      {applied && (job.outcome?.layoutFallbacks ?? 0) > 0 && (
        <div data-testid="server-import-fallbacks" className="text-[11.5px] text-fg-subtle">
          {t('modalsCore.import.server.layoutFallbacks', { count: job.outcome?.layoutFallbacks ?? 0 })}
        </div>
      )}
    </div>
  )
}
