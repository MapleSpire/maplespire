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
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitLinkRequestError, type GitLink, type GitLinkState, type GitReview } from '../../lib/gitSync/client'
import en from '../../lib/i18n/locales/en/gitSync.json'
import fr from '../../lib/i18n/locales/fr/gitSync.json'
import errorsSource from '../../../server/src/gitSync/errors.ts?raw'
import panelSource from './GitLinkPanel.tsx?raw'
import { GitSyncModal } from './GitSyncModal'

const REF = vi.hoisted(() => ({ landscapeId: 'ls-1', versionId: 'current' }))
const api = vi.hoisted(() => ({ getGitLinks: vi.fn(), createGitLinks: vi.fn(), findWorkspaces: vi.fn(), changeGitLink: vi.fn(), deleteGitLink: vi.fn(), askGitLink: vi.fn(), decideGitLink: vi.fn() }))
vi.mock('../../lib/gitSync/client', async (importOriginal) => ({ ...await importOriginal<typeof import('../../lib/gitSync/client')>(), ...api }))
vi.mock('../../stores/workspaceStore', () => ({ useWorkspaceStore: (select: (state: { ref: typeof REF }) => unknown) => select({ ref: REF }) }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string | string[]) => (Array.isArray(key) ? key[0] : key) }),
}))

const review = (over: Partial<GitReview> = {}): GitReview => ({
  commit: 'a'.repeat(40), followed: 3, stamped: 1, outbound: [], refused: [], conflicts: [], gone: [], renames: [], problems: [], outside: [], notEditable: [],
  removedInApp: [], onlyInApp: [], moved: [], labels: { web: 'Web', bank: 'Bank' },
  totals: { outbound: 0, refused: 0, conflicts: 0, gone: 0, renames: 0, problems: 0, notEditable: 0, removedInApp: 0, onlyInApp: 0, moved: 0 }, ...over,
})
const link = (over: Partial<GitLink> = {}): GitLink => ({
  id: 'l', url: 'https://bitbucket.org/acme/models', workspace: 'acme', repository: 'models', branch: 'main', root: 'shop.dsl', firstLink: 'import', publishMode: 'pull-request', autoPublish: false,
  tokenHint: '…oken', paused: false, running: false, importing: false, linked: true, commit: 'a'.repeat(40), edits: null, stamps: null, leftAlone: [], review: review(),
  journal: [], error: null, lastSyncAt: null, requested: [], decided: 0, ...over,
})
const state = (over: Partial<GitLinkState> = {}): GitLinkState => ({ links: [link()], configured: true, mayEdit: true, mayLink: true, ...over })
const open = (given: GitLinkState) => {
  api.getGitLinks.mockResolvedValue(given)
  render(<GitSyncModal onClose={() => {}} />)
}
const status = async () => (await screen.findByTestId('git-link-panel')).dataset.status

describe('GitSyncModal', () => {
  beforeEach(() => { for (const mock of Object.values(api)) mock.mockReset().mockResolvedValue({}) })
  afterEach(cleanup)

  it('links a repository from its address, and offers the files when the one asked for is not there', async () => {
    api.createGitLinks.mockRejectedValue(new GitLinkRequestError('no-such-file', '', ['shop.dsl']))
    open(state({ links: [] }))
    const submit = await screen.findByTestId('git-link-submit') as HTMLButtonElement
    for (const id of ['git-repository', 'git-token', 'git-branch', 'git-root']) {
      expect(screen.getByTestId(id).dir).toBe('ltr')
    }
    const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } })
    type('git-root', 'other.dsl')
    type('git-token', ' some-token ')
    type('git-repository', 'not an address')
    expect(submit.disabled).toBe(true)
    type('git-repository', 'https://bitbucket.org/acme/models/src/main/')
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    fireEvent.click(await screen.findByRole('button', { name: 'shop.dsl' }))
    fireEvent.click(submit)
    await waitFor(() => expect(api.createGitLinks).toHaveBeenCalledTimes(2))
    expect(api.createGitLinks).toHaveBeenLastCalledWith(REF, {
      workspace: 'acme', repository: 'models', branch: 'main', roots: ['shop.dsl'], token: 'some-token', firstLink: 'import', publishMode: 'pull-request', autoPublish: false,
    })
  })

  // REGRESSION: the refusal of another repository stayed on the screen until the next request.
  it('takes back the error and the files once the form asks something else', async () => {
    api.createGitLinks.mockRejectedValue(new GitLinkRequestError('no-such-file', '', ['shop.dsl']))
    open(state({ links: [] }))
    const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } })
    const shown = () => [screen.queryByTestId('git-sync-error') !== null, screen.queryByRole('button', { name: 'shop.dsl' }) !== null]
    await screen.findByTestId('git-link-submit')
    type('git-repository', 'acme/models')
    type('git-root', 'other.dsl')
    type('git-token', 'some-token')
    fireEvent.click(screen.getByTestId('git-link-submit'))
    await screen.findByTestId('git-sync-error')
    expect(shown()).toEqual([true, true])
    // Another path: its error goes, and the files of the branch are still those.
    type('git-root', 'shop')
    expect(shown()).toEqual([false, true])
    type('git-root', 'other.dsl')
    type('git-repository', 'acme/others')
    expect(shown()).toEqual([false, false])
    type('git-repository', 'https://bitbucket.org/Acme/models')
    expect(shown()).toEqual([true, true])
    type('git-branch', 'next')
    expect(shown()).toEqual([false, false])
  })

  it('does not show the refusal of what is no longer in the form when it comes', async () => {
    let refuse = (_error: Error) => {}
    api.createGitLinks.mockReturnValue(new Promise((_, reject) => { refuse = reject }))
    open(state())
    fireEvent.click(await screen.findByTestId('git-add'))
    fireEvent.change(screen.getByTestId('git-root'), { target: { value: 'other.dsl' } })
    fireEvent.click(screen.getByTestId('git-link-submit'))
    fireEvent.change(screen.getByTestId('git-repository'), { target: { value: 'acme/others' } })
    refuse(new GitLinkRequestError('no-such-file', '', ['shop.dsl']))
    await waitFor(() => expect((screen.getByRole('button', { name: 'gitSync.form.cancel' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByTestId('git-sync-error')).toBeNull()
    expect(screen.queryByRole('button', { name: 'shop.dsl' })).toBeNull()
  })

  // REGRESSION: the button was under the fold. jsdom has no layout: the browser check is in docs/structurizr-git-sync.md.
  it('keeps the buttons and the error at the bottom of what is seen', async () => {
    open(state({ links: [] }))
    const actions = await screen.findByTestId('git-link-actions')
    expect(actions.className.split(' ')).toEqual(expect.arrayContaining(['sticky', 'bottom-0', 'bg-surface-100']))
    expect(actions.contains(screen.getByTestId('git-link-submit'))).toBe(true)
  })

  it('shows the pull requests left to someone else, each with its link, and nothing when there is none', async () => {
    open(state({ links: [link({ leftAlone: [{ id: 3, url: 'https://x.test/3' }, { id: 5, url: 'https://x.test/5' }] })] }))
    const left = await screen.findByTestId('git-left-alone')
    expect([...left.querySelectorAll('li')].map((one) => [one.textContent?.trim(), one.querySelector('a')?.getAttribute('href')])).toEqual([['#3', 'https://x.test/3'], ['#5', 'https://x.test/5']])
    cleanup()
    open(state())
    await screen.findByTestId('git-outbound')
    expect(screen.queryByTestId('git-left-alone')).toBeNull()
  })

  it('finds every workspace of the repository when no file is given, and links those that are ticked', async () => {
    api.findWorkspaces.mockResolvedValue({ workspaces: [{ root: 'bank.dsl', name: 'Bank', linked: false }, { root: 'pay.dsl', linked: false }, { root: 'shop.dsl', name: 'Shop', linked: true }] })
    api.createGitLinks.mockResolvedValue({ links: [link({ id: 'b', root: 'bank.dsl' })] })
    open(state())
    fireEvent.click(await screen.findByTestId('git-add'))
    const submit = screen.getByTestId('git-link-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    // As Enter does: the first submit button of the form.
    expect(screen.getByTestId('git-link-form').querySelector('button[type=submit]')).toBe(screen.getByTestId('git-find-all'))
    fireEvent.click(screen.getByTestId('git-find-all'))
    const bank = await screen.findByRole('checkbox', { name: /Bank/ }) as HTMLInputElement
    const [pay, shop] = [/pay\.dsl/, /Shop/].map((name) => screen.getByRole<HTMLInputElement>('checkbox', { name }))
    expect(api.findWorkspaces).toHaveBeenCalledWith(REF, { workspace: 'acme', repository: 'models', branch: 'main', token: undefined })
    expect([bank, pay, shop].map(({ checked, disabled }) => [checked, disabled])).toEqual([[true, false], [true, false], [true, true]])
    expect(submit.textContent).toBe('gitSync.form.submitAll')
    fireEvent.click(screen.getByTestId('git-pick-all'))
    expect([bank.checked, pay.checked, submit.disabled]).toEqual([false, false, true])
    fireEvent.click(screen.getByTestId('git-pick-all'))
    fireEvent.click(pay)
    expect(submit.textContent).toBe('gitSync.form.submit')
    // The list is that of a repository, and a path that is typed comes first.
    const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } })
    type('git-repository', 'acme/others')
    expect(screen.queryByRole('checkbox', { name: /Bank/ })).toBeNull()
    type('git-repository', 'acme/models')
    type('git-root', 'x.dsl')
    expect(screen.queryByTestId('git-find')).toBeNull()
    type('git-root', '')
    fireEvent.click(submit)
    await waitFor(() => expect(api.createGitLinks).toHaveBeenCalledWith(REF, expect.objectContaining({ roots: ['bank.dsl'] })))
    expect(api.createGitLinks).toHaveBeenCalledTimes(1)
  })

  it.each([['noneFound', []], ['allLinked', [{ root: 'shop.dsl', linked: true }]]])('says that there is nothing to link (%s)', async (text, workspaces) => {
    api.findWorkspaces.mockResolvedValue({ workspaces })
    open(state())
    fireEvent.click(await screen.findByTestId('git-add'))
    fireEvent.click(screen.getByTestId('git-find-all'))
    expect(await screen.findByText(`gitSync.form.${text}`)).toBeTruthy()
    expect((screen.getByTestId('git-link-submit') as HTMLButtonElement).disabled).toBe(true)
  })

  // REGRESSION: 57 names in one paragraph, under "up to date".
  it('lists what the DSL holds beside the followed model by kind, one per line, with the reason', async () => {
    const outside = [
      { what: 'group', count: 2, items: [{ label: 'Retail', count: 5 }, { label: 'Finance', count: 1 }] }, { what: 'view', count: 1, items: [{ label: 'Context', count: 1 }] },
      { what: 'somethingNew', count: 1, items: [{ label: 'X', count: 1 }] },
    ]
    open(state({ links: [link({ review: review({ outside }) })] }))
    expect(await status()).toBe('ok')
    expect(screen.getByTestId('git-scope').textContent).toBe('gitSync.scope')
    const lines = [...screen.getByTestId('git-outside').querySelectorAll('details details li')].map(({ textContent }) => textContent)
    expect(lines).toEqual(['Context', 'gitSync.outside.members', 'Finance', 'X'])
    expect([...screen.getByTestId('git-outside').querySelectorAll('summary')].slice(1).map(({ textContent }) => textContent))
      .toEqual(['gitSync.outside.kinds.view (1)', 'gitSync.outside.kinds.group (2)', 'gitSync.outside.kinds.other (1)'])
    expect(screen.getByText('gitSync.outside.reasons.view')).toBeTruthy()
  })

  it('says how many it does not name', async () => {
    open(state({ links: [link({ review: review({ outside: [{ what: 'view', count: 201, items: [{ label: 'V', count: 1 }] }] }) })] }))
    await status()
    expect(screen.getByTestId('git-outside').textContent).toContain('gitSync.outbound.more')
  })

  it('reads the review of an earlier server, which does not have that list', async () => {
    open(state({ links: [link({ review: review({ outside: undefined }) })] }))
    expect(await status()).toBe('ok')
    expect(screen.queryByTestId('git-scope')).toBeNull()
  })

  it('does not say "up to date" alone when the two sides differ', async () => {
    open(state({ links: [link({ review: review({ onlyInApp: ['bank'], totals: { ...review().totals, onlyInApp: 1 } }) })] }))
    expect(await status()).toBe('gaps')
    expect(screen.getByTestId('git-gaps').textContent).toContain('Bank')
  })

  it('ticks as many workspaces as one request may link, and no more', async () => {
    api.findWorkspaces.mockResolvedValue({ workspaces: Array.from({ length: 101 }, (_, n) => ({ root: `w${n}.dsl`, linked: false })) })
    open(state({ links: [] }))
    await screen.findByTestId('git-link-form')
    fireEvent.change(screen.getByTestId('git-repository'), { target: { value: 'acme/models' } })
    fireEvent.change(screen.getByTestId('git-token'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByTestId('git-find-all'))
    await screen.findByText(/gitSync\.form\.most/)
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox')
    expect(boxes.filter(({ checked }) => checked)).toHaveLength(100)
    const submit = screen.getByTestId<HTMLButtonElement>('git-link-submit')
    expect(submit.disabled).toBe(false)
    fireEvent.click(boxes[100])
    expect(submit.disabled).toBe(true)
  })

  it('says in words what is wrong with an id, and on what', async () => {
    open(state({ links: [link({ review: review({ problems: [{ itemId: '1', id: 'bank', reason: 'unknown id' }], totals: { ...review().totals, problems: 1 } }) })] }))
    expect(await status()).toBe('gaps')
    expect(screen.getByTestId('git-gaps').textContent).toContain('Bank : gitSync.notes.reasons.unknown-id')
  })

  it('shows the link that was chosen among several, and adds a workspace with the token of its repository', async () => {
    api.createGitLinks.mockResolvedValue({ links: [link({ id: 'n', root: 'new.dsl' })] })
    open(state({ links: [link(), link({ id: 'k', root: 'bank.dsl', paused: true })] }))
    expect(screen.queryByTestId('git-link-form')).toBeNull()
    expect(await status()).toBe('ok')
    fireEvent.click(screen.getByRole('button', { name: /bank\.dsl/ }))
    expect(await status()).toBe('paused')
    fireEvent.click(screen.getByTestId('git-pause'))
    await waitFor(() => expect(api.changeGitLink).toHaveBeenCalledWith(REF, 'k', { paused: false }))
    fireEvent.click(screen.getByTestId('git-add'))
    expect(screen.queryByTestId('git-link-panel')).toBeNull()
    // A workspace that was followed before must not bring its diagrams again.
    fireEvent.click(screen.getByTestId('git-first-match'))
    const submit = screen.getByTestId('git-link-submit') as HTMLButtonElement
    fireEvent.change(screen.getByTestId('git-root'), { target: { value: 'new.dsl' } })
    fireEvent.change(screen.getByTestId('git-repository'), { target: { value: 'acme/others' } })
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByTestId('git-repository'), { target: { value: 'https://bitbucket.org/Acme/models' } })
    expect(submit.disabled).toBe(false)
    api.getGitLinks.mockResolvedValue(state({ links: [link(), link({ id: 'k', root: 'bank.dsl' }), link({ id: 'n', root: 'new.dsl', linked: false })] }))
    fireEvent.click(submit)
    await waitFor(async () => expect(await status()).toBe('waiting'))
    expect(api.createGitLinks).toHaveBeenCalledWith(REF, {
      workspace: 'Acme', repository: 'models', branch: 'main', roots: ['new.dsl'], token: undefined, firstLink: 'match', publishMode: 'pull-request', autoPublish: false,
    })
  })

  it('answers a conflict with the two values that the person saw', async () => {
    open(state({ links: [link({ review: review({
      conflicts: [{ key: 'field:web:name', id: 'web', field: 'name', git: 'Site', app: 'Front' }], totals: { ...review().totals, conflicts: 1 },
    }) })] }))
    expect(await status()).toBe('review')
    fireEvent.click(screen.getByTestId('git-take-app'))
    expect(api.decideGitLink).toHaveBeenCalledWith(REF, 'l', { 'field:web:name': { choice: 'app', seen: { git: 'Site', app: 'Front' } } })
  })

  it('answers all the conflicts at once, each with the values on the screen', async () => {
    const conflicts = ['web', 'bank'].map((id) => ({ key: `field:${id}:name`, id, field: 'name' as const, git: `${id} git`, app: `${id} app` }))
    open(state({ links: [link({ review: review({ conflicts, totals: { ...review().totals, conflicts: 2 } }) })] }))
    fireEvent.click(await screen.findByRole('button', { name: 'gitSync.conflicts.allGit' }))
    expect(api.decideGitLink).toHaveBeenCalledWith(REF, 'l', {
      'field:web:name': { choice: 'git', seen: { git: 'web git', app: 'web app' } }, 'field:bank:name': { choice: 'git', seen: { git: 'bank git', app: 'bank app' } },
    })
  })

  it('deletes what it showed, and nothing that came since', async () => {
    open(state({ links: [link({ review: review({
      gone: [{ key: 'gone:bank', id: 'bank', others: ['web'], count: 1, signature: '1:abc' }], totals: { ...review().totals, gone: 1 },
    }) })] }))
    fireEvent.click(await screen.findByTestId('git-gone-delete'))
    expect(api.decideGitLink).toHaveBeenCalledWith(REF, 'l', { 'gone:bank': { choice: 'delete', seen: { git: '', app: '1:abc' } } })
  })

  it('says that a change waits to be published', async () => {
    open(state({ links: [link({ review: review({ outbound: [{ id: 'web', field: 'name', from: 'Web', to: 'Front' }], totals: { ...review().totals, outbound: 1 } }) })] }))
    expect(await status()).toBe('outbound')
    fireEvent.click(screen.getByTestId('git-publish'))
    expect(api.askGitLink).toHaveBeenCalledWith(REF, 'l', 'publish', undefined)
  })

  it('accepts the rewritten history that it showed, not a later one', async () => {
    open(state({ links: [link({ error: { code: 'history-rewritten', message: 'b'.repeat(40) } })] }))
    expect(await status()).toBe('error')
    fireEvent.click(screen.getByRole('button', { name: 'gitSync.actions.accept' }))
    expect(api.askGitLink).toHaveBeenCalledWith(REF, 'l', 'accept-history', 'b'.repeat(40))
  })

  it('shows the address of the repository, and takes a new one', async () => {
    open(state())
    expect((await screen.findByTestId('git-clone-url')).textContent).toBe('https://bitbucket.org/acme/models.git')
    const save = screen.getByTestId('git-save-address') as HTMLButtonElement
    const type = (value: string) => fireEvent.change(screen.getByTestId('git-address'), { target: { value } })
    type('not an address')
    expect(save.disabled).toBe(true)
    type('https://bitbucket.org/acme/renamed')
    fireEvent.click(save)
    await waitFor(() => expect(api.changeGitLink).toHaveBeenCalledWith(expect.anything(), 'l', { workspace: 'acme', repository: 'renamed' }))
  })

  it('keeps the address that was typed when it is refused', async () => {
    api.changeGitLink.mockRejectedValue(new GitLinkRequestError('other-repository', ''))
    open(state())
    const address = await screen.findByTestId('git-address') as HTMLInputElement
    fireEvent.change(address, { target: { value: 'https://bitbucket.org/acme/other' } })
    fireEvent.click(screen.getByTestId('git-save-address'))
    expect((await screen.findByTestId('git-sync-error')).textContent).toContain('gitSync.errors.other-repository')
    expect(address.value).toBe('https://bitbucket.org/acme/other')
  })

  it('unlinks on the second click', async () => {
    open(state())
    const unlink = await screen.findByTestId('git-unlink')
    fireEvent.click(unlink)
    expect(api.deleteGitLink).not.toHaveBeenCalled()
    fireEvent.click(unlink)
    expect(api.deleteGitLink).toHaveBeenCalledWith(REF, 'l')
  })

  it('leaves a reader without an action', async () => {
    open(state({ mayEdit: false, mayLink: false, links: [link({ review: review({ gone: [{ key: 'gone:bank', id: 'bank', others: [], count: 0, signature: '0:1' }], totals: { ...review().totals, gone: 1 } }) })] }))
    expect((await screen.findByTestId('git-gone-delete') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByTestId('git-unlink')).toBeNull()
  })

  it('shows no form when the server is not ready, or to who may not link', async () => {
    open(state({ links: [], configured: false }))
    expect(await screen.findByText('gitSync.notConfigured')).toBeTruthy()
    expect(screen.queryByTestId('git-link-form')).toBeNull()
    cleanup()
    open(state({ links: [], mayLink: false }))
    expect(await screen.findByText('gitSync.notLinked')).toBeTruthy()
  })
})

describe('gitSync.json', () => {
  const leaves = (tree: object, prefix = ''): Array<[string, string]> => Object.entries(tree).flatMap(([key, value]) =>
    (typeof value === 'object' ? leaves(value as object, `${prefix}${key}.`) : [[`${prefix}${key}`, value as string] as [string, string]]))

  it('names the same texts, with the same values in them, in both languages', () => {
    const [english, french] = [Object.fromEntries(leaves(en)), Object.fromEntries(leaves(fr))]
    expect(Object.keys(french).sort()).toEqual(Object.keys(english).sort())
    const slots = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map(([, name]) => name).sort()
    for (const key of Object.keys(english)) {
      expect(french[key].trim(), key).not.toBe('')
      expect(slots(french[key]), key).toEqual(slots(english[key]))
    }
  })

  it('has a name and a reason for each kind that the server lists', () => {
    const kinds = [...panelSource.matchAll(/^const KINDS = \[(.*)\]$/gm)][0][1].match(/\w+/g)!
    expect(kinds).toHaveLength(8)
    expect(Object.keys(en.gitSync.outside.kinds).sort()).toEqual([...kinds, 'other'].sort())
    expect(Object.keys(en.gitSync.outside.reasons).sort()).toEqual([...kinds, 'other'].sort())
  })

  it('says that a link does not get to the end, and not that it stopped: it goes on trying', async () => {
    open(state({ links: [link({ error: { code: 'stalled', message: 'description of "Bank" changed' } })] }))
    expect(await status()).toBe('stalled')
    const said = screen.getByTestId('git-link-error').textContent
    expect(said).toContain('gitSync.errors.stalled')
    expect(said).toContain('description of "Bank" changed')
    const totals = { ...review().totals, conflicts: 1 }
    for (const [over, expected] of [
      [{ review: review({ totals }) }, 'review'], [{ review: review({ totals }), decided: 1 }, 'stalled'], [{ review: null, linked: false }, 'stalled'],
      [{ review: review({ totals }), error: { code: 'git-access', message: '' } }, 'error'],
    ] as const) {
      cleanup()
      open(state({ links: [link({ error: { code: 'stalled', message: '' }, ...over })] }))
      expect(await status()).toBe(expected)
      expect(screen.getByTestId('git-link-error')).toBeTruthy()
    }
    for (const { gitSync } of [en, fr]) expect(gitSync.status.stalled).toBeTruthy()
  })

  it('has a text for each error of the server', () => {
    const codes = [...errorsSource.slice(0, errorsSource.indexOf('export class')).matchAll(/'([a-z]+(?:-[a-z]+)*)'/g)].map(([, code]) => code)
    expect(codes.length).toBeGreaterThan(10)
    for (const code of codes) expect(Object.keys(en.gitSync.errors)).toContain(code)
  })
})
