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
 * A repeat that finds the row of a stopped creation answers
 * success only once the documents belong to the new workspace. Without their
 * rows in `automerge_document_workspace`, the storage has no lease to check a
 * save against, and an AI write is confirmed by a cell that lost its lease.
 *
 * Nobody opens the draft in a browser here: that opening claims them too, and
 * would hide the defect.
 */
import { randomUUID } from 'node:crypto'
import { Repo, type StorageAdapterInterface } from '@automerge/automerge-repo'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../../testing/isolatedSchema.js'
import { createLandscapeSchema, openLandscapeCell, type Creation, type LandscapeCell, type WorkspaceAt } from '../../testing/landscapeCell.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type Kind = 'a full draft' | 'an empty version' | 'a forked version'
const DIAGRAM = { name: 'landscape', type: 'context' }
const KINDS: Kind[] = ['a full draft', 'an empty version', 'a forked version']

describe.skipIf(!TEST_DATABASE_URL)('a repeat claims the documents of the creation it finds (live Postgres, fenced storage)', () => {
  let db: IsolatedSchemaDb
  let orgId: string
  /** The cell that stops, and the one that answers the repeat and then writes. */
  let first: LandscapeCell & { also: unknown }
  let second: LandscapeCell & { also: {
    modelOps: typeof import('./modelOps.js'); registry: typeof import('./toolRegistry.js')
    coverage: typeof import('../../rbac/claimCoverage.js')
  } }
  let firstRepo: Repo
  let secondRepo: Repo
  /** The fencing token the second cell believes it holds, by version. */
  const believes = new Map<string, string>()

  /** The adapter belongs to a cell's module instances, which exist after its repo. */
  function repoOver(adapter: Promise<StorageAdapterInterface>): Repo {
    const storage: StorageAdapterInterface = {
      load: async (key) => (await adapter).load(key),
      save: async (key, data) => (await adapter).save(key, data),
      remove: async (key) => (await adapter).remove(key),
      loadRange: async (key) => (await adapter).loadRange(key),
      removeRange: async (key) => (await adapter).removeRange(key),
    }
    return new Repo({ storage, network: [] })
  }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'claimed_on_repeat')
    orgId = await createLandscapeSchema(db)
    await (await import('./schema.js')).ensureAiOperationsSchema(db.pool)
    const ownership = { fencingToken: ({ versionId }: WorkspaceAt) => believes.get(versionId) ?? null }
    let firstStorage!: (adapter: StorageAdapterInterface) => void
    let secondStorage!: (adapter: StorageAdapterInterface) => void
    firstRepo = repoOver(new Promise((resolve) => { firstStorage = resolve }))
    secondRepo = repoOver(new Promise((resolve) => { secondStorage = resolve }))
    first = await openLandscapeCell(db, firstRepo, async () => {
      const { PostgresStorageAdapter } = await import('../../automergeStorage.js')
      firstStorage(new PostgresStorageAdapter({ db: db.pool, ownership }))
    })
    second = await openLandscapeCell(db, secondRepo, async () => {
      const { PostgresStorageAdapter } = await import('../../automergeStorage.js')
      secondStorage(new PostgresStorageAdapter({ db: db.pool, ownership }))
      return {
        modelOps: await import('./modelOps.js'), registry: await import('./toolRegistry.js'),
        coverage: await import('../../rbac/claimCoverage.js'),
      }
    })
  }, 120_000)

  afterAll(async () => {
    for (const cell of [first, second]) await cell?.pool.end().catch(() => {})
    await db?.teardown()
    vi.doUnmock('../../db.js')
    vi.resetModules()
  })
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks(); first.before = null; second.before = null; first.start() })

  /** PostgreSQL's word on who holds a workspace. */
  const holder = (at: WorkspaceAt, token: string) => db.pool.query(
    `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at, released_at)
     VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 minute', NULL)
     ON CONFLICT (landscape_id, version_id) DO UPDATE SET
       cell_id = EXCLUDED.cell_id, fencing_token = EXCLUDED.fencing_token, released_at = NULL`,
    [at.landscapeId, at.versionId, `cell-${token}`, token])

  async function source(): Promise<WorkspaceAt> {
    // Made by the second cell, so that the first reads it, diagram included, from storage.
    const landscape = await second.landscapes.createLandscape(secondRepo, 'source', orgId)
    const at = { landscapeId: landscape.id, versionId: landscape.defaultVersionId! }
    await holder(at, '1')
    believes.set(at.versionId, '1')
    await tool(at, 'create_diagram', DIAGRAM)
    return at
  }

  const ask = (cell: LandscapeCell, kind: Kind, at: WorkspaceAt, name: { label: string; operationId: string }): Promise<Creation> =>
    kind === 'a full draft'
      ? cell.createDraft(at, name)
      : cell.createVersion(at, kind === 'a forked version' ? { ...name, forkFromVersionId: at.versionId } : name)

  const documentsOf = async ({ landscapeId, versionId }: WorkspaceAt) => (await db.pool.query<{ document_id: string }>(
    'SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2', [landscapeId, versionId],
  )).rows.map((row) => row.document_id)

  const created = ({ landscapeId }: WorkspaceAt, answer: Creation): WorkspaceAt =>
    ({ landscapeId, versionId: (answer.draft ?? answer.version)!.id })

  /** The first cell stops right after its row; the second answers the repeat. */
  async function stoppedThenRepeated(kind: Kind): Promise<WorkspaceAt> {
    const { found, repeat } = await stoppedAfterRow(kind)
    expect(await repeat()).toEqual(found)
    return found
  }

  async function stoppedAfterRow(kind: Kind): Promise<{ found: WorkspaceAt; repeat: () => Promise<WorkspaceAt> }> {
    const at = await source()
    const name = { label: `made ${randomUUID()}`, operationId: randomUUID() }
    let published = false
    let stopped = false
    first.before = (text) => {
      if (published && !stopped) { stopped = true; first.stop() }
      if (/INSERT INTO versions/.test(text)) published = true
      return undefined
    }
    await expect(ask(first, kind, at, name)).rejects.toThrow()
    expect(stopped).toBe(true)
    const { rows } = await db.pool.query<{ id: string }>(
      'SELECT id FROM versions WHERE landscape_id = $1 AND label = $2', [at.landscapeId, name.label])
    expect(rows).toHaveLength(1)
    const found = { landscapeId: at.landscapeId, versionId: rows[0]!.id }
    expect(await documentsOf(found), 'the stop came too late: this case proves nothing').toEqual([])
    return { found, repeat: async () => created(at, await ask(second, kind, at, name)) }
  }

  it.each(KINDS)('%s: every document belongs to it when the repeat answers', async (kind) => {
    const at = await source()
    const whole = created(at, await ask(first, kind, at, { label: `whole ${randomUUID()}`, operationId: randomUUID() }))
    const expected = (await documentsOf(whole)).length
    expect(expected).toBeGreaterThan(1)

    const made = await stoppedThenRepeated(kind)
    expect(await documentsOf(made)).toHaveLength(expected)
    await vi.waitFor(async () => expect((await db.pool.query(
      'SELECT 1 FROM workspace_claim_coverage WHERE landscape_id = $1 AND version_id = $2 AND covered', [made.landscapeId, made.versionId],
    )).rowCount, 'no coverage marker').toBe(1))
  }, 60_000)

  it.each(KINDS)('%s: a repeat that cannot claim is no success, and the next one completes it', async (kind) => {
    const { found, repeat } = await stoppedAfterRow(kind)
    let refused = 0
    second.before = (text) => {
      if (!/INSERT INTO automerge_document_workspace/.test(text)) return undefined
      refused += 1
      return Promise.reject(new Error('the claim is refused'))
    }
    await expect(repeat()).rejects.toThrow()
    expect(refused, 'no claim was refused').toBeGreaterThan(0)
    second.before = null
    expect(await repeat()).toEqual(found)
    expect((await documentsOf(found)).length).toBeGreaterThan(1)
  }, 60_000)

  it('a repeat does not put back a coverage marker withdrawn since its cell walked', async () => {
    // Not through the tool: once it has answered, a repeat reads the stored answer.
    const { found } = await stoppedAfterRow('an empty version')
    const finish = () => second.landscapes.finishVersion(found.landscapeId, found.versionId)
    const covered = async () => (await db.pool.query<{ covered: boolean }>(
      'SELECT covered FROM workspace_claim_coverage WHERE landscape_id = $1 AND version_id = $2', [found.landscapeId, found.versionId],
    )).rows[0]?.covered
    await finish()
    // In this cell's memory too: written after the row, it would cover the withdrawal below.
    await vi.waitFor(() => expect(second.also.coverage.isWorkspaceCoveredLocally(found)).toBe(true))
    expect(await covered()).toBe(true)
    await second.also.coverage.invalidateWorkspaceCoverage(db.pool, found, 'test')
    second.sent.length = 0
    await finish()
    expect(second.sent.some((text) => text.includes('workspace_claim_coverage')), 'it did not look').toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await covered()).toBe(false)
  }, 60_000)

  const write = (at: WorkspaceAt, name: string) => tool(at, 'create_model_object', { type: 'system', name })

  /** An AI tool, as the second cell runs it. */
  async function tool(at: WorkspaceAt, called: string, input: Record<string, unknown>): Promise<unknown> {
    const { rows } = await db.pool.query<{ root_url: string }>('SELECT root_url FROM versions WHERE id = $1', [at.versionId])
    const rootUrl = rows[0]!.root_url
    return second.also.registry.executeAiTool({
      repo: secondRepo, db: second.pool, identity: null, workspace: at, rootUrl, canWrite: true, orgId, userId: null, userLabel: 'AI',
      session: new second.also.modelOps.ModelSession(secondRepo, rootUrl),
    } as never, called, input)
  }

  it.each(KINDS)('%s: after the repeat, an AI write of a cell that lost the lease is refused', async (kind) => {
    const made = await stoppedThenRepeated(kind)
    await holder(made, '7')
    believes.set(made.versionId, '7')
    await expect(write(made, 'under the lease'), 'control: the cell holds the workspace').resolves.toBeTruthy()

    // Another cell took it; this one does not know yet.
    await holder(made, '8')
    await expect(write(made, 'after the lease')).rejects.toMatchObject({ name: 'UnconfirmedWriteError' })
    believes.set(made.versionId, '8') // the refused change must not fail the next case
  }, 60_000)
})
