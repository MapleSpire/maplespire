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
 * `operationId`: a repeated creation creates nothing twice, and
 * a caller that does not send it sees no difference.
 *
 * `create_draft` and `create_version` need the landscape tables: their cases
 * are in `../landscapeRights.integration.test.ts`.
 */
import { randomUUID } from 'node:crypto'
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { StaleSyncCellWriteError } from '../../automergeStorageErrors.js'
import { openAiWorkspace, workspace, type Shape } from '../../testing/aiWorkspace.js'
import type { IsolatedSchemaDb } from '../../testing/isolatedSchema.js'
import {
  createDiagramDoc, deleteDiagramDoc, deleteInlineEntities, deleteModelEntities, findDiagram, ModelSession, mutateComment,
} from './modelOps.js'
import { deleteAiOperationsOfWorkspace, ensureAiOperationsSchema } from './schema.js'
import { operationDigest, pruneOperations, runOperation } from './operations.js'
import { normalizeToolError } from './serialize.js'
import type { AiToolCtx } from './toolContext.js'
import { executeAiTool, listAiTools, mcpToolSchema, toolInputJsonSchema } from './toolRegistry.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

/** One accepted call per tool that takes an `operationId` and edits documents. */
const CREATIONS: Record<string, Record<string, unknown>> = {
  create_model_object: { type: 'system', name: 'New', addToDiagramId: 'D1' },
  create_connection: { fromId: 's2', toId: 's1', label: 'reads' },
  create_group: { name: 'Edge', objectIds: ['s2'] },
  create_domain: { name: 'Finance' },
  create_decision_record: { title: 'Use queues' },
  create_diagram: { name: 'Three', type: 'context', objectIds: ['s1'] },
  create_architecture: {
    domains: [{ name: 'Sales' }],
    actors: [{ name: 'Buyer', description: 'Buys' }],
    systems: [{ name: 'Shop', description: 'Sells', domain: 'Sales', containers: [
      { kind: 'app', name: 'Web', description: 'Pages' }, { kind: 'store', name: 'Orders', description: 'Rows' },
    ] }],
    connections: [{ from: 'Buyer', to: 'Shop', label: 'orders from' }, { from: 'Web', to: 'Orders', label: 'writes' }],
  },
  resolve_comment: { diagramId: 'D1', commentId: 'k1', reply: 'done' },
  reply_to_comment: { diagramId: 'D1', commentId: 'k1', text: 'noted' },
}
const ELSEWHERE = ['create_draft', 'create_version']

type Workspace = Awaited<ReturnType<typeof openAiWorkspace>>

/** Everything the workspace holds, to compare before and after a repeat. */
async function contents({ repo, rootUrl }: Pick<Workspace, 'repo' | 'rootUrl'>) {
  const { missing, ...model } = await new ModelSession(repo, rootUrl).snapshot()
  expect(missing).toEqual([])
  const comments = await Promise.all(Object.keys(model.diagrams).sort().map(async (id) =>
    (await findDiagram(repo, rootUrl, id))!.doc.doc().comments))
  return JSON.parse(JSON.stringify({ model, comments })) as {
    model: Record<string, Record<string, Record<string, unknown>>>
    comments: Array<Record<string, { replies: unknown[] }>>
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('operationId is optional, on every creation', () => {
  it('is offered by the creations and the comment replies, and by nothing else', () => {
    const offered = listAiTools().filter((def) => 'operationId' in (toolInputJsonSchema(def).properties as object))
    expect(offered.map((def) => def.name).sort()).toEqual([...Object.keys(CREATIONS), ...ELSEWHERE].sort())
    expect(listAiTools().filter((def) => def.name.startsWith('create_') && !offered.includes(def))).toEqual([])
  })

  it.each(['plain', 'mcp'] as const)('is never required, and is explained (%s schema)', (variant) => {
    for (const name of [...Object.keys(CREATIONS), ...ELSEWHERE]) {
      const def = listAiTools().find((tool) => tool.name === name)!
      const schema = toolInputJsonSchema(def, variant) as { required?: string[]; properties: Record<string, { description?: string }> }
      expect(schema.required ?? [], name).not.toContain('operationId')
      expect(schema.properties.operationId!.description, name).toMatch(/^Optional\..*same operationId.*7 days/)
    }
  })

  // `db` is null: a call without the parameter must not even ask for the table.
  it.each(Object.keys(CREATIONS))('%s without it: accepted, answered as before, and each call creates', async (name) => {
    const opened = await openAiWorkspace('sharded')
    const def = listAiTools().find((tool) => tool.name === name)!
    expect(mcpToolSchema(def).safeParse(CREATIONS[name]).success).toBe(true)
    const query = vi.fn()
    const db = { query } as unknown as Pool
    const first = await executeAiTool(opened.ctx({ db }), name, CREATIONS[name]) as Record<string, unknown>
    expect(Object.keys(first)).not.toEqual(expect.arrayContaining(['replayed']))
    expect(query).not.toHaveBeenCalled()
    // The names of a domain or an architecture were already unique.
    const again = executeAiTool(opened.ctx({ db }), name, CREATIONS[name])
    if (name === 'create_domain' || name === 'create_architecture') await expect(again).rejects.toThrow(/already exist/)
    else if (name.startsWith('create_')) {
      expect((await again as { created: { id: string } }).created.id).not.toBe((first.created as { id: string }).id)
    } else {
      await again
      expect((await contents(opened)).comments[0]!.k1!.replies).toHaveLength(2)
    }
  })
})

describe.skipIf(!TEST_DATABASE_URL)('a repeated creation (live Postgres)', () => {
  let db: IsolatedSchemaDb
  beforeAll(async () => {
    const { createIsolatedSchemaDb } = await import('../../testing/isolatedSchema.js')
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'ai_operations')
    await (await import('../../auth/schema.js')).ensureAuthSchema(db.pool)
    await ensureAiOperationsSchema(db.pool)
    await db.pool.query('CREATE TABLE versions (id TEXT, landscape_id TEXT)')
    await db.pool.query(`INSERT INTO users (id, issuer, subject, email) VALUES ('ann', 't', 'ann', 'ann@test.local'), ('bob', 't', 'bob', 'bob@test.local')`)
  }, 60_000)
  afterAll(async () => { await db?.teardown() })

  /** The row of a call made below auth in that landscape. */
  const digestOf = (landscapeId: string, operationId: string) => operationDigest([landscapeId, workspace.versionId, ''], operationId)
  const row = async (landscapeId: string, operationId: string) => (await db.pool.query<{ done: boolean }>(
    'SELECT outcome IS NOT NULL AS done FROM ai_operations WHERE operation_digest = $1', [digestOf(landscapeId, operationId)])).rows[0]
  const count = async (landscapeId: string) => (await db.pool.query('SELECT 1 FROM ai_operations WHERE landscape_id = $1', [landscapeId])).rowCount

  async function open(shape: Shape = 'sharded') {
    const opened = await openAiWorkspace(shape)
    // Its own landscape: the harness gives every workspace the same key.
    const key = { ...workspace, landscapeId: randomUUID() }
    await db.pool.query('INSERT INTO versions (id, landscape_id) VALUES ($1, $2)', [key.versionId, key.landscapeId])
    const ctx = (over: Partial<AiToolCtx> = {}) => opened.ctx({ db: db.pool, workspace: key, ...over })
    const call = (name: string, input: Record<string, unknown>, over?: Partial<AiToolCtx>) =>
      executeAiTool(ctx(over), name, input) as Promise<Record<string, unknown>>
    // The overlay segments exist, as in a workspace in use: the first edit makes them.
    if (shape === 'sharded') {
      await call('update_model_object', { id: 's3', name: 'Ledger 2' })
      await call('update_connection', { id: 'c1', label: 'syncs 2' })
      await opened.repo.flush()
    }
    /** What a server that starts now would serve. */
    const stored = () => contents({ repo: new Repo({ storage: opened.storage, network: [] }), rootUrl: opened.rootUrl })
    return { ...opened, landscapeId: key.landscapeId, ctx, call, contents: () => contents(opened), stored }
  }

  describe.each(['monolith', 'sharded'] as const)('%s model', (shape) => {
    it.each(Object.keys(CREATIONS))('%s after an answer: the same answer, nothing written', async (name) => {
      const { call, contents: now, heads, stored } = await open(shape)
      const input = { ...CREATIONS[name], operationId: randomUUID() }
      const before = JSON.stringify(await now())
      const first = await call(name, input)
      expect(await stored(), 'answered before it was stored').toEqual(await now())
      const after = JSON.stringify(await now())
      expect(after, 'the call wrote nothing: this case proves nothing').not.toBe(before)
      const written = heads()
      expect(await call(name, input)).toEqual({ ...first, replayed: true })
      expect(heads()).toEqual(written)
    })

    it.each(Object.keys(CREATIONS))('%s after a refused save: finished once, and stored', async (name) => {
      const { call, landscapeId, contents: now, storage, stored } = await open(shape)
      const input = { ...CREATIONS[name], operationId: randomUUID() }
      storage.held = false
      const error = normalizeToolError(await call(name, input).then(() => null, (reason: unknown) => reason))
      expect(error).toMatchObject({ status: 503, error: expect.stringMatching(/Repeat the same call with the same operationId/) })
      expect(storage.refused).toBeGreaterThan(0)
      expect(await row(landscapeId, input.operationId)).toEqual({ done: false })
      storage.held = true
      const finished = await call(name, input)
      expect(finished).not.toHaveProperty('replayed')
      expect(await stored()).toEqual(await now())
      expect(await row(landscapeId, input.operationId)).toEqual({ done: true })

      // The same calls without a failure leave the same workspace.
      const { call: calm, contents: calmNow } = await open(shape)
      const calmAnswer = await calm(name, { ...CREATIONS[name], operationId: randomUUID() })
      const withoutIds = (answer: unknown) => JSON.stringify(answer).replace(/"[0-9a-f]{10}"/g, '"id"')
      expect(withoutIds(finished)).toBe(withoutIds(calmAnswer))
      const count = ({ model, comments }: Awaited<ReturnType<typeof now>>) => ({
        entities: Object.fromEntries(Object.entries(model).map(([kind, all]) => [kind, Object.keys(all).length])),
        shown: Object.values(model.diagrams!).map((d) => {
          const meta = d.meta as Record<string, string[]>
          return [meta.name, meta.objectIds?.length, meta.connectionIds?.length, meta.groupIds?.length].join()
        }).sort(),
        replies: comments.map((all) => Object.values(all).map((comment) => comment.replies.length)).sort(),
      })
      expect(count(await now())).toEqual(count(await calmNow()))
    })
  })

  it('a segment stored without the link that leads to it: the repeat stores the link', async () => {
    // No overlay segment yet: the creation makes one, stores it, then names it in ModelMeta.
    const opened = await openAiWorkspace('sharded')
    const ctx = () => opened.ctx({ db: db.pool, workspace: { ...workspace, landscapeId: randomUUID() } })
    const run = ctx()
    const repeat = { ...run, session: new ModelSession(opened.repo, opened.rootUrl) }
    const input = { type: 'system', name: 'Linked', operationId: randomUUID() }
    const { modelMetaUrl } = (await opened.repo.find<{ modelMetaUrl: string }>(opened.rootUrl as AutomergeUrl)).doc()
    const metaId = modelMetaUrl.replace('automerge:', '')
    const save = opened.storage.save.bind(opened.storage)
    let refused = 0
    opened.storage.save = async (key, data) => {
      if (key[0] !== metaId) return save(key, data)
      refused += 1
      throw new StaleSyncCellWriteError('content', 'ownership-unavailable', metaId)
    }
    await expect(executeAiTool(run, 'create_model_object', input)).rejects.toMatchObject({ repeatable: true })
    expect(refused).toBeGreaterThan(0)
    opened.storage.save = save
    await executeAiTool(repeat, 'create_model_object', input)
    const { model } = await contents({ repo: new Repo({ storage: opened.storage, network: [] }), rootUrl: opened.rootUrl })
    expect(Object.values(model.objects!).map((object) => object.name)).toContain('Linked')
  })

  it('a diagram made twice under one id keeps the first document, and what was drawn on it', async () => {
    const { repo, rootUrl } = await openAiWorkspace('sharded')
    const make = () => createDiagramDoc(repo, rootUrl, { id: 'twice', name: 'Twice', type: 'context' }, workspace)
    await make()
    const { url } = (await findDiagram(repo, rootUrl, 'twice'))!.doc
    await make()
    expect((await findDiagram(repo, rootUrl, 'twice'))!.doc.url).toBe(url)
  })

  it('two identical calls at once create once', async () => {
    for (const name of ['create_model_object', 'create_diagram', 'reply_to_comment', 'create_decision_record']) {
      const { call, contents: now } = await open()
      const input = { ...CREATIONS[name], operationId: randomUUID() }
      const before = await now()
      const [left, right] = await Promise.all([call(name, input), call(name, input)])
      expect(right.created).toEqual(left.created)
      expect([left.replayed, right.replayed], 'one of the two wrote nothing').toEqual([undefined, true])
      const after = await now()
      const total = ({ model, comments }: typeof after) =>
        Object.values(model).reduce((sum, all) => sum + Object.keys(all).length, 0) + comments.reduce((sum, all) => sum + (all.k1?.replies.length ?? 0), 0)
      expect(total(after) - total(before), name).toBe(1)
    }
  })

  it('a repeat keeps what a colleague changed meanwhile: name, place on the diagram', async () => {
    const { call, repo, rootUrl, storage, contents: now } = await open()
    const input = { ...CREATIONS.create_model_object, operationId: randomUUID() }
    storage.held = false
    await call('create_model_object', input).catch(() => {})
    storage.held = true
    const id = Object.keys((await now()).model.objects!).find((key) => !['s1', 's2', 's3'].includes(key))!
    await call('update_model_object', { id, name: 'Renamed' })
    ;(await findDiagram(repo, rootUrl, 'D1'))!.doc.change((d) => { (d.layouts![id] as { position: unknown }).position = { x: 7, y: 7 } })
    await call('create_model_object', input)
    expect((await now()).model.objects![id]).toMatchObject({ name: 'Renamed' })
    expect(((await findDiagram(repo, rootUrl, 'D1'))!.doc.doc().layouts![id] as { position: unknown }).position).toEqual({ x: 7, y: 7 })
  })

  describe('what somebody deleted meanwhile does not come back', () => {
    const remove: Record<string, (repo: Workspace['repo'], rootUrl: string, id: string) => Promise<unknown>> = {
      create_model_object: (repo, rootUrl, id) => deleteModelEntities(repo, rootUrl, 'objects', [id]),
      create_connection: (repo, rootUrl, id) => deleteModelEntities(repo, rootUrl, 'connections', [id]),
      create_group: (repo, rootUrl, id) => deleteInlineEntities(repo, rootUrl, 'groups', [id]),
      create_domain: (repo, rootUrl, id) => deleteInlineEntities(repo, rootUrl, 'domains', [id]),
      create_decision_record: (repo, rootUrl, id) => deleteInlineEntities(repo, rootUrl, 'decisionRecords', [id]),
      create_diagram: (repo, rootUrl, id) => deleteDiagramDoc(repo, rootUrl, id),
    }
    it.each(Object.keys(remove))('%s, once answered: the repeat says so', async (name) => {
      const { call, repo, rootUrl, heads } = await open()
      const input = { ...CREATIONS[name], operationId: randomUUID() }
      const { id } = (await call(name, input)).created as { id: string }
      await remove[name]!(repo, rootUrl, id)
      const written = heads()
      const repeated = await call(name, input)
      expect(repeated).toMatchObject({ replayed: true, note: expect.stringMatching(/not created again/) })
      expect(Object.values(repeated.deletedSince as object)).toEqual([[id]])
      expect(heads()).toEqual(written)
    })

    it.each(['create_model_object', 'create_connection'])('%s, never answered: refused, thanks to the tombstone', async (name) => {
      const { call, repo, rootUrl, storage, contents: now } = await open()
      const input = { ...CREATIONS[name], operationId: randomUUID() }
      const kind = name === 'create_connection' ? 'connections' : 'objects'
      const known = Object.keys((await now()).model[kind]!)
      storage.held = false
      await call(name, input).catch(() => {})
      storage.held = true
      const id = Object.keys((await now()).model[kind]!).find((key) => !known.includes(key))!
      await remove[name]!(repo, rootUrl, id)
      await expect(call(name, input)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/deleted since/) })
      expect(Object.keys((await now()).model[kind]!)).toEqual(known)
    })
  })

  it('the same operationId for another call is refused, and writes nothing', async () => {
    const { call, heads } = await open()
    const operationId = randomUUID()
    await call('create_domain', { name: 'Finance', operationId })
    const written = heads()
    for (const [name, input] of [['create_domain', { name: 'Legal' }], ['create_group', { name: 'Finance' }]] as const) {
      await expect(call(name, { ...input, operationId })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/different call/) })
    }
    expect(heads()).toEqual(written)
  })

  describe('PostgreSQL drops the connection at the last statement', () => {
    const without = (statement: string) => ({
      query: (text: string, values?: unknown[]) => text.trimStart().startsWith(statement)
        ? Promise.reject(new Error('Connection terminated unexpectedly')) : db.pool.query(text, values),
    }) as unknown as Pool

    it('the result cannot be kept: the write is stored, so it is announced, and a repeat finds it', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const opened = await open()
      const input = { ...CREATIONS.create_model_object as object, operationId: 'dropped-at-the-end' }
      const first = await opened.call('create_model_object', input, { db: without('UPDATE ai_operations') })
      expect(await opened.notStored()).toEqual([])
      const before = await contents(opened)
      const again = await opened.call('create_model_object', input)
      expect((again.created as { id: string }).id).toBe((first.created as { id: string }).id)
      expect(await contents(opened)).toEqual(before)
    })

    it('a refused call whose name cannot be freed: the caller is told why it was refused', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const opened = await open()
      await expect(opened.call('create_connection', { fromId: 's1', toId: 's1', label: 'x', operationId: 'refused-and-dropped' },
        { db: without('DELETE FROM ai_operations') })).rejects.toThrow(/must differ/)
    })
  })

  it('a call refused before any change leaves its operationId free', async () => {
    const { call, landscapeId } = await open()
    const operationId = randomUUID()
    await expect(call('create_connection', { fromId: 's1', toId: 'nope', operationId })).rejects.toMatchObject({ status: 404 })
    expect(await row(landscapeId, operationId)).toBeUndefined()
    await expect(call('create_connection', { fromId: 's1', toId: 's3', operationId })).resolves.toHaveProperty('created')
  })

  it('belongs to one user and one workspace', async () => {
    const { call } = await open()
    const input = { ...CREATIONS.create_decision_record, operationId: randomUUID() }
    const id = async (over?: Partial<AiToolCtx>) => ((await call('create_decision_record', input, over)).created as { id: string }).id
    const ids = [await id(), await id({ userId: 'ann' }), await id({ userId: 'bob' }),
      await id({ workspace: { ...workspace, landscapeId: randomUUID() } })]
    expect(new Set(ids).size).toBe(4)
  })

  it('a finished reply is not posted again after its comment was reopened', async () => {
    const { call, repo, rootUrl, contents: now } = await open()
    const input = { ...CREATIONS.resolve_comment, operationId: randomUUID() }
    await call('resolve_comment', input)
    await mutateComment(repo, rootUrl, 'D1', 'k1', { resolve: false })
    await call('resolve_comment', input)
    expect((await now()).comments[0]!.k1).toMatchObject({ resolved: false, replies: [{ text: 'done' }] })
  })

  it('is forgotten after seven days, and no sooner', async () => {
    const { call, landscapeId } = await open()
    const [old, recent] = [randomUUID(), randomUUID()]
    for (const operationId of [old, recent]) await call('create_decision_record', { title: operationId, operationId })
    const age = (operationId: string, days: number) => db.pool.query(
      `UPDATE ai_operations SET created_at = NOW() - make_interval(days => $2) WHERE operation_digest = $1`, [digestOf(landscapeId, operationId), days])
    await age(old, 8)
    await age(recent, 6)
    await pruneOperations(db.pool)
    expect(await row(landscapeId, old)).toBeUndefined()
    expect(await row(landscapeId, recent)).toEqual({ done: true })
  })

  it('is never forgotten under a call that runs, however old its first call', async () => {
    const { ctx, landscapeId } = await open()
    const operationId = randomUUID()
    const run = (body: () => Promise<Record<string, unknown>>) => runOperation(ctx(), 'create_domain', { operationId }, body)
    await expect(run(async () => { throw new Error('the process stopped') })).rejects.toThrow('the process stopped')
    await db.pool.query(
      `UPDATE ai_operations SET created_at = NOW() - make_interval(days => 8) WHERE operation_digest = $1`, [digestOf(landscapeId, operationId)])
    await run(async () => {
      await pruneOperations(db.pool)
      expect(await row(landscapeId, operationId)).toEqual({ done: false })
      return { by: 'the repeat' }
    })
    expect(await row(landscapeId, operationId)).toEqual({ done: true })
  })

  it('a finished one asked for again is not kept longer', async () => {
    const { call, landscapeId } = await open()
    const input = { title: 'old', operationId: randomUUID() }
    await call('create_decision_record', input)
    await db.pool.query(
      `UPDATE ai_operations SET created_at = NOW() - make_interval(days => 8) WHERE operation_digest = $1`, [digestOf(landscapeId, input.operationId)])
    expect(await call('create_decision_record', input)).toMatchObject({ replayed: true })
    await pruneOperations(db.pool)
    expect(await row(landscapeId, input.operationId)).toBeUndefined()
  })

  describe('the rows', () => {
    const insert = (landscapeId: string, howMany: number, days: number) => db.pool.query(
      `INSERT INTO ai_operations (landscape_id, version_id, user_id, operation_digest, fingerprint, created_at)
       SELECT $1, 'v', '', n::text, 'f', NOW() - make_interval(days => $3) FROM generate_series(1, $2::int) n`, [landscapeId, howMany, days])

    it('hold nothing the caller wrote, in clear', async () => {
      const { call, landscapeId } = await open()
      const operationId = 'my-own-operation-name'
      await call('create_architecture', { ...CREATIONS.create_architecture, operationId })
      const { rows } = await db.pool.query<{ line: string; outcome: Buffer }>(
        'SELECT o::text AS line, outcome FROM ai_operations o WHERE landscape_id = $1', [landscapeId])
      expect(rows).toHaveLength(1)
      const all = `${rows[0]!.line} ${rows[0]!.outcome.toString('latin1')}`
      for (const written of [operationId, 'Shop', 'Buyer', 'Sales', 'containers', 'created']) expect(all).not.toContain(written)
    })

    it('whose authentication tag was shortened are refused for that, and the operation does not run again', async () => {
      const { ctx, landscapeId } = await open()
      const body = vi.fn(async () => ({ by: 'first' }))
      const run = () => runOperation(ctx(), 'create_domain', { operationId: 'cut', name: 'Same' }, body)
      await run()
      expect(await run(), 'control: the whole row is read back').toEqual({ by: 'first', replayed: true })
      // 12 bytes of nonce, then 4 of the 16 bytes of the tag: a length Node accepts unless told otherwise.
      const { rowCount } = await db.pool.query(
        'UPDATE ai_operations SET outcome = substring(outcome FROM 1 FOR 16) WHERE landscape_id = $1', [landscapeId])
      expect(rowCount).toBe(1)
      await expect(run()).rejects.toThrow(/Invalid authentication tag length/)
      expect(body).toHaveBeenCalledTimes(1)
    })

    it('are pruned by bounded batches, and two cells at once share the work', async () => {
      const landscapeId = randomUUID()
      await insert(landscapeId, 250, 8)
      expect(await pruneOperations(db.pool, 10, 3)).toBe(30)
      expect(await count(landscapeId)).toBe(220)
      const both = await Promise.all([pruneOperations(db.pool, 10), pruneOperations(db.pool, 10)])
      expect(both[0] + both[1]).toBe(220)
      expect(await count(landscapeId)).toBe(0)
    })

    it('one row held by another session does not stop the pruning of the rest', async () => {
      const landscapeId = randomUUID()
      await insert(landscapeId, 5, 8)
      const client = await db.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`SELECT 1 FROM ai_operations WHERE landscape_id = $1 AND operation_digest = '1' FOR UPDATE`, [landscapeId])
        expect(await pruneOperations(db.pool)).toBe(4)
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
      expect(await count(landscapeId)).toBe(1)
    })

    it('leave with their version, their landscape, their account', async () => {
      const { call, landscapeId } = await open()
      const named = () => ({ title: 'x', operationId: randomUUID() })
      const at = (versionId: string) => ({ workspace: { landscapeId, versionId } })
      await call('create_decision_record', named(), { ...at('v1') })
      await call('create_decision_record', named(), { ...at('v2') })
      await call('create_decision_record', named(), { ...at('v2'), userId: 'ann' })
      await call('create_decision_record', named(), { ...at('v2'), userId: 'bob' })
      try {
        await deleteAiOperationsOfWorkspace(db.pool, landscapeId, 'v1')
        expect(await count(landscapeId)).toBe(3)
        await db.pool.query(`DELETE FROM users WHERE id = 'ann'`)
        expect((await db.pool.query('SELECT user_id FROM ai_operations WHERE landscape_id = $1 ORDER BY 1', [landscapeId])).rows)
          .toEqual([{ user_id: '' }, { user_id: 'bob' }])
        await deleteAiOperationsOfWorkspace(db.pool, landscapeId)
        expect(await count(landscapeId)).toBe(0)
      } finally {
        await db.pool.query(`INSERT INTO users (id, issuer, subject, email) VALUES ('ann', 't', 'ann', 'ann@test.local') ON CONFLICT DO NOTHING`)
      }
    })

    it('whose version was deleted by a process that stopped right after: the next pruning drops them', async () => {
      const { call, landscapeId } = await open()
      const { call: kept, landscapeId: other } = await open()
      for (const named of [call, kept]) await named('create_decision_record', { title: 'x', operationId: randomUUID() })
      await db.pool.query('DELETE FROM versions WHERE landscape_id = $1', [landscapeId])
      await pruneOperations(db.pool)
      expect([await count(landscapeId), await count(other)]).toEqual([0, 1])
    })

    it('another user, or another workspace, is not held up by a call that runs, nor told of it', async () => {
      const { ctx } = await open()
      const operationId = randomUUID()
      let finish!: () => void
      const running = new Promise<void>((resolve) => { finish = resolve })
      const run = (over: Partial<AiToolCtx>, body = async () => ({ by: over.userId ?? over.workspace?.versionId ?? '' }) as Record<string, unknown>) =>
        runOperation(ctx(over), 'create_domain', { operationId, name: 'Same' }, body)
      const first = run({ userId: 'ann' }, async () => { await running; return { by: 'ann' } })
      let secondDone = false
      const second = run({ userId: 'ann' }).then((result) => { secondDone = true; return result })
      expect(await run({ userId: 'bob' })).toEqual({ by: 'bob' })
      expect(await run({ workspace: { ...workspace, landscapeId: randomUUID() } })).toEqual({ by: 'version' })
      expect(secondDone, 'the same user and workspace waits').toBe(false)
      finish()
      expect(await first).toEqual({ by: 'ann' })
      expect(await second).toEqual({ by: 'ann', replayed: true })
    })

    it('restored from a backup taken before the call: the repeat creates it, once', async () => {
      const { call, landscapeId, contents: now } = await open()
      const input = { ...CREATIONS.create_decision_record, operationId: randomUUID() }
      const before = Object.keys((await now()).model.decisionRecords!).length
      await call('create_decision_record', input)
      // Table and documents come from one `pg_dump` snapshot: neither knows the call.
      await db.pool.query('DELETE FROM ai_operations WHERE landscape_id = $1', [landscapeId])
      await call('create_decision_record', input)
      expect(Object.keys((await now()).model.decisionRecords!)).toHaveLength(before + 1)
    })
  })
})
