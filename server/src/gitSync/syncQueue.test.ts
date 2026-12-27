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


import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitSyncError } from './errors.js'
import { ModelMovedError } from './modelWriter.js'
import { LinkLostError, syncPass, type PassDeps, type PassOutcome } from './syncPass.js'
import { createGitSyncQueue, GIT_SYNC_LEASE_MS, STALLED_AFTER } from './syncQueue.js'

vi.mock('./syncPass.js', async (actual) => ({ ...await actual<object>(), syncPass: vi.fn() }))

afterEach(() => { vi.useRealTimers() })

describe('createGitSyncQueue', () => {
  it('forbids a change of the model as soon as a renewal says that the lease is lost, without waiting for a checkpoint', async () => {
    vi.useFakeTimers()
    let held = true
    const link = { id: 'one', key: { landscapeId: 'l', versionId: 'v' }, attempts: 0 }
    const store = { candidates: async () => [link], claim: async () => link, holds: async () => true, renew: async () => held, release: vi.fn(async () => {}) }
    const seen: string[] = []
    vi.mocked(syncPass).mockImplementation(async (_, { mayChange }: PassDeps) => {
      const may = () => { try { mayChange(); return 'may' } catch { return 'may not' } }
      await vi.advanceTimersByTimeAsync(GIT_SYNC_LEASE_MS)
      seen.push(may())
      held = false
      await vi.advanceTimersByTimeAsync(GIT_SYNC_LEASE_MS)
      seen.push(may())
      return { state: 'synced', again: false }
    })
    const queue = createGitSyncQueue({
      store: store as never, db: { query: async () => ({ rows: [{ root_url: 'automerge:x', status: 'active' }] }) } as never, repo: () => ({}) as never,
      owns: () => true, running: () => true, nudgeImport: () => {},
    })
    expect(await queue.tick()).toBe(1)
    expect(seen).toEqual(['may', 'may not'])
  })

  // REGRESSION: a link that never got to the end started again every 2 seconds for ever, and the screen said nothing.
  describe('runs that start again and again', () => {
    type End = PassOutcome | Error | undefined | 'another server takes the workspace'
    type Asked = { decisions?: object; requests?: object; /** Of a change of the settings, or of another server. */ raised?: number }
    const again: PassOutcome = { state: 'synced', again: true }, done: PassOutcome = { state: 'synced', again: false }, importing: PassOutcome = { state: 'importing', again: true }
    const moved = () => new ModelMovedError('o1', 'description', { name: 'Bank' })
    const times = (count: number, end: End): End[] => Array.from({ length: count }, () => end)
    /** What each run hands back. A link per name of `ends`, all run at each tick. */
    const released = async (ends: Record<string, End[]>, { status = 'active', live = true, asked = () => ({}), warn = () => {} }: { status?: string; live?: boolean; asked?: (tick: number) => Asked; warn?: (line: string) => void } = {}) => {
      let tick = 0
      const links = Object.keys(ends).map((id) => ({ id, key: { landscapeId: 'l', versionId: 'v' }, attempts: 0, generation: '0' }))
      const given: Record<string, Array<{ nextRunMs: number; error?: { code: string; message: string } | null; synced: boolean; counted: boolean }>> = {}
      const store = {
        candidates: async () => links, claim: async (id: string) => {
          const link = links.find((one) => one.id === id)!
          const { decisions = {}, requests = {}, raised = 0 } = asked(tick)
          link.generation = String(Number(link.generation) + 1 + raised)
          return { ...link, decisions, requests }
        }, holds: async () => true, renew: async () => true,
        release: async ({ id }: { id: string }, release: never) => { given[id] = [...given[id] ?? [], release] },
      }
      let ours = true
      vi.mocked(syncPass).mockImplementation(async ({ id }, { mayChange }) => {
        const end = ends[id][tick]
        if (end === 'another server takes the workspace') {
          ours = false
          try { mayChange() } finally { ours = true }
          throw new Error('it had to stop')
        }
        if (end instanceof Error) throw end
        return end!
      })
      const queue = createGitSyncQueue({
        store: store as never, db: { query: async () => ({ rows: [{ root_url: 'automerge:x', status }] }) } as never, repo: () => (live ? {} : null) as never,
        owns: () => ours, running: () => true, nudgeImport: () => {}, warn,
      })
      for (; tick < Object.values(ends)[0].length; tick += 1) await queue.tick()
      return given
    }
    const codes = (releases: Array<{ error?: { code: string } | null }>) => releases.map(({ error }) => error?.code)

    it.each([
      ['a field that moves at each run', moved(), undefined, { code: 'stalled', message: 'description of "Bank" changed while the sync was reading' }, false],
      ['runs that each change something', again, undefined, { code: 'stalled', message: 'each run changes something, and so does the next one' }, true],
      ['a branch that moves at each run', new GitSyncError('git-moved', 'main moved'), undefined, { code: 'git-moved', message: 'main moved' }, false],
      ['a version that is not ready', undefined, 'creating', { code: 'stalled', message: 'the version is not ready' }, false],
    ] as const)('says so, and slows down: %s', async (_, end, status, error, synced) => {
      const { one } = await released({ one: times(STALLED_AFTER + 1, end) }, { status })
      for (const { nextRunMs, error: said } of one.slice(0, STALLED_AFTER - 1)) expect([nextRunMs, said ?? null]).toEqual([2_000, null])
      for (const release of one.slice(STALLED_AFTER - 1)) expect(release).toEqual({ nextRunMs: 60_000, counted: false, synced, error })
      expect(one).toHaveLength(STALLED_AFTER + 1)
    })

    it('takes it back at the first run that gets to the end, and counts from the start', async () => {
      const { one } = await released({ one: [...times(STALLED_AFTER, again), done, ...times(STALLED_AFTER - 1, again)] })
      expect(one[STALLED_AFTER - 1].error?.code).toBe('stalled')
      expect(one[STALLED_AFTER]).toEqual({ nextRunMs: 15_000, counted: false, synced: true, error: null })
      expect(codes(one.slice(STALLED_AFTER + 1))).toEqual(times(STALLED_AFTER - 1, undefined))
    })

    it('does not count what is in between: another reason, an error that the screen shows, another link', async () => {
      const few = STALLED_AFTER - 1
      const { one, two } = await released({
        one: [...times(few, moved()), ...times(few, new GitSyncError('git-moved', 'main')), ...times(few, again), new GitSyncError('git-access', 'no'), ...times(few, again)],
        two: [...times(few * 4 + 1, done)],
      })
      expect(codes(one).filter(Boolean)).toEqual(['git-access'])
      expect(codes(two).filter(Boolean)).toEqual([])
    })

    it('counts each link on its own, and an item like another', async () => {
      // Twenty seconds or so. The number is part of what the screen promises.
      expect(STALLED_AFTER).toBe(10)
      const { one, two } = await released({
        one: times(STALLED_AFTER, again), two: Array.from({ length: STALLED_AFTER }, (_, run) => new ModelMovedError(`o${run}`, run % 2 ? 'name' : 'description')),
      })
      for (const releases of [one, two]) expect(codes(releases)).toEqual([...times(STALLED_AFTER - 1, undefined), 'stalled'])
    })

    it('does not take answers given one after the other for runs that get nowhere', async () => {
      const many = STALLED_AFTER * 2
      const { one } = await released({ one: times(many, again) }, { asked: (tick) => ({ decisions: { [`item ${tick}`]: { choice: 'git' } } }) })
      expect(codes(one).filter(Boolean)).toEqual([])
      const clicks = await released({ one: times(many, again) }, { asked: (tick) => ({ requests: { check: `click ${tick}` } }) })
      expect(codes(clicks.one).filter(Boolean)).toEqual([])
      // One answer that no run can take is another matter.
      const { one: same } = await released({ one: times(STALLED_AFTER, moved()) }, { asked: () => ({ decisions: { item: { choice: 'git' } } }) })
      expect(same.at(-1)!.error?.code).toBe('stalled')
    })

    it('counts from the start after a pause, a change of the settings, or runs of another server', async () => {
      const { one } = await released({ one: times(STALLED_AFTER * 2 - 1, again) }, { asked: (tick) => ({ raised: tick === STALLED_AFTER ? 2 : 0 }) })
      expect(codes(one).map((code, run) => (code ? run + 1 : 0)).filter(Boolean)).toEqual([STALLED_AFTER])
    })

    it('names the item on the screen, and not in the logs', async () => {
      const lines: string[] = []
      await released({ one: times(STALLED_AFTER, moved()) }, { warn: (line) => { lines.push(line) } })
      expect(lines).toEqual(['[git-sync] l/v: stalled: description of o1 changed while the sync was reading'])
    })

    it('says nothing of a long import, of a server that starts, nor of a run that lost its link', async () => {
      const many = STALLED_AFTER * 3
      for (const { one } of [
        await released({ one: times(many, importing) }), await released({ one: times(many, done) }, { live: false }), await released({ one: times(many, new LinkLostError()) }),
        await released({ one: times(many, 'another server takes the workspace') }),
      ]) {
        expect(one).toHaveLength(many)
        expect(codes(one).filter(Boolean)).toEqual([])
      }
    })
  })
})
