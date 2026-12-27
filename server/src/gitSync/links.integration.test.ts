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

/** The routes of the Git link: who may call which, under which key, and what never comes out. */

/** The statements behind the settings of a link, on a real PostgreSQL. CI runs this file: it needs no parser. */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { enqueueModelImport, ensureModelImportSchema } from '../import/jobs.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import {
  changeGitLink, changeGitLinks, createGitLinks, deleteGitLink, ensureGitSyncSchema, getGitLink, gitLinkAccess, gitLinkPgStore, gitLinksOfRepository, listGitLinks, repositoryToken, type GitLinkSettings, type Publication,
} from './links.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const [A, B, C] = ['a', 'b', 'c'].map((letter) => letter.repeat(40))

describe.skipIf(!CONNECTION)('the settings of a Git link (Postgres)', () => {
  let database: IsolatedSchemaDb
  let pool: Pool
  let key: { landscapeId: string; versionId: string }
  let id: string
  let run = 0

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'git_links')
    pool = database.pool
    await pool.query('CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL)')
    await ensureModelImportSchema(pool)
    await ensureGitSyncSchema(pool)
  }, 60_000)
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    run += 1
    key = { landscapeId: `ls-${run}`, versionId: `v-${run}` }
    await pool.query('INSERT INTO versions VALUES ($1, $2)', [key.versionId, key.landscapeId])
    id = (await create())!
  })

  const createAll = (roots: string[], more: Partial<GitLinkSettings & { tokenEnc: string }> = {}) => createGitLinks(pool, {
    key, workspace: 'acme', repository: 'models', branch: 'main', roots, firstLink: 'import', publishMode: 'pull-request', autoPublish: false,
    tokenEnc: 'enc', tokenHint: '…oken', createdBy: 'admin', ...more,
  })
  const create = async ({ root = 'shop.dsl', ...more }: Partial<GitLinkSettings & { tokenEnc: string }> = {}) => (await createAll([root], more))[0] ?? null

  it('makes several links in the order asked for, and leaves those that are there', async () => {
    const made = await createAll(['z.dsl', 'shop.dsl', 'a.dsl', 'm.dsl'])
    expect(made).toHaveLength(3)
    expect((await listGitLinks(pool, key)).map(({ id: one, root }) => [one, root])).toEqual([[id, 'shop.dsl'], [made[0], 'z.dsl'], [made[1], 'a.dsl'], [made[2], 'm.dsl']])
    expect(await createAll(['a.dsl', 'shop.dsl'])).toEqual([])
  })

  const set = (columns: Record<string, unknown>) => pool.query(
    `UPDATE git_links SET ${Object.keys(columns).map((column, n) => `${column} = $${n + 2}`).join(', ')} WHERE version_id = $1`,
    [key.versionId, ...Object.values(columns).map((value) => (typeof value === 'object' && value !== null ? JSON.stringify(value) : value))])
  const access = async () => (await gitLinkAccess(pool, key, id))!
  const pull = (id: number, more: Partial<Publication> = {}) => ({ id, branch: `maplespire/edits-${id}`, state: 'OPEN', ...more })

  it('keeps the new address, forgets the error, and ends the run in progress', async () => {
    const store = gitLinkPgStore(pool, 'cell', 60_000)
    const claimed = (await store.claim(id))!
    await set({ last_error: { code: 'git-not-found', message: 'x' }, attempts: 4, next_run_at: '2099-01-01', commit_sha: A })
    const { state } = await access()
    expect(await changeGitLink(pool, key, id, { workspace: 'other', repository: 'renamed', state })).toBe(true)
    expect(await getGitLink(pool, key, id)).toMatchObject({ workspace: 'other', repository: 'renamed', url: 'https://bitbucket.org/other/renamed', error: null, running: false, tokenHint: '…oken' })
    expect((await pool.query('SELECT attempts, next_run_at <= now() AS due FROM git_links WHERE version_id = $1', [key.versionId])).rows).toEqual([{ attempts: 0, due: true }])
    expect(await store.save(claimed, { commit: B })).toBe(false)
    expect((await access()).commits).toEqual([A])
  })

  it.each<[string, Record<string, unknown>]>([
    ['another commit', { commit_sha: B }], ['another pull request', { edits: { id: 2 } }], ['another pull request of the ids', { stamps: { id: 2 } }],
  ])('refuses an address that was checked against %s', async (_, change) => {
    await set({ commit_sha: A })
    const { state } = await access()
    await set(change)
    expect(await changeGitLink(pool, key, id, { workspace: 'acme', repository: 'renamed', state })).toBe(false)
    expect(await getGitLink(pool, key, id)).toMatchObject({ repository: 'models' })
  })

  it('names the commits that the repository must hold one of', async () => {
    expect((await access()).commits).toEqual([])
    // Read, but nothing follows it: the first run may have failed on it.
    await set({ read_commit: B })
    expect((await access()).commits).toEqual([])
    await set({ import_job: 'job' })
    expect((await access()).commits).toEqual([B])
    await set({ commit_sha: A })
    expect((await access()).commits).toEqual([A])
    await set({ last_error: { code: 'git-not-found', message: C } })
    expect((await access()).commits).toEqual([A])
    await set({ last_error: { code: 'history-rewritten', message: C } })
    expect((await access()).commits).toEqual([A, C])
    await set({ last_error: null, requests: { acceptHistory: B } })
    expect((await access()).commits).toEqual([A, B])
  })

  it('names our open pull requests, and no other', async () => {
    const left = (n: number, more = {}) => ({ id: n, branch: `maplespire/edits-${n}`, url: '', sent: {}, ...more })
    await set({ edits: pull(3), stamps: pull(1), left_alone: [left(2), left(4, { merged: true })] })
    const { pulls, state } = await access()
    expect(pulls).toMatchObject([{ id: 3 }, { id: 1 }, { id: 2 }])
    await set({ edits: pull(3, { state: 'DECLINED' }), left_alone: [] })
    expect((await access()).pulls).toMatchObject([{ id: 1 }])
    // What was checked is no longer what the link holds.
    expect((await access()).state).not.toBe(state)
  })

  it('follows several workspaces, each once', async () => {
    const other = (await create({ root: 'bank.dsl' }))!
    const elsewhere = (await create({ repository: 'others' }))!
    expect((await listGitLinks(pool, key)).map((link) => link.id)).toEqual([id, other, elsewhere])
    // The names of Bitbucket have no case; those of files do.
    expect(await create({ workspace: 'ACME', repository: 'Models' })).toBeNull()
    expect(await create({ root: 'Shop.dsl' })).not.toBeNull()
    // A link answers in its own version only.
    const version = { landscapeId: key.landscapeId, versionId: 'v-other' }
    expect(await getGitLink(pool, version, id)).toBeNull()
    expect(await changeGitLink(pool, version, id, { paused: true })).toBe(false)
    expect(await deleteGitLink(pool, version, id)).toBe(false)
    expect(await deleteGitLink(pool, key, other)).toBe(true)
    expect((await listGitLinks(pool, key)).map((link) => link.id)).not.toContain(other)
  })

  it('shares the token of a repository, and nothing across versions', async () => {
    const second = (await create({ workspace: 'Acme', root: 'bank.dsl', tokenEnc: 'newer' }))!
    await create({ repository: 'others', tokenEnc: 'other' })
    expect(await gitLinksOfRepository(pool, key, id)).toEqual([id, second])
    expect(await repositoryToken(pool, key, { workspace: 'acme', repository: 'MODELS' })).toBe('newer')
    expect(await repositoryToken(pool, key, { workspace: 'acme', repository: 'none' })).toBeNull()
    expect(await repositoryToken(pool, { ...key, versionId: 'v-other' }, { workspace: 'acme', repository: 'models' })).toBeNull()
  })

  it('finds the files of a commit that another link read in the same repository', async () => {
    const store = gitLinkPgStore(pool, 'cell', 60_000)
    const files = new Map([['a.dsl', Buffer.from('a')], ['b.dsl', Buffer.from('b')]])
    const first = (await store.claim(id))!
    await store.saveCommit(first, A, files, {})
    const second = (await store.claim((await create({ root: 'bank.dsl' }))!))!
    const stranger = (await store.claim((await create({ repository: 'others' }))!))!
    expect(await store.filesOf(second, A)).toEqual(files)
    expect(await store.filesOf(second, B)).toBeUndefined()
    expect(await store.filesOf(first, A)).toBeUndefined()
    expect(await store.filesOf(stranger, A)).toBeUndefined()
    await store.save(first, { base: { x: { kind: 'person', git: {} }, y: { kind: 'person', git: {}, alias: 'z' } } })
    expect(await store.siblings(second)).toEqual([{ follows: { x: {}, y: { alias: 'z' } }, filled: true }, { follows: {}, filled: false }])
  })

  it('counts what the import of another link found and brings, before its first base', async () => {
    const store = gitLinkPgStore(pool, 'cell', 60_000)
    const other = (await store.claim((await create({ root: 'bank.dsl' }))!))!
    const { job } = await enqueueModelImport(pool, { workspace: key, requestedBy: 'u', clientRequestId: 'c', source: '{}', known: { 1: 'here' } }) as { job: { id: string } }
    const link = (await store.claim(id))!
    await store.save(link, { importJob: job.id })
    expect(await store.siblings(other)).toEqual([{ follows: { here: {} }, filled: true }])
    await pool.query('UPDATE model_import_jobs SET plan = $2 WHERE id = $1', [job.id, JSON.stringify({ objects: [{ id: 'new' }], connections: [{ id: 'c' }] })])
    expect(await store.siblings(other)).toEqual([{ follows: { c: {}, here: {}, new: {} }, filled: true }])
    await pool.query("UPDATE model_import_jobs SET state = 'failed' WHERE id = $1", [job.id])
    expect(await store.siblings(other)).toEqual([{ follows: {}, filled: true }])
  })

  it('changes several links, or none', async () => {
    const second = (await create({ root: 'bank.dsl' }))!
    const states = await Promise.all([id, second].map(async (one) => (await gitLinkAccess(pool, key, one))!.state))
    expect(await changeGitLinks(pool, key, [[id, { workspace: 'new', repository: 'name', state: states[0] }], [second, { workspace: 'new', repository: 'name', state: 'other' }]])).toBe(false)
    expect((await listGitLinks(pool, key)).map(({ workspace }) => workspace)).toEqual(['acme', 'acme'])
    expect(await changeGitLinks(pool, key, [[id, { workspace: 'new', repository: 'name', state: states[0] }], [second, { workspace: 'new', repository: 'name', state: states[1] }]])).toBe(true)
    expect((await listGitLinks(pool, key)).map(({ workspace }) => workspace)).toEqual(['new', 'new'])
  })

  it('opens a table that allowed one link per version', async () => {
    await pool.query('DELETE FROM git_links WHERE version_id <> $1', [key.versionId])
    await pool.query('DROP INDEX git_links_one_per_workspace')
    await pool.query('ALTER TABLE git_links ADD CONSTRAINT git_links_version_id_key UNIQUE (version_id)')
    expect(await create({ root: 'bank.dsl' })).toBeNull()
    await ensureGitSyncSchema(pool)
    await ensureGitSyncSchema(pool)
    expect(await create({ root: 'bank.dsl' })).not.toBeNull()
    expect(await create()).toBeNull()
  })
})
