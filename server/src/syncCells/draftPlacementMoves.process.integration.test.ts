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
 * Real cells in `placed` mode: the parent's row moves the parent
 * AND its drafts, against the hash, between two edits; and a merge
 * whose cell is killed leaves neither a lost edit nor a doubled one.
 *
 * NOT COVERED: an edit accepted in the instant before a move. The cell that
 * lets go can lose it, for any version and before draft placement groups.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { enqueueSummaryBirth, summaryBirthStatuses } from '../maintenance/summaryBirthQueue.js'
import { createRealCells, type RealCell, type RealCells } from '../testing/realCells.js'
import { syncCellPartitionConfig, workspacePartition } from './assignment.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const REDIS = process.env.TEST_REDIS_URL
const TOPOLOGY = {
  SYNC_CELL_PARTITION_COUNT: '2', SYNC_CELL_MULTI_PARTITION: 'on', SYNC_CELL_PLACEMENT_MODE: 'placed',
  // One deep copy per tick, and the search for a hash asks for several.
  VERSION_COPY_TICK_MS: '500',
}

describe.skipIf(!CONNECTION || !REDIS)('a placed parent, its drafts, and a killed cell', () => {
  let cells: RealCells
  let all: RealCell[] = []
  let landscapeId = ''
  let parentId = ''
  const slot = () => workspacePartition({ landscapeId, versionId: parentId }, 2)
  const drafts = () => `/api/landscapes/${landscapeId}/drafts`

  const place = (versionId: string, partition: number) => cells.db.query(
    `INSERT INTO workspace_placement (landscape_id, version_id, partition, topology_generation) VALUES ($1, $2, $3, $4)
     ON CONFLICT (topology_generation, landscape_id, version_id) DO UPDATE SET partition = EXCLUDED.partition`,
    [landscapeId, versionId, partition, syncCellPartitionConfig(TOPOLOGY).topologyGeneration])
  async function newDraft(label: string): Promise<string> {
    const made = await cells.ok(all[0]!, 'POST', drafts(), { label })
    return ((made.draft ?? made.version) as { id: string }).id
  }
  const add = (cell: RealCell, versionId: string, name: string) => cells.ok(cell, 'POST', '/api/ai/tools/create_model_object',
    { landscapeId, versionId, input: { type: 'system', name } })
  const read = async (cell: RealCell, versionId: string) => JSON.stringify(await cells.ok(cell, 'POST', '/api/ai/tools/list_model_objects',
    { landscapeId, versionId, input: {} }))
  const holders = async (...versionIds: string[]) => (await cells.db.query<{ version_id: string; cell_id: string }>(
    'SELECT version_id, cell_id FROM sync_workspace_ownership WHERE version_id = ANY($1)', [versionIds])).rows
  /** All of them on ONE cell other than `left`. */
  const movedFrom = (left: string, ...versionIds: string[]) => vi.waitFor(async () => {
    const rows = await holders(...versionIds)
    expect(rows).toHaveLength(versionIds.length)
    expect(new Set(rows.map((row) => row.cell_id)).size).toBe(1)
    expect(rows[0]!.cell_id).not.toBe(left)
    return rows[0]!.cell_id
  }, { timeout: 30_000, interval: 100 })
  /** Past the debounced save: what is not durable goes with the cell, at one slot too. */
  const saved = () => new Promise((resolve) => setTimeout(resolve, 2_000))
  const times = (text: string, name: string) => text.split(`"${name}"`).length - 1

  beforeAll(async () => {
    cells = await createRealCells({ connectionString: CONNECTION!, redisUrl: REDIS!, name: 'rc26_moves' })
    // The first applies the migrations; the others then start together.
    all = [await cells.boot('moves-a', TOPOLOGY)]
    all.push(...await Promise.all([cells.boot('moves-b', TOPOLOGY), cells.boot('moves-c', TOPOLOGY)]))
    const landscape = (await cells.ok(all[0]!, 'POST', '/api/landscapes', { name: 'moves' })).landscape as { id: string; defaultVersionId: string }
    landscapeId = landscape.id
    parentId = landscape.defaultVersionId
  }, 120_000)
  afterAll(() => cells?.cleanup(), 90_000)

  it('the parent moves away from its hash and back: a draft edited on each side follows both times and merges whole', async () => {
    const draftId = await newDraft('edited on each side')
    await add(all[0]!, draftId, 'Before the move')
    const [first] = await holders(parentId)
    await saved()
    await place(parentId, 1 - slot())
    const second = await movedFrom(first!.cell_id, parentId, draftId)
    // A row on the draft itself is not a move.
    await place(draftId, slot())
    await add(all[1]!, draftId, 'After the move')
    await saved()
    await place(parentId, slot())
    await movedFrom(second, parentId, draftId)
    await cells.ok(all[1]!, 'POST', `${drafts()}/${draftId}/merge`, {})
    const live = await read(all[2]!, parentId)
    for (const name of ['Before the move', 'After the move']) expect(times(live, name), name).toBe(1)
    expect(all.map((cell) => cell.output()).join('')).toContain('sync.cell.placement_row_on_draft_ignored')
  }, 120_000)

  it.each([['light', false], ['deep', true]] as const)('a %s draft of a summary workspace: placed with its parent, edited, compared and merged through any cell', async (kind, deep) => {
    const made = (await cells.ok(all[0]!, 'POST', '/api/landscapes', { name: `summary ${kind}` })).landscape as { id: string; defaultVersionId: string }
    const [L, P] = [made.id, made.defaultVersionId]
    const tool = (cell: RealCell, name: string, versionId: string, input: object) =>
      cells.ok(cell, 'POST', `/api/ai/tools/${name}`, { landscapeId: L, versionId, input })
    await tool(all[0]!, 'create_model_object', P, { type: 'system', name: 'Baseline' })
    await enqueueSummaryBirth(cells.db, { workspace: { landscapeId: L, versionId: P }, name: kind, orgId: null, requestedBy: 'rc26' })
    await vi.waitFor(async () => expect((await summaryBirthStatuses(cells.db, [P])).get(P)?.state).toBe('applied'), { timeout: 60_000, interval: 250 })
    const contract = await cells.db.query('SELECT 1 FROM read_model_static_workspaces WHERE version_id = $1', [P])
    expect(contract.rows, 'the premise: a summary workspace').toHaveLength(1)

    let draftId = ''
    for (let attempt = 0; attempt < 40 && !draftId; attempt += 1) {
      const answer = await cells.ok(all[attempt % 3]!, 'POST', `/api/landscapes/${L}/drafts`, { label: `${kind} ${attempt}`, ...(deep ? { deep } : {}) })
      const { id } = answer.draft as { id: string }
      if (workspacePartition({ landscapeId: L, versionId: id }, 2) !== workspacePartition({ landscapeId: L, versionId: P }, 2)) draftId = id
    }
    // The copy queue asks again after 60 s when it comes too early (`DEFAULT_RETRY_AFTER_MS`).
    await vi.waitFor(async () => {
      const { rows } = await cells.db.query('SELECT cell_id FROM sync_workspace_ownership WHERE version_id = ANY($1)', [[P, draftId]])
      expect(rows).toHaveLength(2)
      expect(new Set(rows.map((row: { cell_id: string }) => row.cell_id)).size).toBe(1)
    }, { timeout: 130_000, interval: 100 })
    await vi.waitFor(() => tool(all[1]!, 'create_model_object', draftId, { type: 'system', name: 'On the draft' }), { timeout: 60_000, interval: 500 })
    const other = all[2]!
    // A deep draft is compared from its rows, a projection behind its documents.
    await vi.waitFor(async () => expect(JSON.stringify(await tool(other, 'get_draft_changes', P, { draftId }))).toContain('On the draft'),
      { timeout: 30_000, interval: 250 })
    await vi.waitFor(() => cells.ok(other, 'POST', `/api/landscapes/${L}/drafts/${draftId}/merge`, {}), { timeout: 60_000, interval: 500 })
    await vi.waitFor(async () => {
      const live = JSON.stringify(await tool(all[0]!, 'list_model_objects', P, {}))
      expect([times(live, 'Baseline'), times(live, 'On the draft')]).toEqual([1, 1])
    }, { timeout: 30_000, interval: 250 })
  }, 360_000)

  it.each([5, 40])('the cell is killed %i ms into a merge: asked again elsewhere, the merge ends whole, once', async (delay) => {
    const draftId = await newDraft(`killed after ${delay}`)
    const name = `Merged across a kill ${delay}`
    await add(all[0]!, draftId, name)
    await saved()
    const [{ cell_id: holder }] = await holders(parentId) as [{ cell_id: string }]
    const victim = all.find((cell) => cell.id === holder)!
    const interrupted = cells.call(victim, 'POST', `${drafts()}/${draftId}/merge`, {}).catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, delay))
    await cells.stop(victim, 'SIGKILL')
    const answered = await interrupted
    all = all.filter((cell) => cell !== victim)
    const again = await vi.waitFor(async () => {
      const answer = await cells.call(all[0]!, 'POST', `${drafts()}/${draftId}/merge`, {})
      expect(answer.status, JSON.stringify(answer.json)).toBeLessThan(500)
      return answer
    }, { timeout: 60_000, interval: 250 })
    process.stderr.write(`killed at ${delay} ms: first answer ${answered?.status ?? 'none'}, asked again ${again.status}\n`)
    expect(times(await read(all[0]!, parentId), name)).toBe(1)
    const { rows } = await cells.db.query('SELECT status FROM versions WHERE id = $1', [draftId])
    expect(rows).toEqual([{ status: 'merged' }])
    all.push(await cells.boot(`moves-after-${delay}`, TOPOLOGY))
  }, 120_000)

  // Last: it takes the notifications away from the whole install.
  it('no notification reaches any cell: a new draft is still found, edited, compared and merged from the others', async () => {
    const { rows } = await cells.db.query<{ name: string }>(`SELECT t.tgname AS name FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = 'versions'::regclass AND NOT t.tgisinternal AND p.prosrc LIKE '%pg_notify%'`)
    expect(rows.length).toBeGreaterThan(0)
    for (const { name } of rows) await cells.db.query(`DROP TRIGGER ${name} ON versions`)
    // Its census is five minutes away: only its own doors can teach it the draft.
    const late = await cells.boot('moves-late', { ...TOPOLOGY, SYNC_CELL_RECONCILE_INTERVAL_MS: '300000' })
    const draftId = await newDraft('nobody was told')
    await add(late, draftId, 'Drawn in silence')
    const changes = await cells.ok(all[2]!, 'POST', '/api/ai/tools/get_draft_changes', { landscapeId, versionId: parentId, input: { draftId } })
    expect(JSON.stringify(changes)).toContain('Drawn in silence')
    await cells.ok(all[2]!, 'POST', `${drafts()}/${draftId}/merge`, {})
    expect(times(await read(all[0]!, parentId), 'Drawn in silence')).toBe(1)
  }, 120_000)
})
