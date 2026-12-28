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
 * The queue that seeds a test's workspace, and the refusal it stands in front
 * of: without the queue, the application's refusal is still there.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StorageAdapterInterface, StorageKey } from '@automerge/automerge-repo'
import { describe, expect, it, vi } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { StoragePoolExhaustedError } from '../automergeStorageErrors.js'
import { PerformanceSeedPlan } from '../performanceSeed/generator.js'
import { TEST_PERFORMANCE_SEED_SCALE } from '../performanceSeed/types.js'
import { createSeededWorkspaceRoot, queueWrites } from './seededWorkspace.js'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const GATE_WAIT_MS = 20

/** The real adapter, its default four writes at once, on a database whose
 * statements all wait for `answer()`. */
function heldDatabase() {
  let answer = () => {}
  const answered = new Promise<void>((resolve) => { answer = resolve })
  let borrowed = 0
  const db = {
    options: { max: 5 },
    connect: async () => {
      borrowed += 1
      return {
        query: async () => { await answered; return { rows: [{}], rowCount: 1 } },
        release: () => {}, on: () => {}, off: () => {}, once: () => {}, removeListener: () => {},
      }
    },
  }
  const adapter = new PostgresStorageAdapter({ db: db as never, dbConcurrencyWaitMs: GATE_WAIT_MS })
  return { adapter, answer, borrowed: () => borrowed }
}

const save8 = (storage: StorageAdapterInterface) => Array.from({ length: 8 }, (_, n) =>
  storage.save(['2iagHJ2SQxAUTdyd7vG3LAaTicun', 'incremental', `hash-${n}`] as StorageKey, new Uint8Array([n]))
    .then(() => 'written', (error: unknown) => error))

describe('queueWrites', () => {
  it('control: without it, the adapter refuses the writes that find no place in time', async () => {
    const { adapter, answer } = heldDatabase()
    const writes = save8(adapter)
    const refused = await Promise.all(writes.slice(4))
    for (const error of refused) {
      expect(error).toBeInstanceOf(StoragePoolExhaustedError)
      expect((error as StoragePoolExhaustedError).reason).toBe('queue-timeout')
    }
    answer()
    expect(await Promise.all(writes.slice(0, 4))).toEqual(Array(4).fill('written'))
    adapter.close()
  })

  it('with it, the same writes wait as long as it takes and are all written', async () => {
    const { adapter, answer, borrowed } = heldDatabase()
    vi.useFakeTimers()
    let writes: ReturnType<typeof save8>
    try {
      writes = save8(queueWrites(adapter))
      await vi.advanceTimersByTimeAsync(600_000)
    } finally {
      vi.useRealTimers()
    }
    expect(borrowed()).toBe(4)
    answer()
    expect(await Promise.all(writes)).toEqual(Array(8).fill('written'))
    expect(borrowed()).toBe(8)
    adapter.close()
  })

  it('gives the place back after a failure, passes the error on, and keeps the order', async () => {
    const order: number[] = []
    const storage = queueWrites({
      save: async (_key: StorageKey, data: Uint8Array) => {
        order.push(data[0])
        await Promise.resolve()
        if (data[0] < 4) throw new Error(`write ${data[0]}`)
      },
    } as unknown as StorageAdapterInterface)
    const ends = await Promise.all(save8(storage))
    expect(ends.slice(0, 4).map((end) => (end as Error).message)).toEqual(['write 0', 'write 1', 'write 2', 'write 3'])
    expect(ends.slice(4)).toEqual(Array(4).fill('written'))
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('gives the place back when the storage throws before any promise', async () => {
    const storage = queueWrites({
      save: (_key: StorageKey, data: Uint8Array) => {
        if (data[0] < 4) throw new Error(`write ${data[0]}`)
        return Promise.resolve()
      },
    } as unknown as StorageAdapterInterface)
    const ends = await Promise.all(save8(storage))
    expect(ends.slice(0, 4).every((end) => end instanceof Error)).toBe(true)
    expect(ends.slice(4)).toEqual(Array(4).fill('written'))
  })
})

describe('createSeededWorkspaceRoot', () => {
  it('writes four chunks at once and never more', async () => {
    let inside = 0
    let most = 0
    const chunks = new Map<string, { key: StorageKey; data: Uint8Array }>()
    const storage: StorageAdapterInterface = {
      load: async (key) => chunks.get(key.join('/'))?.data,
      save: async (key, data) => {
        inside += 1
        most = Math.max(most, inside)
        await new Promise((resolve) => setTimeout(resolve, 2))
        chunks.set(key.join('/'), { key, data })
        inside -= 1
      },
      remove: async (key) => { chunks.delete(key.join('/')) },
      loadRange: async (prefix) => [...chunks.values()].filter(({ key }) => prefix.every((part, at) => key[at] === part)),
      removeRange: async (prefix) => {
        for (const [text, { key }] of chunks) if (prefix.every((part, at) => key[at] === part)) chunks.delete(text)
      },
    }
    const plan = new PerformanceSeedPlan({
      scale: TEST_PERFORMANCE_SEED_SCALE,
      tags: Array.from({ length: 4 }, (_, index) => ({
        tagId: `tag-${index}`, value: `Tag ${index}`, color: '#336699',
        groupId: 'group-0', groupName: 'Group 0', catalogRevision: 1,
      })),
      teamIds: Array.from({ length: TEST_PERFORMANCE_SEED_SCALE.teams }, (_, index) => `team-${index}`),
      seed: 11,
    })
    const seeded = await createSeededWorkspaceRoot(storage, plan, { modelShardSize: 200, registryShardSize: 4 })
    // The options arrive: shards of 200, and the overlay.
    expect(seeded.objectShardUrls).toHaveLength(Math.ceil(TEST_PERFORMANCE_SEED_SCALE.objects / 200) + 1)
    expect(most).toBe(4)
  })

  it('every test that seeds a real PostgreSQL goes through it', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.test.ts') && !file.endsWith('seededWorkspace.test.ts'))
      .map((file) => ({ file, text: readFileSync(path.join(SRC, file), 'utf8') }))
    const direct = files.filter(({ text }) => /\bcreatePerformanceWorkspaceRoot\b/.test(text) && /\bPostgresStorageAdapter\b/.test(text))
    expect(direct.map(({ file }) => file)).toEqual([])
    expect(files.filter(({ text }) => /\bcreateSeededWorkspaceRoot\(/.test(text)).length, 'VACUITY').toBeGreaterThanOrEqual(13)
  })
})
