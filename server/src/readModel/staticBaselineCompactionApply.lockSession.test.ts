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
 * the static-plane ageing work step 4 — the hand-back of the pass's lock session, on a fake pool
 * (QA lens mutant M12, correctness lens B1): a session whose acquisition
 * answered nothing or threw is DESTROYED, whatever was held before it; a
 * definite refusal hands it back clean.
 */
import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import type { Repo } from '@automerge/automerge-repo'
import { applyStaticBaselineCompaction } from './staticBaselineCompactionApply.js'

type Answer = boolean | undefined | 'throw'

function fakePool(answers: Answer[]) {
  const released: Array<Error | boolean | undefined> = []
  const unlocked: unknown[] = []
  let call = 0
  const db = {
    query: async (sql: string) => {
      // A fold is owed, so `recoverOnly` goes on to the locks.
      if (sql.includes('read_model_static_baseline_folds')) return { rows: [{ fold_id: 'f1' }] }
      return { rows: [] }
    },
    connect: async () => ({
      on: () => undefined,
      off: () => undefined,
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('pg_try_advisory_lock')) {
          const answer = answers[call++]
          if (answer === 'throw') throw new Error('pg_try_advisory_lock did not answer within the ceiling')
          return { rows: answer === undefined ? [] : [{ locked: answer }] }
        }
        if (sql.includes('pg_advisory_unlock')) {
          unlocked.push(params?.[0])
          return { rows: [{ unlocked: true }] }
        }
        return { rows: [] }
      },
      release: (error?: Error | boolean) => { released.push(error) },
    }),
  } as unknown as Pool
  return { db, released, unlocked }
}

const run = (db: Pool) => applyStaticBaselineCompaction({
  db, storage: {} as never, repo: {} as Repo, workspace: { landscapeId: 'l', versionId: 'v' },
  staticFence: () => (() => (async () => undefined) as never) as never, recoverOnly: true, release: async () => false,
})

describe('the lock session of the static baseline compaction pass', () => {
  it('an acquisition that answered nothing (unknown) DESTROYS the session', async () => {
    const { db, released } = fakePool([undefined])
    // Not `contended`: nobody is known to hold the key (correctness lens, round 2).
    expect((await run(db)).outcome).toBe('inconclusive')
    expect(released).toHaveLength(1)
    expect(released[0]).toBeInstanceOf(Error)
  })

  it('a key held, then an acquisition that THREW (a ceiling that did not cancel its query): destroyed, never handed back after the unlocks', async () => {
    const { db, released, unlocked } = fakePool([true, 'throw'])
    await expect(run(db)).rejects.toThrow(/ceiling/)
    expect(released).toHaveLength(1)
    expect(released[0]).toBeInstanceOf(Error)
    expect(unlocked, 'the destroy returns every key; no unlock is trusted').toEqual([])
  })

  it('control: a definite refusal on the first key hands the session back clean', async () => {
    const { db, released } = fakePool([false])
    expect((await run(db)).outcome).toBe('contended')
    expect(released).toEqual([undefined])
  })

  it('control: a key held, then a definite refusal: unlocked, and handed back clean', async () => {
    const { db, released, unlocked } = fakePool([true, false])
    expect((await run(db)).outcome).toBe('contended')
    expect(unlocked).toHaveLength(1)
    expect(released).toEqual([undefined])
  })

  it('QA5-L1 the session emitted an error, then a key was refused: destroyed, no unlock trusted', async () => {
    const released: Array<Error | boolean | undefined> = []
    const unlocked: unknown[] = []
    let onError: ((error: Error) => void) | undefined
    let call = 0
    const db = {
      query: async (sql: string) => (sql.includes('read_model_static_baseline_folds') ? { rows: [{ fold_id: 'f1' }] } : { rows: [] }),
      connect: async () => ({
        on: (_event: string, handler: (error: Error) => void) => { onError = handler },
        off: () => undefined,
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('pg_try_advisory_lock')) {
            call += 1
            if (call === 2) { onError?.(new Error('session lost')); return { rows: [{ locked: false }] } }
            return { rows: [{ locked: true }] }
          }
          if (sql.includes('pg_advisory_unlock')) { unlocked.push(params?.[0]); return { rows: [{ unlocked: true }] } }
          return { rows: [] }
        },
        release: (error?: Error | boolean) => { released.push(error) },
      }),
    } as unknown as Pool
    expect((await run(db)).outcome).toBe('contended')
    expect(released).toHaveLength(1)
    expect(released[0]).toBeInstanceOf(Error)
    expect(unlocked).toEqual([])
  })

  it('correctness lens, round 2: the session lost AFTER every key was granted: nothing more is written (inconclusive), and it is destroyed', async () => {
    const released: Array<Error | boolean | undefined> = []
    let onError: ((error: Error) => void) | undefined
    let call = 0
    const db = {
      query: async (sql: string) => (sql.includes('read_model_static_baseline_folds') ? { rows: [{ fold_id: 'f1' }] } : { rows: [] }),
      connect: async () => ({
        on: (_event: string, handler: (error: Error) => void) => { onError = handler },
        off: () => undefined,
        query: async (sql: string) => {
          if (sql.includes('pg_try_advisory_lock')) {
            call += 1
            // The fourth key is granted, then the backend dies.
            if (call === 4) setImmediate(() => onError?.(new Error('terminating connection due to administrator command')))
            return { rows: [{ locked: true }] }
          }
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
          return { rows: [] }
        },
        release: (error?: Error | boolean) => { released.push(error) },
      }),
    } as unknown as Pool
    let lifecycleTaken = 0
    const lockDb = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes('pg_try_advisory_lock')) {
            lifecycleTaken += 1
            await new Promise((resolve) => setImmediate(resolve))
            return { rows: [{ locked: true, pid: 7 }] }
          }
          return { rows: [{ unlocked: true, pid: 7 }] }
        },
        release: () => undefined,
      }),
    } as unknown as Pool
    let metaRead = false
    const repo = { find: () => { metaRead = true; throw new Error('the ModelMeta must not be read') } } as unknown as Repo
    const result = await applyStaticBaselineCompaction({
      db, lockDb, storage: {} as never, repo, workspace: { landscapeId: 'l', versionId: 'v' },
      staticFence: () => (() => (async () => undefined) as never) as never, recoverOnly: true, release: async () => false,
    })
    expect(lifecycleTaken, 'control: the lifecycle lock was taken, so the work ran').toBe(1)
    expect(result.outcome).toBe('inconclusive')
    expect(result.reason).toMatch(/lock session was lost before the ModelMeta change/)
    expect(metaRead).toBe(false)
    expect(released).toHaveLength(1)
    expect(released[0]).toBeInstanceOf(Error)
  })

  it('correctness lens, round 3: the session lost WHILE the ModelMeta resolves: the ModelMeta is not changed (inconclusive)', async () => {
    const released: Array<Error | boolean | undefined> = []
    let onError: ((error: Error) => void) | undefined
    const db = {
      query: async (sql: string) => (sql.includes('read_model_static_baseline_folds')
        ? { rows: [{ fold_id: 'f1', journal: { metaUrl: 'automerge:meta' } }] }
        : { rows: [] }),
      connect: async () => ({
        on: (_event: string, handler: (error: Error) => void) => { onError = handler },
        off: () => undefined,
        query: async (sql: string) => {
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] }
          if (sql.includes('pg_advisory_unlock')) return { rows: [{ unlocked: true }] }
          return { rows: [] }
        },
        release: (error?: Error | boolean) => { released.push(error) },
      }),
    } as unknown as Pool
    const lockDb = {
      connect: async () => ({
        query: async (sql: string) => (sql.includes('pg_try_advisory_lock')
          ? { rows: [{ locked: true, pid: 7 }] }
          : { rows: [{ unlocked: true, pid: 7 }] }),
        release: () => undefined,
      }),
    } as unknown as Pool
    let found = 0
    let changed = false
    const repo = {
      // the memory bound reads the cache once, to release a ModelMeta it made resident.
      handles: {},
      find: async () => {
        found += 1
        // The backend dies while the ModelMeta is being resolved.
        onError?.(new Error('terminating connection due to administrator command'))
        return { state: 'ready', documentId: 'meta', change: () => { changed = true } }
      },
    } as unknown as Repo
    const result = await applyStaticBaselineCompaction({
      db, lockDb, storage: {} as never, repo, workspace: { landscapeId: 'l', versionId: 'v' },
      staticFence: () => (() => (async () => undefined) as never) as never, recoverOnly: true, release: async () => false,
    })
    expect(found, 'control: the ModelMeta was resolved, so the first check passed').toBe(1)
    expect(result.outcome).toBe('inconclusive')
    expect(changed, 'no ModelMeta change after the loss').toBe(false)
    expect(released[0]).toBeInstanceOf(Error)
  })

  it('QA5-L2 the lifecycle lock is taken on `lockDb`, not on `db`', async () => {
    const { db } = fakePool([true, true, true, true])
    let lockDbConnects = 0
    const lockDb = { connect: async () => { lockDbConnects += 1; throw new Error('lockDb unreachable') } } as unknown as Pool
    const result = await applyStaticBaselineCompaction({
      db, lockDb, storage: {} as never, repo: {} as Repo, workspace: { landscapeId: 'l', versionId: 'v' },
      staticFence: () => (() => (async () => undefined) as never) as never, recoverOnly: true, release: async () => false,
    })
    expect(lockDbConnects).toBe(1)
    expect(result.outcome).toBe('contended')
  })
})
