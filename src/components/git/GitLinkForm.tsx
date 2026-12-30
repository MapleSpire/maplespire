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

import { useId, useState, type ReactNode } from 'react'
import { FolderSearch } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { WorkspaceRef } from '../../lib/automerge/workspace'
import { asRequestError, createGitLinks, findWorkspaces, readRepository, type FirstLink, type FoundWorkspace, type GitLink, type GitLinkRequestError, type PublishMode } from '../../lib/gitSync/client'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'

/** Ready for the next workspace of the repository that was linked last. */
export function GitLinkForm({ workspace, busy, act, links, onLinked, onCancel }: {
  workspace: WorkspaceRef
  busy: boolean
  act: (request: () => Promise<unknown>) => Promise<boolean>
  /** Those that the version has. */
  links: GitLink[]
  onLinked: (id: string) => void
  onCancel?: () => void
}) {
  const { t } = useTranslation()
  const last = links.at(-1)
  const [repository, setRepository] = useState(last?.url ?? '')
  const [branch, setBranch] = useState(last?.branch ?? 'main')
  const [root, setRoot] = useState('')
  const [token, setToken] = useState('')
  const [firstLink, setFirstLink] = useState<FirstLink>('import')
  const [publishMode, setPublishMode] = useState<PublishMode>(last?.publishMode ?? 'pull-request')
  const [autoPublish, setAutoPublish] = useState(last?.autoPublish ?? false)
  /** What the last request was about: its answer goes away once the form no longer asks that. */
  const [refused, setRefused] = useState<{ asked: string; place: string; error: GitLinkRequestError } | null>(null)
  const [search, setSearch] = useState<{ place: string; found: FoundWorkspace[] } | null>(null)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const target = readRepository(repository)
  const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase()
  const known = target !== null && links.some((link) => same(link.workspace, target.workspace) && same(link.repository, target.repository))
  const reachable = target !== null && branch.trim() !== '' && (known || token.trim() !== '')
  const place = JSON.stringify([target?.workspace.toLowerCase(), target?.repository.toLowerCase(), branch.trim()])
  const found = root.trim() === '' && search?.place === place ? search.found : null
  const roots = root.trim() !== '' ? [root.trim()] : (found ?? []).filter((one) => !one.linked && picked.has(one.root)).map((one) => one.root)
  const asked = JSON.stringify([place, token.trim(), roots])
  const files = refused?.place === place ? refused.error.files : []

  const submit = () => {
    if (!reachable || busy) return
    const at = { ...target, branch: branch.trim(), token: token.trim() || undefined }
    const request = root.trim() === '' && !found
      ? async () => {
        const { workspaces } = await findWorkspaces(workspace, at)
        setSearch({ place, found: workspaces })
        setPicked(allOf(workspaces))
      }
      : async () => {
        if (roots.length === 0) return
        const { links: [first] } = await createGitLinks(workspace, { ...at, roots, firstLink, publishMode, autoPublish })
        onLinked(first.id)
      }
    setRefused(null)
    void act(() => request().catch((cause: unknown) => { setRefused({ asked, place, error: asRequestError(cause) }) }))
  }

  return (
    <form
      data-testid="git-link-form"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <p className="text-[13px] text-fg-secondary">{t(last ? 'gitSync.form.introMore' : 'gitSync.form.intro')}</p>
      <Field label={t('gitSync.form.repository')} hint={repository !== '' && !target ? t('gitSync.form.badRepository') : t('gitSync.form.repositoryHint')} wrong={repository !== '' && !target}>
        {(id) => <Input dir="ltr" id={id} data-testid="git-repository" className="w-full" value={repository} onChange={(event) => setRepository(event.target.value)} autoComplete="off" spellCheck={false} />}
      </Field>
      <Field label={t('gitSync.form.token')} hint={t(known ? 'gitSync.form.tokenKnown' : 'gitSync.form.tokenHint')}>
        {(id) => <Input dir="ltr" id={id} data-testid="git-token" type="password" className="w-full" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="new-password" />}
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('gitSync.form.branch')}>
          {(id) => <Input dir="ltr" id={id} data-testid="git-branch" className="w-full" value={branch} onChange={(event) => setBranch(event.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
        <Field label={t('gitSync.form.root')} hint={t('gitSync.form.rootHint')}>
          {(id) => <Input dir="ltr" id={id} data-testid="git-root" className="w-full" placeholder="workspace.dsl" value={root} onChange={(event) => setRoot(event.target.value)} autoComplete="off" spellCheck={false} />}
        </Field>
      </div>
      {files.length > 0 && (
        <div>
          <p className="mb-1.5 text-[11px] text-fg-subtle">{t('gitSync.form.choose')}</p>
          <div className="flex flex-wrap gap-1.5">
            {files.map((file) => <Button key={file} type="button" size="sm" variant="secondary" onClick={() => setRoot(file)}>{file}</Button>)}
          </div>
        </div>
      )}
      {root.trim() === '' && (
        <div className="rounded-lg border border-line bg-surface-50 p-3" data-testid="git-find">
          {found ? <Workspaces found={found} picked={picked} onPick={setPicked} /> : (
            <div className="flex items-center gap-3">
              <FolderSearch className="h-5 w-5 shrink-0 text-accent" />
              <p className="min-w-0 flex-1 text-[12px] text-fg-secondary">{t('gitSync.form.findHint')}</p>
              {/* First in the form: Enter searches. */}
              <Button type="submit" size="sm" variant="secondary" disabled={!reachable || busy} data-testid="git-find-all">{t(busy ? 'gitSync.form.finding' : 'gitSync.form.find')}</Button>
            </div>
          )}
        </div>
      )}
      <Choice
        legend={t('gitSync.form.first')} value={firstLink} onChange={setFirstLink} name="first"
        options={[
          { value: 'import', label: t('gitSync.form.import'), hint: t(last ? 'gitSync.form.importMoreHint' : 'gitSync.form.importHint') },
          { value: 'match', label: t('gitSync.form.match'), hint: t(last ? 'gitSync.form.matchMoreHint' : 'gitSync.form.matchHint') },
        ]}
      />
      <Choice
        legend={t('gitSync.form.publish')} value={publishMode} onChange={setPublishMode} name="publish"
        options={[{ value: 'pull-request', label: t('gitSync.form.pullRequest') }, { value: 'direct', label: t('gitSync.form.direct') }]}
      />
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[13px] text-fg">{t('gitSync.form.auto')}</p>
          <p className="text-[11px] text-fg-subtle">{t('gitSync.form.autoHint')}</p>
        </div>
        <Switch checked={autoPublish} onCheckedChange={setAutoPublish} aria-label={t('gitSync.form.auto')} data-testid="git-auto" />
      </div>
      <div className="sticky bottom-0 z-10 space-y-2 border-t border-line bg-surface-100 pt-3" data-testid="git-link-actions">
        {refused?.asked === asked && <div className="max-h-24 overflow-y-auto"><RequestError error={refused.error} /></div>}
        <div className="flex justify-end gap-2">
          {onCancel && <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>{t('gitSync.form.cancel')}</Button>}
          <Button type="submit" disabled={!reachable || roots.length === 0 || roots.length > MOST || busy} data-testid="git-link-submit">
            {busy ? t('gitSync.form.submitting') : roots.length > 1 ? t('gitSync.form.submitAll', { count: roots.length }) : t('gitSync.form.submit')}
          </Button>
        </div>
      </div>
    </form>
  )
}

export function RequestError({ error }: { error: GitLinkRequestError }) {
  const { t } = useTranslation()
  return (
    <p role="alert" data-testid="git-sync-error" className="rounded-lg bg-error-bg px-3 py-2 text-[12px] text-error-text">
      {t([`gitSync.errors.${error.code}`, 'gitSync.errors.unknown'])}
      {error.message && <span className="mt-0.5 block break-words text-[11px] opacity-80">{error.message}</span>}
    </p>
  )
}

/** How many the server links at once. */
const MOST = 100
const freeOf = (found: FoundWorkspace[]) => found.filter(({ linked }) => !linked)
const allOf = (found: FoundWorkspace[]): ReadonlySet<string> => new Set(freeOf(found).slice(0, MOST).map(({ root }) => root))

/** The workspaces of the repository, to tick. */
function Workspaces({ found, picked, onPick }: { found: FoundWorkspace[]; picked: ReadonlySet<string>; onPick: (roots: ReadonlySet<string>) => void }) {
  const { t } = useTranslation()
  const free = freeOf(found)
  if (free.length === 0) return <p className="text-[12px] text-fg-secondary" role="status">{t(found.length > 0 ? 'gitSync.form.allLinked' : 'gitSync.form.noneFound')}</p>
  const every = allOf(found)
  const all = [...every].every((root) => picked.has(root))
  return (
    <div role="group" aria-label={t('gitSync.form.found', { count: found.length })}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <p className="text-[12px] font-medium text-fg" role="status">{t('gitSync.form.found', { count: found.length })}</p>
        <Button type="button" size="sm" variant="ghost" data-testid="git-pick-all" onClick={() => onPick(all ? new Set() : every)}>{t(all ? 'gitSync.form.pickNone' : 'gitSync.form.pickAll')}</Button>
      </div>
      <ul className="max-h-48 space-y-1 overflow-y-auto">
        {found.map(({ root, name, linked }) => (
          <li key={root}>
            <label className={cn('flex items-start gap-2 text-[13px]', linked ? 'text-fg-subtle' : 'cursor-pointer text-fg')}>
              <input
                type="checkbox" className="mt-1 accent-accent" checked={linked || picked.has(root)} disabled={linked}
                onChange={({ target: { checked } }) => onPick(new Set(checked ? [...picked, root] : [...picked].filter((other) => other !== root)))}
              />
              <span className="min-w-0">
                {name && <span className="block break-words">{name}</span>}
                <span className="block break-all font-mono text-[11px] text-fg-subtle">{root}{linked && ` · ${t('gitSync.form.followed')}`}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-fg-subtle">{t('gitSync.form.foundHint')}{free.length > MOST && ` ${t('gitSync.form.most', { count: MOST })}`}</p>
    </div>
  )
}

function Field({ label, hint, wrong, children }: { label: string; hint?: string; wrong?: boolean; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[12px] font-medium text-fg">{label}</label>
      {children(id)}
      {hint && <p className={cn('mt-1 text-[11px]', wrong ? 'text-error-text' : 'text-fg-subtle')}>{hint}</p>}
    </div>
  )
}

function Choice<T extends string>({ legend, name, value, onChange, options }: {
  legend: string; name: string; value: T; onChange: (value: T) => void; options: Array<{ value: T; label: string; hint?: string }>
}) {
  return (
    <fieldset>
      <legend className="mb-1.5 text-[12px] font-medium text-fg">{legend}</legend>
      <div className="space-y-1.5">
        {options.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2 text-[13px] text-fg">
            <input type="radio" name={name} data-testid={`git-${name}-${option.value}`} className="mt-1 accent-accent" checked={value === option.value} onChange={() => onChange(option.value)} />
            <span>
              {option.label}
              {option.hint && <span className="block text-[11px] text-fg-subtle">{option.hint}</span>}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
