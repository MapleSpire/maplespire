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
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({ write: vi.fn(), flush: vi.fn(async () => {}), entities: [] as unknown[], page: true, pageDelay: 0 }))
vi.mock('../../lib/automerge/bridge', () => ({ writeEditsNow: h.write, isRegistrySummaryOnlyActive: () => false }))
vi.mock('../../lib/automerge/repo', () => ({ repo: { flush: h.flush } }))
vi.mock('../../lib/automerge/entityIntents', () => ({ pendingEntityIntents: { pending: () => h.entities, pendingCount: () => h.entities.length } }))
vi.mock('../../lib/automerge/placementIntents', () => ({ pendingPlacementIntents: { pendingCount: () => 0 } }))
vi.mock('../../lib/automerge/diagramMemberIntents', () => ({ diagramMemberIntents: { pendingCount: () => 0 } }))
import '../../lib/i18n'
import { NewVersionBarNotice, NewVersionStrip } from './NewVersionNotice'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useDraftsStore } from '../../stores/draftsStore'
import { useNewVersionStore } from '../../stores/newVersionStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { trackRunningWork, isWorkRunning } from '../../lib/version/runningWork'
import { __forgetRefusalForTest, checkBeforeReload, type Accepted } from '../../lib/version/safeReload'
import { startVersionWatch } from '../../lib/version/versionWatch'
import { watchRefusedActions } from '../../lib/version/refusedActions'
import { watchTyping } from '../../lib/version/unsavedText'
const reload = vi.fn()
let stop = () => {}
const step = () => screen.queryByTestId('new-version-notice')?.getAttribute('data-step') ?? null
const after = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const press = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)) })
const draft = (text: string) => { const f = document.createElement('textarea'); document.body.append(f); f.value = text; f.dispatchEvent(new Event('input', { bubbles: true })); return f }

/** The dialogue of the notice, step by step: including the cases found or proved missing later. */
beforeEach(() => {
  vi.useFakeTimers(); __forgetRefusalForTest(); reload.mockReset(); h.write.mockReset(); h.flush.mockReset().mockResolvedValue(undefined); h.entities = []; h.page = true; h.pageDelay = 0
  vi.stubGlobal('location', { ...window.location, pathname: '/app', reload })
  vi.stubGlobal('fetch', () => new Promise((r) => { setTimeout(() => r({ ok: h.page }), h.pageDelay) }))
  const stops = [watchTyping(), watchRefusedActions()]
  stop = () => { for (const each of stops) each() }
  useNewVersionStore.setState({ available: true, later: false, step: { kind: 'news' }, barMounted: false })
  useAutomergeStatus.setState({ status: 'ready', projectedWorkspace: 'w', workspaceContractStale: false })
  useWorkspaceStore.setState({ busy: false, error: null }); useDraftsStore.setState({ busy: false, error: null })
})
afterEach(() => { stop(); cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.innerHTML = '' })
const run = async (ms: number, accepted?: Accepted) => { let out: unknown = 'waiting'; void checkBeforeReload(accepted).then((c) => { out = c }); await vi.advanceTimersByTimeAsync(ms); return out }
/** A rename sent when its field is left, refused with `message` as the store does it. */
const renameOnBlur = (message: string) => {
  const f = draft('New name')
  f.addEventListener('blur', () => { f.remove(); useWorkspaceStore.setState({ busy: true, error: null }); setTimeout(() => useWorkspaceStore.setState({ busy: false, error: message }), 300) })
  f.focus()
}

it('a rename refused on blur is said', async () => { renameOnBlur('boom'); expect(await run(5_300)).toMatchObject({ kind: 'unsaved' }) })

it('refused with the SAME message as an earlier error', async () => { useWorkspaceStore.setState({ error: 'boom' }); renameOnBlur('boom'); expect(await run(5_300)).toMatchObject({ kind: 'unsaved' }) })

it('a stale landscape error hides a draft action refused now', async () => {
  useWorkspaceStore.setState({ error: 'old' }); useDraftsStore.setState({ busy: true })
  setTimeout(() => useDraftsStore.setState({ busy: false, error: 'refused' }), 300)
  expect(await run(5_300)).toMatchObject({ kind: 'unsaved' })
})

it('two drafts, one named: giving it up says the other', async () => {
  render(<NewVersionStrip />); draft('first'); draft('second')
  await press('new-version-reload'); await after(300)
  expect(screen.getByTestId('new-version-notice').textContent).toContain('first')
  await press('new-version-reload-anyway'); await after(300)
  expect(reload).not.toHaveBeenCalled()
})

it('working given up, edits unconfirmed: said before the reload', async () => {
  render(<NewVersionStrip />); h.entities = [{ op: 'upsert', snapshot: { name: 'Orders' } }]
  let end!: () => void; trackRunningWork(new Promise<void>((r) => { end = r }))
  await press('new-version-reload'); await after(5_300)
  const first = step()
  await press('new-version-reload-anyway'); await after(300); end()
  expect({ first, reloads: reload.mock.calls.length }).toEqual({ first: 'working', reloads: 0 })
})

it('unconfirmed given up, then a text typed since: said', async () => {
  render(<NewVersionStrip />); h.entities = [{ op: 'upsert', snapshot: { name: 'Orders' } }]
  await press('new-version-reload'); await after(5_300); expect(step()).toBe('unsaved')
  draft('typed since')
  await press('new-version-reload-anyway'); await after(300)
  expect(reload).not.toHaveBeenCalled()
})

it('the whole check stays within 5.2 s: slow page, slow flush, unsaved', async () => {
  h.pageDelay = 4_000; h.flush.mockReturnValue(new Promise(() => {})); useAutomergeStatus.setState({ status: 'saving' })
  expect(await run(5_200)).toMatchObject({ kind: 'unsaved' })
})

it('two works, one ends: still running; failure counted once', async () => {
  let a!: () => void; let b!: (e: Error) => void
  trackRunningWork(new Promise<void>((r) => { a = r })); trackRunningWork(new Promise((_, j) => { b = j }))
  a(); await vi.advanceTimersByTimeAsync(0); expect(isWorkRunning()).toBe(true)
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  b(new Error('x')); await vi.advanceTimersByTimeAsync(0); expect(isWorkRunning()).toBe(false)
  expect(said).toHaveBeenCalledTimes(1)
  said.mockRestore()
})

it('focus: moves to the answer, but not out of a field focused meanwhile; survives strip to bar', async () => {
  const view = render(<NewVersionStrip />); useAutomergeStatus.setState({ status: 'saving' })
  await press('new-version-reload'); await after(300)
  const f = document.createElement('input'); document.body.append(f); f.focus()
  await after(5_300); expect(step()).toBe('unsaved'); expect(document.activeElement).toBe(f)
  f.blur(); await press('new-version-back'); await press('new-version-reload'); await after(300)
  view.rerender(<><NewVersionStrip /><NewVersionBarNotice /></>)
  await after(5_300)
  expect(screen.getAllByTestId('new-version-notice')).toHaveLength(1)
  expect(document.activeElement).toBe(screen.getByTestId('new-version-back'))
})

it('back-off: 30 fruitless rounds, then five minutes; the count restarts once up to date', async () => {
  const OLD = 'a'.repeat(16), NEW = 'b'.repeat(16); let now = NEW; const at: number[] = []
  const w = startVersionWatch({ own: OLD, readClient: async () => now, readServer: async () => { at.push(performance.now()); return null }, online: () => true, onChange: vi.fn() })
  const t0 = performance.now(); await vi.advanceTimersByTimeAsync(1_800_000)
  const rounds = [...new Set(at.map((t) => Math.round((t - t0) / 1000)))]
  expect(rounds.slice(0, 3)).toEqual([0, 20, 40]); expect(rounds[29]).toBe(580); expect(rounds[30]).toBe(880)
  now = OLD; await vi.advanceTimersByTimeAsync(300_000); now = NEW; at.length = 0
  await vi.advanceTimersByTimeAsync(301_000); const n = at.length; await vi.advanceTimersByTimeAsync(41_000); w.stop()
  expect(at.length).toBeGreaterThan(n + 3)
})

it('all of it accepted: the local save is still waited for', async () => {
  h.flush.mockReturnValue(new Promise((r) => { setTimeout(r, 2_000) }))
  let out: unknown = 'waiting'; void checkBeforeReload({ texts: [], working: true, unsaved: 9 }).then((c) => { out = c })
  await vi.advanceTimersByTimeAsync(1_500); expect(out).toBe('waiting')
  await vi.advanceTimersByTimeAsync(700); expect(out).toEqual({ kind: 'ready' })
})

it('asked again after a withdrawal: the answer to the first question reloads nothing', async () => {
  render(<NewVersionStrip />); useAutomergeStatus.setState({ status: 'saving' })
  await press('new-version-reload'); await after(4_000)
  act(() => { useNewVersionStore.getState().setAvailable(false); useNewVersionStore.getState().setAvailable(true) })
  await press('new-version-reload'); await after(1_500)
  expect(step()).toBe('saving')
  await after(4_000); expect(step()).toBe('unsaved')
})

it('« Reload anyway » over a running action reloads', async () => {
  render(<NewVersionStrip />); let end!: () => void; trackRunningWork(new Promise<void>((r) => { end = r }))
  await press('new-version-reload'); await after(5_300); expect(step()).toBe('working')
  await press('new-version-reload-anyway'); await after(300); end()
  expect(reload).toHaveBeenCalledTimes(1)
})

it('silent under the tool bar too while the workspace asks for a reload', () => {
  render(<><NewVersionStrip /><NewVersionBarNotice /></>); expect(step()).toBe('news')
  act(() => useAutomergeStatus.setState({ workspaceContractStale: true })); expect(step()).toBeNull()
})

const orders = { op: 'upsert', snapshot: { name: 'Orders' } }
const toUnsaved = async () => { render(<NewVersionStrip />); await press('new-version-reload'); await after(5_300); expect(step()).toBe('unsaved') }
const anyway = async (ms = 300) => { await press('new-version-reload-anyway'); await after(ms) }

it('one edit announced, accepted, nothing new: reloads', async () => { h.entities = [orders]; await toUnsaved(); await anyway(); expect(reload).toHaveBeenCalledTimes(1) })

it('edits accepted, then a write is REFUSED in that check', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.entities = [orders]; await toUnsaved()
  h.write.mockImplementation(() => { throw new Error('refused') })
  await anyway(); expect(reload).not.toHaveBeenCalled()
})

it('edits accepted, then a rename is refused in that check', async () => {
  h.entities = [orders]; await toUnsaved(); renameOnBlur('boom'); await anyway(5_300); expect(reload).not.toHaveBeenCalled()
  expect(screen.getByTestId('new-version-notice').textContent).toContain('refused an action you made')
})

it('a rename refused between the press of the mouse and the click', async () => {
  render(<NewVersionStrip />); renameOnBlur('boom')
  act(() => (document.activeElement as HTMLElement).blur()); await after(400)
  await press('new-version-reload'); await after(5_300); expect(reload).not.toHaveBeenCalled()
})

it('a rename still running after 5 s, refused while « working » is on screen', async () => {
  render(<NewVersionStrip />); useWorkspaceStore.setState({ busy: true })
  await press('new-version-reload'); await after(5_300); expect(step()).toBe('working')
  act(() => useWorkspaceStore.setState({ busy: false, error: 'boom' }))
  await anyway(); expect(reload).not.toHaveBeenCalled()
})

it('a text accepted, then lengthened', async () => {
  render(<NewVersionStrip />); const f = draft('first'); await press('new-version-reload'); await after(300)
  f.value = 'first and more'; f.dispatchEvent(new Event('input', { bubbles: true }))
  await anyway(); expect(reload).not.toHaveBeenCalled(); expect(step()).toBe('text')
})

it('everything accepted, a text typed in the last wait', async () => {
  h.entities = [orders]; await toUnsaved(); h.pageDelay = 2_000
  await press('new-version-reload-anyway'); await after(1_000); draft('late'); await after(1_500)
  expect(reload).not.toHaveBeenCalled()
})

it('an unknown number accepted, then a rename refused', async () => {
  useAutomergeStatus.setState({ status: 'saving' }); await toUnsaved(); useAutomergeStatus.setState({ status: 'ready' })
  renameOnBlur('boom'); await anyway(5_300); expect(reload).not.toHaveBeenCalled()
})

it('an old error touched by an unrelated change is not a new failure', async () => {
  useWorkspaceStore.setState({ error: 'old' })
  setTimeout(() => useWorkspaceStore.setState({ loading: true }), 100)
  expect(await run(5_300)).toEqual({ kind: 'ready' })
})

it('a text accepted, another typed during that check', async () => {
  render(<NewVersionStrip />); draft('first'); await press('new-version-reload'); await after(300); h.pageDelay = 2_000
  await press('new-version-reload-anyway'); await after(1_000); draft('late'); await after(1_500)
  expect(reload).not.toHaveBeenCalled(); expect(screen.getByTestId('new-version-notice').textContent).toContain('late')
})

it('a refusal made good since, or a list that could not be read, holds nothing', async () => {
  const set = (state: { busy?: boolean; error: string | null }) => useWorkspaceStore.setState(state)
  set({ busy: true, error: null }); set({ busy: false, error: 'refused' })
  set({ busy: true, error: null }); set({ busy: false, error: null })
  set({ error: 'the list' })
  expect(await run(300)).toEqual({ kind: 'ready' })
})

it('leaving the page stops listening, and forgets', async () => {
  useDraftsStore.setState({ busy: true }); useDraftsStore.setState({ busy: false, error: 'refused' })
  stop()
  useWorkspaceStore.setState({ busy: true }); useWorkspaceStore.setState({ busy: false, error: 'refused' })
  useDraftsStore.setState({ busy: true, error: null }); useDraftsStore.setState({ busy: false, error: 'refused' })
  expect(await run(300)).toEqual({ kind: 'ready' })
})

const act1 = (store: typeof useWorkspaceStore | typeof useDraftsStore, error: string | null) => act(() => {
  (store as typeof useDraftsStore).setState({ busy: true, error: null });
  (store as typeof useDraftsStore).setState({ busy: false, error })
})

it('a refused write said and accepted, then ANOTHER write refused in that check', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.write.mockImplementation(() => { throw new Error('refused') })
  await toUnsaved()
  await anyway()
  expect(reload).not.toHaveBeenCalled()
})

it('a refused write said and accepted, nothing more refused: reloads', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.write.mockImplementationOnce(() => { throw new Error('refused') })
  await toUnsaved(); await anyway()
  expect(reload).toHaveBeenCalledTimes(1)
})

it('the answer that told a refusal was dropped (news withdrawn): told the next time', async () => {
  render(<NewVersionStrip />); useAutomergeStatus.setState({ status: 'saving' })
  act1(useWorkspaceStore, 'boom')
  await press('new-version-reload'); await after(1_000)
  act(() => { useNewVersionStore.getState().setAvailable(false); useNewVersionStore.getState().setAvailable(true) })
  await after(5_300); expect(step()).toBe('news')
  useAutomergeStatus.setState({ status: 'ready' })
  await press('new-version-reload'); await after(300)
  expect(reload).not.toHaveBeenCalled()
})

it('a landscape refused, a draft succeeds: still said', async () => {
  render(<NewVersionStrip />); act1(useWorkspaceStore, 'boom'); act1(useDraftsStore, null)
  await press('new-version-reload'); await after(300)
  expect(reload).not.toHaveBeenCalled(); expect(step()).toBe('unsaved')
})

it('refused, but a text is said first: the refusal is said after it', async () => {
  render(<NewVersionStrip />); act1(useWorkspaceStore, 'boom'); draft('first')
  await press('new-version-reload'); await after(300); expect(step()).toBe('text')
  await anyway(); expect(step()).toBe('unsaved'); expect(reload).not.toHaveBeenCalled()
  await anyway(); expect(reload).toHaveBeenCalledTimes(1)
})

it('« Wait » after a refused action: the next reload goes through (told once)', async () => {
  render(<NewVersionStrip />); act1(useDraftsStore, 'boom')
  await press('new-version-reload'); await after(300); expect(step()).toBe('unsaved')
  await press('new-version-back'); await press('new-version-reload'); await after(300)
  expect(reload).toHaveBeenCalledTimes(1)
})

it('only a refusal was said: edits not confirmed since are still waited for, then said', async () => {
  render(<NewVersionStrip />); act1(useWorkspaceStore, 'boom')
  await press('new-version-reload'); await after(300); expect(step()).toBe('unsaved')
  act(() => useAutomergeStatus.setState({ status: 'saving' }))
  await anyway(); expect(step()).toBe('saving')
  await after(5_000); expect(step()).toBe('unsaved'); expect(reload).not.toHaveBeenCalled()
})

it('the same with an edit the journals count', async () => {
  render(<NewVersionStrip />); act1(useWorkspaceStore, 'boom')
  await press('new-version-reload'); await after(300); h.entities = [orders]
  await anyway(5_300); expect(reload).not.toHaveBeenCalled(); expect(step()).toBe('unsaved')
})

it('a refused action AND a refused write: both are said', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.write.mockImplementationOnce(() => { throw new Error('refused') })
  render(<NewVersionStrip />); act1(useWorkspaceStore, 'boom')
  await press('new-version-reload'); await after(300)
  const text = screen.getByTestId('new-version-notice').textContent
  expect(text).toContain('refused an action you made'); expect(text).toContain('not confirmed your latest changes')
})
