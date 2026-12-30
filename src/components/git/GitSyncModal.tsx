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
import type { WorkspaceRef } from '../../lib/automerge/workspace'
import { asRequestError, getGitLinks, type GitLinkRequestError, type GitLinkState } from '../../lib/gitSync/client'
import { cn } from '../../lib/utils'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { Button } from '../ui/button'
import { Modal } from '../ui/modal'
import { GitLinkForm, RequestError } from './GitLinkForm'
import { GitLinkPanel, StatusBadge } from './GitLinkPanel'

const POLL_MS = 2_500

/** The Structurizr workspaces that the open version follows, in Git repositories. Nothing here writes in the model: the server does, and the sync brings it. */
export function GitSyncModal({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const ref = useWorkspaceStore((s) => s.ref)
  return (
    <Modal
      title={t('gitSync.title')}
      onClose={onClose}
      maxWidthClassName="max-w-[640px]"
      // The padding keeps the field that takes the focus clear of the buttons that stay at the bottom.
      contentClassName="-mr-3 max-h-[72vh] scroll-pb-24 overflow-y-auto pr-3"
      data-testid="git-sync-modal"
    >
      {ref && <GitSync key={`${ref.landscapeId}/${ref.versionId}`} workspace={ref} />}
    </Modal>
  )
}

function GitSync({ workspace }: { workspace: WorkspaceRef }) {
  const { t } = useTranslation()
  const [state, setState] = useState<GitLinkState | null>(null)
  const [unreachable, setUnreachable] = useState(false)
  const [error, setError] = useState<GitLinkRequestError | null>(null)
  const [busy, setBusy] = useState(false)
  /** What was typed in the form outlives a server that restarts. */
  const [formShown, setFormShown] = useState(false)
  /** The link on the screen: the first one, until another is chosen. */
  const [chosen, setChosen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const read = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await getGitLinks(workspace, signal)
      if (signal?.aborted) return
      setState(next)
      if (next.configured) setFormShown(true)
      setUnreachable(false)
    } catch {
      if (!signal?.aborted) setUnreachable(true)
    }
  }, [workspace])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await read(controller.signal)
      if (!controller.signal.aborted) timer = setTimeout(() => { void poll() }, POLL_MS)
    }
    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [read])

  /** One request at a time; the screen then shows what the server holds. False when it was refused. */
  const act = useCallback(async (request: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    let done = false
    try {
      await request()
      done = true
    } catch (cause) {
      setError(asRequestError(cause))
    }
    await read()
    setBusy(false)
    return done
  }, [read])

  if (!state) return <p className="text-[13px] text-fg-subtle">{t(unreachable ? 'gitSync.loadFailed' : 'gitSync.loading')}</p>
  const { links, configured, mayEdit, mayLink } = state
  const link = links.find(({ id }) => id === chosen) ?? links[0]
  const show = (id: string | null) => {
    setError(null)
    setAdding(id === null)
    if (id !== null) setChosen(id)
  }
  const add = !adding && mayLink && configured && (
    <Button size="sm" variant="secondary" data-testid="git-add" onClick={() => show(null)}>{t('gitSync.add')}</Button>
  )
  return (
    <div className="space-y-4">
      {unreachable && <p role="alert" className="rounded-lg bg-warning-bg px-3 py-2 text-[12px] text-warning-text">{t('gitSync.loadFailed')}</p>}
      {!configured && <p role="alert" className="rounded-lg bg-warning-bg px-3 py-2 text-[12px] text-warning-text">{t('gitSync.notConfigured')}</p>}
      {error && <RequestError error={error} />}
      {links.length > 1 && (
        <ul className="space-y-1" aria-label={t('gitSync.links')} data-testid="git-links">
          {links.map((one) => {
            const current = !adding && one === link
            return (
              <li key={one.id}>
                <button
                  type="button" aria-current={current} onClick={() => show(one.id)}
                  className={cn('flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors', current ? 'border-accent bg-surface-50' : 'border-line hover:border-accent')}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-mono text-[12px] text-fg">{one.root}</span>
                    <span dir="ltr" className="block truncate text-[11px] text-fg-subtle">{one.workspace}/{one.repository} · {one.branch}</span>
                  </span>
                  <StatusBadge link={one} />
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {links.length > 1 && add}
      {link && !adding && <GitLinkPanel key={link.id} workspace={workspace} link={link} busy={busy} mayEdit={mayEdit} mayLink={mayLink} act={act} />}
      {links.length === 1 && add && <div className="border-t border-line pt-3">{add}</div>}
      {(adding || !link) && (configured || formShown) && (mayLink
        ? (
          <GitLinkForm
            workspace={workspace} busy={busy || !configured} act={act} links={links}
            onLinked={show} onCancel={link && (() => show(link.id))}
          />
        )
        : <p className="text-[13px] text-fg-secondary">{t('gitSync.notLinked')}</p>)}
    </div>
  )
}
