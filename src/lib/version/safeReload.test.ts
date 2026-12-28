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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  writeEditsNow: vi.fn(), flush: vi.fn(async () => {}), page: vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true })),
  entities: [] as unknown[], placements: 0, members: 0,
}))
vi.mock('../automerge/bridge', () => ({ writeEditsNow: h.writeEditsNow }))
vi.mock('../automerge/repo', () => ({ repo: { flush: h.flush } }))
vi.mock('../automerge/entityIntents', () => ({
  pendingEntityIntents: { pending: () => h.entities, pendingCount: () => h.entities.length },
}))
vi.mock('../automerge/placementIntents', () => ({ pendingPlacementIntents: { pendingCount: () => h.placements } }))
vi.mock('../automerge/diagramMemberIntents', () => ({ diagramMemberIntents: { pendingCount: () => h.members } }))

import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useDraftsStore } from '../../stores/draftsStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { trackRunningWork } from './runningWork'
import { __forgetRefusalForTest, accept, checkBeforeReload, NOTHING_ACCEPTED, type Accepted } from './safeReload'
import { noteRefusalsSaid, watchRefusedActions } from './refusedActions'
import { watchTyping } from './unsavedText'

describe('checkBeforeReload', () => {
  let stop: () => void
  beforeEach(() => {
    vi.useFakeTimers()
    const stops = [watchTyping(), watchRefusedActions()]
    stop = () => { for (const each of stops) each() }
    __forgetRefusalForTest()
    Object.assign(h, { entities: [], placements: 0, members: 0 })
    h.writeEditsNow.mockReset()
    h.flush.mockReset().mockResolvedValue(undefined)
    h.page.mockReset().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', h.page)
    useAutomergeStatus.setState({ status: 'ready', projectedWorkspace: 'w' })
    useWorkspaceStore.setState({ busy: false, error: null })
    useDraftsStore.setState({ busy: false, error: null })
  })
  afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = '' })

  /** What it answered, or `waiting`, after `ms`. */
  async function answerAfter(ms: number, during?: () => void, accepted?: Accepted) {
    let answer: unknown = 'waiting'
    void checkBeforeReload(accepted).then((check) => { answer = check })
    await vi.advanceTimersByTimeAsync(1)
    during?.()
    await vi.advanceTimersByTimeAsync(ms)
    return answer
  }

  it('all saved: ready, after the last edits were written here and to the server', async () => {
    expect(await answerAfter(200)).toEqual({ kind: 'ready' })
    expect(h.writeEditsNow).toHaveBeenCalledTimes(1)
    expect(h.flush).toHaveBeenCalledTimes(1)
  })

  it('the write starts a save: waits for the server, then ready', async () => {
    h.writeEditsNow.mockImplementation(() => useAutomergeStatus.setState({ status: 'saving' }))
    let answer: unknown = 'waiting'
    void checkBeforeReload().then((check) => { answer = check })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(answer).toBe('waiting')
    useAutomergeStatus.setState({ status: 'ready' })
    await vi.advanceTimersByTimeAsync(200)
    expect(answer).toEqual({ kind: 'ready' })
  })

  it.each(['saving', 'offline', 'error', 'connecting'] as const)('still %s after five seconds: says so, never ready', async (status) => {
    useAutomergeStatus.setState({ status })
    expect(await answerAfter(4_800)).toBe('waiting')
    expect(await answerAfter(5_300)).toEqual({ kind: 'unsaved', count: null, names: [] })
  })

  it('names what waits, each once, three at most, and counts everything', async () => {
    h.entities = ['A', 'B', 'A', 'C', 'D'].map((name) => ({ op: 'upsert', snapshot: { name } }))
    h.entities.push({ op: 'delete' })
    Object.assign(h, { placements: 2, members: 1 })
    expect(await answerAfter(5_300)).toEqual({ kind: 'unsaved', count: 9, names: ['A', 'B', 'C'] })
  })

  it('a journal not empty is not saved, whatever the badge says', async () => {
    h.placements = 1
    expect(await answerAfter(5_300)).toEqual({ kind: 'unsaved', count: 1, names: [] })
  })

  it('a refused write is never ready, although the badge says so', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.writeEditsNow.mockImplementation(() => { throw new Error('refused') })
    expect(await answerAfter(5_300)).toEqual({ kind: 'unsaved', count: null, names: [] })
    expect(h.flush).toHaveBeenCalledTimes(1)
    expect(said).toHaveBeenCalledTimes(1)
    // The scheduler has nothing left to write: the refusal is not forgotten for that.
    h.writeEditsNow.mockReset()
    expect(await answerAfter(300)).toEqual({ kind: 'unsaved', count: null, names: [] })
    said.mockRestore()
  })

  it('a text the user accepts to lose does not hide the rest: edits not confirmed, or no server', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const field = document.querySelector('textarea')!
    field.value = 'draft'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const text = accept(NOTHING_ACCEPTED, { kind: 'text', field, text: 'draft' })
    expect(await answerAfter(200, undefined, text)).toEqual({ kind: 'ready' })
    h.placements = 1
    expect(await answerAfter(5_300, undefined, text)).toEqual({ kind: 'unsaved', count: 1, names: [] })
    h.page.mockRejectedValue(new TypeError('offline'))
    expect(await answerAfter(10, undefined, text)).toEqual({ kind: 'unreachable' })
  })

  it.each([
    ['no answer', () => h.page.mockRejectedValue(new TypeError('offline'))],
    ['an error page', () => h.page.mockResolvedValue({ ok: false })],
  ])('%s from the server: the page could not open again', async (_name, prepare) => {
    prepare()
    expect(await answerAfter(10)).toEqual({ kind: 'unreachable' })
    expect(h.page.mock.calls[0]).toEqual(['/', expect.objectContaining({ cache: 'no-store' })])
    expect(h.writeEditsNow).toHaveBeenCalledTimes(1)
    expect(h.flush).toHaveBeenCalledTimes(1)
  })

  it('a text not sent stops everything, before and during the wait', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const field = document.querySelector('textarea')!
    const type = () => { field.value = 'draft'; field.dispatchEvent(new Event('input', { bubbles: true })) }
    type()
    expect(await answerAfter(10)).toEqual({ kind: 'text', field, text: 'draft' })
    field.value = ''
    useAutomergeStatus.setState({ status: 'saving' })
    expect(await answerAfter(5_300, type)).toEqual({ kind: 'text', field, text: 'draft' })
  })

  it('unconfirmed edits accepted: written here first, then ready, unless the page could not open again', async () => {
    h.placements = 1
    const told = accept(NOTHING_ACCEPTED, { kind: 'unsaved', count: 1, names: [] })
    expect(await answerAfter(10, undefined, told)).toEqual({ kind: 'ready' })
    expect(h.writeEditsNow).toHaveBeenCalledTimes(1)
    expect(h.flush).toHaveBeenCalledTimes(1)
    h.page.mockRejectedValue(new TypeError('offline'))
    expect(await answerAfter(10, undefined, told)).toEqual({ kind: 'unreachable' })
  })

  it('accepts only what was said: more edits, a new text or a running action are said in turn', async () => {
    h.placements = 3
    const two = accept(NOTHING_ACCEPTED, { kind: 'unsaved', count: 2, names: [] })
    expect(await answerAfter(10, undefined, two)).toEqual({ kind: 'unsaved', count: 3, names: [] })
    const three = accept(two, { kind: 'unsaved', count: 3, names: [] })
    useWorkspaceStore.setState({ busy: true })
    expect(await answerAfter(5_300, undefined, three)).toEqual({ kind: 'working' })
    const running = accept(three, { kind: 'working' })
    document.body.innerHTML = '<textarea></textarea><textarea></textarea>'
    const [one, other] = [...document.querySelectorAll('textarea')]
    for (const [field, value] of [[one!, 'first'], [other!, 'second']] as const) {
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    expect(await answerAfter(10, undefined, running)).toEqual({ kind: 'text', field: one, text: 'first' })
    const first = accept(running, { kind: 'text', field: one!, text: 'first' })
    expect(await answerAfter(10, undefined, first)).toEqual({ kind: 'text', field: other, text: 'second' })
    expect(await answerAfter(10, undefined, accept(first, { kind: 'text', field: other!, text: 'second' }))).toEqual({ kind: 'ready' })
  })

  it('unconfirmed edits accepted, then something refused: said, and only once', async () => {
    h.placements = 2
    const two = accept(NOTHING_ACCEPTED, { kind: 'unsaved', count: 2, names: [] })
    const unsaved = { kind: 'unsaved', count: 2, names: [] }
    useWorkspaceStore.setState({ busy: true })
    expect(await answerAfter(300, () => useWorkspaceStore.setState({ busy: false, error: 'refused' }), two)).toEqual({ ...unsaved, refused: true })
    noteRefusalsSaid() // the notice shows it
    expect(await answerAfter(300, undefined, two)).toEqual({ kind: 'ready' })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.writeEditsNow.mockImplementationOnce(() => { throw new Error('refused') })
    expect(await answerAfter(300, undefined, two)).toEqual(unsaved)
    expect(await answerAfter(300, undefined, two)).toEqual({ kind: 'ready' })
    said.mockRestore()
  })

  it('a running action accepted does not hide edits not confirmed', async () => {
    useWorkspaceStore.setState({ busy: true })
    h.placements = 1
    expect(await answerAfter(5_300, undefined, accept(NOTHING_ACCEPTED, { kind: 'working' }))).toEqual({ kind: 'unsaved', count: 1, names: [] })
  })

  it('an unknown number accepted: a number that appears is said', async () => {
    useAutomergeStatus.setState({ status: 'saving' })
    const unknown = accept(NOTHING_ACCEPTED, { kind: 'unsaved', count: null, names: [] })
    expect(await answerAfter(10, undefined, unknown)).toEqual({ kind: 'ready' })
    h.placements = 1
    expect(await answerAfter(10, undefined, unknown)).toEqual({ kind: 'unsaved', count: 1, names: [] })
  })

  it('an import still running is waited for, then said; its end, well or not, frees the reload', async () => {
    // Between two workspaces, as an import into a new landscape is.
    useAutomergeStatus.setState({ status: 'connecting', projectedWorkspace: null })
    let fail!: (error: Error) => void
    trackRunningWork(new Promise((_resolve, reject) => { fail = reject }))
    expect(await answerAfter(4_800)).toBe('waiting')
    expect(await answerAfter(5_300)).toEqual({ kind: 'working' })
    fail(new Error('no'))
    expect(await answerAfter(200)).toEqual({ kind: 'ready' })
  })

  type Store = { busy: boolean; error?: string }
  it.each([
    ['landscape', (state: Store) => useWorkspaceStore.setState(state)],
    ['draft', (state: Store) => useDraftsStore.setState(state)],
  ])('a %s being changed is waited for; refused, it is not saved', async (_name, set) => {
    set({ busy: true })
    expect(await answerAfter(5_300)).toEqual({ kind: 'working' })
    expect(await answerAfter(200, () => set({ busy: false }))).toEqual({ kind: 'ready' })
    set({ busy: true })
    expect(await answerAfter(200, () => set({ busy: false, error: 'refused' }))).toEqual({ kind: 'unsaved', count: 0, names: [], refused: true })
    // Said once by the notice: an old error does not hold the page.
    noteRefusalsSaid()
    expect(await answerAfter(200)).toEqual({ kind: 'ready' })
  })

  it('a field that saves when it is left does it first', async () => {
    document.body.innerHTML = '<textarea></textarea>'
    const field = document.querySelector('textarea')!
    field.addEventListener('blur', () => field.remove())
    field.focus()
    field.value = 'New name'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    expect(await answerAfter(200)).toEqual({ kind: 'ready' })
  })

  it('a local save that never ends does not hold the answer for ever', async () => {
    h.flush.mockReturnValue(new Promise(() => {}))
    expect(await answerAfter(5_300)).toEqual({ kind: 'ready' })
  })

  it.each(['connecting', 'error', 'saving'] as const)('no workspace open on this page (%s): nothing to wait for', async (status) => {
    useAutomergeStatus.setState({ status, projectedWorkspace: null })
    expect(await answerAfter(200)).toEqual({ kind: 'ready' })
  })

  it('no workspace open, but edits in its journal: they count', async () => {
    useAutomergeStatus.setState({ status: 'error', projectedWorkspace: null })
    h.placements = 1
    expect(await answerAfter(5_300)).toEqual({ kind: 'unsaved', count: 1, names: [] })
  })
})
