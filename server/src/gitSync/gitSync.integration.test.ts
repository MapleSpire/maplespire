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
 * The Git sync end to end: the real queue, worker, model writer and import, a real
 * PostgreSQL, real Automerge documents, a Bitbucket in memory
 * (`testing/fakeBitbucket.ts`) and the official Structurizr parser. Needs
 * TEST_DATABASE_URL, and STRUCTURIZR_PARSER_URL (`node scripts/structurizr-parser.mjs`).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { FAKE_TOKEN, FakeBitbucket } from '../testing/fakeBitbucket.js'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import express from 'express'
import { bitbucket } from './bitbucket.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import type { WorkspaceKey } from '../readModel/projector.js'
import type { GitLinkSettings, GitLinkView, Requests } from './links.js'
import type { Decision } from './types.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const PARSER = process.env.STRUCTURIZR_PARSER_URL

const DSL = `workspace "Shop" {
    !identifiers hierarchical
    model {
        customer = person "Customer" "Buys things"
        shop = softwareSystem "Shop" "Sells things" {
            web = container "Web" "The pages" "React 18"
            !include api.dsl
        }
        bank = softwareSystem "Bank" "Takes the money"
        customer -> shop.web "Uses"
        shop.web -> shop.api "Calls" "HTTPS, JSON, gRPC"
        shop.api -> bank "Pays"
    }
    views {
        systemContext shop {
            include *
            autoLayout
        }
        container shop {
            include *
            autoLayout
        }
    }
}
`
const API = `// The API team owns this file.
api = container "API" "Answers the pages" "Go" {
    tags "Critical"
}
`
type Item = { id: string; name?: string; label?: string; description?: string; parentId?: string }

describe.skipIf(!CONNECTION || !PARSER)('Git sync (Postgres, official parser)', () => {
  let database: IsolatedSchemaDb
  let pool: pg.Pool
  let storage: InstanceType<typeof import('../automergeStorage.js').PostgresStorageAdapter>
  let links: typeof import('./links.js')
  let queues: typeof import('./syncQueue.js')
  let imports: typeof import('../import/importQueue.js')
  let jobs: typeof import('../import/jobs.js')
  let ops: typeof import('../ai/core/modelOps.js')
  let materialize: typeof import('../draft/materialize.js')
  let crypto: typeof import('../ai/core/crypto.js')
  let restoreRegistration: () => void = () => {}
  let git: FakeBitbucket
  let repo: Repo
  let key: WorkspaceKey
  /** The last link that was made. */
  let id: string
  let rootUrl: string
  let run = 0
  /** The time of PostgreSQL before the test made its documents. */
  let startedAt: string
  let queue: ReturnType<typeof queues.createGitSyncQueue>
  let warnings: string[]
  let folder: string
  let origin: string

  beforeAll(async () => {
    process.env.AI_KEY_SECRET ??= 'test-only'
    // Small segments: a model that is edited for long has several copies of an entity.
    process.env.AM_OVERLAY_SEGMENT_SIZE ??= '32'
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'gitSync:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'git_sync')
    pool = database.pool
    vi.doMock('../db.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../db.js')>()), pool }))
    vi.resetModules()
    await pool.query(`CREATE TABLE landscapes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT 'l', default_version_id TEXT, org_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query(`CREATE TABLE versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'v', root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query('CREATE SEQUENCE automerge_arrival_seq')
    await pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL,
      version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE, registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query('CREATE TABLE scopes (kind TEXT NOT NULL, landscape_id TEXT, version_id TEXT, org_id TEXT)')
    await (await import('../readModel/schema.js')).ensureReadModelSchema(pool)
    await (await import('../maintenance/schema.js')).ensureMaintenanceSchema(pool)
    jobs = await import('../import/jobs.js')
    await jobs.ensureModelImportSchema(pool)
    links = await import('./links.js')
    await links.ensureGitSyncSchema(pool)
    await links.ensureGitSyncSchema(pool)
    storage = new (await import('../automergeStorage.js')).PostgresStorageAdapter({ db: pool, trackStaticReadModel: true })
    queues = await import('./syncQueue.js')
    imports = await import('../import/importQueue.js')
    ops = await import('../ai/core/modelOps.js')
    materialize = await import('../draft/materialize.js')
    crypto = await import('../ai/core/crypto.js')
    restoreRegistration = (await import('../rbac/docScope.js')).setWorkspaceDocumentsRegistrationForTest(async ({ documentIds }) => (
      { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }))
  }, 120_000)

  beforeEach(async () => {
    run += 1
    folder = mkdtempSync(join(tmpdir(), 'qa-gitsync-'))
    writeFileSync(join(folder, 'none'), '')
    git = new FakeBitbucket('acme', 'models', { 'shop.dsl': DSL, 'api.dsl': API, 'README.md': '# Models\n' }, join(folder, 'bare'))
    origin = await git.listen()
    vi.stubEnv('BITBUCKET_API_URL', `${origin}/2.0`)
    await startRoutes()
    key = { landscapeId: `ls-git-${run}`, versionId: `v-git-${run}` }
    startedAt = (await pool.query<{ now: string }>('SELECT now()::text AS now')).rows[0].now
    repo = new Repo({ storage, network: [], saveDebounceRate: 0 })
    const { createEmptyRoot } = await import('../automergeServer.js')
    const { openBootstrapScope } = await import('../bootstrapScope.js')
    rootUrl = (await createEmptyRoot(repo, openBootstrapScope(key, { kind: 'unfenced', reason: 'no-forker' }), { starterDiagram: true })).rootUrl
    await repo.flush()
    await pool.query('INSERT INTO landscapes (id, default_version_id, org_id) VALUES ($1, $2, $3)', [key.landscapeId, key.versionId, 'org-git'])
    await pool.query('INSERT INTO versions (id, landscape_id, root_url) VALUES ($1, $2, $3)', [key.versionId, key.landscapeId, rootUrl])
    warnings = []
    queue = newQueue()
  })

  afterEach(async () => {
    await repo.shutdown().catch(() => undefined)
    await git.close()
    await stopRoutes()
    rmSync(folder, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    restoreRegistration()
    await database?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  const newQueue = (seams?: Parameters<typeof queues.createGitSyncQueue>[0]['seams'], store = links.gitLinkPgStore(pool, 'cell-git', 60_000)) => queues.createGitSyncQueue({
    store, db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId, running: () => true,
    nudgeImport: () => {}, seams, warn: (line) => { warnings.push(line) },
  })

  const link = async ({ root = 'shop.dsl', ...settings }: Partial<GitLinkSettings> = {}, token = FAKE_TOKEN) => {
    const [made] = await links.createGitLinks(pool, {
      key, workspace: 'acme', repository: 'models', branch: 'main', roots: [root], firstLink: 'import', publishMode: 'pull-request', autoPublish: false,
      tokenEnc: crypto.encryptSecret(token), tokenHint: '…oken', createdBy: 'admin', ...settings,
    })
    expect(made).toBeTruthy()
    id = made
    return id
  }
  /** Runs the link now, `times` times, and it alone, and gives what the screen would show. */
  const sync = async (times = 1, which = id): Promise<GitLinkView> => {
    for (let n = 0; n < times; n += 1) {
      await pool.query("UPDATE git_links SET next_run_at = now() + CASE WHEN id = $2 THEN interval '0' ELSE interval '1 hour' END WHERE version_id = $1", [key.versionId, which])
      expect(await queue.tick()).toBe(1)
    }
    return (await links.getGitLink(pool, key, which))!
  }
  const ask = (requests: Requests) => links.askGitLink(pool, key, id, { requests })
  const decide = (decisions: Record<string, Decision>) => links.askGitLink(pool, key, id, { decisions })
  const linked = async (settings: Partial<GitLinkSettings> = {}) => {
    await link(settings)
    expect(await sync()).toMatchObject({ importing: true, error: null })
    const importer = imports.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId,
      killSwitch: () => true, cellId: 'cell-git', projectionWaitMs: 0, log: () => {}, warn: () => {},
    })
    await importer.tick()
    return sync(2)
  }
  const model = () => materialize.materializeFullModel(repo, rootUrl)
  const named = async (name: string): Promise<Item> => {
    const { objects, connections } = await model()
    // Not the relationship that the parser deduced for the parents: it is not one of the DSL.
    return ([...Object.values(objects), ...Object.values(connections)] as Array<Item & { properties?: Record<string, string> }>)
      .find((item) => (item.name ?? item.label) === name && !item.properties?.['structurizr.linkedRelationshipId'])!
  }
  const edit = async (name: string, change: Partial<Item>) => {
    const item = await named(name)
    expect(item).toBeDefined()
    await ops.createModelEntities(repo, rootUrl, item.name === undefined ? 'connections' : 'objects', { [item.id]: { ...item, ...change } }, key)
  }
  const settled = { error: null, linked: true, importing: false }
  const diagramUrls = async () => {
    const root = (await repo.find<{ shardUrls: AutomergeUrl[] }>(rootUrl as AutomergeUrl)).doc()
    const shards = await Promise.all(root.shardUrls.map((url) => repo.find<{ diagrams: Record<string, { docUrl: string }> }>(url)))
    return new Set<string>(shards.flatMap((shard) => Object.values(shard.doc().diagrams).map(({ docUrl }) => docUrl)))
  }

  it('imports the model and its views, then has nothing to do', async () => {
    expect(await linked()).toMatchObject({ ...settled, commit: git.branches.get('main'), review: { followed: 8, stamped: 0, totals: { outbound: 0, conflicts: 0, gone: 0 } } })
    const { objects, connections, diagrams } = await model()
    expect(Object.values(objects).map((object) => (object as Item).name).sort()).toEqual(['API', 'Bank', 'Customer', 'Shop', 'Web'])
    expect(Object.keys(connections).length).toBeGreaterThanOrEqual(3)
    expect(Object.keys(diagrams)).toHaveLength(3)
    // Stored maps have no order: Automerge and PostgreSQL would each give another one.
    expect((Object.values(connections) as Array<{ label: string; technologyUsageOrder?: string[] }>).find(({ label }) => label === 'Calls')!.technologyUsageOrder)
      .toEqual([expect.stringMatching(/_https$/), expect.stringMatching(/_json$/), expect.stringMatching(/_grpc$/)])
    // A run with nothing new asks for the end of the branch, and for nothing else.
    git.calls.length = 0
    await sync()
    expect(git.calls).toEqual(['GET /refs/branches/main'])
    expect(warnings).toEqual([])
  }, 120_000)

  it('brings a change of Git into an included file, and keeps what a user wrote beside it', async () => {
    await linked()
    await edit('API', { description: 'Ours' })
    git.push({ 'api.dsl': API.replace('"Go"', '"Rust"') })
    const view = await sync()
    expect(await named('API')).toMatchObject({ description: 'Ours', icon: 'Rust' })
    expect(view).toMatchObject({ ...settled, review: { outbound: [{ field: 'description', from: 'Answers the pages', to: 'Ours' }] } })
    expect(view.edits).toBeNull()
    expect(git.pulls).toEqual([])
  }, 120_000)

  /** What a browser that loads the shards leaves when it adds one: a base shard after the write
   * head (`bridgeShardReadOrder.test.ts`), here with the copy of `name` as it is now. */
  const copiedAfterTheHead = async (name: string) => {
    const item = await named(name)
    const root = (await repo.find<{ modelMetaUrl: AutomergeUrl }>(rootUrl as AutomergeUrl)).doc()
    const meta = await repo.find<{ objectShardUrls: string[] }>(root.modelMetaUrl)
    const late = repo.create({ objects: { [item.id]: JSON.parse(JSON.stringify(item)) as Item } })
    meta.change((doc) => { doc.objectShardUrls.push(late.url) })
    await repo.flush()
  }

  it('a change of Git is not undone in Git by an older copy listed after the write head', async () => {
    await linked({ autoPublish: true, publishMode: 'direct' })
    await copiedAfterTheHead('Bank')
    const theirs = DSL.replace('Takes the money', 'Keeps the money')
    git.push({ 'shop.dsl': theirs })
    const view = await sync(4)
    // The branch first: with the older copy read, the sync wrote it there by itself.
    expect(git.files()['shop.dsl']).toBe(theirs)
    expect(view).toMatchObject({ ...settled, review: { totals: { outbound: 0, conflicts: 0 } } })
    expect((await named('Bank')).description).toBe('Keeps the money')
  }, 120_000)

  it('a change of MapleSpire goes to Git though an older copy is listed after the write head', async () => {
    await linked()
    await copiedAfterTheHead('Bank')
    await edit('Bank', { description: 'Lends the money' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    expect(edits).not.toBeNull()
    expect(git.files(edits!.branch)['shop.dsl']).toBe(DSL.replace('Takes the money', 'Lends the money'))
  }, 120_000)

  // With the old reading order (the write head before a base shard listed after it), all of these but the deletion are red.
  describe('late shard:', () => {
    const DIRECT = { autoPublish: true, publishMode: 'direct' } as const
    const quiet = { ...settled, review: { totals: { outbound: 0, conflicts: 0, gone: 0 } } }
    type Shards = Record<'objectShardUrls' | 'connectionShardUrls', string[]>
    const metaOf = async () => {
      const root = (await repo.find<{ modelMetaUrl: AutomergeUrl }>(rootUrl as AutomergeUrl)).doc()
      return repo.find<Shards>(root.modelMetaUrl)
    }
    /** The item as a tab that added it last leaves it: in a base shard after the write head, and there only. */
    const bornAfterTheHead = async (name: string, { ago = 3600, whole = false } = {}) => {
      const A = await import('@automerge/automerge')
      const item = await named(name)
      const collection = item.name === undefined ? 'connections' : 'objects'
      const list = `${collection === 'objects' ? 'object' : 'connection'}ShardUrls` as const
      const meta = await metaOf()
      for (const url of meta.doc()[list]) {
        const shard = await repo.find<Record<string, Record<string, Item>>>(url as AutomergeUrl)
        if (shard.doc()[collection]?.[item.id]) shard.change((doc) => { delete doc[collection][item.id] })
      }
      const time = Math.floor(Date.now() / 1000) - ago
      const late = repo.create<Record<string, Record<string, Item>>>()
      // As the browser does it: an empty shard, then the items. `whole`: at once, as an import does.
      if (!whole) late.update((doc) => A.change(doc, { time }, (d) => { d[collection] = {} }))
      late.update((doc) => A.change(doc, { time }, (d) => { if (whole) d[collection] = {}; d[collection][item.id] = JSON.parse(JSON.stringify(item)) as Item }))
      meta.change((doc) => { doc[list].push(late.url) })
      await repo.flush()
      expect(await named(name)).toEqual(item)
      return { item, late: late as unknown as import('@automerge/automerge-repo').DocHandle<{ objects: Record<string, Item> }> }
    }

    it('two changes of Git to an object stay, and nothing goes back', async () => {
      await linked(DIRECT)
      await bornAfterTheHead('Bank')
      for (const text of ['Keeps the money', 'Lends the money']) {
        const theirs = DSL.replace('Takes the money', text)
        git.push({ 'shop.dsl': theirs })
        const end = git.branches.get('main')
        const view = await sync(12)
        expect([git.files()['shop.dsl'] === theirs, git.branches.get('main') === end, (await named('Bank')).description]).toEqual([true, true, text])
        expect(view).toMatchObject(quiet)
      }
    }, 120_000)

    it('a change of Git to a relationship stays, and nothing goes back', async () => {
      await linked(DIRECT)
      const { item } = await bornAfterTheHead('Calls')
      const theirs = DSL.replace('"Calls"', '"Asks"')
      git.push({ 'shop.dsl': theirs })
      const end = git.branches.get('main')
      const view = await sync(12)
      expect([git.files()['shop.dsl'] === theirs, git.branches.get('main') === end, ((await model()).connections[item.id] as Item).label]).toEqual([true, true, 'Asks'])
      expect(view).toMatchObject(quiet)
    }, 120_000)

    it('a change of MapleSpire to a relationship goes to Git', async () => {
      await linked(DIRECT)
      await bornAfterTheHead('Calls')
      await edit('Calls', { label: 'Asks' })
      const view = await sync(6)
      expect(git.files()['shop.dsl']).toBe(DSL.replace('"Calls"', '"Asks"'))
      expect(view).toMatchObject(quiet)
    }, 120_000)

    for (const choice of ['git', 'app'] as const) it(`both sides changed it: one question with the right values, answer ${choice}`, async () => {
      await linked(DIRECT)
      await bornAfterTheHead('Bank')
      await edit('Bank', { description: 'Ours' })
      git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs') })
      const { review, error } = await sync(12)
      expect(error).toBeNull()
      expect(review).toMatchObject({ conflicts: [{ git: 'Theirs', app: 'Ours' }], totals: { conflicts: 1, outbound: 0 } })
      await decide({ [review!.conflicts[0].key]: { choice, seen: { git: 'Theirs', app: 'Ours' } } })
      const view = await sync(6)
      const kept = choice === 'git' ? 'Theirs' : 'Ours'
      expect([git.files()['shop.dsl'], (await named('Bank')).description]).toEqual([DSL.replace('Takes the money', kept), kept])
      expect(view).toMatchObject(quiet)
    }, 120_000)

    it('deleted in Git, "delete" answered, after a change: it does not come back', async () => {
      await linked()
      const { item } = await bornAfterTheHead('Bank')
      await edit('Bank', { description: 'Ours' })
      git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
      const { review } = await sync()
      expect(review!.gone).toHaveLength(1)
      await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
      expect(await sync(4)).toMatchObject({ ...quiet, decided: 0 })
      expect((await model()).objects[item.id]).toBeUndefined()
    }, 120_000)

    for (const [born, options] of Object.entries({ 'an hour ago': {}, 'an hour ago, whole': { whole: true }, 'in the same second': { ago: 0 } })) it(`born ${born}, the repair of doubles between two passes: nothing offered, nothing sent, then only what a user typed`, async () => {
      await linked(DIRECT)
      const { item, late } = await bornAfterTheHead('Bank', options)
      const theirs = DSL.replace('Takes the money', 'Keeps the money')
      git.push({ 'shop.dsl': theirs })
      await sync(3)
      const { repairDuplicateShardCopies } = await import('../maintenance/duplicateShardRepair.js')
      const repair = () => repairDuplicateShardCopies({ repo, db: pool, rootUrl, workspace: key, mayWrite: () => true, fenced: async (fn) => fn(pool) } as never)
      expect(await repair()).toMatchObject({ merged: 0, offered: 0, unread: [] })
      expect(await sync(3)).toMatchObject(quiet)
      expect(git.files()['shop.dsl']).toBe(theirs)
      // A tab that was offline: it knows only the shard where the item was born.
      const A = await import('@automerge/automerge')
      late.update((doc) => A.change(doc, { time: Math.floor(Date.now() / 1000) + 60 }, (d) => { d.objects[item.id].name = 'The Bank' }))
      const whole = 'whole' in options
      // No history to say which came first: the repair asks the user, and Git gets nothing.
      expect(await repair()).toMatchObject(whole ? { merged: 0, offered: 1 } : { merged: 1, offered: 0 })
      const view = await sync(4)
      if (whole) {
        expect(git.files()['shop.dsl']).toBe(theirs)
        expect(view).toMatchObject(quiet)
        return
      }
      expect(git.files()['shop.dsl']).toBe(theirs.replace('"Bank"', '"The Bank"'))
      expect((await model()).objects[item.id]).toMatchObject({ name: 'The Bank', description: 'Keeps the money' })
      expect(view).toMatchObject(quiet)
    }, 120_000)

    it('a stale copy after the write head: the question comes at the first pass, and the link does not stall', async () => {
      await linked()
      const bank = await named('Bank')
      await edit('Bank', { description: 'Ours' })
      const shard = repo.create({ objects: { [bank.id]: structuredClone(bank) } })
      const meta = await metaOf()
      meta.change((doc) => { doc.objectShardUrls = [...doc.objectShardUrls, shard.url] })
      expect((await named('Bank')).description).toBe('Ours')
      git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Lends the money') })
      expect(await sync()).toMatchObject({ ...settled, review: { conflicts: [{ git: 'Lends the money', app: 'Ours' }] } })
      expect((await sync(queues.STALLED_AFTER + 2)).error).toBeNull()
    }, 120_000)
  })

  it('sends changes as one pull request, brings it up to date, and sees it merged', async () => {
    await linked()
    await edit('API', { description: 'Answers "all" pages' })
    await ask({ publish: 'a' })
    const first = await sync()
    expect(first).toMatchObject({ ...settled, requested: [], edits: { state: 'OPEN', id: 1 } })
    expect(git.files(first.edits!.branch)).toEqual({ ...git.files(), 'api.dsl': API.replace('Answers the pages', 'Answers \\"all\\" pages') })
    expect(git.pulls[0].description).toContain('Answers "all" pages')

    // The same item goes back, another one of another file changes: one pull request still.
    await edit('API', { description: 'Answers the pages' })
    await edit('Pays', { label: 'Pays through' })
    await ask({ publish: 'b' })
    const second = await sync()
    expect(git.pulls).toHaveLength(1)
    expect(git.files(second.edits!.branch)).toEqual({ ...git.files(), 'shop.dsl': DSL.replace('"Pays"', '"Pays through"') })

    expect(git.merge(1)).toBe(true)
    const merged = await sync(2)
    expect(merged).toMatchObject({ ...settled, edits: null, review: { totals: { outbound: 0, conflicts: 0, renames: 0 } } })
    expect(merged.journal.map(({ kind }) => kind)).toEqual(['imported', 'published', 'updated', 'merged'])
    expect((await named('Pays through')).label).toBe('Pays through')
  }, 120_000)

  it('renamed on both sides: one question, one conflict, then a pull request', async () => {
    await linked()
    const { id: bank } = await named('Bank')
    await edit('Bank', { name: 'Treasury' })
    const renamed = DSL.replace('softwareSystem "Bank"', 'softwareSystem "Lender"')
    git.push({ 'shop.dsl': renamed })
    const { review } = await sync()
    expect(review).toMatchObject({ renames: [{ name: 'Lender', candidates: [bank] }], problems: [], conflicts: [] })
    await decide({ [review!.renames[0].key]: { choice: bank } })
    const [conflict] = (await sync()).review!.conflicts
    expect(conflict).toMatchObject({ id: bank, field: 'name', git: 'Lender', app: 'Treasury' })
    // Nobody answers for a while: the first answer still holds.
    expect(await sync(2)).toMatchObject({ review: { renames: [], conflicts: [{ id: bank }] } })
    await decide({ [conflict.key]: { choice: 'app', seen: { git: 'Lender', app: 'Treasury' } } })
    await sync()
    expect(await sync()).toMatchObject({ ...settled, review: { renames: [], conflicts: [], totals: { gone: 0, outbound: 1 } } })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    expect(git.files(edits!.branch)['shop.dsl']).toBe(DSL.replace('softwareSystem "Bank"', 'softwareSystem "Treasury"'))
    expect(git.merge(1)).toBe(true)
    expect(await sync(2)).toMatchObject({ ...settled, edits: null, review: { totals: { outbound: 0, conflicts: 0, renames: 0, gone: 0 } } })
    expect((await named('Treasury')).id).toBe(bank)
  }, 120_000)

  it('starts again from the branch when main changed the same file', async () => {
    await linked()
    await edit('Bank', { description: 'Holds the money' })
    await ask({ publish: 'a' })
    await sync()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    await ask({ publish: 'b' })
    const view = await sync()
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED', 'OPEN'])
    expect(git.files(view.edits!.branch)['shop.dsl']).toBe(DSL.replace('Sells things', 'Sells games').replace('Takes the money', 'Holds the money'))
    expect(git.merge(2)).toBe(true)
    expect((await sync(2)).review!.totals.outbound).toBe(0)
  }, 120_000)

  it('leaves a pull request that someone else changed, and one that was refused', async () => {
    await linked()
    await edit('Bank', { description: 'Holds the money' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    const hand = git.push({ 'README.md': 'by hand' }, { branch: edits!.branch })
    await edit('Bank', { description: 'Lends the money' })
    await ask({ publish: 'b' })
    expect(await sync()).toMatchObject({ ...settled, edits: { foreign: true, id: 1 } })
    expect(git.branches.get(edits!.branch)).toBe(hand)
    git.decline(1)
    await links.changeGitLink(pool, key, id, { autoPublish: true })
    await ask({ retry: 'c' })
    // What was refused is not what waits: "Lends" was never proposed to anyone.
    expect(await sync(2)).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    expect(git.files(git.pulls[1].from)['shop.dsl']).toContain('Lends the money')
    expect(git.branches.get(edits!.branch)).toBe(hand)
  }, 120_000)

  it('sends by itself once the changes rest, on the branch if so chosen', async () => {
    await linked({ autoPublish: true, publishMode: 'direct' })
    await edit('Bank', { name: 'The bank' })
    await sync()
    expect(git.files()['shop.dsl']).toBe(DSL)
    await sync()
    expect(git.files()['shop.dsl']).toBe(DSL.replace('"Bank"', '"The bank"'))
    // The name that comes back is the one that was sent: no question.
    expect(await sync(2)).toMatchObject({ ...settled, review: { totals: { outbound: 0, renames: 0, gone: 0 } } })
  }, 120_000)

  it('asks when both sides changed a value, and takes the answer', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs').replace('Buys things', 'Buys games') })
    const { review } = await sync()
    expect(review!.conflicts).toMatchObject([{ field: 'description', git: 'Theirs', app: 'Ours' }])
    expect(review!.labels[review!.conflicts[0].id]).toBe('Bank')
    expect((await named('Customer')).description).toBe('Buys games')
    expect((await named('Bank')).description).toBe('Ours')
    await decide({ [review!.conflicts[0].key]: { choice: 'git', seen: { git: 'Theirs', app: 'Ours' } } })
    expect(await sync()).toMatchObject({ decided: 0, review: { totals: { conflicts: 0, outbound: 0 } } })
    expect((await named('Bank')).description).toBe('Theirs')
    await edit('Bank', { description: 'Ours' })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs again') })
    const [{ key: again }] = (await sync()).review!.conflicts
    await decide({ [again]: { choice: 'app', seen: { git: 'Theirs again', app: 'Ours' } } })
    expect(await sync()).toMatchObject({ decided: 0, review: { totals: { conflicts: 0, outbound: 1 } } })
  }, 120_000)

  it('gives ids by a pull request, then follows a rename and a move without a question', async () => {
    await linked()
    await ask({ stamp: 'a' })
    const { stamps } = await sync()
    expect(git.files(stamps!.branch)['api.dsl']).toMatch(/^\/\/ The API team owns this file\.\n[\s\S]*maplespire\.id "[0-9a-z]+"/)
    expect(git.merge(1)).toBe(true)
    const { review } = await sync(2)
    expect(review).toMatchObject({ followed: 8, stamped: 8, totals: { outbound: 0, problems: 0 } })
    const { id } = await named('API')
    git.push({ 'api.dsl': git.files()['api.dsl'].replace('"API"', '"Backend"') })
    expect(await sync()).toMatchObject({ review: { totals: { renames: 0, gone: 0 } } })
    expect((await named('Backend')).id).toBe(id)
  }, 120_000)

  it('creates what Git adds and deletes only after an answer, diagrams included', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace('customer -> shop.web', 'mail = softwareSystem "Mail" "Sends mail"\n        shop.api -> mail "Sends with"\n        customer -> shop.web') })
    expect(await sync()).toMatchObject({ review: { followed: 10 } })
    expect(await named('Mail')).toMatchObject({ description: 'Sends mail' })
    const bank = await named('Bank')
    const paying = async () => (Object.values((await model()).connections) as Item[]).filter(({ label }) => label?.startsWith('Pays')).map(({ label }) => label)
    git.push({ 'shop.dsl': git.files()['shop.dsl'].replace('"Pays"', '"Pays through"') })
    await sync()
    // The one of the DSL, and the one that the parser deduced between the two systems.
    expect(await paying()).toEqual(['Pays through', 'Pays through'])
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const { review } = await sync()
    expect(review!.gone.map((item) => review!.labels[item.id]).sort()).toEqual(['Bank', 'Mail'])
    expect(await named('Bank')).toBeDefined()
    await decide(Object.fromEntries(review!.gone.map((item) => [item.key, { choice: 'delete', seen: { git: '', app: item.signature } }])))
    expect(await sync()).toMatchObject({ review: { followed: 6, totals: { gone: 0, onlyInApp: 0 } } })
    const { objects, connections, diagrams } = await model()
    expect(objects[bank.id]).toBeUndefined()
    expect(Object.values(connections).filter((item) => [(item as { toId: string }).toId, (item as { fromId: string }).fromId].includes(bank.id))).toEqual([])
    expect(JSON.stringify(diagrams)).not.toContain(bank.id)
  }, 120_000)

  it('pairs with a model that exists, and refuses to import over it', async () => {
    await ops.createModelEntities(repo, rootUrl, 'objects', { mine: { id: 'mine', name: 'Bank', type: 'system', description: 'Ours', scope: 'internal', status: 'live' } }, key)
    await link()
    expect(await sync()).toMatchObject({ error: { code: 'not-empty' }, linked: false })
    await links.changeGitLink(pool, key, id, { firstLink: 'match' })
    expect(await sync()).toMatchObject({ ...settled, review: { conflicts: [{ id: 'mine', field: 'description', git: 'Takes the money', app: 'Ours' }] } })
    expect((await named('Bank')).id).toBe('mine')
    expect(Object.keys((await model()).objects)).toHaveLength(5)
  }, 120_000)

  it('says what is wrong and goes on once it is repaired', async () => {
    await linked()
    git.push({ 'api.dsl': 'api = contaner "API"\n' })
    expect(await sync()).toMatchObject({ error: { code: 'dsl-refused', message: expect.stringContaining('contaner') as string } })
    git.push({ 'api.dsl': API })
    expect(await sync()).toMatchObject(settled)
    git.failing = { match: /./, status: 503 }
    expect(await sync()).toMatchObject({ error: { code: 'git-unavailable' } })
    git.failing = null
    const head = git.rewrite({ 'shop.dsl': DSL.replace('Sells things', 'Sells games'), 'api.dsl': API })
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten', message: head } })
    expect((await named('Shop')).description).toBe('Sells things')
    await ask({ acceptHistory: head })
    expect(await sync()).toMatchObject(settled)
    expect((await named('Shop')).description).toBe('Sells games')
    await links.changeGitLink(pool, key, id, { token: { enc: crypto.encryptSecret('wrong-token'), hint: '…oken' } })
    expect(await sync()).toMatchObject({ error: { code: 'git-access' } })
  }, 120_000)

  it('keeps no state of a model that storage refused, at the first import or later', async () => {
    const state = async () => (await pool.query<{ base: unknown; commit_sha: string | null }>('SELECT base, commit_sha FROM git_links WHERE id = $1', [id])).rows[0]
    const refusing = async (name: string, change: Partial<Item>) => {
      const refused = vi.spyOn(storage, 'save').mockRejectedValue(new Error('disk full'))
      try {
        await edit(name, change)
        const before = await state()
        expect((await sync()).error).not.toBeNull()
        expect(refused).toHaveBeenCalled()
        expect(await state()).toEqual(before)
      } finally {
        refused.mockRestore()
      }
    }
    await link()
    await sync()
    await imports.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId,
      killSwitch: () => true, cellId: 'cell-git', projectionWaitMs: 0, log: () => {}, warn: () => {},
    }).tick()
    await refusing('Bank', { description: 'Only in memory' })
    expect((await state()).base).toBeNull()
    expect(await sync(2)).toMatchObject(settled)
    // Git says what MapleSpire says already: nothing to write, and still something to store.
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Lends') })
    await refusing('Bank', { shortDescription: 'Lends' } as Partial<Item>)
    expect(await sync()).toMatchObject({ ...settled, commit: git.branches.get('main') })
  }, 120_000)

  describe('relationships that end on a frame', () => {
    const wire = (cid: string, fromId: string, toId: string) => ops.createModelEntities(repo, rootUrl, 'connections', { [cid]: { id: cid, fromId, toId, label: `Wire ${cid}`, status: 'live' } }, key)
    const wires = async (...ids: string[]) => {
      const { connections } = await model()
      return ids.map((cid) => connections[cid])
    }
    beforeEach(async () => {
      await linked()
      for (const [frame, names] of [['f1', ['API', 'Web']], ['f2', ['Bank']]] as const) {
        const objectIds = await Promise.all(names.map(async (name) => (await named(name)).id))
        await ops.writeInlineEntities(repo, rootUrl, 'groups', { [frame]: { id: frame, name: `Frame ${frame}`, type: 'group', objectIds } })
      }
      await wire('w1', 'f1', (await named('Bank')).id)
      await wire('w2', (await named('Customer')).id, 'f1')
      await wire('w3', 'f1', 'f2')
    }, 120_000)

    it('stay as they are, and never go to Git', async () => {
      const before = await wires('w1', 'w2', 'w3')
      expect(before.every(Boolean)).toBe(true)
      expect(await sync(2)).toMatchObject({ ...settled, review: { totals: { ...quiet, onlyInApp: 3, moved: 0 } } })
      await ask({ stamp: 'a' })
      const { stamps } = await sync()
      expect(JSON.stringify(git.files(stamps!.branch))).not.toMatch(/Wire|Frame/)
      git.merge(1)
      expect(await sync(2)).toMatchObject({ ...settled, review: { followed: 8, stamped: 8, totals: { onlyInApp: 3, problems: 0 } } })
      await edit('Bank', { description: 'Holds it' })
      await ask({ publish: 'a' })
      const { edits } = await sync()
      const main = git.files()
      expect(git.files(edits!.branch)).toEqual({ ...main, 'shop.dsl': main['shop.dsl'].replace('Takes the money', 'Holds it') })
      expect(await wires('w1', 'w2', 'w3')).toEqual(before)
    }, 120_000)

    it('one that Git follows and that was moved to a frame keeps this end, and only its text is sent', async () => {
      const { id: pays } = await named('Pays')
      await edit('Pays', { toId: 'f2', label: 'Pays into' } as Partial<Item>)
      await ask({ publish: 'a' })
      const { edits, review } = await sync()
      expect(review!.totals).toMatchObject({ gone: 0, conflicts: 0, moved: 1 })
      expect(git.files(edits!.branch)).toEqual({ ...git.files(), 'shop.dsl': DSL.replace('"Pays"', '"Pays into"') })
      git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
      expect(await sync(2)).toMatchObject({ error: null })
      expect((await wires(pays))[0]).toMatchObject({ toId: 'f2', label: 'Pays into' })
    }, 120_000)

    it('are named before an element that they end on is deleted, and only they go with it', async () => {
      const { id: bank } = await named('Bank')
      git.push({ 'shop.dsl': withoutBank })
      const { review } = await sync()
      const about = review!.gone.find((gone) => gone.id === bank)!
      expect(about.others).toContain('w1')
      await decide({ [about.key]: { choice: 'delete', seen: { git: '', app: about.signature } } })
      expect(await sync()).toMatchObject({ error: null })
      expect((await wires('w1', 'w2', 'w3')).map(Boolean)).toEqual([false, true, true])
      expect((await model()).objects[bank]).toBeUndefined()
    }, 120_000)
  })

  it('stops before it writes when the link was changed or removed meanwhile', async () => {
    await linked()
    const { runSyncInWorker } = await import('./parsing.js')
    const during = (change: () => Promise<unknown>) => newQueue({
      sync: async (operation, input, seed) => {
        const result = await runSyncInWorker(operation, input, seed)
        if (operation === 'pass') await change()
        return result
      },
    })
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    queue = during(() => links.changeGitLink(pool, key, id, { paused: true }))
    await sync()
    expect((await named('Shop')).description).toBe('Sells things')
    await links.changeGitLink(pool, key, id, { paused: false })
    // A user writes the same field between the reading and the writing.
    queue = during(() => edit('Shop', { description: 'Sells toys' }))
    await sync()
    expect((await named('Shop')).description).toBe('Sells toys')
    queue = newQueue()
    expect(await sync()).toMatchObject({ review: { conflicts: [{ git: 'Sells games', app: 'Sells toys' }] } })
  }, 120_000)

  /** Runs `change` once, between the reading of the model and the writing. */
  const meanwhile = async (change: () => Promise<unknown>) => {
    const { runSyncInWorker } = await import('./parsing.js')
    queue = newQueue({
      sync: async (operation, input, seed) => {
        const result = await runSyncInWorker(operation, input, seed)
        if (operation === 'pass') await change()
        return result
      },
    })
    const view = await sync()
    queue = newQueue()
    return view
  }

  // The writer checks and writes in one step, and stops at what moved. What the NEXT runs make of it.
  describe('an item that moves while the sync writes', () => {
    /** One run. `change` is called at the last wait before the item at `position` is written, with the ids in the order of the writes. */
    const whileWriting = async (position: number, change: (ids: string[]) => Promise<unknown>) => {
      const { runSyncInWorker } = await import('./parsing.js')
      const store = links.gitLinkPgStore(pool, 'cell-git', 60_000)
      let ids: string[] = [], waits = -1, changed = 0
      queue = newQueue({
        sync: async (operation, input, seed) => {
          const result = await runSyncInWorker(operation, input, seed)
          if (operation === 'pass') {
            ids = Object.keys((result as unknown as { comparison: { objects: Record<string, unknown> } }).comparison.objects)
            waits = 0
          }
          return result
        },
      }, { ...store, holds: async (row) => {
        // The first two are before the new items; then one before each item.
        if (waits >= 0 && (waits += 1) === position + 3) { changed += 1; await change(ids) }
        return store.holds(row)
      } })
      const view = await sync()
      queue = newQueue()
      expect(changed, 'control: changed during the writing').toBe(1)
      return { view, ids }
    }
    const state = async () => (await pool.query<{ base: Record<string, unknown>; commit_sha: string }>('SELECT base, commit_sha FROM git_links WHERE id = $1', [id])).rows[0]
    const nothingSent = (main: string) => {
      expect(git.pulls).toEqual([])
      expect([...git.branches]).toEqual([['main', main]])
      expect(git.calls.filter((call) => !call.startsWith('GET'))).toEqual([])
    }
    const modes = [
      ['by hand', { autoPublish: false }], ['by itself, as a pull request', { autoPublish: true }], ['by itself, on the branch', { autoPublish: true, publishMode: 'direct' }],
    ] as const

    it.each(modes)('the same field: the run keeps nothing, the next ones ask, and nothing goes to Git (published %s)', async (_how, settings) => {
      await linked(settings)
      const before = await state()
      git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs') })
      const main = git.branches.get('main')!
      git.calls.length = 0
      const { view } = await whileWriting(0, () => edit('Bank', { description: 'Ours' }))
      expect(await state()).toEqual(before)
      expect(view).toMatchObject({ error: null, commit: before.commit_sha })
      // An automatic publication needs two runs that find the same.
      for (let n = 0; n < 4; n += 1) {
        expect(await sync()).toMatchObject({ ...settled, edits: null, review: { outbound: [], conflicts: [{ field: 'description', git: 'Theirs', app: 'Ours' }], totals: { outbound: 0, conflicts: 1 } } })
      }
      expect((await named('Bank')).description).toBe('Ours')
      nothingSent(main)
      expect(warnings).toEqual([])
    }, 120_000)

    it.each(modes)('deleted: the run keeps nothing, the next ones say so, and nothing goes to Git (published %s)', async (_how, settings) => {
      await linked(settings)
      const { id: bank } = await named('Bank')
      const { id: pays } = await named('Pays')
      const before = await state()
      git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs') })
      const main = git.branches.get('main')!
      git.calls.length = 0
      const { view } = await whileWriting(0, async () => {
        await ops.deleteModelEntities(repo, rootUrl, 'connections', [pays])
        await ops.deleteModelEntities(repo, rootUrl, 'objects', [bank])
      })
      expect(await state()).toEqual(before)
      expect(view).toMatchObject({ error: null, commit: before.commit_sha })
      for (let n = 0; n < 4; n += 1) {
        const { review, ...link } = await sync()
        expect(link).toMatchObject({ ...settled, edits: null })
        expect(review).toMatchObject({ outbound: [], conflicts: [], removedInApp: expect.arrayContaining([bank, pays]), totals: { outbound: 0 } })
      }
      expect((await model()).objects[bank]).toBeUndefined()
      nothingSent(main)
      expect(warnings).toEqual([])
    }, 120_000)

    it.each(modes)('the second of three: the first, already written, is not taken for an edit of MapleSpire (published %s)', async (_how, settings) => {
      await linked(settings)
      const before = await state()
      const theirs: Record<string, string> = { Customer: 'Buys games', Shop: 'Sells games', Bank: 'Takes the games' }
      git.push({ 'shop.dsl': DSL.replace('Buys things', theirs.Customer).replace('Sells things', theirs.Shop).replace('Takes the money', theirs.Bank) })
      const main = git.branches.get('main')!
      git.calls.length = 0
      const nameOf = async (item: string) => ((await model()).objects[item] as Item).name!
      let order: string[] = []
      await whileWriting(1, async (ids) => {
        order = await Promise.all(ids.map(nameOf))
        await edit(order[1], { description: 'Ours' })
      })
      expect([...order].sort()).toEqual(['Bank', 'Customer', 'Shop'])
      const described = async () => Promise.all(order.map(async (name) => (await named(name)).description))
      const [first, , third] = await described()
      expect(first, 'control: written before the run stopped').toBe(theirs[order[0]])
      expect(third, 'control: not written').not.toBe(theirs[order[2]])
      expect(await state()).toEqual(before)
      for (let n = 0; n < 4; n += 1) {
        expect(await sync()).toMatchObject({ ...settled, edits: null, review: { outbound: [], conflicts: [{ field: 'description', git: theirs[order[1]], app: 'Ours' }], totals: { outbound: 0, conflicts: 1 } } })
      }
      expect(await described()).toEqual([theirs[order[0]], 'Ours', theirs[order[2]]])
      nothingSent(main)
      expect(warnings).toEqual([])
    }, 120_000)
  })

  it('200 items changed at once by Git go into one head; 200 new ones are still split', async () => {
    const many = (from: number, text: string) => Array.from({ length: 200 }, (_, n) => `        many${from + n} = softwareSystem "Many ${from + n}" "${text}"\n`).join('')
    const dsl = (text: string, more = '') => DSL.replace('        customer -> shop.web', () => `${many(0, text)}${more}        customer -> shop.web`)
    git.push({ 'shop.dsl': dsl('Before') })
    await linked()
    const segments = async () => {
      const root = (await repo.find<{ modelMetaUrl: AutomergeUrl }>(rootUrl as AutomergeUrl)).doc()!
      const { editsObjectShardUrls = [] } = (await repo.find<{ editsObjectShardUrls?: AutomergeUrl[] }>(root.modelMetaUrl)).doc()!
      return Promise.all(editsObjectShardUrls.map(async (url) => Object.values((await repo.find<{ objects?: Record<string, Item> }>(url)).doc()!.objects ?? {})))
    }
    const sizes = async () => (await segments()).map((held) => held.length)
    const { fsckWorkspace } = await import('../maintenance/workspaceFsck.js')
    const fsck = async () => {
      await repo.flush()
      // The registration of the documents is replaced in this suite: it is made here.
      await pool.query(`INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
        SELECT DISTINCT split_part(key, '/', 1), $1, $2 FROM automerge_storage WHERE created_at >= $3 AND key NOT LIKE 'storage-adapter-id%' ON CONFLICT DO NOTHING`, [key.landscapeId, key.versionId, startedAt])
      return fsckWorkspace(pool, repo, key, rootUrl)
    }
    const before = await sizes()
    expect(await fsck()).toMatchObject({ status: 'clean', findings: [] })
    git.push({ 'shop.dsl': dsl('After') })
    expect(await sync()).toMatchObject({ ...settled, review: { totals: { outbound: 0, conflicts: 0 } } })
    const updated = await sizes()
    expect(await fsck()).toMatchObject({ status: 'clean', findings: [] })
    expect((Object.values((await model()).objects) as Item[]).filter(({ description }) => description === 'After')).toHaveLength(200)
    git.push({ 'shop.dsl': dsl('After', many(200, 'New')) })
    expect(await sync()).toMatchObject({ ...settled, review: { totals: { outbound: 0, conflicts: 0 } } })
    const created = await sizes()
    // The import split them, and left 13 of them in the head.
    expect(before).toEqual([32, 32, 32, 32, 32, 32, 13])
    // The updates open no segment: the head of the moment takes them all.
    expect(updated).toEqual([32, 32, 32, 32, 32, 32, 200])
    expect(await fsck()).toMatchObject({ status: 'clean', findings: [] })
    // The creations do: 32 in each, and what is left in the last.
    expect(created).toEqual([...updated, 32, 32, 32, 32, 32, 32, 8])
    expect((Object.values((await model()).objects) as Item[]).filter(({ description }) => description === 'New')).toHaveLength(200)
  }, 300_000)

  it('does not bring back what a user deletes while it runs', async () => {
    await linked()
    const bank = await named('Bank')
    const { id } = bank
    // In a base shard, as after a compaction: a deletion leaves the copy that it holds.
    const root = (await repo.find<{ modelMetaUrl: AutomergeUrl }>(rootUrl as AutomergeUrl)).doc()
    const shard = repo.create({ objects: { [id]: structuredClone(bank) } })
    await ops.deleteModelEntities(repo, rootUrl, 'objects', [id])
    ;(await repo.find<{ objectShardUrls?: string[]; deletedObjectIds: string[] }>(root.modelMetaUrl)).change((meta) => {
      meta.objectShardUrls = [...(meta.objectShardUrls ?? []), shard.url]
      meta.deletedObjectIds.splice(0)
    })
    expect(await named('Bank')).toMatchObject({ id })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Lends the money') })
    await meanwhile(() => ops.deleteModelEntities(repo, rootUrl, 'objects', [id]))
    expect((await model()).objects[id]).toBeUndefined()
    await sync()
    expect((await model()).objects[id]).toBeUndefined()
  }, 120_000)

  // A damaged list, which lacks the write head: the sync reads an older copy, and the head is written.
  it('says that it does not get to the end, when a field is never what was read', async () => {
    const { STALLED_AFTER } = queues
    await linked()
    const { objects } = structuredClone(await model())
    await edit('Bank', { description: 'Ours' })
    const root = (await repo.find<{ modelMetaUrl: AutomergeUrl }>(rootUrl as AutomergeUrl)).doc()
    const shard = repo.create({ objects })
    const meta = await repo.find<{ objectShardUrls?: string[] }>(root.modelMetaUrl)
    const before = [...meta.doc().objectShardUrls ?? []]
    meta.change((doc) => { doc.objectShardUrls = [shard.url] })
    expect(await named('Bank')).toMatchObject({ description: 'Takes the money' })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Lends the money') })
    expect(await sync(STALLED_AFTER - 1)).toMatchObject({ error: null })
    expect(await sync()).toMatchObject({ error: { code: 'stalled', message: 'description of "Bank" changed while the sync was reading' } })
    const { rows: [{ later }] } = await pool.query("SELECT next_run_at > now() + interval '30 seconds' AS later FROM git_links WHERE id = $1", [id])
    expect(later).toBe(true)
    // Once the model reads what is written, the question comes, and the message goes.
    meta.change((doc) => { doc.objectShardUrls = before })
    expect(await sync()).toMatchObject({ ...settled, review: { conflicts: [{ git: 'Lends the money', app: 'Ours' }] } })
  }, 120_000)

  it('does not apply an answer to another conflict', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    await edit('Shop', { description: 'Ours too' })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs') })
    const { review } = await sync()
    expect(review!.totals).toMatchObject({ conflicts: 1, outbound: 1 })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Theirs').replace('Sells things', 'Theirs too') })
    await decide({ [review!.conflicts[0].key]: { choice: 'git', seen: { git: 'Theirs', app: 'Ours' } } })
    expect(await sync()).toMatchObject({ review: { conflicts: [{ git: 'Theirs too', app: 'Ours too' }] } })
    expect((await named('Bank')).description).toBe('Theirs')
    expect((await named('Shop')).description).toBe('Ours too')
  }, 120_000)

  it('finds the import again for the commit that it was made for', async () => {
    await link()
    // The job is there, and the run stopped before it could note it.
    await sync()
    await pool.query("UPDATE git_links SET import_job = 'asked' WHERE version_id = $1", [key.versionId])
    git.push({ 'shop.dsl': DSL.replace('customer = person', 'mail = softwareSystem "Mail"\n        customer = person') })
    await sync()
    await imports.createModelImportQueue({
      store: jobs.modelImportPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId,
      killSwitch: () => true, cellId: 'cell-git', projectionWaitMs: 0, log: () => {}, warn: () => {},
    }).tick()
    expect(await sync(3)).toMatchObject({ ...settled, review: { totals: { conflicts: 0, outbound: 0, gone: 0 } } })
    expect(await named('Mail')).toBeDefined()
    expect(await named('Bank')).toMatchObject({ description: 'Takes the money' })
  }, 120_000)

  it('does not read the repository again for a parser that does not answer, and gives up on a DSL that stops it', async () => {
    await linked()
    const { GitSyncError } = await import('./errors.js')
    const failing = (code: 'parser-unavailable' | 'dsl-unread') => newQueue({ parse: () => Promise.reject(new GitSyncError(code, 'no')) })
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    queue = failing('parser-unavailable')
    await sync()
    git.calls.length = 0
    expect(await sync()).toMatchObject({ error: { code: 'parser-unavailable' } })
    expect(git.calls.filter((call) => call.includes('/src/') || call.includes('diffstat'))).toEqual([])
    queue = failing('dsl-unread')
    expect(await sync()).toMatchObject({ error: { code: 'dsl-unread' } })
    // Kept: the parser is not asked again before someone says so.
    queue = newQueue()
    expect(await sync()).toMatchObject({ error: { code: 'dsl-unread' } })
    await ask({ retry: 'a' })
    expect(await sync()).toMatchObject(settled)
    expect((await named('Shop')).description).toBe('Sells games')
  }, 120_000)

  it('finds its own commit after a run that could not note it, and leaves the work of others', async () => {
    await linked()
    await edit('Bank', { description: 'First' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    await edit('Bank', { description: 'Second' })
    await ask({ publish: 'b' })
    queue = crashing((update) => 'edits' in update && update.attempt === null)
    await sync()
    queue = newQueue()
    await ask({ publish: 'c' })
    const found = (await sync()).edits!
    expect(found).toMatchObject({ id: 1, state: 'OPEN', head: git.branches.get(edits!.branch) })
    expect(found.foreign).toBeUndefined()

    // Someone commits on our branch, and the pull request is refused: the same changes go to another branch.
    const hand = git.push({ 'README.md': 'by hand' }, { branch: edits!.branch })
    git.decline(1)
    await pool.query('UPDATE git_links SET edits = NULL WHERE version_id = $1', [key.versionId])
    await edit('Bank', { description: 'First' })
    await ask({ publish: 'd' })
    const other = (await sync()).edits!
    expect(other.branch).not.toBe(edits!.branch)
    expect(git.branches.get(edits!.branch)).toBe(hand)
  }, 120_000)

  it('publishes by itself an edit, not a model that was rewritten', async () => {
    const many = Array.from({ length: 21 }, (_, n) => `        s${n} = softwareSystem "S${n}" "Before"`).join('\n')
    git.push({ 'shop.dsl': DSL.replace('customer = person', `${many.trim()}\n        customer = person`) })
    await linked({ autoPublish: true })
    for (let n = 0; n < 21; n += 1) await edit(`S${n}`, { description: 'After' })
    expect(await sync(3)).toMatchObject({ edits: null, review: { totals: { outbound: 21 } } })
    await ask({ publish: 'a' })
    expect(await sync()).toMatchObject({ edits: { state: 'OPEN' } })
  }, 120_000)

  it('asks nothing when a change was edited again before its merge', async () => {
    await linked()
    await edit('Bank', { description: 'First' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Second' })
    git.merge(1)
    expect(await sync(2)).toMatchObject({ review: { totals: { conflicts: 0 }, outbound: [{ from: 'First', to: 'Second' }] } })
  }, 120_000)

  /** A queue whose store fails once, on the save that `when` picks: the process died there. */
  const crashing = (when: (update: Record<string, unknown>) => boolean) => {
    const store = links.gitLinkPgStore(pool, 'cell-git', 60_000)
    let armed = true
    return queues.createGitSyncQueue({
      store: { ...store, save: async (row, update) => {
        if (armed && when(update as Record<string, unknown>)) { armed = false; throw new Error('crash') }
        return store.save(row, update)
      } }, db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId, running: () => true, nudgeImport: () => {}, warn: (line) => { warnings.push(line) },
    })
  }
  const during = async (change: () => Promise<unknown>) => {
    const { runSyncInWorker } = await import('./parsing.js')
    let once = true
    return newQueue({ sync: async (operation, input, seed) => {
      const result = await runSyncInWorker(operation, input, seed)
      if (operation === 'pass' && once) { once = false; await change() }
      return result
    } })
  }
  const all = async () => { const { objects, connections } = await model(); return { objects: Object.values(objects) as Item[], connections: Object.values(connections) as Array<Item & { fromId: string; toId: string }> } }
  const dangling = async () => {
    const { objects, connections } = await all(); const ids = new Set(objects.map(({ id }) => id))
    return [...objects.filter(({ parentId }) => parentId && !ids.has(parentId)).map(({ name }) => `object ${name}`),
      ...connections.filter(({ fromId, toId }) => !ids.has(fromId) || !ids.has(toId)).map(({ label }) => `connection ${label}`)]
  }
  const names = async () => (await all()).objects.map(({ name }) => name).sort()
  const stampAll = async () => { await ask({ stamp: 's' }); const view = await sync(); expect(git.merge(view.stamps!.id)).toBe(true); return sync(2) }

  it('finds what it wrote before it stopped', async () => {
    await linked()
    await sync()
    git.push({ 'shop.dsl': DSL.replace('customer -> shop.web', 'mail = softwareSystem "Mail  gate" "Sends mail" "Zed,alpha" {\n            smtp = container "SMTP" "x" "Java and Spring Boot 3, PostgreSQL 16.1"\n            url "https://x.test/a b"\n        }\n        shop.api -> mail.smtp "Sends with" "SMTP / TLS 1.3"\n        customer -> shop.web').replace('Buys things', 'Buys games').replace('"React 18"', '"Java and Spring Boot 3, Vue.js v3"').replace('"HTTPS, JSON, gRPC"', '"SMTP / TLS 1.3"') })
    queue = crashing((update) => 'base' in update)
    await sync()
    expect(warnings.splice(0)).toEqual([expect.stringContaining('crash')])
    const first = await all()
    expect(first.objects).toHaveLength(7)
    queue = newQueue()
    const view = await sync()
    expect(view).toMatchObject({ error: null, review: { totals: { conflicts: 0, outbound: 0, renames: 0, gone: 0, onlyInApp: 0 } } })
    expect((await all()).objects.map(({ id }) => id).sort()).toEqual(first.objects.map(({ id }) => id).sort())
    expect((await all()).connections).toHaveLength(first.connections.length)
  }, 120_000)

  // Seen once under load, unexplained: a run that wrote the elements and not yet their relationships.
  it.each([['the lease was taken away', false], ['PostgreSQL did not answer', true]])('writes the relationships that it had not when %s', async (_why, fails) => {
    await linked()
    const before = await all()
    git.push({ 'shop.dsl': DSL.replace('customer -> shop.web', 'mail = softwareSystem "Mail" "Sends mail"\n        shop.api -> mail "Sends with"\n        customer -> shop.web') })
    const store = links.gitLinkPgStore(pool, 'cell-git', 60_000)
    queue = newQueue(undefined, { ...store, holds: async (row) => {
      if ((await all()).objects.length === before.objects.length) return store.holds(row)
      if (fails) throw new Error('no connection')
      return false
    } })
    await sync()
    expect(warnings.splice(0)).toEqual(fails ? [expect.stringContaining('no connection')] : [])
    const first = await all()
    expect([first.objects.length - before.objects.length, first.connections.length - before.connections.length]).toEqual([1, 0])
    queue = newQueue()
    expect(await sync(2)).toMatchObject({ error: null, review: { totals: { conflicts: 0, outbound: 0, renames: 0, gone: 0, onlyInApp: 0 } } })
    const last = await all()
    expect(last.objects.map(({ id }) => id).sort()).toEqual(first.objects.map(({ id }) => id).sort())
    expect(last.connections.length - before.connections.length).toBe(1)
    expect(await dangling()).toEqual([])
  }, 120_000)

  it('finds what it created, under the name that someone gave it since', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace('customer -> shop.web', 'mail = softwareSystem "Mail" "Sends mail"\n        customer -> shop.web') })
    queue = crashing((update) => 'base' in update)
    await sync()
    await edit('Mail', { name: 'Post' })
    queue = newQueue()
    await sync()
    expect(await names()).toEqual(['API', 'Bank', 'Customer', 'Post', 'Shop', 'Web'])
  }, 120_000)

  it('ends a deletion that it had begun', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const { review } = await sync()
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    queue = crashing((update) => 'base' in update)
    await sync()
    queue = newQueue()
    expect(await sync()).toMatchObject({ decided: 0, error: null, review: { followed: 6, totals: { gone: 0, onlyInApp: 0, conflicts: 0 } } })
    expect(await dangling()).toEqual([])
  }, 120_000)

  it('finds the pull request that it could not note', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    queue = crashing((update) => Boolean((update.edits as { id?: number } | undefined)?.id))
    expect((await sync()).edits).toBeNull()
    expect(git.pulls).toHaveLength(1)
    queue = newQueue()
    expect(await sync()).toMatchObject({ requested: [], edits: { id: 1, state: 'OPEN' } })
    expect(git.pulls).toHaveLength(1)
    expect(git.files(git.pulls[0].from)['shop.dsl']).toContain('Ours')
  }, 120_000)

  it('finds the update that it could not note', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Ours 2' })
    await ask({ publish: 'b' })
    // The first save that follows the commit.
    const before = git.branches.get(git.pulls[0].from)
    queue = crashing(() => git.branches.get(git.pulls[0].from) !== before)
    await sync()
    expect(git.files(git.pulls[0].from)['shop.dsl']).toContain('Ours 2')
    queue = newQueue()
    const view = await sync()
    expect(view.edits).toMatchObject({ id: 1, state: 'OPEN' })
    expect(view.edits!.foreign).toBeUndefined()
  }, 120_000)

  it('goes on publishing after an update that it could not note', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'Ours' })
    await sync(2)
    expect(git.pulls).toHaveLength(1)
    await edit('Bank', { description: 'Ours 2' })
    await sync()
    // The first save that follows the commit.
    const before = git.branches.get(git.pulls[0].from)
    queue = crashing(() => git.branches.get(git.pulls[0].from) !== before)
    await sync()
    expect(git.files(git.pulls[0].from)['shop.dsl']).toContain('Ours 2')
    queue = newQueue()
    await sync(2)
    await edit('Bank', { description: 'Ours 3' })
    await sync(4)
    expect(git.files(git.pulls.at(-1)!.from)['shop.dsl']).toContain('Ours 3')
  }, 120_000)

  it('does not delete a system while someone adds to it', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const { review } = await sync()
    const bank = await named('Bank')
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    queue = await during(() => ops.createModelEntities(repo, rootUrl, 'objects', { kid: { id: 'kid', name: 'Kid', type: 'app', parentId: bank.id, status: 'live' } }, key))
    await sync()
    expect(await dangling()).toEqual([])
  }, 120_000)

  it('does not delete what someone edits meanwhile', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const { review } = await sync()
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    queue = await during(() => edit('Bank', { description: 'A long text typed meanwhile' }))
    await sync()
    expect(await named('Bank')).toMatchObject({ description: 'A long text typed meanwhile' })
  }, 120_000)

  it('follows two relationships between the same ends, and sends nothing that the parser refuses', async () => {
    const twice = DSL.replace('shop.api -> bank "Pays"', 'shop.api -> bank "Pays"\n        shop.api -> bank "Refunds"')
    await linked()
    const { id } = await named('Pays')
    git.push({ 'shop.dsl': twice })
    await sync()
    expect((await named('Pays')).id).toBe(id)
    await edit('Refunds', { label: 'Pays back' })
    git.push({ 'shop.dsl': twice.replace('"Pays"', '"Pays now"') })
    const { review } = await sync()
    expect(review!.totals).toMatchObject({ gone: 0, conflicts: 0, outbound: 1 })
    expect((await named('Pays now')).id).toBe(id)
    git.push({ 'shop.dsl': twice.replace('"Refunds"', '"Pays"') })
    expect(await sync()).toMatchObject({ error: { code: 'dsl-refused' } })
    // The same label on both, from MapleSpire: Git must not get a DSL that the parser refuses.
    git.push({ 'shop.dsl': twice })
    await edit('Pays back', { label: 'Pays' })
    await ask({ publish: 'a' })
    const view = await sync()
    expect(view.review!.blocked?.[0]).toMatch(/refuses/)
    expect(git.pulls).toEqual([])
  }, 120_000)

  it('keeps the form of the DSL', async () => {
    const odd = '\uFEFF' + `!const ORG "Acme"
workspace "Épicerie" {
	!identifiers hierarchical
	model {
		archetypes {
			micro = container {
				technology "Go"
				tags "Micro"
			}
		}
		client = person "Zoë 日本" "Achète 🍎"
		legacy = softwareSystem "Héritage" """
			First line
			Second line
			"""
		shop = softwareSystem "\${ORG} Shop" {
			web = container "Wéb" "The pages" "React 18"
			api = micro "Ünit"
			db = container "Naïve" "Store" "PostgreSQL" "Database"
		}
		client -> shop.web "Utilise"
		shop.web -> shop.api "Calls"
	}
}
`.replaceAll('\n', '\r\n')
    git.push({ 'shop.dsl': odd })
    const start = await linked()
    expect(start).toMatchObject({ error: null, review: { followed: 8, totals: { outbound: 0, conflicts: 0 } } })
    await edit('Zoë 日本', { name: 'Zoé 日本 🍏', description: 'Ligne 1\nLigne 2' })
    await edit('Naïve', { description: 'Größe "x" \\ y' })
    await edit('Ünit', { description: 'From here' })
    await edit('Héritage', { description: 'Un\n\nDeux' })
    await ask({ publish: 'a' })
    const view = await sync()
    expect(view.edits).toMatchObject({ state: 'OPEN' })
    const sent = git.files(view.edits!.branch)['shop.dsl']
    expect(sent.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/)
    expect(git.merge(1)).toBe(true)
    const after = await sync(2)
    expect(after.review!.totals).toMatchObject({ conflicts: 0, renames: 0, gone: 0 })
    await stampAll()
    expect((await sync()).review).toMatchObject({ totals: { problems: 0, conflicts: 0, gone: 0 } })
  }, 120_000)

  it('links again a model whose ids are in the DSL', async () => {
    await linked()
    await stampAll()
    await links.deleteGitLink(pool, key, id)
    await link({ firstLink: 'match' })
    const view = await sync()
    expect(view).toMatchObject({ error: null, review: { followed: 8, totals: { problems: 0 } } })
  }, 120_000)

  it('imports a repository that already carries ids', async () => {
    await linked()
    await stampAll()
    await links.deleteGitLink(pool, key, id)
    const { objects, connections } = await all()
    await ops.deleteModelEntities(repo, rootUrl, 'connections', connections.map(({ id }) => id))
    await ops.deleteModelEntities(repo, rootUrl, 'objects', objects.map(({ id }) => id))
    const view = await linked()
    expect(view).toMatchObject({ error: null, review: { followed: 8, totals: { problems: 0 } } })
  }, 120_000)

  it('does not open again a pull request that was refused when Git changes something else', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'A' })
    await sync(2)
    git.decline(1)
    await ask({ retry: 'x' })
    await sync(2)
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    const view = await sync(4)
    expect((await named('Shop')).description).toBe('Sells games')
    expect(view).toMatchObject({ edits: { state: 'DECLINED' }, review: { totals: { outbound: 1 } } })
    expect(git.pulls).toHaveLength(1)
  }, 120_000)

  it('takes for a change of Git the text of a pull request that it withdrew', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Takes the money' })
    expect(await sync()).toMatchObject({ edits: null })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'One') })
    expect(await sync()).toMatchObject({ ...settled, review: { totals: { outbound: 0, conflicts: 0 } } })
    expect((await named('Bank')).description).toBe('One')
  }, 120_000)

  it('does not open again a pull request that was refused a moment ago', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'A' })
    await sync(2)
    git.decline(1)
    // An edit that Git does not follow, before the pull request is looked at again.
    await edit('Shop', { notes: 'Mine' } as Partial<Item>)
    expect(await sync(3)).toMatchObject({ error: null, edits: { state: 'DECLINED' }, review: { totals: { outbound: 1 } } })
    expect(git.pulls).toHaveLength(1)
    // Someone asks: it goes again.
    await ask({ publish: 'a' })
    expect(await sync()).toMatchObject({ requested: [], edits: { id: 2, state: 'OPEN' } })
  }, 120_000)

  it('sends what is asked while its pull request was refused a moment ago', async () => {
    await linked()
    await edit('Bank', { description: 'A' })
    await ask({ publish: 'a' })
    await sync()
    queue = await during(async () => { git.decline(1) })
    await edit('Bank', { description: 'B' })
    await ask({ publish: 'b' })
    await sync()
    queue = newQueue()
    expect(await sync()).toMatchObject({ requested: [], edits: { id: 2, state: 'OPEN' } })
    expect(git.files(git.pulls[1].from)['shop.dsl']).toContain('"B"')
  }, 120_000)

  it.each(['at the next run', 'later'])('takes for a change of Git the text that a reviewer took out of a merged pull request (%s)', async (when) => {
    await linked()
    await edit('Bank', { description: 'One' })
    await edit('Shop', { description: 'Other' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Other') }, { branch: edits!.branch })
    if (when === 'later') await sync()
    git.merge(1)
    await edit('Bank', { description: 'Takes the money' })
    expect(await sync(3)).toMatchObject({ edits: null, review: { totals: quiet } })
    git.push({ 'shop.dsl': git.files()['shop.dsl'].replace('Takes the money', 'One') })
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect((await named('Bank')).description).toBe('One')
  }, 120_000)

  it('sends the edit that was held back while a colleague worked on the pull request, once that one is refused', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'A' })
    const { edits } = await sync(2)
    git.push({ 'README.md': 'by hand' }, { branch: edits!.branch })
    await edit('Bank', { description: 'B' })
    expect(await sync(2)).toMatchObject({ edits: { foreign: true } })
    git.decline(1)
    await pool.query(`UPDATE git_links SET edits = jsonb_set(edits, '{checkedAt}', '0') WHERE version_id = $1`, [key.versionId])
    expect(await sync(3)).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    expect(git.files(git.pulls[1].from)['shop.dsl']).toContain('"B"')
  }, 120_000)

  it('brings the pull request of the ids up to date after a merge of the edits', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ stamp: 'a', publish: 'a' })
    const { edits } = await sync()
    git.merge(edits!.id)
    const { stamps } = await sync(3)
    expect(stamps).toMatchObject({ state: 'OPEN' })
    expect(git.files(stamps!.branch)['shop.dsl']).toContain('"One"')
    expect(git.merge(stamps!.id)).toBe(true)
  }, 120_000)

  it('goes on when Bitbucket does not let it delete its branch', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Takes the money' })
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    git.failing = { match: /DELETE \/refs\/branches/, status: 403 }
    expect(await sync(2)).toMatchObject({ ...settled, edits: null })
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED'])
    expect((await named('Shop')).description).toBe('Sells games')
  }, 120_000)

  it('leaves on its diagrams a system that someone edits while they are read for its deletion', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const { review } = await sync()
    const { id } = await named('Bank')
    const shown = async () => (await Promise.all([...await diagramUrls()].map((url) => repo.find<{ objectIds?: string[]; layouts?: Record<string, unknown> }>(url as AutomergeUrl))))
      .filter((diagram) => diagram.doc().objectIds?.includes(id) && diagram.doc().layouts?.[id]).length
    const before = await shown()
    expect(before).toBeGreaterThan(0)
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    const urls = await diagramUrls()
    const find = repo.find.bind(repo) as typeof repo.find
    let once = true
    const spy = vi.spyOn(repo, 'find').mockImplementation((async (url: AutomergeUrl) => {
      if (once && urls.has(url)) { once = false; await edit('Bank', { description: 'Written meanwhile' }) }
      return find(url)
    }) as typeof repo.find)
    await sync()
    spy.mockRestore()
    expect(once).toBe(false)
    expect(await named('Bank')).toMatchObject({ description: 'Written meanwhile' })
    expect(await shown()).toBe(before)
    expect((await sync()).review!.gone).toHaveLength(1)
  }, 120_000)

  it('does not import over a model that was made after its first try', async () => {
    await link()
    // The run stopped before it asked for the import; then someone began to draw.
    await pool.query("UPDATE git_links SET import_job = 'asked' WHERE version_id = $1", [key.versionId])
    await ops.createModelEntities(repo, rootUrl, 'objects', { mine: { id: 'mine', name: 'Bank', type: 'system', scope: 'internal', status: 'live' } }, key)
    expect(await sync()).toMatchObject({ error: { code: 'not-empty' }, linked: false })
    expect((await pool.query('SELECT 1 FROM model_import_jobs WHERE version_id = $1', [key.versionId])).rows).toEqual([])
    expect(await names()).toEqual(['Bank'])
  }, 120_000)

  it('opens another pull request for an edit made after a refusal', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'A' })
    await sync(2)
    expect(git.pulls).toHaveLength(1)
    git.decline(1)
    await edit('Bank', { description: 'B' })
    await sync(3)
    await pool.query(`UPDATE git_links SET edits = jsonb_set(edits, '{checkedAt}', '0') WHERE version_id = $1`, [key.versionId])
    await sync(4)
    expect(git.pulls.filter(({ state }) => state === 'OPEN')).toHaveLength(1)
  }, 120_000)

  it('makes its writes durable by itself', async () => {
    await linked()
    const slow = new Repo({ storage, network: [], saveDebounceRate: 3_600_000 })
    const fast = repo
    repo = slow
    await (await slow.find(rootUrl as AutomergeUrl)).whenReady()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    await sync()
    const cold = new Repo({ storage, network: [] })
    await (await cold.find(rootUrl as AutomergeUrl)).whenReady()
    const { objects } = await materialize.materializeFullModel(cold, rootUrl)
    await cold.shutdown(); await fast.shutdown()
    expect(Object.values(objects)).toContainEqual(expect.objectContaining({ name: 'Shop', description: 'Sells games' }))
  }, 120_000)

  it('keeps a request made during a run', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    queue = await during(() => ask({ publish: 'late' }))
    expect(await sync()).toMatchObject({ requested: ['publish'] })
  }, 120_000)

  it('commits nothing once paused', async () => {
    await linked({ publishMode: 'direct' })
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    const { runSyncInWorker } = await import('./parsing.js')
    queue = newQueue({ sync: async (operation, input, seed) => {
      if (operation === 'verify') await links.changeGitLink(pool, key, id, { paused: true })
      return runSyncInWorker(operation, input, seed)
    } })
    await sync()
    expect(git.files()['shop.dsl']).toBe(DSL)
  }, 120_000)

  it('does not open again a pull request that was refused', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'A' })
    await sync(2)
    git.decline(1)
    await ask({ retry: 'x' })
    await sync(3)
    expect(git.pulls).toHaveLength(1)
  }, 120_000)

  it('writes nothing once its cell lost the workspace', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    let mine = true
    const { runSyncInWorker } = await import('./parsing.js')
    queue = queues.createGitSyncQueue({
      store: links.gitLinkPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => mine && versionId === key.versionId, running: () => true, nudgeImport: () => {}, warn: () => {},
      seams: { sync: async (operation, input, seed) => { if (operation === 'pass') mine = false; return runSyncInWorker(operation, input, seed) } },
    })
    await sync()
    expect((await named('Shop')).description).toBe('Sells things')
  }, 120_000)

  it('cannot save over the next run', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    let taken: Awaited<ReturnType<ReturnType<typeof links.gitLinkPgStore>['claim']>> = null
    queue = await during(async () => {
      await links.changeGitLink(pool, key, id, { autoPublish: false })
      const store = links.gitLinkPgStore(pool, 'cell-git', 60_000)
      taken = await store.claim((await store.candidates(1_000)).find((row) => row.key.versionId === key.versionId)!.id)
    })
    const view = await sync()
    expect(taken).not.toBeNull()
    expect(view.running).toBe(true)
    expect(view.review!.totals.outbound).toBe(0)
  }, 120_000)

  it('reads the last copy of an entity', async () => {
    await linked()
    const filler = (from: number) => Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`f${from + n}`, { id: `f${from + n}`, name: `F${from + n}`, type: 'system', status: 'live' }]))
    await ops.createModelEntities(repo, rootUrl, 'objects', filler(0), key)
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    await sync()
    await ops.createModelEntities(repo, rootUrl, 'objects', filler(100), key)
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells toys') })
    expect(await sync()).toMatchObject({ error: null, review: { totals: { conflicts: 0, outbound: 0 } } })
    expect((await named('Shop')).description).toBe('Sells toys')
  }, 120_000)

  it('leaves open a pull request that a colleague changed', async () => {
    await linked()
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    git.push({ 'README.md': 'by hand' }, { branch: edits!.branch })
    await edit('Bank', { description: 'Takes the money' })
    await sync()
    expect(git.pulls.map(({ state }) => state)).toEqual(['OPEN'])
  }, 120_000)

  it('gives back its id to what a revert restores', async () => {
    await linked()
    await stampAll()
    const before = git.files()['shop.dsl']
    const { id } = await named('Bank')
    const cut = before.replace(/ {8}bank = softwareSystem[\s\S]*?\n {8}\}\n/, '').replace(/ {8}shop\.api -> bank[\s\S]*?\n {8}\}\n/, '')
    git.push({ 'shop.dsl': cut })
    const { review } = await sync()
    expect(review!.gone).toHaveLength(1)
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    await sync()
    expect(await names()).not.toContain('Bank')
    git.push({ 'shop.dsl': before })
    expect(await sync(2)).toMatchObject({ error: null, review: { followed: 8, totals: { problems: 0, conflicts: 0, outbound: 0 } } })
    expect((await named('Bank')).id).toBe(id)
    expect(await dangling()).toEqual([])
  }, 120_000)

  it('has written nothing that a server started again cannot read', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    await sync()
    const cold = new Repo({ storage, network: [] })
    try {
      await (await cold.find(rootUrl as AutomergeUrl)).whenReady()
      const { objects } = await materialize.materializeFullModel(cold, rootUrl)
      expect(Object.values(objects)).toContainEqual(expect.objectContaining({ name: 'Shop', description: 'Sells games' }))
    } finally {
      await cold.shutdown()
    }
  }, 120_000)

  let routes: Server | undefined
  const startRoutes = async () => {
    vi.stubEnv('AUTH', 'off')
    vi.stubEnv('STRUCTURIZR_PARSER_URL', PARSER!)
    const { registerGitSyncRoutes } = await import('./routes.js')
    const app = express()
    app.use(express.json())
    registerGitSyncRoutes(app, { pool, queueRunning: () => true, nudge: () => {} })
    routes = createServer(app)
    await new Promise<void>((resolve) => { routes!.listen(0, '127.0.0.1', resolve) })
  }
  const stopRoutes = async () => { await new Promise<void>((resolve) => { routes!.close(() => resolve()); routes!.closeAllConnections() }) }
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${(routes!.address() as AddressInfo).port}/api/landscapes/${key.landscapeId}/versions/${key.versionId}/git-links${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: answer.status, body: await answer.json() as { error?: string; message?: string; link?: GitLinkView } }
  }
  const move = (repository: string, more: object = {}) => call('PATCH', `/${id}`, { workspace: 'acme', repository, ...more })
  const importer = () => imports.createModelImportQueue({
    store: jobs.modelImportPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId,
    killSwitch: () => true, cellId: 'cell-git', projectionWaitMs: 0, log: () => {}, warn: () => {},
  }).tick()
  /** Runs `change` once, right after this operation of the worker. */
  const after = async (operation: string, change: () => Promise<unknown>) => {
    const { runSyncInWorker } = await import('./parsing.js')
    let once = true
    return newQueue({ sync: async (name, input, seed) => {
      const result = await runSyncInWorker(name, input, seed)
      if (name === operation && once) { once = false; await change() }
      return result
    } })
  }
  /** Several repositories behind one address. */
  const others: Server[] = []
  const beside = async (more: Record<string, string>) => {
    const proxy = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const name = /^\/2\.0\/repositories\/acme\/([^/]+)/.exec(req.url ?? '')?.[1] ?? ''
        const answer = await fetch(`${more[name] ?? origin}${req.url}`, {
          method: req.method, headers: { authorization: String(req.headers.authorization), 'content-type': String(req.headers['content-type'] ?? 'application/json') },
          body: req.method === 'GET' || req.method === 'DELETE' ? undefined : Buffer.concat(chunks) })
        const content = Buffer.from(await answer.arrayBuffer())
        res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'text/plain' }).end(content)
      })()
    })
    others.push(proxy)
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve) })
    vi.stubEnv('BITBUCKET_API_URL', `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/2.0`)
  }
  const fakes: FakeBitbucket[] = []
  const fork = async (name: string, files?: Record<string, string>) => {
    const other = new FakeBitbucket('acme', name, files ?? {})
    if (!files) { other.load(git.dump()); other.repository = name; other.pulls.splice(0) }
    fakes.push(other)
    return { other, url: await other.listen() }
  }
  afterEach(async () => {
    for (const server of others.splice(0)) { server.closeAllConnections(); server.close() }
    for (const fake of fakes.splice(0)) await fake.close()
  })

  const real = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-c', 'user.name=A', '-c', 'user.email=a@example.test', '-c', 'core.autocrlf=false', ...args], {
    cwd, encoding: 'buffer', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, 'none'), GIT_TERMINAL_PROMPT: '0' },
  })).stdout
  const sh = async (cwd: string, ...args: string[]) => (await real(cwd, ...args)).toString().trim()
  const clone = async (name = 'copy') => { await sh(folder, 'clone', '--quiet', `${origin}/acme/${git.repository}.git`, name); return join(folder, name) }
  const commit = async (copy: string, files: Record<string, string | Buffer | null>, message = 'By hand') => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) unlinkSync(join(copy, path))
      else { if (path.includes('/')) mkdirSync(join(copy, path, '..'), { recursive: true }); writeFileSync(join(copy, path), text) }
    }
    await sh(copy, 'add', '-A')
    await sh(copy, 'commit', '--quiet', '-m', message)
    return sh(copy, 'rev-parse', 'HEAD')
  }
  /** What the API gives of a branch is what Git holds, by hash and by content. */
  const agrees = async (copy: string, branch = 'main') => {
    await sh(copy, 'fetch', '--quiet', 'origin')
    const head = await sh(copy, 'rev-parse', `origin/${branch}`)
    expect(git.branches.get(branch)).toBe(head)
    const api = async (path: string) => fetch(`${origin}/2.0/repositories/acme/${git.repository}${path}`, { headers: { authorization: `Bearer ${FAKE_TOKEN}` } })
    expect((await (await api(`/refs/branches/${branch}`)).json() as { target: { hash: string } }).target.hash).toBe(head)
    const paths = (await real(copy, 'ls-tree', '-r', '-z', '--name-only', head)).toString().split('\0').filter(Boolean)
    expect((await (await api(`/src/${head}/?pagelen=100`)).json() as { values: Array<{ path: string }> }).values.map(({ path }) => path).sort()).toEqual(paths.sort())
    const wrong: string[] = []
    for (const path of paths) {
      const theirs = Buffer.from(await (await api(`/src/${head}/${path.split('/').map(encodeURIComponent).join('/')}`)).arrayBuffer())
      if (!theirs.equals(await real(copy, 'cat-file', 'blob', `${head}:${path}`))) wrong.push(path)
    }
    expect(wrong).toEqual([])
    return head
  }
  const quiet = { conflicts: 0, renames: 0, gone: 0, outbound: 0, problems: 0 }


  // The address of a link

  it('address: renamed: says so, takes the new address, goes on both ways', async () => {
    await linked()
    git.repository = 'x'
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    expect(await sync()).toMatchObject({ error: { code: 'git-not-found' }, linked: true })
    expect((await named('Shop')).description).toBe('Sells things')
    expect(await move('nowhere')).toMatchObject({ status: 422, body: { error: 'git-not-found' } })
    expect(await links.getGitLink(pool, key, id)).toMatchObject({ repository: 'models', error: { code: 'git-not-found' } })
    expect(await move('x', { token: 'another-token' })).toMatchObject({ status: 422, body: { error: 'git-access' } })
    expect(await move('x')).toMatchObject({ status: 200, body: { link: { repository: 'x', error: null, url: `${origin}/acme/x` } } })
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Sells games')
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    expect(await sync()).toMatchObject({ edits: { state: 'OPEN', id: 1 } })
    git.merge(1)
    expect(await sync(2)).toMatchObject({ ...settled, edits: null, review: { totals: quiet } })
  }, 120_000)

  it('address: renamed with an open pull request: the same one goes on', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    git.repository = 'x'
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    expect(await sync()).toMatchObject({ error: { code: 'git-not-found' }, requested: ['publish'] })
    expect((await move('x')).status).toBe(200)
    const view = await sync()
    expect(view).toMatchObject({ ...settled, requested: [], edits: { id: 1, state: 'OPEN' } })
    expect(git.pulls).toHaveLength(1)
    expect(git.files(view.edits!.branch)['shop.dsl']).toContain('Two')
    git.merge(1)
    expect(await sync(2)).toMatchObject({ edits: null, review: { totals: quiet } })
  }, 120_000)

  it('address: renamed while a publication waits (asked, and automatic)', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    git.repository = 'x'
    expect(await sync()).toMatchObject({ error: { code: 'git-not-found' }, requested: ['publish'], edits: null })
    expect((await move('x')).status).toBe(200)
    expect(await sync()).toMatchObject({ ...settled, requested: [], edits: { id: 1 } })
    git.merge(1); await sync(2)
    await links.changeGitLink(pool, key, id, { autoPublish: true })
    await edit('Bank', { description: 'Two' })
    await sync()
    git.repository = 'y'
    await sync()
    expect((await move('y')).status).toBe(200)
    await sync(2)
    expect(git.pulls.filter(({ state }) => state === 'OPEN')).toHaveLength(1)
  }, 120_000)

  it('address: renamed while the first import runs', async () => {
    await link()
    expect(await sync()).toMatchObject({ importing: true })
    git.repository = 'x'
    expect((await move('x')).status).toBe(200)
    await importer()
    expect(await sync(2)).toMatchObject({ ...settled, commit: git.branches.get('main'), review: { followed: 8, totals: quiet } })
  }, 120_000)

  it('address: another repository of the same branch name, while the first import runs, is refused', async () => {
    await link()
    await sync()
    const { url } = await fork('other', { 'shop.dsl': 'workspace {\n  model {\n    z = person "Zed"\n  }\n}\n' })
    await beside({ other: url })
    const answer = await move('other')
    await importer()
    const view = await sync(2)
    expect({ status: answer.status, error: view.error?.code, repository: view.repository }).toEqual({ status: 422, error: undefined, repository: 'models' })
  }, 120_000)

  it('address: another repository of the same branch name is refused once linked, and nothing changes', async () => {
    await linked()
    const { other, url } = await fork('other', { 'shop.dsl': DSL.replace('Sells things', 'Other'), 'api.dsl': API })
    await beside({ other: url })
    expect(await move('other')).toMatchObject({ status: 422, body: { error: 'other-repository' } })
    expect(await sync()).toMatchObject({ ...settled, repository: 'models', review: { totals: quiet } })
    expect(other.pulls).toEqual([])
  }, 120_000)

  it('address: the former name is taken by another repository: its content does not come in', async () => {
    await linked()
    git.repository = 'x'
    const { url } = await fork('models', { 'shop.dsl': DSL.replace('Sells things', 'Other'), 'api.dsl': API })
    await beside({ models: url })
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten' } })
    expect((await named('Shop')).description).toBe('Sells things')
    expect((await move('x')).status).toBe(200)
    expect(await sync()).toMatchObject({ ...settled, edits: { id: 1 } })
  }, 120_000)

  it('address: changed while a run is in progress: the run stops, the next one goes on', async () => {
    await linked()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    queue = await after('pass', async () => { git.repository = 'x'; expect((await move('x')).status).toBe(200) })
    const view = await sync()
    expect(view).toMatchObject({ error: null, running: false })
    expect((await named('Shop')).description).toBe('Sells things')
    queue = newQueue()
    expect(await sync()).toMatchObject({ ...settled, repository: 'x', review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Sells games')
    // And while it publishes.
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    queue = await after('verify', async () => { git.repository = 'y'; expect((await move('y')).status).toBe(200) })
    await sync()
    expect(git.pulls).toEqual([])
    queue = newQueue()
    expect(await sync()).toMatchObject({ requested: [], edits: { id: 1 } })
    expect(git.pulls).toHaveLength(1)
  }, 120_000)

  it('address: a paused link takes its address and stays paused', async () => {
    await linked()
    await call('PATCH', `/${id}`, { paused: true })
    git.repository = 'x'
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    expect(await move('x')).toMatchObject({ status: 200, body: { link: { paused: true, repository: 'x' } } })
    git.calls.length = 0
    expect(await queue.tick()).toBe(0)
    expect(git.calls).toEqual([])
    await call('PATCH', `/${id}`, { paused: false })
    expect(await sync()).toMatchObject(settled)
    expect((await named('Shop')).description).toBe('Sells games')
  }, 120_000)

  it('address: a copy of the repository (same commits) whose pull request #1 is of someone else: it is not closed', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    const { other, url } = await fork('copy')
    other.branches.delete(git.pulls[0].from)
    other.branches.set('feature', other.branches.get('main')!)
    other.pulls.push({ id: 1, title: 'Work of a colleague', description: '', from: 'feature', into: 'main', state: 'OPEN' })
    await beside({ copy: url })
    const answer = await move('copy')
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    await sync()
    expect({ status: answer.status, theirs: other.pulls[0].state }).toMatchObject({ theirs: 'OPEN' })
  }, 120_000)

  it('address: a repository moved without its pull requests can still be followed', async () => {
    await linked({ autoPublish: true })
    await edit('Bank', { description: 'One' })
    await sync(2)
    git.decline(1)
    await ask({ retry: 'x' })
    expect(await sync()).toMatchObject({ edits: { state: 'DECLINED' } })
    const { url } = await fork('moved')
    await beside({ moved: url })
    expect(await move('moved')).toMatchObject({ status: 200 })
  }, 120_000)

  it('address: renamed after its history was rewritten: the new address is taken, then the question is asked', async () => {
    await linked()
    const head = git.rewrite({ 'shop.dsl': DSL.replace('Sells things', 'Sells games'), 'api.dsl': API })
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten' } })
    git.repository = 'x'
    await ask({ acceptHistory: head })
    expect(await sync()).toMatchObject({ error: { code: 'git-not-found' } })
    expect(await move('x')).toMatchObject({ status: 200 })
  }, 120_000)

  it('address: a copy without the open pull request of the ids is refused, and the link stays as it was', async () => {
    await linked()
    await ask({ stamp: 'a' })
    expect(await sync()).toMatchObject({ stamps: { state: 'OPEN' }, edits: null })
    const { url } = await fork('copy')
    await beside({ copy: url })
    expect(await move('copy')).toMatchObject({ status: 422, body: { error: 'other-repository' } })
    expect(await sync()).toMatchObject({ ...settled, repository: 'models', stamps: { state: 'OPEN' } })
  }, 120_000)

  // Real Git

  it('real Git: several commits in one push, then a merge commit', async () => {
    await linked()
    const copy = await clone()
    const first = await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Step 1') })
    await commit(copy, { 'api.dsl': API.replace('"Go"', '"Rust"') })
    await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Step 3') })
    await sh(copy, 'push', '--quiet', 'origin', 'HEAD:main')
    const head = await agrees(copy)
    expect(git.commits.has(first)).toBe(true)
    expect(await sync()).toMatchObject({ ...settled, commit: head, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Step 3')
    expect(await named('API')).toMatchObject({ icon: 'Rust' })

    await sh(copy, 'checkout', '--quiet', '-b', 'side', 'HEAD~1')
    await commit(copy, { 'api.dsl': API.replace('"Go"', '"Rust"').replace('Answers the pages', 'From the side') }, 'Side\n\nWith a body\n\n- of lines')
    await sh(copy, 'checkout', '--quiet', 'main')
    await sh(copy, 'reset', '--quiet', '--hard', 'origin/main')
    await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Step 4') })
    await sh(copy, 'merge', '--quiet', '--no-ff', '-m', 'Merge side', 'side')
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    expect(git.commits.get(await agrees(copy))!.parents).toHaveLength(2)
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Step 4')
    expect((await named('API')).description).toBe('From the side')
  }, 120_000)

  it('real Git: a forced push asks, then is taken', async () => {
    await linked()
    const copy = await clone()
    await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Step 1') })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    await sync()
    await sh(copy, 'reset', '--quiet', '--hard', 'HEAD~1')
    await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Forced') })
    await sh(copy, 'push', '--quiet', '--force', 'origin', 'main')
    const head = await agrees(copy)
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten', message: head } })
    expect((await named('Shop')).description).toBe('Step 1')
    expect((await call('POST', `/${id}/requests`, { action: 'accept-history', head })).status).toBe(200)
    expect(await sync()).toMatchObject({ ...settled, commit: head, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Forced')
    // Back to an older commit: the branch goes backwards.
    await sh(copy, 'reset', '--quiet', '--hard', 'HEAD~1')
    await sh(copy, 'push', '--quiet', '--force', 'origin', 'main')
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten', message: await agrees(copy) } })
  }, 120_000)

  it('real Git: a deleted file is said, its return repairs', async () => {
    await linked()
    const copy = await clone()
    await commit(copy, { 'api.dsl': null })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    await agrees(copy)
    expect(await sync()).toMatchObject({ error: { code: 'dsl-refused' }, linked: true })
    expect(await names()).toHaveLength(5)
    await commit(copy, { 'shop.dsl': null, 'api.dsl': API })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    await agrees(copy)
    expect(await sync()).toMatchObject({ error: { code: 'git-not-found' } })
    await commit(copy, { 'shop.dsl': DSL })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect(await names()).toHaveLength(5)
  }, 120_000)

  it('real Git: CRLF, a byte order mark, accents in the text and in the name', async () => {
    await linked()
    const copy = await clone()
    const root = Buffer.from(`\uFEFF${DSL.replace('!include api.dsl', '!include "équipe/été 1.dsl"').replace('Sells things', 'Vend des « choses » 🍎')}`.replaceAll('\n', '\r\n'))
    await commit(copy, { 'shop.dsl': root, 'api.dsl': null, 'équipe/été 1.dsl': API.replace('Answers the pages', 'Répond').replaceAll('\n', '\r\n') })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    await agrees(copy)
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Vend des « choses » 🍎')
    expect((await named('API')).description).toBe('Répond')
    await edit('API', { description: 'Répond à tous' })
    await edit('Shop', { description: 'Ça vend' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    await agrees(copy, edits!.branch)
    const sent = await real(copy, 'cat-file', 'blob', `origin/${edits!.branch}:shop.dsl`)
    expect(sent.toString()).toBe(root.toString().replace('Vend des « choses » 🍎', 'Ça vend'))
    expect(await sh(copy, 'diff', '--numstat', 'origin/main', `origin/${edits!.branch}`, '--', 'shop.dsl')).toBe('1\t1\tshop.dsl')
    git.merge(1)
    expect(await sync(2)).toMatchObject({ ...settled, review: { totals: quiet } })
  }, 120_000)

  it('real Git: a tag changes nothing', async () => {
    await linked()
    const copy = await clone()
    await sh(copy, 'tag', '-a', 'v1', '-m', 'one')
    await sh(copy, 'tag', 'main-light')
    await sh(copy, 'push', '--quiet', 'origin', '--tags')
    const head = await agrees(copy)
    expect([...git.branches.keys()]).toEqual(['main'])
    git.calls.length = 0
    expect(await sync()).toMatchObject({ ...settled, commit: head })
    expect(git.calls).toEqual(['GET /refs/branches/main'])
  }, 120_000)

  it('real Git: a push on the branch of our pull request is kept', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    const copy = await clone()
    await sh(copy, 'checkout', '--quiet', edits!.branch)
    const hand = await commit(copy, { 'shop.dsl': DSL.replace('Takes the money', 'One, by hand') })
    await sh(copy, 'push', '--quiet', 'origin', edits!.branch)
    await agrees(copy, edits!.branch)
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    expect(await sync()).toMatchObject({ ...settled, edits: { foreign: true, id: 1 } })
    expect(git.branches.get(edits!.branch)).toBe(hand)
    // Merged with what the colleague wrote, while MapleSpire holds another text.
    git.merge(1)
    const view = await sync(2)
    expect(view.review).toMatchObject({ conflicts: [{ field: 'description', git: 'One, by hand', app: 'Two' }] })
  }, 120_000)

  it.each(['direct', 'pull-request'] as const)('real Git: a push at the moment of a publication (%s) loses nothing', async (publishMode) => {
    await linked({ publishMode })
    const copy = await clone()
    const hand = await commit(copy, { 'shop.dsl': DSL.replace('Sells things', 'Pushed') })
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    queue = await after('verify', () => sh(copy, 'push', '--quiet', 'origin', 'main'))
    const view = await sync()
    queue = newQueue()
    expect(view.error).toBeNull()
    let next = await sync(3)
    // Both sides changed one file: the pull request starts again from the branch once it is asked for.
    if (publishMode === 'pull-request') { await ask({ publish: 'b' }); next = await sync(); expect(git.merge(git.pulls.at(-1)!.id)).toBe(true); await sync(2) }
    expect(next.error).toBeNull()
    const text = git.files()['shop.dsl']
    expect([text.includes('Pushed'), text.includes('"Ours"')]).toEqual([true, true])
    await sh(copy, 'fetch', '--quiet')
    await sh(copy, 'merge-base', '--is-ancestor', hand, 'origin/main')
    expect(await sync()).toMatchObject({ ...settled, review: { totals: quiet } })
    expect((await named('Shop')).description).toBe('Pushed')
  }, 120_000)

  it('real Git: a commit of the app during a push by hand is not lost', async () => {
    await linked()
    const copy = await clone()
    await edit('Bank', { description: 'Ours' })
    await ask({ publish: 'a' })
    await sh(copy, 'checkout', '--quiet', '-b', 'side')
    await commit(copy, { 'README.md': 'side' })
    const hook = join(folder, 'bare', 'hooks', 'pre-receive')
    mkdirSync(join(hook, '..'), { recursive: true })
    writeFileSync(hook, '#!/bin/sh\nsleep 6\n'); chmodSync(hook, 0o755)
    const pushing = sh(copy, 'push', '--quiet', 'origin', 'side')
    await new Promise((resolve) => { setTimeout(resolve, 2_000) })
    const { edits } = await sync()
    expect(git.branches.has(edits!.branch)).toBe(true)
    await pushing
    expect(git.branches.has('side')).toBe(true)
    expect(git.branches.has(edits!.branch)).toBe(true)
  }, 120_000)

  it('real Git: a file that is not UTF-8 text keeps its bytes', async () => {
    await linked()
    const copy = await clone()
    await commit(copy, { 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]), 'latin.txt': Buffer.from([0xe9, 0x74, 0xe9]) })
    await sh(copy, 'push', '--quiet', 'origin', 'main')
    expect(await sync()).toMatchObject(settled)
    await agrees(copy)
  }, 120_000)

  it('real Git: our branch deleted by hand: another pull request, no error', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    const copy = await clone()
    await sh(copy, 'push', '--quiet', 'origin', '--delete', edits!.branch)
    expect(git.branches.has(edits!.branch)).toBe(false)
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    const view = await sync()
    expect(view).toMatchObject({ ...settled, edits: { state: 'OPEN' } })
    expect(git.files(view.edits!.branch)['shop.dsl']).toContain('Two')
    expect(git.pulls.filter(({ state }) => state === 'OPEN')).toHaveLength(1)
  }, 120_000)

  // Publishing, writing, comparing

  it('runs: a pull request with nothing left to bring is closed even when Bitbucket fails once', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Takes the money' })
    git.failing = { match: /decline/, status: 503 }
    expect(await sync()).toMatchObject({ error: { code: 'git-unavailable' } })
    git.failing = null
    const view = await sync(3)
    expect({ error: view.error, state: git.pulls[0].state }).toEqual({ error: null, state: 'DECLINED' })
  }, 120_000)

  it('runs: and the button "sync" does it at the latest', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Takes the money' })
    // The run is stopped by a change of the settings, not by a failure.
    let once = true
    queue = newQueue({ host: (ref, token) => {
      const host = bitbucket(ref, token)
      return { ...host, branchExists: async (branch) => { if (once && branch.startsWith('maplespire/')) { once = false; await links.changeGitLink(pool, key, id, { autoPublish: false }) } return host.branchExists(branch) },
        declinePullRequest: async () => { throw new Error('the process stopped here') } }
    } })
    await sync()
    queue = newQueue()
    await call('POST', `/${id}/requests`, { action: 'sync' })
    const view = await sync(3)
    expect({ error: view.error, state: git.pulls[0].state, outbound: view.review!.totals.outbound }).toEqual({ error: null, state: 'DECLINED', outbound: 0 })
  }, 120_000)

  it('runs: when the branch only got a comment', async () => {
    await linked()
    await ask({ stamp: 'a' })
    await sync()
    git.push({ 'shop.dsl': DSL.replace('    model {', '    // A comment\n    model {') })
    git.failing = { match: /POST \/refs\/branches/, status: 503 }
    expect(await sync()).toMatchObject({ error: { code: 'git-unavailable' } })
    git.failing = null
    const view = await sync(3)
    expect(view.error).toBeNull()
    expect(git.files(view.stamps!.branch)['shop.dsl']).toContain('A comment')
  }, 120_000)

  it('runs: the pull request of the ids follows the branch even when Bitbucket fails once', async () => {
    await linked()
    await ask({ stamp: 'a' })
    await sync()
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells games') })
    git.failing = { match: /POST \/refs\/branches/, status: 503 }
    expect(await sync()).toMatchObject({ error: { code: 'git-unavailable' } })
    git.failing = null
    const view = await sync(3)
    expect(git.files(view.stamps!.branch)['shop.dsl']).toContain('Sells games')
  }, 120_000)

  const withoutBank = DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '')
  it('runs: the answer "delete" is not applied to a system whose detailed description was written since', async () => {
    await linked()
    await edit('Bank', { shortDescription: 'Takes the money', description: '' } as Partial<Item>)
    git.push({ 'shop.dsl': withoutBank })
    const { review } = await sync()
    expect(review!.gone).toHaveLength(1)
    await edit('Bank', { description: 'Three pages that a colleague wrote after the question was shown' })
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    await sync()
    expect(await names()).toContain('Bank')
  }, 120_000)

  it('runs: the answer "delete" is not applied to a system whose displayed text changed since', async () => {
    await linked()
    git.push({ 'shop.dsl': withoutBank })
    const { review } = await sync()
    await edit('Bank', { description: 'Written since' })
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    expect((await sync()).review!.gone).toHaveLength(1)
    expect(await named('Bank')).toMatchObject({ description: 'Written since' })
  }, 120_000)

  it('runs: an item with the id of another link that is put in a comment is not called deleted', async () => {
    await linked()
    await stampAll()
    await links.deleteGitLink(pool, key, id)
    const { objects, connections } = await all()
    await ops.deleteModelEntities(repo, rootUrl, 'connections', connections.map(({ id }) => id))
    await ops.deleteModelEntities(repo, rootUrl, 'objects', objects.map(({ id }) => id))
    await linked()
    const block = (text: string) => `/*${text}*/\n`
    git.push({ 'shop.dsl': git.files()['shop.dsl'].replace(/ {8}bank = softwareSystem[\s\S]*?\n {8}\}\n/, block).replace(/ {8}shop\.api -> bank[\s\S]*?\n {8}\}\n/, block) })
    expect(await sync()).toMatchObject({ error: null, review: { gone: [] } })
    expect(await names()).toContain('Bank')
  }, 120_000)

  it('runs: a file that an update it could not note had edited goes back to what it was', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('API', { description: 'Edited' })
    await ask({ publish: 'b' })
    const before = git.branches.get(git.pulls[0].from)
    queue = crashing(() => git.branches.get(git.pulls[0].from) !== before)
    await sync()
    expect(git.files(git.pulls[0].from)['api.dsl']).toContain('Edited')
    queue = newQueue()
    await edit('API', { description: 'Answers the pages' })
    await edit('Bank', { description: 'Two' })
    // What was asked is done: these edits wait for their own click.
    expect(await sync()).toMatchObject({ requested: [], review: { totals: { outbound: 1 } } })
    expect(git.files(git.pulls[0].from)['api.dsl']).toContain('Edited')
    await ask({ publish: 'c' })
    const view = await sync()
    expect(git.files(view.edits!.branch)).toEqual({ ...git.files(), 'shop.dsl': DSL.replace('Takes the money', 'Two') })
  }, 120_000)

  it('runs: a relationship added to a system during its deletion stops it', async () => {
    await linked()
    git.push({ 'shop.dsl': withoutBank })
    const { review } = await sync()
    const [bank, customer] = [await named('Bank'), await named('Customer')]
    await decide({ [review!.gone[0].key]: { choice: 'delete', seen: { git: '', app: review!.gone[0].signature } } })
    queue = await after('pass', () => ops.createModelEntities(repo, rootUrl, 'connections', { late: { id: 'late', fromId: customer.id, toId: bank.id, label: 'Late', status: 'live' } }, key))
    await sync()
    expect(await dangling()).toEqual([])
    expect(await names()).toContain('Bank')
    queue = newQueue()
    // The answer was about less: asked again.
    expect((await sync()).review!.gone).toHaveLength(1)
    expect(await names()).toContain('Bank')
  }, 120_000)

  it('runs: short and detailed descriptions', async () => {
    await linked()
    await edit('Bank', { shortDescription: 'Takes the money', description: 'Long documentation' } as Partial<Item>)
    expect(await sync()).toMatchObject({ review: { totals: quiet } })
    git.push({ 'shop.dsl': DSL.replace('Takes the money', 'Lends') })
    expect(await sync()).toMatchObject({ review: { totals: quiet } })
    expect(await named('Bank')).toMatchObject({ shortDescription: 'Lends', description: 'Long documentation' })
    git.push({ 'shop.dsl': DSL.replace(' "Takes the money"', '') })
    expect(await sync()).toMatchObject({ review: { totals: quiet } })
    expect(await named('Bank')).toMatchObject({ shortDescription: '', description: 'Long documentation' })
    await edit('Bank', { shortDescription: 'Again' } as Partial<Item>)
    await ask({ publish: 'a' })
    const view = await sync()
    expect(git.files(view.edits!.branch)['shop.dsl']).toBe(DSL.replace('Takes the money', 'Again'))
    // Emptied here: emptied there.
    git.merge(1); await sync(2)
    await edit('Bank', { shortDescription: '' } as Partial<Item>)
    await ask({ publish: 'b' })
    const last = await sync()
    expect(last).toMatchObject({ edits: { state: 'OPEN' } })
    git.merge(git.pulls.at(-1)!.id)
    expect(await sync(2)).toMatchObject({ review: { totals: quiet } })
    expect(await named('Bank')).toMatchObject({ description: 'Long documentation' })
  }, 120_000)

  it('runs: an id of another link: deleted or kept, it comes back as the same item', async () => {
    await linked()
    await stampAll()
    await links.deleteGitLink(pool, key, id)
    const { objects, connections } = await all()
    const written = objects.find(({ name }) => name === 'Bank')!.id
    await ops.deleteModelEntities(repo, rootUrl, 'connections', connections.map(({ id }) => id))
    await ops.deleteModelEntities(repo, rootUrl, 'objects', objects.map(({ id }) => id))
    expect(await linked()).toMatchObject({ review: { followed: 8, stamped: 8, totals: quiet } })
    const { id: bank } = await named('Bank')
    expect(bank).not.toBe(written)
    const before = git.files()['shop.dsl']
    const cut = before.replace(/ {8}bank = softwareSystem[\s\S]*?\n {8}\}\n/, '').replace(/ {8}shop\.api -> bank[\s\S]*?\n {8}\}\n/, '')
    for (const choice of ['keep', 'delete']) {
      git.push({ 'shop.dsl': cut })
      const { review } = await sync()
      expect(review!.gone).toHaveLength(1)
      await decide({ [review!.gone[0].key]: { choice, seen: { git: '', app: review!.gone[0].signature } } })
      expect(await sync()).toMatchObject({ review: { totals: { gone: 0 } } })
      expect((await names()).includes('Bank')).toBe(choice === 'keep')
      git.push({ 'shop.dsl': before })
      expect(await sync(2)).toMatchObject({ error: null, review: { followed: 8, totals: { ...quiet, onlyInApp: 0 } } })
      expect((await named('Bank')).id).toBe(bank)
    }
    expect(await dangling()).toEqual([])
    // Its id is not written twice.
    await ask({ stamp: 'z' })
    expect(await sync()).toMatchObject({ stamps: null, requested: [] })
  }, 120_000)

  it('runs: an update that it could not note, then a revert: the pull request is closed', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    const before = git.branches.get(git.pulls[0].from)
    queue = crashing(() => git.branches.get(git.pulls[0].from) !== before)
    await sync()
    queue = newQueue()
    await edit('Bank', { description: 'Takes the money' })
    expect(await sync()).toMatchObject({ edits: null })
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED'])
    expect([...git.branches.keys()]).toEqual(['main'])
  }, 120_000)

  it('runs: an update that it could not note, then merged, then edited again: asks nothing', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    await sync()
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    const before = git.branches.get(git.pulls[0].from)
    queue = crashing(() => git.branches.get(git.pulls[0].from) !== before)
    await sync()
    queue = newQueue()
    git.merge(1)
    await edit('Bank', { description: 'Three' })
    // The text that Git holds is ours: the run that stopped had said that it was about to send it.
    expect(await sync(3)).toMatchObject({ error: null, edits: null, review: { totals: { conflicts: 0 }, outbound: [{ from: 'Two', to: 'Three' }] } })
  }, 120_000)

  it('runs: a colleague changed our pull request, and someone asks to publish again: a second one, the first untouched', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    const hand = git.push({ 'README.md': 'by hand' }, { branch: edits!.branch })
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    expect(await sync()).toMatchObject({ edits: { foreign: true, id: 1 } })
    await ask({ publish: 'c' })
    const view = await sync()
    expect(view.edits).toMatchObject({ id: 2, state: 'OPEN' })
    expect(view.edits!.foreign).toBeUndefined()
    expect(git.files(view.edits!.branch)['shop.dsl']).toContain('Two')
    expect(git.branches.get(edits!.branch)).toBe(hand)
    expect(git.pulls.map(({ state }) => state)).toEqual(['OPEN', 'OPEN'])
    git.merge(2)
    expect(await sync(2)).toMatchObject({ edits: null, review: { totals: quiet } })
  }, 120_000)

  it('runs: a pull request updated twice, the second run stopped before its commit, then a colleague commits', async () => {
    await linked()
    await edit('Bank', { description: 'One' })
    await ask({ publish: 'a' })
    const { edits } = await sync()
    await edit('Bank', { description: 'Two' })
    await ask({ publish: 'b' })
    git.failing = { match: /POST \/src/, status: 503 }
    await sync()
    git.failing = null
    const hand = git.push({ 'api.dsl': API.replace('"Go"', '"Zig"') }, { branch: edits!.branch })
    expect(await sync()).toMatchObject({ edits: { foreign: true } })
    expect(git.branches.get(edits!.branch)).toBe(hand)
    await edit('Bank', { description: 'Takes the money' })
    await sync()
    expect(git.pulls[0].state).toBe('OPEN')
    expect(git.branches.get(edits!.branch)).toBe(hand)
  }, 120_000)

  // Several workspaces in one version.
  const BANKING = `workspace "Banking" {
    model {
        customer = person "Customer" "Buys things"
        shop = softwareSystem "Shop" "Sells things"
        bank = softwareSystem "Bank" "Keeps the money" {
            ledger = container "Ledger" "Writes all down" "Cobol"
        }
        shop -> ledger "Orders"
    }
    views {
        container bank {
            include *
            autoLayout
        }
    }
}
`
  /** Links both workspaces of the repository. The description of the bank waits for an answer: git keeps that of its own file. */
  const both = async () => {
    git.push({ 'bank.dsl': BANKING })
    await linked()
    const shop = id
    const view = await linked({ root: 'bank.dsl' })
    return { shop, bank: id, view }
  }
  const settle = async (which: string, choice: 'git' | 'app') => {
    id = which
    const { review } = await sync()
    await decide(Object.fromEntries(review!.conflicts.map((conflict) => [conflict.key, { choice, seen: { git: conflict.git, app: conflict.app } }])))
    return sync(2)
  }

  it('workspaces: a second one brings what is missing and its views, on the items that are there', async () => {
    git.push({ 'bank.dsl': BANKING })
    await linked()
    const shop = id
    const before = await model()
    const [customer, seller] = [await named('Customer'), await named('Shop')]
    git.calls.length = 0
    const view = await linked({ root: 'bank.dsl' })
    expect(view).toMatchObject({ ...settled, root: 'bank.dsl', review: { conflicts: [{ field: 'description', git: 'Keeps the money', app: 'Takes the money' }], totals: { conflicts: 1, gone: 0, renames: 0, outbound: 0, onlyInApp: 0 } } })
    // The first link has read this commit: nothing is downloaded again.
    expect(git.calls.filter((call) => /^GET \/src\//.test(call))).toEqual([])
    const after = await model()
    expect((Object.values(after.objects) as Item[]).map(({ name }) => name).sort()).toEqual(['API', 'Bank', 'Customer', 'Ledger', 'Shop', 'Web'])
    for (const [other, object] of Object.entries(before.objects)) expect(after.objects[other]).toEqual(object)
    expect((await named('Ledger')).parentId).toBe((await named('Bank')).id)
    const added = Object.keys(after.diagrams).filter((diagram) => !before.diagrams[diagram])
    expect(added).toHaveLength(1)
    expect(JSON.stringify(after.diagrams[added[0]])).toContain(seller.id)
    expect(JSON.stringify(after.diagrams[added[0]])).not.toContain(customer.id)
    expect(await dangling()).toEqual([])
    // The first link has nothing to say about it.
    expect(await sync(2, shop)).toMatchObject({ ...settled, review: { followed: 8, totals: { conflicts: 0, gone: 0, outbound: 0, onlyInApp: 0 } } })
    expect(warnings).toEqual([])
  }, 120_000)

  it('workspaces: one waits for the import of the other', async () => {
    git.push({ 'bank.dsl': BANKING })
    const shop = await link()
    const bank = await link({ root: 'bank.dsl' })
    expect(await sync(1, shop)).toMatchObject({ importing: true, error: null })
    expect(await sync(1, bank)).toMatchObject({ importing: false, linked: false, error: null })
    await importer()
    // The first import is written, and its link has not seen it yet.
    expect(await sync(1, bank)).toMatchObject({ importing: true, error: null })
    await importer()
    expect(await sync(2, bank)).toMatchObject(settled)
    expect(await sync(2, shop)).toMatchObject({ ...settled, review: { totals: { gone: 0, onlyInApp: 0 } } })
    expect((await names()).filter((name) => ['Customer', 'Shop', 'Bank'].includes(name))).toHaveLength(3)
  }, 120_000)

  it('workspaces: nothing comes or goes in the model while the import of another one runs', async () => {
    const shop = (await linked(), id)
    // One push adds the same system to both files, and the second is linked at once.
    git.push({ 'shop.dsl': DSL.replace('customer = person', 'mail = softwareSystem "Mail" "Sends letters"\n        customer = person'), 'bank.dsl': BANKING.replace('customer = person', 'mail = softwareSystem "Mail" "Sends letters"\n        customer = person') })
    const bank = await link({ root: 'bank.dsl' })
    expect(await sync(1, bank)).toMatchObject({ importing: true, error: null })
    git.calls.length = 0
    await sync(1, shop)
    expect(await names()).not.toContain('Mail')
    expect(git.calls).toEqual([])
    await importer()
    // Written, and not yet in the base of its link: the other one already counts what it holds.
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    expect((await sync(1, shop)).review!.gone.map((item) => item.id)).not.toContain((await named('Bank')).id)
    expect(await sync(1, bank)).toMatchObject({ error: null, linked: true })
    await sync(2, shop)
    expect((await names()).filter((name) => name === 'Mail')).toHaveLength(1)
  }, 120_000)

  it('workspaces: what was to go in an item that someone deletes during the import does not come', async () => {
    git.push({ 'bank.dsl': BANKING })
    await linked()
    const bank = await link({ root: 'bank.dsl' })
    expect(await sync(1, bank)).toMatchObject({ importing: true })
    const { id: money } = await named('Bank')
    await ops.deleteModelEntities(repo, rootUrl, 'connections', (await all()).connections.filter(({ fromId, toId }) => [fromId, toId].includes(money)).map(({ id }) => id))
    await ops.deleteModelEntities(repo, rootUrl, 'objects', [money])
    await importer()
    expect(await sync(2, bank)).toMatchObject({ error: null, linked: true, review: { removedInApp: [money] } })
    expect(await dangling()).toEqual([])
    expect(await names()).not.toContain('Ledger')
  }, 120_000)

  it('workspaces: linked together, they come one after the other in an empty version', async () => {
    git.push({ 'bank.dsl': BANKING })
    const roots = ['shop.dsl', 'bank.dsl']
    const made = await links.createGitLinks(pool, {
      key, workspace: 'acme', repository: 'models', branch: 'main', roots, firstLink: 'import', publishMode: 'pull-request', autoPublish: false,
      tokenEnc: crypto.encryptSecret(FAKE_TOKEN), tokenHint: '…oken', createdBy: 'admin',
    })
    const state = () => links.listGitLinks(pool, key)
    // As the server runs: every link that is due, then the imports.
    for (let n = 0; n < 12 && !(await state()).every(({ linked: done }) => done); n += 1) {
      await pool.query('UPDATE git_links SET next_run_at = now() WHERE version_id = $1', [key.versionId])
      await queue.tick()
      expect((await state()).map(({ error }) => error)).toEqual([null, null])
      await importer()
    }
    // The two files do not describe the shop in the same words.
    for (const [n, one] of made.entries()) expect(await sync(2, one)).toMatchObject({ error: null, linked: true, review: { totals: { conflicts: n, renames: 0, onlyInApp: 0, problems: 0 } } })
    expect((await state()).map(({ root }) => root)).toEqual(roots)
    const all = await names()
    expect(new Set(all).size).toBe(all.length)
    expect(all).toEqual(expect.arrayContaining(['Shop', 'Bank']))
    expect(await dangling()).toEqual([])
  }, 120_000)

  it('workspaces: an item that one of them lets go stays while another holds it', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    const { id: money } = await named('Bank')
    git.push({ 'shop.dsl': DSL.replace(/^.*(Takes the money|"Pays").*\n/gm, '') })
    const left = await sync(1, shop)
    expect(left.review!.gone.map((item) => left.review!.labels[item.id])).toEqual(['API → Bank'])
    expect(await sync(1, bank)).toMatchObject({ error: null, review: { totals: { gone: 0 } } })
    expect((await named('Bank')).id).toBe(money)
    // Now that nobody holds it, it is asked about.
    git.push({ 'bank.dsl': BANKING.replace(/ {8}bank = [\s\S]*?\n {8}\}\n/, '').replace(/^.*"Orders".*\n/m, '').replace('container bank', 'systemContext shop') })
    // The relationship that goes with it still waits for an answer in the other one.
    expect(await sync(1, bank)).toMatchObject({ error: null, review: { totals: { gone: 0 } } })
    id = shop
    await decide({ [left.review!.gone[0].key]: { choice: 'keep' } })
    await sync()
    // Neither the model nor the branch moved since.
    const last = await sync(1, bank)
    expect(last.review!.gone.map((item) => item.id)).toContain(money)
    expect(await named('Bank')).toBeDefined()
  }, 120_000)

  it('workspaces: an edit of a shared item goes to each file, by its own pull request', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    await edit('Shop', { description: 'Sells books' })
    for (const which of [shop, bank]) {
      id = which
      await ask({ publish: which })
      expect(await sync()).toMatchObject({ error: null, edits: { state: 'OPEN' } })
    }
    expect(new Set(git.pulls.map(({ from }) => from)).size).toBe(2)
    git.merge(1)
    git.merge(2)
    // Fifteen seconds later: what one link read before the merge is no longer good for the other.
    queue = newQueue()
    for (const which of [shop, bank]) expect(await sync(3, which)).toMatchObject({ ...settled, edits: null, review: { totals: { outbound: 0, conflicts: 0 } } })
    expect(git.files()['shop.dsl']).toContain('Sells books')
    expect(git.files()['bank.dsl']).toContain('Sells books')
    expect(git.files()['bank.dsl']).toContain('Takes the money')
  }, 120_000)

  it('workspaces: a change of one file reaches the other one', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    git.push({ 'shop.dsl': DSL.replace('Sells things', 'Sells books') })
    await sync(1, shop)
    expect((await named('Shop')).description).toBe('Sells books')
    const { review } = await sync(1, bank)
    expect({ outbound: review!.outbound.map(({ field, from, to }) => [field, from, to]), conflicts: review!.conflicts }).toEqual({ outbound: [['description', 'Sells things', 'Sells books'], ['description', 'Keeps the money', 'Takes the money']], conflicts: [] })
  }, 120_000)

  it('workspaces: asks about a new item that MapleSpire already has there under this name', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    const { id: ledger } = await named('Ledger')
    git.push({ 'shop.dsl': DSL.replace('bank = softwareSystem "Bank" "Takes the money"', 'bank = softwareSystem "Bank" "Takes the money" {\n            books = container "Ledger" "Writes all down" "Cobol"\n        }') })
    const { review } = await sync(1, shop)
    expect(review!.renames).toMatchObject([{ name: 'Ledger', candidates: [ledger] }])
    id = shop
    await decide({ [review!.renames[0].key]: { choice: ledger } })
    expect(await sync()).toMatchObject({ error: null, review: { totals: { renames: 0, conflicts: 0 } } })
    expect((await names()).filter((name) => name === 'Ledger')).toHaveLength(1)
  }, 120_000)

  it('workspaces: takes an item that was copied with its id from the other file', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    const { id: ledger } = await named('Ledger')
    git.push({ 'shop.dsl': DSL.replace('bank = softwareSystem "Bank" "Takes the money"', `bank = softwareSystem "Bank" "Takes the money" {\n            books = container "Ledger" "Writes all down" "Cobol" {\n                properties {\n                    "maplespire.id" "${ledger}"\n                }\n            }\n        }`) })
    expect(await sync(1, shop)).toMatchObject({ error: null, review: { stamped: 1, totals: { renames: 0, problems: 0, conflicts: 0 } } })
    expect((await names()).filter((name) => name === 'Ledger')).toHaveLength(1)
  }, 120_000)

  it('workspaces: the model stays when one is unlinked, and the other link goes on', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    await sync(2, shop)
    const count = (await names()).length
    await links.deleteGitLink(pool, key, bank)
    expect(await sync(1, shop)).toMatchObject({ ...settled, review: { totals: { gone: 0 } } })
    expect(await names()).toHaveLength(count)
    // Linked again, it finds its items, and brings no diagram.
    const diagrams = async () => (await pool.query('SELECT count(*)::int AS n FROM ro_diagrams WHERE version_id = $1', [key.versionId])).rows
    const drawn = await diagrams()
    expect(await sync(2, await link({ root: 'bank.dsl', firstLink: 'match' }))).toMatchObject({ error: null, linked: true, review: { totals: { gone: 0, onlyInApp: 0, renames: 0 } } })
    expect(await names()).toHaveLength(count)
    expect(await diagrams()).toEqual(drawn)
  }, 120_000)

  it('workspaces: a shared item renamed in one file waits for its answer, and then goes to the other', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    const { id: seller } = await named('Shop')
    git.push({ 'shop.dsl': git.files()['shop.dsl'].replace('softwareSystem "Shop"', 'softwareSystem "Store"') })
    const { review } = await sync(1, shop)
    expect(review!.renames).toMatchObject([{ name: 'Store', candidates: [seller] }])
    expect(await sync(1, bank)).toMatchObject({ error: null, review: { totals: { gone: 0, renames: 0 } } })
    id = shop
    await decide({ [review!.renames[0].key]: { choice: seller } })
    expect(await sync(1, shop)).toMatchObject(settled)
    expect((await named('Store')).id).toBe(seller)
    expect((await sync(1, bank)).review!.outbound).toContainEqual({ id: seller, field: 'name', from: 'Shop', to: 'Store' })
  }, 120_000)

  it('workspaces: a container that left Git is asked about when the other file has the relationship deduced from its own', async () => {
    git.push({ 'bank.dsl': BANKING.replace('shop -> ledger "Orders"', 'shop -> ledger "Orders"\n        customer -> shop "Uses"') })
    await linked()
    const shop = id
    await linked({ root: 'bank.dsl' })
    await settle(id, 'app')
    git.push({ 'shop.dsl': DSL.replace(/^.*(container "Web"|shop\.web).*\n/gm, '') })
    const view = await sync(1, shop)
    expect(view.review!.gone.map((item) => view.review!.labels[item.id])).toContain('Web')
  }, 120_000)

  it('workspaces: a line that the parser deduces in both files comes once', async () => {
    git.push({ 'bank.dsl': BANKING.replace('shop = softwareSystem "Shop" "Sells things"', 'shop = softwareSystem "Shop" "Sells things" {\n            web = container "Web" "The pages" "React 18"\n        }')
      .replace('shop -> ledger "Orders"', 'shop -> ledger "Orders"\n        customer -> web "Uses"') })
    const uses = async () => (await all()).connections.filter(({ label }) => label === 'Uses')
    await linked()
    expect(await uses()).toHaveLength(2)
    await linked({ root: 'bank.dsl' })
    expect(await uses()).toHaveLength(2)
  }, 120_000)

  it('workspaces: what another link follows is not said to be only in MapleSpire', async () => {
    await ops.createModelEntities(repo, rootUrl, 'objects', { mine: { id: 'mine', name: 'Notes', type: 'system', description: 'x', scope: 'internal', status: 'live' } }, key)
    git.push({ 'mine.dsl': 'workspace "Mine" {\n model {\n mine = softwareSystem "Notes" "x"\n }\n views {\n }\n}\n' })
    expect(await sync(2, await link({ root: 'mine.dsl', firstLink: 'match' }))).toMatchObject(settled)
    expect((await sync(2, await link({ firstLink: 'match' }))).review!.onlyInApp).toEqual([])
  }, 120_000)

  it('workspaces: an import does not write again a relationship that someone edits meanwhile', async () => {
    git.push({ 'other.dsl': DSL })
    await linked()
    const other = await link({ root: 'other.dsl' })
    expect(await sync(1, other)).toMatchObject({ importing: true })
    await edit('Calls', { label: 'Calls often' })
    await importer()
    await sync(2, other)
    expect((await all()).connections.filter(({ label }) => label === 'Calls often')).toHaveLength(1)
  }, 120_000)

  it('workspaces: the end of a branch is heard for the same branch and the same token only', () => {
    const heads = queues.branchHeads(15_000, () => 0)
    const one = { id: 'a', workspace: 'Acme', repository: 'models', branch: 'main' } as Parameters<typeof heads.learned>[0]
    const heard = (more: object, token = 'token') => heads.recent({ ...one, id: 'b', ...more }, token)
    heads.learned(one, 'token', 'H')
    expect([heard({ workspace: 'acme' }), heard({ branch: 'release' }), heard({}, 'other'), heard({ repository: 'x' })]).toEqual(['H', undefined, undefined, undefined])
  })

  it('workspaces: ask Bitbucket once for all when nothing moves, and at once when someone asks', async () => {
    const { shop, bank } = await both()
    await settle(bank, 'app')
    await sync(2, shop)
    let clock = Date.now()
    queue = queues.createGitSyncQueue({
      store: links.gitLinkPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId, running: () => true, nudgeImport: () => {}, now: () => clock, warn: (line) => { warnings.push(line) },
    })
    const round = async () => {
      git.calls.length = 0
      await sync(1, shop)
      clock += 5_000
      await sync(1, bank)
      clock += 10_000
      return git.calls.length
    }
    expect([await round(), await round()]).toEqual([1, 1])
    // A push that came after the first link had asked: the other hears of it at its own turn at the latest.
    await sync(1, shop)
    git.push({ 'bank.dsl': BANKING.replace('Cobol', 'Java') })
    clock += 5_000
    id = bank
    expect((await call('POST', `/${bank}/requests`, { action: 'sync' })).status).toBe(200)
    expect(await sync(1, bank)).toMatchObject({ commit: git.branches.get('main'), requested: [], review: { totals: { conflicts: 0 } } })
    // The commit that one link has just read is a new one for the other.
    expect(await sync(1, shop)).toMatchObject({ commit: git.branches.get('main') })
  }, 120_000)

  const TWO = (one: string, other: string) => `workspace "W" {
    model {
        a = softwareSystem "${one}" "The first"
        b = softwareSystem "${other}" "The second"
        c = softwareSystem "Other" "The third"
        a -> c "Reads"
    }
}
`
  it('a system takes the former name of another: the pull request is merged, and nothing else moves', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked()
    const { id: first } = await named('API'), { id: second } = await named('API v2')
    await edit('API', { name: 'Legacy API' })
    await edit('API v2', { name: 'API' })
    await ask({ publish: 'a' })
    await sync()
    expect(git.merge(1)).toBe(true)
    const { review } = await sync(2)
    expect(git.files()['shop.dsl']).toBe(TWO('Legacy API', 'API'))
    const { objects } = await model() as { objects: Record<string, Item> }
    expect([objects[first], objects[second]].map(({ name, description }) => [name, description])).toEqual([['Legacy API', 'The first'], ['API', 'The second']])
    expect(review!.totals).toMatchObject({ outbound: 0, renames: 0, gone: 0 })
  }, 120_000)

  // REGRESSION: a link with an open pull request asked for the branch at each run, whatever the others had just heard.
  it('workspaces: open pull requests cost their own check, and no other reading of the branch; one merged since is read in the branch', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2'), 'bank.dsl': BANKING })
    await linked()
    const shop = id
    await linked({ root: 'bank.dsl' })
    const bank = id
    let clock = Date.now()
    queue = queues.createGitSyncQueue({
      store: links.gitLinkPgStore(pool, 'cell-git', 60_000), db: pool, repo: () => repo, owns: ({ versionId }) => versionId === key.versionId, running: () => true, nudgeImport: () => {}, now: () => clock, warn: (line) => { warnings.push(line) },
    })
    const [one, other] = [await named('API'), await named('API v2')]
    await ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, name: 'API v2' }, [other.id]: { ...other, name: 'API' } }, key)
    await edit('Ledger', { description: 'Writes it all down' })
    for (const which of [shop, bank]) {
      id = which
      await ask({ publish: 'a' })
      await sync(2, which)
      expect((await links.getGitLink(pool, key, which))!.edits).toMatchObject({ state: 'OPEN' })
    }
    clock += 15_000
    git.calls.length = 0
    for (let n = 0; n < 10; n += 1) {
      await sync(1, bank)
      clock += 5_000
      await sync(1, shop)
      clock += 10_000
    }
    // Two minutes and a half: the branch once per round for both, each pull request once.
    const count = (of: string) => git.calls.filter((call) => call.startsWith(`GET /${of}`)).length
    expect({ branch: count('refs/branches/main'), pulls: count('pullrequests/'), all: git.calls.length }).toEqual({ branch: 10, pulls: 2, all: 12 })

    // Merged just after the other link has read the branch: what was sent is not looked for in that reading.
    await sync(1, bank)
    expect(git.merge(1)).toBe(true)
    await pool.query("UPDATE git_links SET edits = jsonb_set(edits, '{checkedAt}', '0') WHERE id = $1", [shop])
    const { review } = await sync(3, shop)
    const { objects } = await model() as { objects: Record<string, Item> }
    expect([one.id, other.id].map((of) => `${objects[of].name}: ${objects[of].description}`)).toEqual(['API v2: The first', 'API: The second'])
    expect(review!.totals).toMatchObject({ outbound: 0, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  it('two systems that swap names in MapleSpire give one commit, not one per run', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked({ autoPublish: true, publishMode: 'direct' })
    const [one, other] = [await named('API'), await named('API v2')]
    await ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, name: 'API v2' }, [other.id]: { ...other, name: 'API' } }, key)
    const heads: string[] = []
    for (let n = 0; n < 10; n += 1) {
      await sync()
      heads.push(git.branches.get('main')!)
    }
    expect(new Set(heads).size).toBeLessThanOrEqual(2)
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
  }, 120_000)

  it.each(['before', 'after'] as const)('two systems that swap names, in a pull request merged just %s the branch is read, stay themselves', async (when) => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked()
    const [one, other] = [await named('API'), await named('API v2')]
    await ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, name: 'API v2' }, [other.id]: { ...other, name: 'API' } }, key)
    await ask({ publish: 'a' })
    await sync()
    let merged = false
    queue = newQueue({ host: (ref, token) => {
      const host = bitbucket(ref, token)
      const merge = () => { merged ||= git.merge(1) }
      return { ...host, branchHead: async (branch) => {
        if (when === 'before') merge()
        const head = await host.branchHead(branch)
        merge()
        return head
      } }
    } })
    // Something to read, so that the run asks for the pull request as well.
    git.push({ 'other.txt': 'x' })
    const { review } = await sync(4)
    expect(merged).toBe(true)
    expect(git.pulls).toHaveLength(1)
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
    const { objects } = await model() as { objects: Record<string, Item> }
    expect([one.id, other.id].map((of) => [objects[of].name, objects[of].description])).toEqual([['API v2', 'The first'], ['API', 'The second']])
    expect(review!.totals).toMatchObject({ outbound: 0, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  /** Two systems that took each other's names, and what must be left of them. */
  const swapped = async (settings: Partial<GitLinkSettings> = {}) => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked(settings)
    const [one, other] = [await named('API'), await named('API v2')]
    const rename = (first: string, second: string) => ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, name: first }, [other.id]: { ...other, name: second } }, key)
    await rename('API v2', 'API')
    await ask({ publish: 'a' })
    return { rename, there: async () => {
      const { objects } = await model() as { objects: Record<string, Item> }
      return [one.id, other.id].map((of) => `${objects[of].name}: ${objects[of].description}`)
    } }
  }
  const withHost = (change: (host: ReturnType<typeof bitbucket>) => Partial<ReturnType<typeof bitbucket>>) => {
    queue = newQueue({ host: (ref, token) => { const host = bitbucket(ref, token); return { ...host, ...change(host) } } })
  }

  it('a pull request merged into another branch brought nothing to this one', async () => {
    const { there } = await swapped()
    await sync()
    git.branches.set('release', git.branches.get('main')!)
    git.pulls[0].into = 'release'
    expect(git.merge(1)).toBe(true)
    git.push({ 'other.txt': 'x' })
    const { review } = await sync(3)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
    expect(review!.totals).toMatchObject({ outbound: 2, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  it('a pull request that a colleague works on, taken back here, then merged, still brings what was sent', async () => {
    const { rename, there } = await swapped()
    await sync()
    git.push({ 'other.txt': 'x' }, { branch: git.pulls[0].from })
    await rename('API', 'API v2')
    expect(await sync()).toMatchObject({ edits: { state: 'OPEN', foreign: true } })
    expect(git.merge(1)).toBe(true)
    const { review } = await sync(3)
    expect(await there()).toEqual(['API: The first', 'API v2: The second'])
    expect(review!.totals).toMatchObject({ outbound: 2, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  it('a pull request merged at the moment it is withdrawn is read first', async () => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API', 'API v2')
    withHost((host) => ({ branchExists: async (branch) => { git.merge(1); return host.branchExists(branch) } }))
    const { review } = await sync(4)
    expect(git.pulls.map(({ state }) => state)).toEqual(['MERGED'])
    expect(await there()).toEqual(['API: The first', 'API v2: The second'])
    expect(review!.totals).toMatchObject({ outbound: 2, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  /** The process dies on the first save that follows this call to Bitbucket. */
  const stopsAfter = (call: 'openPullRequest' | 'commit') => {
    let gone = false
    withHost((host) => ({ [call]: async (input: never) => {
      const answer = await (host[call] as (input: never) => Promise<unknown>)(input)
      gone = true
      throw new Error(`the process stopped after ${call}: ${JSON.stringify(answer).slice(0, 20)}`)
    } }))
    return async () => {
      await sync()
      expect(gone).toBe(true)
      queue = newQueue()
    }
  }
  const settledSwap = { error: null, edits: null, review: { totals: { outbound: 0, renames: 0, gone: 0, conflicts: 0 } } }

  it.each(['merged before the next run', 'merged after it'])('a pull request whose opening could not be noted, %s, brings the swapped names', async (when) => {
    const { there } = await swapped()
    await stopsAfter('openPullRequest')()
    if (when === 'merged after it') expect(await sync()).toMatchObject({ error: null, edits: { id: 1, state: 'OPEN' }, journal: expect.arrayContaining([expect.objectContaining({ kind: 'published', count: 2 })]) })
    expect(git.merge(1)).toBe(true)
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(git.pulls).toHaveLength(1)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
  }, 120_000)

  it('a pull request whose opening could not be noted and that is refused brings nothing', async () => {
    const { there } = await swapped()
    await stopsAfter('openPullRequest')()
    git.decline(1)
    git.push({ 'other.txt': 'x' })
    await pool.query("UPDATE git_links SET requests = '{}' WHERE id = $1", [id])
    expect(await sync(2)).toMatchObject({ error: null, edits: { id: 1, state: 'DECLINED' }, review: { totals: { outbound: 2, renames: 0 } } })
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
  }, 120_000)

  it.each(['alone', 'under the commit of a colleague'])('an update of the pull request that could not be noted, %s, then merged, brings its own names, not the former ones', async (how) => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API', 'API v3')
    await ask({ publish: 'b' })
    await stopsAfter('commit')()
    if (how !== 'alone') git.push({ 'other.txt': 'x' }, { branch: git.pulls[0].from })
    expect(git.merge(1)).toBe(true)
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API: The first', 'API v3: The second'])
    expect(git.files()['shop.dsl']).toBe(TWO('API', 'API v3'))
  }, 120_000)

  it.each(['opening', 'update'])('a pull request whose %s could not be noted is known as if it had been', async (what) => {
    const { rename } = await swapped()
    const stored = async () => (await pool.query("SELECT edits, attempt, review->>'outboundHash' AS outbound FROM git_links WHERE id = $1", [id])).rows[0] as { edits: { branch: string }; outbound: string }
    if (what === 'update') {
      await sync()
      await rename('API', 'API v3')
      await ask({ publish: 'b' })
    }
    await stopsAfter(what === 'update' ? 'commit' : 'openPullRequest')()
    expect(await sync()).toMatchObject({ error: null, requested: [] })
    const { hashOf } = await import('./publish.js')
    const { edits, outbound, ...rest } = await stored(), [{ from }] = git.pulls
    expect(rest).toEqual({ attempt: null })
    expect(edits).toMatchObject({
      id: 1, state: 'OPEN', branch: from, base: git.branches.get('main'), head: git.branches.get(from), paths: ['shop.dsl'], changes: outbound,
      hash: hashOf({ 'shop.dsl': what === 'update' ? TWO('API', 'API v3') : TWO('API v2', 'API') }),
    })
  }, 120_000)

  it('the pull request of the ids whose opening could not be noted is known, and its click answered', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked()
    await ask({ stamp: 'a' })
    await stopsAfter('openPullRequest')()
    expect(await sync()).toMatchObject({ error: null, requested: [], edits: null, stamps: { id: 1, state: 'OPEN' }, journal: expect.arrayContaining([expect.objectContaining({ kind: 'ids-published' })]) })
    expect(git.pulls).toHaveLength(1)
    expect(git.merge(1)).toBe(true)
    expect(await sync(3)).toMatchObject({ error: null, stamps: null, review: { stamped: 4 } })
  }, 120_000)

  it('the last five pull requests left to a colleague are followed', async () => {
    const { rename } = await twoPairs()
    const main = git.branches.get('main')!
    const older = [2, 3, 4, 5, 6].map((n) => ({ id: n, branch: `maplespire/edits-${n}`, url: `https://x.test/${n}`, sent: {} }))
    for (const { id: n, branch } of older) {
      git.branches.set(branch, main)
      git.pulls.push({ id: n, title: '', description: '', from: branch, into: 'main', state: 'OPEN' })
    }
    await pool.query('UPDATE git_links SET left_alone = $2 WHERE id = $1', [id, JSON.stringify(older)])
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    await sync(2)
    expect((await pool.query('SELECT left_alone FROM git_links WHERE id = $1', [id])).rows[0].left_alone.map((one: { id: number }) => one.id)).toEqual([3, 4, 5, 6, 1])
    // What the screen shows: the open ones, without what they hold.
    await pool.query("UPDATE git_links SET left_alone = jsonb_set(left_alone, '{1,merged}', 'true') WHERE id = $1", [id])
    expect((await links.getGitLink(pool, key, id))!.leftAlone.map((one) => ({ ...one, url: typeof one.url }))).toEqual([3, 5, 6, 1].map((n) => ({ id: n, url: 'string' })))
  }, 120_000)

  it('a direct commit that got no answer, in a history rewritten since, is known by what it wrote', async () => {
    const { there } = await swapped({ publishMode: 'direct' })
    await stopsAfter('commit')()
    const head = git.rewrite({ ...git.files(), 'README.md': 'again' })
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten' } })
    await ask({ acceptHistory: head })
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
  }, 120_000)

  it('an update that never reached the pull request, then merged, brings the former names', async () => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API', 'API v3')
    await ask({ publish: 'b' })
    withHost(() => ({ commit: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    await pool.query("UPDATE git_links SET requests = '{}' WHERE id = $1", [id])
    expect(git.merge(1)).toBe(true)
    const { review } = await sync(3)
    expect(await there()).toEqual(['API: The first', 'API v3: The second'])
    expect(review!.totals).toMatchObject({ outbound: 2, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  it('an update that arrives on the branch of a pull request merged a moment ago is not believed', async () => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API', 'API v3')
    await ask({ publish: 'b' })
    const { from } = git.pulls[0]
    withHost((host) => ({ commit: async (input) => {
      // The colleague kept the branch.
      const head = git.branches.get(from)!
      git.merge(1)
      git.branches.set(from, head)
      return host.commit(input)
    } }))
    await sync()
    queue = newQueue()
    await sync(3)
    expect(await there()).toEqual(['API: The first', 'API v3: The second'])
    expect(git.pulls.map(({ state }) => state)).toEqual(['MERGED', 'OPEN'])
    expect(git.files(git.pulls[1].from)['shop.dsl']).toBe(TWO('API', 'API v3'))
  }, 120_000)

  it.each(['pull request', 'direct'])('a pull request left to a colleague, then merged after another publication (%s), brings what it held', async (mode) => {
    const { rename, there } = await swapped()
    await sync()
    git.push({ 'other.txt': 'x' }, { branch: git.pulls[0].from })
    await rename('API', 'API v2')
    await sync()
    await rename('API v3', 'API')
    if (mode !== 'pull request') {
      await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
      withHost(() => ({ commit: async () => { throw new Error('no answer') } }))
    }
    await ask({ publish: 'b' })
    await sync()
    queue = newQueue()
    await pool.query("UPDATE git_links SET requests = '{}' WHERE id = $1", [id])
    expect(git.pulls.map(({ state }) => state)).toEqual(mode === 'pull request' ? ['OPEN', 'OPEN'] : ['OPEN'])
    expect(git.merge(1)).toBe(true)
    expect(await sync(3)).toMatchObject({ error: null, review: { totals: { renames: 0, gone: 0, conflicts: 0 } }, journal: expect.arrayContaining([expect.objectContaining({ kind: 'merged' })]) })
    expect(await there()).toEqual(['API v3: The first', 'API: The second'])
    // It said it once.
    expect((await pool.query('SELECT left_alone FROM git_links WHERE id = $1', [id])).rows).toEqual([{ left_alone: [] }])
  }, 120_000)

  /** Two pairs of systems, in two files; the first pair swapped, and in a pull request that a colleague works on. */
  const twoPairs = async () => {
    git.push({
      'shop.dsl': TWO('API', 'API v2').replace('c = softwareSystem "Other" "The third"', '!include api.dsl'),
      'api.dsl': 'c = softwareSystem "Mail" "The third"\nd = softwareSystem "Mail v2" "The fourth"\n',
    })
    await linked()
    const items = await Promise.all(['API', 'API v2', 'Mail', 'Mail v2'].map(named))
    const rename = (...names: string[]) => ops.createModelEntities(repo, rootUrl, 'objects', Object.fromEntries(names.map((name, n) => [items[n].id, { ...items[n], name }])), key)
    await rename('API v2', 'API')
    await ask({ publish: 'a' })
    await sync()
    git.push({ 'other.txt': 'x' }, { branch: git.pulls[0].from })
    return { rename, there: async () => {
      const { objects } = await model() as { objects: Record<string, Item> }
      return items.map(({ id: of }) => `${objects[of].name}: ${objects[of].description}`)
    } }
  }

  it.each(['noted', 'not noted'])('a pull request that a colleague works on, unnoticed when a direct commit (%s) goes past it, then merged, brings what it held', async (how) => {
    const { rename, there } = await twoPairs()
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    if (how === 'not noted') await stopsAfter('commit')()
    expect(await sync(2)).toMatchObject(settledSwap)
    expect(git.pulls.map(({ state }) => state)).toEqual(['OPEN'])
    expect(git.merge(1)).toBe(true)
    expect(await sync(3)).toMatchObject({ error: null, review: { totals: { outbound: 2, renames: 0, gone: 0, conflicts: 0 } } })
    expect(await there()).toEqual(['API: The first', 'API v2: The second', 'Mail v2: The third', 'Mail: The fourth'])
  }, 120_000)

  it.each(['at once', 'with a click before anyone read it'])('two pull requests, the first left to a colleague, merged %s, each bring their names', async (how) => {
    const { rename, there } = await twoPairs()
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await ask({ publish: 'b' })
    await sync()
    await ask({ publish: 'c' })
    expect(await sync()).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    if (how === 'at once') expect([git.merge(1), git.merge(2)]).toEqual([true, true])
    else {
      git.push({ 'other 2.txt': 'x' }, { branch: git.pulls[1].from })
      expect(git.merge(1)).toBe(true)
      await rename('API', 'API v2', 'Mail v2', 'Post')
      await ask({ publish: 'd' })
      await sync(2)
      expect(git.merge(2)).toBe(true)
    }
    const { error, review } = await sync(4)
    expect(error).toBeNull()
    expect(review!.totals).toMatchObject({ renames: 0, gone: 0 })
    expect(await there()).toEqual(['API: The first', 'API v2: The second', 'Mail v2: The third', `${how === 'at once' ? 'Mail' : 'Post'}: The fourth`])
  }, 120_000)

  it('a pull request left to a colleague, then merged into another branch, brought nothing to this one', async () => {
    const { rename, there } = await twoPairs()
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    await sync(2)
    git.branches.set('release', git.branches.get('main')!)
    git.pulls[0].into = 'release'
    expect(git.merge(1)).toBe(true)
    git.push({ 'README.md': 'x' })
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API: The first', 'API v2: The second', 'Mail v2: The third', 'Mail: The fourth'])
  }, 120_000)

  it('a pull request that takes the place of another one, and whose opening could not be noted, still closes it', async () => {
    const { there } = await swapped()
    await sync()
    // The same file moved: a new branch from there.
    git.push({ 'shop.dsl': `${TWO('API', 'API v2')}# more\n` })
    await ask({ publish: 'b' })
    await stopsAfter('openPullRequest')()
    expect(git.pulls.map(({ state }) => state)).toEqual(['OPEN', 'OPEN'])
    expect(await sync()).toMatchObject({ error: null, edits: { id: 2, state: 'OPEN' } })
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED', 'OPEN'])
    expect(git.merge(2)).toBe(true)
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
  }, 120_000)

  it('a direct commit that arrives late is looked for in the branch, not where another link saw it end before', async () => {
    git.push({ 'other.dsl': 'workspace "Other" {\n    model {\n        z = softwareSystem "Zed"\n    }\n}\n' })
    await linked({ root: 'other.dsl' })
    const other = id
    const { there } = await swapped({ publishMode: 'direct', autoPublish: true })
    await pool.query("UPDATE git_links SET requests = '{}' WHERE id = $1", [id])
    let late: (() => Promise<unknown>) | undefined
    withHost((host) => ({ commit: async (input) => {
      if (late) return host.commit(input)
      late = () => host.commit(input)
      throw new Error('no answer')
    } }))
    // By itself, it goes once two runs have seen the same changes.
    for (let n = 0; n < 4 && !late; n += 1) await sync()
    await links.askGitLink(pool, key, other, { requests: { check: 'now' } })
    await sync(1, other)
    await late!()
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
  }, 120_000)

  /** Merged by a colleague, who wrote the file by hand. */
  const mergeAs = (number: number, text: string, path = 'shop.dsl') => {
    const pull = git.pulls[number - 1]
    git.push({ [path]: text })
    Object.assign(pull, { state: 'MERGED', head: git.branches.get(pull.from) })
  }

  it('two pull requests merged together, that hold different values of the same item, bring both', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked()
    const [one, other] = [await named('API'), await named('API v2')]
    const write = (first: object, second: object) => ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, ...first }, [other.id]: { ...other, ...second } }, key)
    await write({ name: 'API v2' }, { name: 'API' })
    await ask({ publish: 'a' })
    await sync()
    git.push({ 'other.txt': 'x' }, { branch: git.pulls[0].from })
    await write({ description: 'First, better' }, {})
    await ask({ publish: 'b' })
    await sync()
    await ask({ publish: 'c' })
    expect(await sync()).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    expect(git.merge(1)).toBe(true)
    mergeAs(2, TWO('API v2', 'API').replace('The first', 'First, better'))
    expect(await sync(4)).toMatchObject({ error: null, review: { totals: { renames: 0, gone: 0, conflicts: 0 } } })
    const { objects } = await model() as { objects: Record<string, Item> }
    expect([one.id, other.id].map((of) => `${objects[of].name}: ${objects[of].description}`)).toEqual(['API: First, better', 'API v2: The second'])
  }, 120_000)

  it('two pull requests left to colleagues, merged together, each bring their names', async () => {
    const { rename, there } = await twoPairs()
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await ask({ publish: 'b' })
    await sync()
    await ask({ publish: 'c' })
    expect(await sync()).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    git.push({ 'other 2.txt': 'x' }, { branch: git.pulls[1].from })
    await rename('API', 'API v2', 'Mail', 'Post')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'd' })
    expect(await sync(2)).toMatchObject({ error: null, edits: null })
    expect((await pool.query('SELECT left_alone FROM git_links WHERE id = $1', [id])).rows[0].left_alone.map((one: { id: number }) => one.id)).toEqual([1, 2])
    expect(git.merge(1)).toBe(true)
    mergeAs(2, 'c = softwareSystem "Mail v2" "The third"\nd = softwareSystem "Mail" "The fourth"\n', 'api.dsl')
    expect(await sync(4)).toMatchObject({ error: null, review: { totals: { renames: 0, gone: 0, conflicts: 0 } } })
    expect(await there()).toEqual(['API: The first', 'API v2: The second', 'Mail: The third', 'Post: The fourth'])
  }, 120_000)

  it('a pull request merged by hand after a direct commit that could not be noted brings the last names', async () => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API three', 'API v2')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    await stopsAfter('commit')()
    expect(git.files()['shop.dsl']).toBe(TWO('API three', 'API v2'))
    mergeAs(1, TWO('API v2', 'API'))
    expect(await sync(4)).toMatchObject({ error: null, review: { totals: { renames: 0, gone: 0, conflicts: 0 } } })
    expect(await there()).toEqual(['API three: The first', 'API v2: The second'])
  }, 120_000)

  it('a pull request left to a colleague and that is no longer in the repository stops nothing', async () => {
    const { rename } = await twoPairs()
    await rename('API', 'API v2', 'Mail v2', 'Mail')
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    await sync(2)
    git.pulls.splice(0)
    const head = git.push({ 'README.md': 'moved' })
    expect(await sync(2)).toMatchObject({ error: null, commit: head })
  }, 120_000)

  it('a direct commit that got no answer, then a history rewritten without what it was put on, stops nothing', async () => {
    await swapped({ publishMode: 'direct' })
    withHost(() => ({ commit: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    const files = git.files()
    git.commits.clear()
    const head = git.rewrite({ ...files, 'README.md': 'again' })
    expect(await sync()).toMatchObject({ error: { code: 'history-rewritten' } })
    await ask({ acceptHistory: head })
    expect(await sync(2)).toMatchObject({ error: null })
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
  }, 120_000)

  it('a pull request withdrawn, then proposed again on the same branch, whose opening failed, is opened', async () => {
    const { rename } = await swapped()
    await sync()
    await rename('API', 'API v2')
    expect(await sync()).toMatchObject({ edits: null })
    await rename('API v2', 'API')
    await ask({ publish: 'b' })
    withHost(() => ({ openPullRequest: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    expect(await sync()).toMatchObject({ error: null, requested: [], edits: { id: 2, state: 'OPEN' } })
    expect(new Set(git.pulls.map(({ from }) => from)).size).toBe(1)
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED', 'OPEN'])
  }, 120_000)

  it('a refused pull request asked for again, whose opening failed, is not taken for the new one', async () => {
    await swapped()
    await sync()
    git.decline(1)
    await ask({ check: 'now' })
    expect(await sync()).toMatchObject({ edits: { state: 'DECLINED' } })
    await ask({ publish: 'b' })
    withHost(() => ({ openPullRequest: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    expect(await sync()).toMatchObject({ error: null, requested: [], edits: { id: 2, state: 'OPEN' } })
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED', 'OPEN'])
  }, 120_000)

  it('a pull request left to a colleague and the next one, merged one after the other, each bring their names', async () => {
    const { rename, there } = await twoPairs()
    await rename('API v2', 'API', 'Mail v2', 'Mail')
    await ask({ publish: 'b' })
    // The first says that it is someone else's work now, the second goes past it.
    await sync()
    await ask({ publish: 'c' })
    expect(await sync()).toMatchObject({ edits: { id: 2, state: 'OPEN' } })
    expect(git.merge(1)).toBe(true)
    await sync(3)
    expect(git.merge(2)).toBe(true)
    expect(await sync(3)).toMatchObject(settledSwap)
    expect(await there()).toEqual(['API v2: The first', 'API: The second', 'Mail v2: The third', 'Mail: The fourth'])
  }, 120_000)

  it('a direct commit that got no answer is not mistaken for that of a colleague', async () => {
    const { there } = await swapped({ publishMode: 'direct' })
    withHost(() => ({ commit: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    await pool.query("UPDATE git_links SET requests = '{}' WHERE id = $1", [id])
    git.push({ 'other.txt': 'x' })
    expect(await sync(2)).toMatchObject({ error: null, review: { totals: { outbound: 2, renames: 0, conflicts: 0 } } })
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
  }, 120_000)

  it('a direct commit whose answer is lost is known by the next run', async () => {
    const { there } = await swapped({ publishMode: 'direct' })
    withHost((host) => ({ commit: async (input) => { await host.commit(input); throw new Error('the process stopped here') } }))
    await sync()
    queue = newQueue()
    // Someone may have pushed since.
    git.push({ 'other.txt': 'x' })
    const { review, error, journal } = await sync(3)
    expect(error).toBeNull()
    expect(journal.filter(({ kind }) => kind === 'direct')).toMatchObject([{ count: 2 }])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
    expect(review!.totals).toMatchObject({ outbound: 0, renames: 0, gone: 0, conflicts: 0 })
  }, 120_000)

  it('a direct commit that never reached the branch is not believed', async () => {
    const { rename, there } = await swapped({ publishMode: 'direct' })
    withHost(() => ({ commit: async () => { throw new Error('no answer') } }))
    await sync()
    queue = newQueue()
    await rename('API v2', 'API three')
    await sync(3)
    expect(await there()).toEqual(['API v2: The first', 'API three: The second'])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API three'))
  }, 120_000)

  it('a pull request merged at the moment another one takes its place is read first', async () => {
    const { rename, there } = await swapped()
    await sync()
    await rename('API v2', 'API three')
    await ask({ publish: 'b' })
    let asked = 0
    withHost((host) => ({ branchExists: async (branch) => { if (++asked === 1) git.merge(1); return host.branchExists(branch) } }))
    await sync(4)
    expect(await there()).toEqual(['API v2: The first', 'API three: The second'])
    expect(git.pulls.map(({ state }) => state)).toEqual(['MERGED', 'OPEN'])
    expect(git.files(git.pulls[1].from)['shop.dsl']).toBe(TWO('API v2', 'API three'))
  }, 120_000)

  it('a direct commit that is refused leaves the open pull request and the model alone', async () => {
    const { there } = await swapped()
    await sync()
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    const { GitSyncError } = await import('./errors.js')
    withHost(() => ({ commit: async () => { throw new GitSyncError('git-access', 'protected') } }))
    expect(await sync()).toMatchObject({ error: { code: 'git-access' }, edits: { state: 'OPEN' } })
    expect(git.pulls.map(({ state }) => state)).toEqual(['OPEN'])
    queue = newQueue()
    git.push({ 'other.txt': 'x' })
    await sync(3)
    expect(await there()).toEqual(['API v2: The first', 'API: The second'])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED'])
  }, 120_000)

  it('pairing says that an item of Git could be two of the model', async () => {
    git.push({ 'shop.dsl': 'workspace "W" {\n    model {\n        a = softwareSystem "Shop" "One" {\n            w = container "Web" "Pages"\n        }\n        b = softwareSystem "Bank" "Two"\n    }\n}\n' })
    const mine = (one: string, name: string, description: string) => ({ id: one, name, type: 'system', description, scope: 'internal', status: 'live' })
    await ops.createModelEntities(repo, rootUrl, 'objects', { mine: mine('mine', 'Shop', 'One'), twin: mine('twin', 'Shop', 'One'), bank: mine('bank', 'Bank', 'Two') }, key)
    await link({ firstLink: 'match' })
    const { totals } = (await sync(4)).review!
    // The shop of Git, and its container, are followed by nothing.
    expect(totals.renames + totals.problems).toBeGreaterThan(0)
  }, 120_000)

  it('a direct commit takes the place of the pull request that was open, and says the swapped names once', async () => {
    git.push({ 'shop.dsl': TWO('API', 'API v2') })
    await linked()
    const [one, other] = [await named('API'), await named('API v2')]
    await ops.createModelEntities(repo, rootUrl, 'objects', { [one.id]: { ...one, name: 'API v2' }, [other.id]: { ...other, name: 'API' } }, key)
    await ask({ publish: 'a' })
    expect(await sync()).toMatchObject({ edits: { state: 'OPEN' } })
    await pool.query("UPDATE git_links SET publish_mode = 'direct' WHERE id = $1", [id])
    await ask({ publish: 'b' })
    const heads: string[] = []
    for (let n = 0; n < 4; n += 1) {
      expect(await sync()).toMatchObject({ error: null, edits: null })
      heads.push(git.branches.get('main')!)
    }
    expect(new Set(heads).size).toBe(1)
    expect(git.pulls.map(({ state }) => state)).toEqual(['DECLINED'])
    expect(git.files()['shop.dsl']).toBe(TWO('API v2', 'API'))
    const { objects } = await model() as { objects: Record<string, Item> }
    expect([one.id, other.id].map((of) => [objects[of].name, objects[of].description])).toEqual([['API v2', 'The first'], ['API', 'The second']])
  }, 120_000)
})
