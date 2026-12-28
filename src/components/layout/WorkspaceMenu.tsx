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

import { useEffect, useRef, useState } from 'react'
import { Check, Plus, Star, Copy, Pencil, Trash2, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { confirmAction } from '../../lib/confirm'
import { CURRENT_VERSION_ID } from '../../lib/automerge/workspace'
import { useHeldVersionId } from '../../stores/automergeStatusStore'
import { bornLandscapeVersion, useWorkspaceStore } from '../../stores/workspaceStore'
import { useModelStore } from '../../stores/modelStore'
import { useAuthStore } from '../../stores/authStore'
import { versionUnavailable } from '../../lib/landscapes/versionStatus'

/**
 * WHERE the user works, first column of the mega menu: the landscapes, and the
 * editable versions of the open one. Both lists are always in view, so switching
 * is one click and the pair "landscape + version" reads at a glance. Create,
 * rename, duplicate, set a version as the landscape default, delete.
 * Each version is its own editable Automerge root, so switching loads a different
 * workspace.
 */
export function WorkspaceMenu({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const [newLsName, setNewLsName] = useState('')
  const [newVerLabel, setNewVerLabel] = useState('')
  const [renaming, setRenaming] = useState<{ type: 'landscape' | 'version'; id: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const renameEscaped = useRef(false)

  // View-only session (a "View" grant on the booted workspace at AUTH stage
  // 'on'): the server 403s every landscape/version mutation, so don't offer the
  // controls at all — switching between landscapes/versions stays available
  // (those are reads). Mirrors the canvas/editor read-only lock; enforcement is
  // server-side regardless. Multi-landscape note: this reflects the CURRENT
  // workspace's write access; a viewer here who can edit ANOTHER landscape sees
  // its controls once they switch into it.
  const workspaceReadOnly = useModelStore((s) => s.workspaceReadOnly)
  const canManage = !workspaceReadOnly
  // « espace entreprise » at creation is an OPERATOR decision — offered to a platform admin only; the server refuses anyone else.
  const canChooseSummary = useAuthStore((s) => s.user?.isPlatformAdmin === true)
  const [newLsSummary, setNewLsSummary] = useState(false)

  const ref = useWorkspaceStore((s) => s.ref)
  const landscapes = useWorkspaceStore((s) => s.landscapes)
  const loading = useWorkspaceStore((s) => s.loading)
  const busy = useWorkspaceStore((s) => s.busy)
  const error = useWorkspaceStore((s) => s.error)
  const preparingNotice = useWorkspaceStore((s) => s.preparingNotice)
  const bornPending = useWorkspaceStore((s) => s.bornPending)
  const bornRefused = useWorkspaceStore((s) => s.bornRefused)
  const load = useWorkspaceStore((s) => s.load)
  const switchTo = useWorkspaceStore((s) => s.switchTo)
  const newLandscape = useWorkspaceStore((s) => s.newLandscape)
  const newVersion = useWorkspaceStore((s) => s.newVersion)
  const makeDefault = useWorkspaceStore((s) => s.makeDefault)
  const renameLandscape = useWorkspaceStore((s) => s.renameLandscape)
  const renameVersion = useWorkspaceStore((s) => s.renameVersion)
  const removeLandscape = useWorkspaceStore((s) => s.removeLandscape)
  const removeVersion = useWorkspaceStore((s) => s.removeVersion)

  // NOTE: switching/creating/deleting a landscape or version now moves the URL to
  // the new ref itself (workspaceStore → navigateToWorkspaceRef), so the menu no
  // longer needs to clear a stale route after a switch.

  useEffect(() => { void load() }, [load])

  const activeLandscape = landscapes.find((l) => l.id === ref.landscapeId)
  const versions = activeLandscape?.versions ?? []
  const followingDefault = ref.versionId === CURRENT_VERSION_ID
  const heldVersionId = useHeldVersionId(ref)
  const activeVersionId = heldVersionId ?? (followingDefault ? activeLandscape?.defaultVersionId : ref.versionId)
  const activeVersion = versions.find((v) => v.id === activeVersionId)
  const versionLabel = activeVersion ? activeVersion.label : t('layoutNav.workspaceMenu.currentVersion')

  // The store has one error for both lists: it shows under the list acted upon.
  const [actedOn, setActedOn] = useState<'landscape' | 'version'>('landscape')
  const onVersions = actedOn === 'version' || error === 'version-preparing'
    || error === 'version-copy-failed' || error === 'default-version-unconfirmed'

  // The list stays up after a landscape switch: its versions are right below.
  const doSwitchLandscape = async (id: string) => {
    setActedOn('landscape')
    await switchTo(id, CURRENT_VERSION_ID)
  }
  const doSwitchVersion = async (versionId: string) => {
    setActedOn('version')
    await switchTo(ref.landscapeId, versionId)
    onClose()
  }
  const addLandscape = async () => {
    const n = newLsName.trim()
    if (!n) return
    setActedOn('landscape')
    setNewLsName('')
    const summary = canChooseSummary && newLsSummary
    const landed = await newLandscape(n, summary ? { summary: true } : undefined)
    // The choice is one creation's: never carried over to the next one.
    setNewLsSummary(false)
    // an enterprise workspace being prepared (or refused) keeps the
    // menu open on its « En préparation… » notice (or its message).
    if (landed || !summary) onClose()
  }
  const addVersion = async () => {
    const l = newVerLabel.trim()
    if (!l) return
    setActedOn('version')
    setNewVerLabel('')
    await newVersion(ref.landscapeId, l)
    onClose()
  }
  const duplicateVersion = async (versionId: string, label: string) => {
    setActedOn('version')
    const landed = await newVersion(ref.landscapeId, t('layoutNav.workspaceMenu.copySuffix', { label }), versionId)
    // the copy of a summary workspace is PREPARED asynchronously —
    // nothing was switched, and the menu stays open on its "preparing" row.
    if (landed || useWorkspaceStore.getState().error) onClose()
  }
  const doMakeDefault = async (versionId: string) => {
    setActedOn('version')
    await makeDefault(ref.landscapeId, versionId)
  }

  const startRename = (type: 'landscape' | 'version', id: string, current: string) => {
    setRenaming({ type, id })
    setRenameDraft(current)
  }
  // Single commit path (called from onBlur). Enter blurs → commit; Escape sets the
  // skip flag then blurs → cancel. Avoids the Enter/Escape vs blur double-fire.
  const submitRename = async () => {
    const r = renaming
    if (!r) return
    setRenaming(null)
    if (renameEscaped.current) { renameEscaped.current = false; return }
    const value = renameDraft.trim()
    if (!value) return
    setActedOn(r.type)
    if (r.type === 'landscape') await renameLandscape(r.id, value)
    else await renameVersion(ref.landscapeId, r.id, value)
  }
  const askDelete = (message: string) =>
    confirmAction({ message, confirmLabel: t('common.delete'), tone: 'danger' })
  const doDeleteLandscape = async (id: string, name: string) => {
    if (!(await askDelete(t('layoutNav.workspaceMenu.confirmDeleteLandscape', { name })))) return
    setActedOn('landscape')
    await removeLandscape(id)
  }
  const doDeleteVersion = async (versionId: string, label: string) => {
    if (!(await askDelete(t('layoutNav.workspaceMenu.confirmDeleteVersion', { label })))) return
    setActedOn('version')
    await removeVersion(ref.landscapeId, versionId)
  }

  const renameInput = (
    <input
      autoFocus
      value={renameDraft}
      onChange={(e) => setRenameDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur()
        else if (e.key === 'Escape') {
          // Cancels the rename only: the menu around it stays open.
          e.stopPropagation()
          renameEscaped.current = true
          e.currentTarget.blur()
        }
      }}
      onBlur={() => void submitRename()}
      className="h-7 min-w-0 flex-1 rounded-md border border-accent bg-surface-50 px-2 text-[12.5px] text-fg outline-none"
    />
  )

  return (
    <div className="flex flex-col gap-4">
      <section aria-label={t('layoutNav.workspaceMenu.landscapes')}>
        <SectionTitle testid="workspace-landscapes" title={t('layoutNav.workspaceMenu.landscapes')} busy={busy || loading} />
        <div className="max-h-[232px] overflow-y-auto overflow-x-hidden">
          {landscapes.map((l) => {
            const isActive = l.id === ref.landscapeId
            // an « espace entreprise » its owner cell is still
            // promoting — listed, labelled, not openable.
            const landscapePreparing = bornLandscapeVersion(landscapes, l.id)?.status === 'preparing'
            const only = landscapes.length <= 1
            return (
              <Row key={l.id} data-testid={`landscape-row-${l.id}`} active={isActive}>
                {renaming?.type === 'landscape' && renaming.id === l.id ? renameInput : (
                  <>
                    <button
                      data-testid="landscape-switch"
                      data-landscape-id={l.id}
                      onClick={() => void doSwitchLandscape(l.id)}
                      disabled={busy || landscapePreparing}
                      aria-current={isActive || undefined}
                      title={landscapePreparing ? t('layoutNav.workspaceMenu.enterprisePreparingHint') : l.name}
                      className={cn(rowButton, canManage && 'group-focus-within:pr-14 group-hover:pr-14', landscapePreparing && 'text-fg-subtle')}
                    >
                      <span className="truncate">{l.name}</span>
                      {landscapePreparing && <Preparing testid={`landscape-preparing-${l.id}`} />}
                      {isActive && <Check className={rowCheck} />}
                    </button>
                    {canManage && (
                      <RowActions>
                        <button onClick={() => startRename('landscape', l.id, l.name)} disabled={busy} title={t('layoutNav.workspaceMenu.renameLandscape')} className={rowAction}>
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          data-testid="landscape-delete"
                          onClick={() => void doDeleteLandscape(l.id, l.name)}
                          disabled={busy || only}
                          title={only ? t('layoutNav.workspaceMenu.cannotDeleteOnlyLandscape') : t('layoutNav.workspaceMenu.deleteLandscape')}
                          className={cn(rowAction, 'hover:bg-error-bg hover:text-error-text')}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </RowActions>
                    )}
                  </>
                )}
              </Row>
            )
          })}
        </div>
        {canManage && (
          <AddRow
            inputTestid="new-landscape-name"
            buttonTestid="new-landscape-add"
            value={newLsName}
            onChange={setNewLsName}
            onSubmit={() => void addLandscape()}
            placeholder={t('layoutNav.workspaceMenu.newLandscapePlaceholder')}
            busy={busy}
          />
        )}
        {canManage && canChooseSummary && (
          <label className="flex cursor-pointer items-start gap-2 px-2.5 pt-1.5 text-[11px] text-fg-secondary">
            <input
              type="checkbox"
              data-testid="new-landscape-summary"
              checked={newLsSummary}
              onChange={(e) => setNewLsSummary(e.target.checked)}
              disabled={busy}
              className="mt-0.5"
            />
            <span>
              <span className="font-medium">{t('layoutNav.workspaceMenu.enterpriseWorkspace')}</span>
              <span className="block text-[10.5px] text-fg-subtle">{t('layoutNav.workspaceMenu.enterpriseWorkspaceHint')}</span>
            </span>
          </label>
        )}
        {bornPending && (
          <p data-testid="new-landscape-summary-preparing" role="status" className="flex items-center gap-1.5 px-2.5 pt-1.5 text-[11px] text-fg-secondary">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
            {t('layoutNav.workspaceMenu.enterprisePreparing', { name: bornPending.name })}
          </p>
        )}
        {bornRefused && (
          <p data-testid="new-landscape-summary-refused" role="alert" className="px-2.5 pt-1.5 text-[11px] text-error-text">
            {t(bornRefused.failed ? 'layoutNav.workspaceMenu.enterpriseFailed' : 'layoutNav.workspaceMenu.enterpriseRefused', {
              name: bornRefused.name, reason: bornRefused.reason,
            })}
          </p>
        )}
        {error && !onVersions && (
          <p data-testid="new-landscape-error" role="alert" className="px-2.5 pt-1.5 text-[11px] text-error-text">{error}</p>
        )}
      </section>

      <section aria-label={t('layoutNav.workspaceMenu.versions')}>
        <SectionTitle testid="workspace-versions" title={t('layoutNav.workspaceMenu.versions')}>
          <span data-testid="workspace-active-version" className="min-w-0 truncate text-[11px] text-fg-subtle">
            {versionLabel}{followingDefault && !heldVersionId ? ` · ${t('layoutNav.workspaceMenu.defaultSuffix')}` : ''}
          </span>
        </SectionTitle>
        <div className="max-h-[232px] overflow-y-auto overflow-x-hidden">
          <Row active={followingDefault}>
            <button
              data-testid="version-follow-default"
              onClick={() => void doSwitchVersion(CURRENT_VERSION_ID)}
              disabled={busy}
              aria-current={followingDefault || undefined}
              className={rowButton}
            >
              <span className="truncate">{t('layoutNav.workspaceMenu.currentFollowDefault')}</span>
              {followingDefault && <Check className="ml-auto h-3.5 w-3.5 shrink-0" />}
            </button>
          </Row>
          {versions.map((v) => {
            const isActive = !followingDefault && v.id === ref.versionId
            const isDefault = v.id === activeLandscape?.defaultVersionId
            const only = versions.length <= 1
            // A summary copy being prepared, or whose copy failed —
            // listed, honestly labelled, and not openable.
            const unavailable = versionUnavailable(v)
            return (
              <Row
                key={v.id}
                data-testid={`version-row-${v.id}`}
                data-default={isDefault ? 'true' : 'false'}
                data-active={isActive ? 'true' : 'false'}
                active={isActive}
              >
                {renaming?.type === 'version' && renaming.id === v.id ? renameInput : (
                  <>
                    <button
                      data-testid="version-switch"
                      onClick={() => void doSwitchVersion(v.id)}
                      disabled={busy || Boolean(unavailable)}
                      aria-current={isActive || undefined}
                      title={unavailable === 'preparing' ? t('layoutNav.workspaceMenu.preparingHint')
                        : unavailable === 'copy-failed' ? t('layoutNav.workspaceMenu.copyFailedHint') : v.label}
                      className={cn(rowButton, canManage && 'group-focus-within:pr-26 group-hover:pr-26', unavailable && 'text-fg-subtle')}
                    >
                      <span className="truncate">{v.label}</span>
                      {isDefault && (
                        <span className="shrink-0 rounded-full bg-surface-200 px-1.5 py-0.5 text-[10px] font-medium leading-none text-fg-muted">
                          {t('layoutNav.workspaceMenu.defaultBadge')}
                        </span>
                      )}
                      {unavailable === 'preparing' && <Preparing testid={`version-preparing-${v.id}`} />}
                      {unavailable === 'copy-failed' && (
                        <span data-testid={`version-copy-failed-${v.id}`} className="shrink-0 text-[10px] text-error-text">
                          {t('layoutNav.workspaceMenu.copyFailedBadge')}
                        </span>
                      )}
                      {isActive && <Check className={rowCheck} />}
                    </button>
                    {canManage && (
                      <RowActions>
                        <button onClick={() => startRename('version', v.id, v.label)} disabled={busy} title={t('layoutNav.workspaceMenu.renameVersion')} className={rowAction}>
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button data-testid="version-duplicate" onClick={() => void duplicateVersion(v.id, v.label)} disabled={busy || Boolean(unavailable)} title={t('layoutNav.workspaceMenu.duplicateVersion')} className={rowAction}>
                          <Copy className="h-3 w-3" />
                        </button>
                        <button
                          data-testid={`version-make-default-${v.id}`}
                          onClick={() => void doMakeDefault(v.id)}
                          disabled={busy || isDefault || Boolean(unavailable)}
                          title={isDefault ? t('layoutNav.workspaceMenu.isDefaultVersion') : t('layoutNav.workspaceMenu.makeDefault')}
                          className={rowAction}
                        >
                          <Star className={cn('h-3 w-3', isDefault && 'fill-current text-accent')} />
                        </button>
                        <button
                          data-testid="version-delete"
                          onClick={() => void doDeleteVersion(v.id, v.label)}
                          disabled={busy || isDefault || only}
                          title={isDefault ? t('layoutNav.workspaceMenu.setAnotherDefaultFirst') : only ? t('layoutNav.workspaceMenu.cannotDeleteOnlyVersion') : t('layoutNav.workspaceMenu.deleteVersion')}
                          className={cn(rowAction, 'hover:bg-error-bg hover:text-error-text')}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </RowActions>
                    )}
                  </>
                )}
              </Row>
            )
          })}
        </div>
        {canManage && (
          <AddRow
            inputTestid="new-version-label"
            buttonTestid="new-version-add"
            value={newVerLabel}
            onChange={setNewVerLabel}
            onSubmit={() => void addVersion()}
            placeholder={t('layoutNav.workspaceMenu.newVersionPlaceholder')}
            busy={busy}
          />
        )}
        {preparingNotice && (
          <p data-testid="version-preparing-notice" role="status" className="px-2.5 pt-1.5 text-[11px] text-fg-secondary">
            {t('layoutNav.workspaceMenu.preparingNotice', { label: preparingNotice })}
          </p>
        )}
        {error && onVersions && (
          <p data-testid="workspace-error" role="alert" className="px-2.5 pt-1.5 text-[11px] text-error-text">
            {error === 'version-preparing' ? t('layoutNav.workspaceMenu.preparingHint')
              : error === 'version-copy-failed' ? t('layoutNav.workspaceMenu.copyFailedHint')
                : error === 'default-version-unconfirmed' ? t('layoutNav.workspaceMenu.defaultUnconfirmedHint') : error}
          </p>
        )}
      </section>
    </div>
  )
}

const rowButton =
  'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] disabled:cursor-not-allowed'
/** Gives its place to the row's actions while they show. */
const rowCheck = 'ml-auto h-3.5 w-3.5 shrink-0 group-focus-within:invisible group-hover:invisible'
const rowAction =
  'flex h-6 w-6 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-surface-300 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40'

function SectionTitle({ testid, title, busy, children }: { testid: string; title: string; busy?: boolean; children?: React.ReactNode }) {
  return (
    <div data-testid={testid} className="flex h-6 items-center justify-between gap-3 px-2.5">
      <h3 className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-fg-subtle">{title}</h3>
      {busy && <Loader2 className="h-3 w-3 animate-spin text-fg-subtle" aria-hidden="true" />}
      {children}
    </div>
  )
}

function Row({ active, className, ...rest }: React.HTMLAttributes<HTMLDivElement> & { active: boolean }) {
  return (
    <div
      className={cn(
        'group relative flex items-center rounded-md transition-colors',
        active ? 'bg-accent-subtle font-medium text-accent' : 'text-fg-secondary hover:bg-surface-hover hover:text-fg',
        className,
      )}
      {...rest}
    />
  )
}

/** Over the end of the row, so a name keeps the full width until it is hovered. */
function RowActions({ children }: { children: React.ReactNode }) {
  return (
    <span className="absolute inset-y-0 right-1 flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
      {children}
    </span>
  )
}

function Preparing({ testid }: { testid: string }) {
  const { t } = useTranslation()
  return (
    <span data-testid={testid} className="flex shrink-0 items-center gap-1 text-[10px] text-fg-subtle">
      <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
      {t('layoutNav.workspaceMenu.preparingBadge')}
    </span>
  )
}

/** A quiet line that turns into a field once it is used. */
function AddRow({ inputTestid, buttonTestid, value, onChange, onSubmit, placeholder, busy }: {
  inputTestid: string
  buttonTestid: string
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  placeholder: string
  busy: boolean
}) {
  const { t } = useTranslation()
  const filled = value.trim() !== ''
  return (
    <div className="relative mt-0.5">
      <Plus className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
      <input
        type="text"
        data-testid={inputTestid}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onSubmit() }}
        placeholder={placeholder}
        aria-label={placeholder}
        className={cn(
          'h-8 w-full rounded-md border border-transparent bg-transparent pl-8 text-[12.5px] text-fg outline-none transition-colors placeholder:text-fg-subtle hover:bg-surface-hover focus:border-accent focus:bg-surface-100',
          filled ? 'pr-20' : 'pr-2.5',
        )}
      />
      {filled && (
        <button
          data-testid={buttonTestid}
          onClick={onSubmit}
          disabled={busy}
          className="absolute right-1 top-1 h-6 rounded-md bg-accent px-2 text-[11px] font-medium text-accent-text transition-colors hover:bg-accent-hover disabled:opacity-40"
        >
          {t('layoutNav.workspaceMenu.add')}
        </button>
      )}
    </div>
  )
}
