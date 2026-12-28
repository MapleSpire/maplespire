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
 * « A new version is available, reload the page », for a tab left open
 * across an update. It hangs under the editor's tool bar with the other messages;
 * on a page without that bar it is a strip at the top, in the flow, so that it
 * covers nothing. It never reloads by itself.
 */

import { useEffect, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { RefreshCw } from 'lucide-react'
import { accept, checkBeforeReload, NOTHING_ACCEPTED, type ReloadCheck } from '../../lib/version/safeReload'
import { noteRefusalsSaid, watchRefusedActions } from '../../lib/version/refusedActions'
import { watchTyping } from '../../lib/version/unsavedText'
import { ownClientBuild, readClientBuild, readServerBuild, startVersionWatch } from '../../lib/version/versionWatch'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochHopStore } from '../../stores/epochHopStore'
import { LATER_MS, type NewVersionStep, useNewVersionStore } from '../../stores/newVersionStore'
import { cn } from '../../lib/utils'
import { BAR_MESSAGE } from '../diagram/barMessage'

/** Pages that only show, for somebody who may not know what MapleSpire is. */
const isViewer = (): boolean => /^\/(share|embed)\//.test(window.location.pathname)

const EXCERPT = 40
const excerpt = (text: string): string => (text.length > EXCERPT ? `${text.slice(0, EXCERPT).trimEnd()}…` : text)

function message(t: TFunction, step: NewVersionStep): string {
  if (step.kind === 'text') return t('newVersion.text', { text: excerpt(step.text) })
  if (step.kind !== 'unsaved') return t(`newVersion.${step.kind}`)
  if (step.refused) {
    const rest = step.count === 0 ? '' : ` ${message(t, { ...step, refused: undefined })}`
    return `${t('newVersion.refused')}${rest}`
  }
  if (step.count === null) return t('newVersion.unsavedUnknown')
  return step.names.length > 0
    ? t('newVersion.unsavedNamed', { count: step.count, names: step.names.join(', ') })
    : t('newVersion.unsaved', { count: step.count })
}

async function tryReload(accepted = NOTHING_ACCEPTED): Promise<void> {
  const { setStep, step } = useNewVersionStore.getState()
  if (step.kind === 'saving') return
  const mine: NewVersionStep = { kind: 'saving' }
  setStep(mine)
  const check = await checkBeforeReload(accepted).catch((error: unknown): ReloadCheck => {
    // Nothing is known: say so, and leave the choice.
    console.error('[version] the check before a reload failed:', error)
    return { kind: 'unsaved', count: null, names: [] }
  })
  // The news was taken back meanwhile: this answer is to a question nobody asks any more.
  if (useNewVersionStore.getState().step !== mine) return
  if (check.kind === 'ready') return window.location.reload()
  setStep({ ...check, accepted })
  if (check.kind === 'unsaved' && check.refused) noteRefusalsSaid()
}

const BUTTON = 'shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-semibold text-info-text transition-colors hover:bg-info-text/20'
const MAIN = 'border border-info-text/30 bg-info-text/10'

function Notice({ className }: { className: string }) {
  const { t } = useTranslation()
  const step = useNewVersionStore((s) => s.step)
  const { setLater, setStep } = useNewVersionStore.getState()
  const asks = step.kind === 'text' || step.kind === 'unsaved' || step.kind === 'working' ? step : null
  const main = useRef<HTMLButtonElement>(null)
  const was = useRef(step.kind)
  useEffect(() => {
    // The button that was pressed is gone: the keyboard goes on from the answer.
    if (was.current === 'saving' && document.activeElement === document.body) main.current?.focus()
    was.current = step.kind
  }, [step.kind])

  return (
    <div data-testid="new-version-notice" data-step={step.kind} className={cn('pointer-events-auto bg-info-bg text-info-text', className)}>
      {/* One item of the row: a long message must not leave the icon alone on its line. */}
      <div className="flex min-w-0 items-center gap-3">
        <RefreshCw className={cn('h-3.5 w-3.5 shrink-0', step.kind === 'saving' && 'animate-spin')} aria-hidden="true" />
        <span className="min-w-0 text-[12.5px] font-medium leading-[1.35]">{message(t, step)}</span>
      </div>
      {step.kind !== 'saving' && (
        <div className="flex shrink-0 items-center gap-1">
          {asks ? (
            <>
              <button
                ref={main}
                data-testid="new-version-back"
                className={cn(BUTTON, MAIN)}
                onClick={() => {
                  setStep({ kind: 'news' })
                  if (step.kind === 'text') step.field.focus()
                }}
              >
                {t(step.kind === 'text' ? 'newVersion.backToText' : 'newVersion.wait')}
              </button>
              <button data-testid="new-version-reload-anyway" className={BUTTON} onClick={() => void tryReload(accept(asks.accepted ?? NOTHING_ACCEPTED, asks))}>
                {t('newVersion.reloadAnyway')}
              </button>
            </>
          ) : (
            <>
              <button ref={main} data-testid="new-version-reload" className={cn(BUTTON, MAIN)} onClick={() => void tryReload()}>
                {t(step.kind === 'unreachable' ? 'newVersion.retry' : 'newVersion.reload')}
              </button>
              <button data-testid="new-version-later" className={BUTTON} onClick={() => setLater(true)}>
                {t('newVersion.later')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** `WorkspaceContractBanner` already asks for a reload: one such message at a time. */
function useShown(): boolean {
  const asked = useAutomergeStatus((s) => s.workspaceContractStale)
  return useNewVersionStore((s) => s.available && !s.later) && !asked
}

/** Under the editor's tool bar. */
export function NewVersionBarNotice() {
  const shown = useShown()
  // That card floats over this very place (`EpochRetiredBanner`): the strip then speaks.
  const covered = useEpochHopStore((s) => s.retired !== null)
  useLayoutEffect(() => {
    const { setBarMounted } = useNewVersionStore.getState()
    setBarMounted(!covered)
    return () => setBarMounted(false)
  }, [covered])
  return (
    <div role="status" aria-live="polite" className="pointer-events-none">
      {shown && !covered && <Notice className={cn(BAR_MESSAGE, 'flex flex-wrap items-center gap-x-3 gap-y-2')} />}
    </div>
  )
}

/** At the root of the app: the watch itself, and the strip of the pages without a tool bar. */
export function NewVersionStrip() {
  const available = useNewVersionStore((s) => s.available)
  const later = useNewVersionStore((s) => s.later)
  const shown = useShown()
  const inBar = useNewVersionStore((s) => s.barMounted)

  useEffect(() => {
    const own = ownClientBuild()
    if (own === null || isViewer()) return
    const watch = startVersionWatch({
      own,
      readClient: readClientBuild,
      readServer: readServerBuild,
      online: () => navigator.onLine,
      onChange: (newVersion) => useNewVersionStore.getState().setAvailable(newVersion),
    })
    const stopTyping = watchTyping()
    const stopRefused = watchRefusedActions()
    const onVisible = () => { if (document.visibilityState === 'visible') watch.poke() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', watch.poke)
    // An update restarts the servers: the sync socket falls, then comes back.
    const stopTransport = useAutomergeStatus.subscribe((state, before) => {
      if (state.transportEpoch !== before.transportEpoch) watch.poke()
    })
    return () => {
      watch.stop()
      stopTyping()
      stopRefused()
      stopTransport()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', watch.poke)
    }
  }, [])

  useEffect(() => {
    if (!available || !later) return
    const timer = setTimeout(() => useNewVersionStore.getState().setLater(false), LATER_MS)
    return () => clearTimeout(timer)
  }, [available, later])

  const here = shown && !inBar
  return (
    // Always there, so that a screen reader hears the text arrive. `workspace-repoint-strip`:
    // the page below gives up the height of the strip (index.css).
    <div role="status" aria-live="polite" className={here ? 'workspace-repoint-strip relative z-[9997] shrink-0' : undefined}>
      {here && <Notice className="flex min-h-9 flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-1 shadow-md" />}
    </div>
  )
}
