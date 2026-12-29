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

import { useState, type ReactNode } from 'react'
import { ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { WorkspaceRef } from '../../lib/automerge/workspace'
import {
  askGitLink, changeGitLink, decideGitLink, deleteGitLink, readRepository, type GitDecisions, type GitLink, type GitLinkAction, type GitPublication, type GitReview,
} from '../../lib/gitSync/client'
import { timeAgo } from '../../lib/orgAdmin/timeAgo'
import { Badge, type BadgeProps } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'

const NAMED = 20

type Status = 'paused' | 'importing' | 'running' | 'error' | 'stalled' | 'review' | 'waiting' | 'outbound' | 'gaps' | 'ok'
const TONES: Record<Status, BadgeProps['variant']> = {
  paused: 'default', importing: 'info', running: 'info', error: 'error', stalled: 'warning', review: 'warning', waiting: 'default', outbound: 'info', gaps: 'warning', ok: 'success',
}

export function StatusBadge({ link, testid }: { link: GitLink; testid?: string }) {
  const { t } = useTranslation()
  const status = statusOf(link)
  return <Badge variant={TONES[status]} data-testid={testid}>{t(`gitSync.status.${status}`)}</Badge>
}

function statusOf({ paused, importing, error, review, requested, decided, linked }: GitLink): Status {
  if (paused) return 'paused'
  const asked = requested.length > 0 || decided > 0
  const questions = review ? review.totals.conflicts + review.totals.gone + review.totals.renames : 0
  // It goes on by itself: "stopped" would say the opposite. A question that waits comes first: the answer may be what it lacks.
  if (error?.code === 'stalled') return questions > 0 && !asked ? 'review' : 'stalled'
  if (error) return 'error'
  if (importing) return 'importing'
  if (asked) return 'running'
  if (!linked || !review) return 'waiting'
  if (questions > 0) return 'review'
  if (review.totals.outbound > 0) return 'outbound'
  return GAPS.some((name) => (review.totals[name] ?? 0) > 0) ? 'gaps' : 'ok'
}

/** Of the followed model: what differs between the two sides, and that the sync does not settle. */
const GAPS = ['moved', 'removedInApp', 'onlyInApp', 'notEditable', 'problems'] as const
const outsideOf = (review: GitReview) => (review.outside ?? []).reduce((sum, { count }) => sum + count, 0)

export function GitLinkPanel({ workspace, link, busy, mayEdit, mayLink, act }: {
  workspace: WorkspaceRef
  link: GitLink
  busy: boolean
  mayEdit: boolean
  mayLink: boolean
  act: (request: () => Promise<unknown>) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const { review, error } = link
  const status = statusOf(link)
  const off = busy || !mayEdit
  const ask = (action: GitLinkAction, head?: string) => { void act(() => askGitLink(workspace, link.id, action, head)) }
  const decide = (decisions: GitDecisions) => { void act(() => decideGitLink(workspace, link.id, decisions)) }

  return (
    <div className="space-y-4" data-testid="git-link-panel" data-status={status}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[13px] font-medium text-fg"><span className="truncate">{link.workspace}/{link.repository}</span> <Away href={link.url} /></p>
          <p className="truncate font-mono text-[11px] text-fg-subtle">{link.branch} · {link.root}{link.commit && ` · ${link.commit.slice(0, 7)}`}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusBadge link={link} testid="git-status" />
          <Button size="sm" variant="secondary" disabled={off || link.paused} onClick={() => ask('sync')} data-testid="git-sync-now">{t('gitSync.syncNow')}</Button>
        </div>
      </div>
      <p className="text-[12px] text-fg-secondary">
        {review && <>{t('gitSync.summary', { followed: review.followed, stamped: review.stamped })}. </>}
        {link.lastSyncAt && <span className="text-fg-subtle">{t('gitSync.lastSync', { when: timeAgo(link.lastSyncAt) })}</span>}
        {review && outsideOf(review) > 0 && <span className="mt-1 block" data-testid="git-scope">{t('gitSync.scope', { count: outsideOf(review) })}</span>}
      </p>

      {error && (
        <div role="alert" data-testid="git-link-error" data-code={error.code} className="rounded-lg bg-error-bg px-3 py-2 text-[12px] text-error-text">
          {t([`gitSync.errors.${error.code}`, 'gitSync.errors.unknown'])}
          <span className="mt-0.5 block break-words font-mono text-[11px] opacity-80">{error.message}</span>
          <div className="mt-2 flex gap-2">
            {(error.code === 'import-failed' || error.code === 'dsl-unread') && <Button size="sm" variant="secondary" disabled={off} onClick={() => ask('retry')}>{t('gitSync.actions.retry')}</Button>}
            {error.code === 'history-rewritten' && <Button size="sm" variant="secondary" disabled={off} onClick={() => ask('accept-history', error.message)}>{t('gitSync.actions.accept')}</Button>}
            {error.code === 'not-empty' && mayLink && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => { void act(() => changeGitLink(workspace, link.id, { firstLink: 'match' })) }}>{t('gitSync.actions.match')}</Button>
            )}
          </div>
        </div>
      )}

      {review && (
        <>
          <Conflicts review={review} off={off} decide={decide} />
          <Renames review={review} off={off} decide={decide} />
          <Gone review={review} off={off} decide={decide} />
          <Outbound link={link} review={review} off={off} ask={ask} />
          <Ids review={review} publication={link.stamps} off={off || link.requested.includes('stamp')} ask={ask} />
          <Gaps review={review} />
          <Outside review={review} />
        </>
      )}
      {link.journal.length > 0 && (
        <Folded title={t('gitSync.journal.title')}>
          <ul className="space-y-1" data-testid="git-journal">
            {[...link.journal].reverse().map(({ at, kind, count, url }, index) => (
              <li key={index} className="flex justify-between gap-3 text-[12px] text-fg-secondary">
                <span>{t(`gitSync.journal.${kind}`, { count: count ?? 0 })} {url && <Away href={url} />}</span>
                <time dateTime={at} className="shrink-0 text-[11px] text-fg-subtle">{timeAgo(at)}</time>
              </li>
            ))}
          </ul>
        </Folded>
      )}
      {mayLink && <Settings workspace={workspace} link={link} busy={busy} act={act} />}
    </div>
  )
}

interface PartProps {
  review: GitReview
  off: boolean
  decide: (decisions: GitDecisions) => void
}
const nameOf = (review: GitReview, id: string) => review.labels[id] ?? id

function Conflicts({ review, off, decide }: PartProps) {
  const { t } = useTranslation()
  // Those on the screen, with their values: one that comes meanwhile is asked about.
  const all = (choice: 'git' | 'app') => decide(Object.fromEntries(review.conflicts.map(({ key, git, app }) => [key, { choice, seen: { git, app } }])))
  if (review.totals.conflicts === 0) return null
  return (
    <Part title={`${t('gitSync.conflicts.title')} (${review.totals.conflicts})`} hint={t('gitSync.conflicts.hint')} testid="git-conflicts">
      {review.totals.conflicts > 1 && (
        <div className="mb-2 flex gap-2">
          <Button size="sm" variant="secondary" disabled={off} onClick={() => all('git')}>{t('gitSync.conflicts.allGit')}</Button>
          <Button size="sm" variant="secondary" disabled={off} onClick={() => all('app')}>{t('gitSync.conflicts.allApp')}</Button>
        </div>
      )}
      <ul className="space-y-2">
        {review.conflicts.map(({ key, id, field, git, app }) => (
          <li key={key} className="rounded-lg border border-line p-2.5">
            <p className="text-[12px] font-medium text-fg">{nameOf(review, id)} <span className="font-normal text-fg-subtle">· {t(`gitSync.fields.${field}`)}</span></p>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {([['git', git], ['app', app]] as const).map(([side, value]) => (
                <button
                  key={side} type="button" disabled={off} data-testid={`git-take-${side}`} onClick={() => decide({ [key]: { choice: side, seen: { git, app } } })}
                  className="rounded-md border border-line bg-surface-50 px-2.5 py-2 text-left transition-colors hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="block text-[10px] font-semibold uppercase tracking-wide text-fg-subtle">{t(`gitSync.conflicts.${side}`)}</span>
                  <span className="block break-words text-[12px] text-fg">{value || <i className="text-fg-subtle">{t('gitSync.conflicts.empty')}</i>}</span>
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </Part>
  )
}

function Renames({ review, off, decide }: PartProps) {
  const { t } = useTranslation()
  if (review.totals.renames === 0) return null
  return (
    <Part title={t('gitSync.renames.title')} testid="git-renames">
      <ul className="space-y-2">
        {review.renames.map(({ key, name, parentId, candidates }) => (
          <li key={key} className="rounded-lg border border-line p-2.5">
            <p className="mb-1.5 text-[12px] font-medium text-fg">{name}{parentId && <span className="font-normal text-fg-subtle"> · {nameOf(review, parentId)}</span>}</p>
            <div className="flex flex-wrap gap-1.5">
              {candidates.map((id) => (
                <Button key={id} size="sm" variant="secondary" disabled={off} onClick={() => decide({ [key]: { choice: id } })}>{t('gitSync.renames.same', { name: nameOf(review, id) })}</Button>
              ))}
              <Button size="sm" variant="ghost" disabled={off} onClick={() => decide({ [key]: { choice: 'new' } })}>{t('gitSync.renames.new')}</Button>
            </div>
          </li>
        ))}
      </ul>
    </Part>
  )
}

function Gone({ review, off, decide }: PartProps) {
  const { t } = useTranslation()
  if (review.totals.gone === 0) return null
  return (
    <Part title={`${t('gitSync.gone.title')} (${review.totals.gone})`} hint={t('gitSync.gone.hint')} testid="git-gone">
      <ul className="space-y-2">
        {review.gone.map(({ key, id, others, count, signature }) => (
          <li key={key} className="flex items-center justify-between gap-3 rounded-lg border border-line p-2.5">
            <span className="min-w-0 text-[12px] text-fg" title={others.map((other) => nameOf(review, other)).join('\n')}>
              {nameOf(review, id)}{count > 0 && <span className="text-fg-subtle"> {t('gitSync.gone.with', { count })}</span>}
            </span>
            <span className="flex shrink-0 gap-1.5">
              <Button size="sm" variant="danger" disabled={off} data-testid="git-gone-delete" onClick={() => decide({ [key]: { choice: 'delete', seen: { git: '', app: signature } } })}>{t('gitSync.gone.delete')}</Button>
              <Button size="sm" variant="secondary" disabled={off} onClick={() => decide({ [key]: { choice: 'keep' } })}>{t('gitSync.gone.keep')}</Button>
            </span>
          </li>
        ))}
      </ul>
    </Part>
  )
}

function Outbound({ link, review, off, ask }: { link: GitLink; review: GitReview; off: boolean; ask: (action: GitLinkAction) => void }) {
  const { t } = useTranslation()
  const { outbound, totals } = review
  const open = link.edits?.state === 'OPEN' && !link.edits.foreign
  return (
    <Part title={totals.outbound > 0 ? `${t('gitSync.outbound.title')} (${totals.outbound})` : t('gitSync.outbound.title')} testid="git-outbound">
      <Publication publication={link.edits} />
      {link.edits?.foreign && <p className="mb-2 text-[12px] text-warning-text">{t('gitSync.outbound.foreign')}</p>}
      {link.leftAlone.length > 0 && (
        <div className="mb-2 text-[12px]" data-testid="git-left-alone">
          <p className="text-fg-secondary">{t('gitSync.outbound.leftAlone', { count: link.leftAlone.length })}</p>
          <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
            {link.leftAlone.map(({ id, url }) => <li key={id} className="inline-flex items-center gap-1.5 text-fg">#{id} {url && <Away href={url} name={`Bitbucket #${id}`} />}</li>)}
          </ul>
        </div>
      )}
      {review.blocked && (
        <div role="alert" className="mb-2 rounded-lg bg-error-bg px-3 py-2 text-[12px] text-error-text">
          {t('gitSync.outbound.blocked')}
          <ul className="mt-1 font-mono text-[11px]">{review.blocked.map((line, index) => <li key={index}>{line}</li>)}</ul>
        </div>
      )}
      {totals.outbound === 0 ? <p className="text-[12px] text-fg-subtle">{t('gitSync.outbound.none')}</p> : (
        <>
          <ul className="mb-2 space-y-1">
            {outbound.slice(0, NAMED).map(({ id, field, from, to }) => (
              <li key={`${id}:${field}`} className="text-[12px] text-fg-secondary">
                <span className="font-medium text-fg">{nameOf(review, id)}</span> · {t(`gitSync.fields.${field}`)} : <s className="text-fg-subtle">{from || t('gitSync.conflicts.empty')}</s> → {to || t('gitSync.conflicts.empty')}
              </li>
            ))}
            {totals.outbound > NAMED && <li className="text-[12px] text-fg-subtle">{t('gitSync.outbound.more', { count: totals.outbound - NAMED })}</li>}
          </ul>
          <Button size="sm" disabled={off || link.paused || link.requested.includes('publish')} onClick={() => ask('publish')} data-testid="git-publish">
            {t(open ? 'gitSync.outbound.update' : 'gitSync.outbound.publish')}
          </Button>
        </>
      )}
      <Names title={t('gitSync.outbound.refused')} total={totals.refused} names={review.refused.map(({ id, field }) => `${nameOf(review, id)} (${t(`gitSync.fields.${field}`)})`)} />
    </Part>
  )
}

function Ids({ review, publication, off, ask }: { review: GitReview; publication: GitPublication | null; off: boolean; ask: (action: GitLinkAction) => void }) {
  const { t } = useTranslation()
  const missing = review.followed - review.stamped
  return (
    <Part title={t('gitSync.ids.title')} testid="git-ids">
      <Publication publication={publication} />
      <p className="text-[12px] text-fg-subtle">{missing > 0 ? t('gitSync.ids.hint', { missing }) : t('gitSync.ids.done')}</p>
      {missing > 0 && publication?.state !== 'OPEN' && (
        <Button size="sm" variant="secondary" className="mt-2" disabled={off} onClick={() => ask('stamp')} data-testid="git-stamp">{t('gitSync.ids.stamp')}</Button>
      )}
    </Part>
  )
}

function Gaps({ review }: { review: GitReview }) {
  const { t } = useTranslation()
  const { totals } = review
  const lists: Record<(typeof GAPS)[number], string[]> = {
    moved: review.moved.map(({ id, name }) => review.labels[id] ?? (name || id)),
    removedInApp: review.removedInApp.map((id) => nameOf(review, id)), onlyInApp: review.onlyInApp.map((id) => nameOf(review, id)),
    notEditable: review.notEditable,
    problems: review.problems.map(({ id = '', reason }) => `${nameOf(review, id)} : ${t(`gitSync.notes.reasons.${reason.replaceAll(' ', '-')}`, { defaultValue: reason })}`),
  }
  const total = GAPS.reduce((sum, name) => sum + (totals[name] ?? 0), 0)
  if (total === 0) return null
  return (
    <Part title={`${t('gitSync.notes.title')} (${total})`} hint={t('gitSync.notes.hint')} testid="git-gaps">
      {GAPS.map((name) => <Names key={name} title={t(`gitSync.notes.${name}`)} total={totals[name] ?? 0} names={lists[name]} />)}
    </Part>
  )
}

const KINDS = ['view', 'group', 'impliedRelationship', 'relationship', 'perspective', 'interactionStyle', 'customElement', 'deployment']

/** What the DSL holds and the sync does not follow, with the reason: "up to date" says nothing of it. */
function Outside({ review }: { review: GitReview }) {
  const { t } = useTranslation()
  const total = outsideOf(review)
  if (total === 0) return null
  const rank = ({ what }: { what: string }) => (KINDS.includes(what) ? KINDS.indexOf(what) : KINDS.length)
  const kinds = [...review.outside ?? []].sort((a, b) => rank(a) - rank(b))
  return (
    <Folded title={`${t('gitSync.outside.title')} (${total})`} testid="git-outside">
      <p className="text-[12px] text-fg-secondary">{t('gitSync.outside.hint')}</p>
      <ul className="mt-2 space-y-2">
        {kinds.map(({ what, count, items }) => {
          const kind = KINDS.includes(what) ? what : 'other'
          // A group is counted once, and carries the number of its members.
          const rest = count - (what === 'group' ? items.length : items.reduce((sum, item) => sum + item.count, 0))
          return (
            <li key={what} className="rounded-lg border border-line p-2.5">
              <details>
                <summary className="cursor-pointer text-[12px] font-medium text-fg">{t(`gitSync.outside.kinds.${kind}`)} ({count})</summary>
                <Lines lines={items.map((item) => (item.count === 1 ? item.label : t(what === 'group' ? 'gitSync.outside.members' : 'gitSync.outside.times', { name: item.label, count: item.count })))} />
                {rest > 0 && <p className="text-[12px] text-fg-subtle">{t('gitSync.outbound.more', { count: rest })}</p>}
              </details>
              <p className="mt-0.5 text-[12px] text-fg-subtle">{t(`gitSync.outside.reasons.${kind}`)}</p>
            </li>
          )
        })}
      </ul>
      <p className="mt-2 text-[12px] text-fg-subtle">{t('gitSync.outside.rest')}</p>
    </Folded>
  )
}

function Settings({ workspace, link, busy, act }: { workspace: WorkspaceRef; link: GitLink; busy: boolean; act: (request: () => Promise<unknown>) => Promise<boolean> }) {
  const { t } = useTranslation()
  const [token, setToken] = useState('')
  const [address, setAddress] = useState('')
  const moved = readRepository(address)
  const [sure, setSure] = useState(false)
  // What was typed stays when it is refused.
  const change = (values: Parameters<typeof changeGitLink>[2], accepted?: () => void) => { void act(() => changeGitLink(workspace, link.id, values)).then((done) => { if (done) accepted?.() }) }
  const direct = link.publishMode === 'direct'
  return (
    <Folded title={t('gitSync.settings.title')}>
      <div className="space-y-3">
        <div className="text-[12px]">
          <p className="text-fg">{t('gitSync.settings.clone')}</p>
          <code dir="ltr" className="block select-all break-all font-mono text-[11px] text-fg-secondary" data-testid="git-clone-url">{link.url}.git</code>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (moved) change(moved, () => setAddress(''))
          }}
        >
          <div className="flex items-center gap-2">
            <Input dir="ltr" className="min-w-0 flex-1" aria-label={t('gitSync.settings.address')} placeholder={`${t('gitSync.settings.address')} (${link.workspace}/${link.repository})`} value={address} onChange={(event) => setAddress(event.target.value)} data-testid="git-address" />
            <Button type="submit" size="sm" variant="secondary" disabled={busy || !moved} data-testid="git-save-address">{t('gitSync.settings.saveAddress')}</Button>
          </div>
          <p className="mt-1 text-[11px] text-fg-subtle">{t('gitSync.settings.addressHint')}</p>
        </form>
        <Toggle label={t('gitSync.form.auto')} checked={link.autoPublish} disabled={busy} onChange={(autoPublish) => change({ autoPublish })} />
        <Toggle label={t('gitSync.form.direct')} checked={direct} disabled={busy} onChange={(on) => change({ publishMode: on ? 'direct' : 'pull-request' })} />
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            change({ token: token.trim() }, () => setToken(''))
          }}
        >
          <Input dir="ltr" type="password" className="min-w-0 flex-1" autoComplete="new-password" aria-label={t('gitSync.settings.token')} placeholder={`${t('gitSync.settings.token')} (${link.tokenHint})`} value={token} onChange={(event) => setToken(event.target.value)} />
          <Button type="submit" size="sm" variant="secondary" disabled={busy || token.trim() === ''}>{t('gitSync.settings.saveToken')}</Button>
        </form>
        <div className="flex items-center justify-between gap-3">
          <Button size="sm" variant="secondary" disabled={busy} data-testid="git-pause" onClick={() => change({ paused: !link.paused })}>{t(link.paused ? 'gitSync.settings.resume' : 'gitSync.settings.pause')}</Button>
          <span className="flex items-center gap-2">
            <span className="text-[11px] text-fg-subtle">{t('gitSync.settings.unlinkHint')}</span>
            <Button size="sm" variant="danger" disabled={busy} data-testid="git-unlink" onClick={() => { if (sure) void act(() => deleteGitLink(workspace, link.id)); else setSure(true) }}>
              {t(sure ? 'gitSync.settings.unlinkConfirm' : 'gitSync.settings.unlink')}
            </Button>
          </span>
        </div>
      </div>
    </Folded>
  )
}

function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-[12px] text-fg">{label}</span>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
    </div>
  )
}

function Publication({ publication }: { publication: GitPublication | null }) {
  const { t } = useTranslation()
  if (!publication) return null
  return (
    <p className="mb-2 flex items-center gap-1.5 text-[12px] text-fg" data-testid="git-pull-request">
      {t(publication.state === 'OPEN' ? 'gitSync.outbound.open' : 'gitSync.outbound.declined')} #{publication.id} {publication.url && <Away href={publication.url} />}
    </p>
  )
}

function Names({ title, names, total }: { title: string; names: string[]; total: number }) {
  const { t } = useTranslation()
  if (total === 0) return null
  return (
    <div className="mt-2">
      <p className="text-[12px] font-medium text-fg">{title} ({total})</p>
      <Lines lines={names.slice(0, NAMED)} />
      {total > NAMED && <p className="text-[12px] text-fg-subtle">{t('gitSync.outbound.more', { count: total - NAMED })}</p>}
    </div>
  )
}

function Lines({ lines }: { lines: string[] }) {
  return (
    <ul className="ml-4 mt-1 list-disc space-y-0.5 text-[12px] text-fg-secondary">
      {lines.map((line, index) => <li key={index} className="break-words">{line}</li>)}
    </ul>
  )
}

const HEADING = 'text-[11px] font-semibold uppercase tracking-wide text-fg-subtle'

function Part({ title, hint, testid, children }: { title: string; hint?: string; testid: string; children: ReactNode }) {
  return (
    <section data-testid={testid} className="border-t border-line pt-3">
      <h3 className={`${HEADING} mb-1.5`}>{title}</h3>
      {hint && <p className="mb-2 text-[12px] text-fg-subtle">{hint}</p>}
      {children}
    </section>
  )
}

function Folded({ title, testid, children }: { title: string; testid?: string; children: ReactNode }) {
  return (
    <details className="border-t border-line pt-3" data-testid={testid}>
      <summary className={`${HEADING} cursor-pointer`}>{title}</summary>
      <div className="mt-2">{children}</div>
    </details>
  )
}

function Away({ href, name = 'Bitbucket' }: { href: string; name?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex text-accent hover:underline" aria-label={name}><ExternalLink className="h-3.5 w-3.5" /></a>
  )
}
