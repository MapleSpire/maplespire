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
 * A new version, or a new landscape, right after a draft was merged.
 *
 * The cell lets go of a merged draft. A change that reaches the draft at that
 * moment is refused by storage and stays in memory: it must not refuse the
 * creations that follow, in any landscape.
 */
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import { BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRealCells, type RealCell, type RealCells } from '../testing/realCells.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL
const SERIES = 8
const NAMES = Array.from({ length: SERIES }, (_, i) => `Edit ${i}`)

interface Ref { landscapeId: string; versionId: string }
type Loose = Record<string, unknown>

/** A second person in the draft, over the socket, typing until told to stop. */
async function typeInto(cell: RealCell, rootUrl: string, ref: Ref): Promise<() => void> {
  const adapter = new BrowserWebSocketClientAdapter(
    `ws://127.0.0.1:${cell.port}/automerge?landscapeId=${ref.landscapeId}&versionId=${ref.versionId}`)
  const repo = new Repo({ network: [adapter], sharePolicy: async () => true })
  const open = (url: string) => repo.find<Loose>(url as AutomergeUrl, { signal: AbortSignal.timeout(20_000) })
  const openShard = async () => {
    const root = (await open(rootUrl)).doc()
    const meta = (await open(root.modelMetaUrl as string)).doc()
    return open((meta.objectShardUrls as string[])[0]!)
  }
  const shard = await openShard().catch((error: unknown) => {
    adapter.disconnect()
    throw error
  })
  let typed = 0
  const timer = setInterval(() => {
    typed += 1
    shard.change((doc) => {
      const objects = doc.objects as Loose
      objects.typing = { id: 'typing', type: 'system', name: `typed ${typed}` }
    })
  }, 20)
  return () => {
    clearInterval(timer)
    adapter.disconnect()
  }
}

describe.skipIf(!CONNECTION || !REDIS)('a version created right after a merge', () => {
  let cells: RealCells

  beforeAll(async () => {
    cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name: 'rc36' })
  }, 120_000)
  afterAll(() => cells?.cleanup(), 90_000)

  const objects = async (cell: RealCell, landscapeId: string, versionId: string) => JSON.stringify(
    await cells.ok(cell, 'POST', '/api/ai/tools/list_model_objects', { landscapeId, versionId, input: {} }))

  it.each([
    ['created, edited and merged without a pause', 'fast', false],
    ['merged while a second person types in them', 'typing', true],
  ] as const)(`${SERIES} drafts %s`, async (_title, name, typing) => {
    const cell = await cells.boot(`rc36-${name}`, {})
    const landscape = (await cells.ok(cell, 'POST', '/api/landscapes', { name })).landscape as { id: string; defaultVersionId: string }
    const L = landscape.id
    const answers: number[][] = []
    const versions: string[] = []
    const landscapes: Array<{ id: string; defaultVersionId: string }> = []
    let createdAfterARefusal = 0
    for (const edit of NAMES) {
      const made = await cells.ok(cell, 'POST', `/api/landscapes/${L}/drafts`, { label: edit })
      const { id: draftId, rootUrl } = made.draft as { id: string; rootUrl: string }
      await cells.ok(cell, 'POST', '/api/ai/tools/create_model_object',
        { landscapeId: L, versionId: draftId, input: { type: 'system', name: edit } })
      const stop = typing ? await typeInto(cell, rootUrl, { landscapeId: L, versionId: draftId }) : null
      try {
        await cells.ok(cell, 'POST', `/api/landscapes/${L}/drafts/${draftId}/merge`, {})
        // The premise: the cell has let go of the merged draft.
        await vi.waitFor(async () => {
          const { rows } = await cells.db.query(
            'SELECT 1 FROM sync_workspace_ownership WHERE version_id = $1 AND released_at IS NULL', [draftId])
          expect(rows).toHaveLength(0)
        }, { timeout: 15_000, interval: 20 })
      } finally {
        stop?.()
      }
      if (cell.output().includes('"sync.cell.storage_fence_rejected"')) createdAfterARefusal += 1
      const version = await cells.call(cell, 'POST', `/api/landscapes/${L}/versions`, { label: edit })
      const other = await cells.call(cell, 'POST', '/api/landscapes', { name: edit })
      answers.push([version.status, other.status])
      if (version.status === 200) versions.push((version.json.version as { id: string }).id)
      if (other.status === 200) landscapes.push(other.json.landscape as { id: string; defaultVersionId: string })
    }
    expect(answers, 'a version, then a landscape').toEqual(NAMES.map(() => [200, 200]))
    if (typing) expect(createdAfterARefusal, 'the premise: a change came too late for a draft').toBeGreaterThan(0)

    // What was answered 200 is in storage: a new process reads it.
    await cells.stop(cell, 'SIGKILL')
    const next = await cells.boot(`rc36-${name}-next`, {})
    const live = await objects(next, L, landscape.defaultVersionId)
    for (const edit of NAMES) expect(live.split(`"${edit}"`).length - 1, edit).toBe(1)
    const empty = [...versions.map((id) => [L, id] as const), ...landscapes.map((l) => [l.id, l.defaultVersionId] as const)]
    expect(empty).toHaveLength(2 * SERIES)
    for (const [l, v] of empty) {
      const read = await objects(next, l, v)
      expect(read, 'an answer, with no object').toContain('"total":0')
    }
    await cells.stop(next)
  }, 300_000)
})
