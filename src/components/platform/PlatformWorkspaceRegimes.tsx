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

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as api from '../../lib/platform/api'
import { cn } from '../../lib/utils'
import { EmptyState, InlineError, SectionCard, SkeletonRows } from '../admin/shared'

/**
 * every workspace's regime, and the summary promotion the
 * dashboard RECOMMENDS past observed, cited thresholds.
 *
 * It recommends and never applies: there is deliberately no button
 * here. The promotion stays the operator's own act, through the operator route
 * or script, which this page names — each recommendation carries the
 * measurement it rests on, so the operator judges the evidence, not a badge.
 */

type LoadState =
  | { status: 'loading' }
  /** `message` null: no usable message, the page shows its own. */
  | { status: 'error'; message: string | null }
  | { status: 'ok'; data: api.WorkspaceRegimes }

const count = (value: number | null) => (value === null ? '—' : value.toLocaleString())

export function PlatformWorkspaceRegimes() {
  const { t } = useTranslation()
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  // No `t` in here: a load keyed on the translator re-fetches whenever its
  // identity changes (it looped in jsdom with a per-render `t`).
  const fetchRegimes = useCallback(() => {
    api.getWorkspaceRegimes()
      .then((data) => setState({ status: 'ok', data }))
      .catch((error) => setState({ status: 'error', message: error instanceof Error ? error.message : null }))
  }, [])
  const load = () => {
    setState({ status: 'loading' })
    fetchRegimes()
  }

  // The first load: the state already starts at `loading`.
  useEffect(() => { fetchRegimes() }, [fetchRegimes])

  const data = state.status === 'ok' ? state.data : null
  const recommended = data?.workspaces.filter((w) => w.recommendation.kind === 'recommend-promotion').length ?? 0

  return (
    <div data-testid="platform-workspace-regimes" className="mx-auto w-full max-w-6xl px-8 py-8">
      <header className="mb-6">
        <h1 className="text-[20px] font-semibold text-fg">{t('platform.workspaceRegimes.title')}</h1>
        <p className="mt-1 max-w-3xl text-[13px] text-fg-secondary">{t('platform.workspaceRegimes.description')}</p>
      </header>

      {data && (
        <SectionCard className="mb-6 p-4">
          <h2 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-fg-subtle">
            {t('platform.workspaceRegimes.thresholdsTitle')}
          </h2>
          <ul className="space-y-1.5 text-[12.5px] text-fg-secondary" data-testid="regime-thresholds">
            {(['diagrams', 'objects'] as const).map((metric) => (
              <li key={metric}>
                <span className="font-medium text-fg">
                  {t(`platform.workspaceRegimes.metric.${metric}`)} ≥ {data.thresholds[metric].value.toLocaleString()}
                </span>
                {' — '}{data.thresholds[metric].observed}
                <span className="ml-1 text-fg-subtle">({data.thresholds[metric].source})</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[12px] text-fg-subtle">{t('platform.workspaceRegimes.neverApplied')}</p>
        </SectionCard>
      )}

      {state.status === 'loading' && <SkeletonRows rows={5} />}
      {state.status === 'error' && (
        <InlineError message={state.message ?? t('platform.workspaceRegimes.loadFailed')} onRetry={load} />
      )}

      {data && data.workspaces.length === 0 && (
        <EmptyState title={t('platform.workspaceRegimes.empty')} />
      )}

      {data && data.workspaces.length > 0 && (
        <>
          <p className="mb-2 text-[12.5px] text-fg-secondary" data-testid="regime-recommended-count">
            {t('platform.workspaceRegimes.recommendedCount', { count: recommended })}
          </p>
          <SectionCard>
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11px] uppercase tracking-wide text-fg-subtle">
                  <th className="px-4 py-2.5 font-medium">{t('platform.workspaceRegimes.columns.workspace')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('platform.workspaceRegimes.columns.regime')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('platform.workspaceRegimes.columns.diagrams')}</th>
                  <th className="px-4 py-2.5 text-right font-medium">{t('platform.workspaceRegimes.columns.objects')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('platform.workspaceRegimes.columns.recommendation')}</th>
                </tr>
              </thead>
              <tbody>
                {data.workspaces.map((w) => (
                  <tr
                    key={`${w.landscapeId}/${w.versionId}`}
                    data-testid={`regime-row-${w.landscapeId}/${w.versionId}`}
                    data-regime={w.regime}
                    data-recommendation={w.recommendation.kind}
                    className="border-b border-line align-top last:border-b-0"
                  >
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-fg">{w.landscapeName}</div>
                      <div className="text-[11px] text-fg-subtle">{w.versionLabel} · {w.landscapeId}/{w.versionId}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <span className={cn(
                        'inline-flex rounded-full border px-2 py-0.5 text-[11px]',
                        w.regime === 'summary' ? 'border-accent text-accent' : 'border-line text-fg-secondary',
                      )}>
                        {t(`platform.workspaceRegimes.regime.${w.regime}`)}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{count(w.diagramCount)}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{count(w.objectCount)}</td>
                    <td className="px-4 py-2.5">
                      <Recommendation row={w} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>
          {data.truncated && (
            <p className="mt-2 text-[12px] text-fg-subtle">{t('platform.workspaceRegimes.truncated')}</p>
          )}
        </>
      )}
    </div>
  )
}

function Recommendation({ row }: { row: api.WorkspaceRegimeRow }) {
  const { t } = useTranslation()
  const rec = row.recommendation
  if (rec.kind !== 'recommend-promotion') {
    return <span className="text-[12px] text-fg-subtle">{t(`platform.workspaceRegimes.kind.${rec.kind}`)}</span>
  }
  return (
    <div data-testid={`regime-recommend-${row.landscapeId}/${row.versionId}`} className="text-[12px]">
      <div className="font-medium text-warning-text">{t('platform.workspaceRegimes.kind.recommend-promotion')}</div>
      <ul className="mt-1 space-y-1 text-fg-secondary">
        {rec.reasons.map((reason) => (
          <li key={reason.metric}>
            {t('platform.workspaceRegimes.reason', {
              metric: t(`platform.workspaceRegimes.metric.${reason.metric}`),
              value: reason.count.toLocaleString(),
              threshold: reason.threshold.toLocaleString(),
            })}
            <span className="block text-[11px] text-fg-subtle">{reason.observed} — {reason.source}</span>
            {reason.reserve && <span className="block text-[11px] text-fg-subtle">{reason.reserve}</span>}
          </li>
        ))}
      </ul>
      <code className="mt-1 block text-[10.5px] text-fg-subtle">
        npm run promote-summary -- --landscape {row.landscapeId} --version {row.versionId}
      </code>
    </div>
  )
}
