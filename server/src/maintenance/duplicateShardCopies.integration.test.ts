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

import * as A from '@automerge/automerge'
import { generateAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { censusDuplicateShardCopies, censusExitCode, describeCensus, divergentCopies } from './duplicateShardCopies.js'

type Shard = { objects: Record<string, Record<string, unknown>> }
const X = { id: 'x', name: 'Before', type: 'system', tagIds: ['a'] }
const put = (doc: A.Doc<Shard>, id: string, entity: Record<string, unknown>) =>
  A.change(doc, (d) => { d.objects[id] = structuredClone(entity) })
const set = (doc: A.Doc<Shard>, fields: Record<string, unknown>) => A.change(doc, (d) => { Object.assign(d.objects.x!, fields) })
const empty = () => A.from<Shard>({ objects: {} })

const meta = { objectShardUrls: ['head', 'late'], editsObjectShardUrls: ['head'], editsObjectShardUrl: 'head' }
const census = (head: A.Doc<Shard>, late: A.Doc<Shard>, lists: object = meta) =>
  divergentCopies(lists, 'objects', new Map([['head', head], ['late', late]]) as never)
const origins = async (head: A.Doc<Shard>, late: A.Doc<Shard>) => (await census(head, late)).changing.map(({ fields }) => fields)

describe('who changed what since the write head took its copy', () => {
  const late = () => put(empty(), 'x', X)
  const head = () => put(empty(), 'x', { ...X, name: 'By the AI' })

  it('the head only', async () => {
    expect(await origins(head(), late())).toEqual([{ name: 'ranked' }])
  })
  it('each its own field, an edit inside a list included', async () => {
    expect(await origins(head(), set(late(), { description: 'By the user' }))).toEqual([{ name: 'ranked', description: 'listed' }])
    const tagged = A.change(late(), (d) => { (d.objects.x!.tagIds as string[]).push('b') })
    expect(await origins(head(), tagged)).toEqual([{ name: 'ranked', tagIds: 'listed' }])
  })
  it('an edit that the head took with its copy is not one of the listed shard', async () => {
    const edited = set(late(), { description: 'By the user' })
    expect(await origins(put(empty(), 'x', { ...X, name: 'By the AI', description: 'By the user' }), edited)).toEqual([{ name: 'ranked' }])
  })
  it('the same field on both sides: before or after the copy, nothing tells', async () => {
    expect(await origins(head(), set(late(), { name: 'By the user' }))).toEqual([{ name: 'unknown' }])
  })
  it('both, when the head changed again a field that it had copied', async () => {
    expect(await origins(set(head(), { description: 'AI' }), set(late(), { description: 'By the user' }))).toEqual([{ name: 'ranked', description: 'both' }])
  })
  it('only the last life of an element that left the head and came back counts', async () => {
    const edited = set(late(), { description: 'By the user' })
    const back = put(A.change(put(empty(), 'x', { ...X, name: 'Old' }), (d) => { delete d.objects.x }), 'x', { ...X, name: 'By the AI', description: 'By the user' })
    expect(await origins(back, edited)).toEqual([{ name: 'ranked' }])
  })
  it('nothing, when a copy of the version or an epoch wrote either document whole', async () => {
    const edited = set(late(), { description: 'By the user' })
    const whole = (doc: A.Doc<Shard>) => A.from<Shard>(JSON.parse(JSON.stringify(doc)) as Shard)
    for (const [a, b] of [[whole(head()), whole(edited)], [head(), whole(edited)], [whole(head()), edited]] as const) {
      expect(await origins(a, b)).toEqual([{ name: 'unknown', description: 'unknown' }])
    }
  })
  it('counts a different copy that reads the same, and not an equal one', async () => {
    expect(await census(head(), late(), { ...meta, objectShardUrls: ['late', 'head'] })).toEqual({ different: 1, changing: [] })
    expect(await census(late(), late())).toEqual({ different: 0, changing: [] })
  })
})

const connectionString = process.env.TEST_DATABASE_URL
describe.skipIf(!connectionString)('the census of a database (Postgres)', () => {
  let db: IsolatedSchemaDb
  let pool: Pool
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connectionString!, 'duplicate_shard_copies')
    pool = db.pool
    // What the oldest installs have too: nothing else is read.
    await pool.query(`CREATE TABLE versions (landscape_id text, id text, root_url text);
      CREATE TABLE automerge_storage (key text PRIMARY KEY, data bytea NOT NULL)`)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => { await pool.query('TRUNCATE versions, automerge_storage') })

  const store = async (doc: A.Doc<unknown>, later: Uint8Array[] = []) => {
    const url = generateAutomergeUrl()
    const { documentId } = parseAutomergeUrl(url)
    await pool.query('INSERT INTO automerge_storage VALUES ($1, $2)', [`${documentId}/snapshot/a`, Buffer.from(A.save(doc))])
    for (const [index, bytes] of later.entries()) {
      await pool.query('INSERT INTO automerge_storage VALUES ($1, $2)', [`${documentId}/incremental/${index}`, Buffer.from(bytes)])
    }
    // Rows of another kind are not content.
    await pool.query('INSERT INTO automerge_storage VALUES ($1, $2)', [`${documentId}/sync-state/a`, Buffer.from('no content')])
    return url
  }
  const workspace = async (id: string, order: 'late last' | 'late first', damage = false) => {
    const head = await store(put(empty(), 'x', { ...X, name: 'By the AI' }))
    const before = put(empty(), 'x', X)
    const edited = set(before, { description: 'By the user' })
    const change = Uint8Array.from(A.getLastLocalChange(edited)!)
    if (damage) change[change.length - 1]! ^= 0xff
    const late = await store(before, [change])
    const list = order === 'late last' ? [head, late] : [late, head]
    const metaUrl = await store(A.from({ objectShardUrls: list, editsObjectShardUrls: [head], editsObjectShardUrl: head, connectionShardUrls: [] }))
    await pool.query('INSERT INTO versions VALUES ($1, $2, $3)', ['l', id, await store(A.from({ modelMetaUrl: metaUrl }))])
    return late
  }

  it('names the elements that read otherwise by the rank, by workspace, and writes nothing', async () => {
    await workspace('usual', 'late first')
    await workspace('affected', 'late last')
    await pool.query('INSERT INTO versions VALUES ($1, $2, $3)', ['l', 'monolith', await store(A.from({ modelUrl: 'automerge:x' }))])
    const rows = async () => (await pool.query('SELECT key, md5(data) FROM automerge_storage ORDER BY key')).rows
    const before = await rows()
    const result = await censusDuplicateShardCopies(pool)
    expect(await rows()).toEqual(before)
    expect(result.map(({ workspace, changing }) => [workspace, changing.length])).toEqual([['l/affected', 1], ['l/monolith', 0], ['l/usual', 0]])
    expect(result[0]).toMatchObject({ order: { objects: ['head', 'base'] }, different: 1, changing: [{ id: 'x', fields: { name: 'ranked', description: 'listed' } }] })
    expect(censusExitCode(result)).toBe(1)
    expect(describeCensus(result).join('\n')).not.toContain('By the')
    await pool.query(`DELETE FROM versions WHERE id = 'affected'`)
    expect(censusExitCode(await censusDuplicateShardCopies(pool))).toBe(0)
  })

  it('is not an all clear when a document is damaged or absent', async () => {
    const late = await workspace('damaged', 'late last', true)
    const damaged = await censusDuplicateShardCopies(pool)
    expect(damaged[0]!.unread).toEqual([parseAutomergeUrl(late).documentId])
    expect(censusExitCode(damaged)).toBe(2)
    await pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${parseAutomergeUrl(late).documentId}/%`])
    expect(censusExitCode(await censusDuplicateShardCopies(pool))).toBe(2)
  })
})
