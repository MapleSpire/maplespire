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

// A Repo over the real PostgreSQL adapter never deletes a stored chunk whose
// content is not in the document it saved (patch-automerge-chunk-coverage.mjs):
// a document evicted then read back in failure, a truncated row, a dropped
// handle's late save. The failures and the order are FORCED. The table of
// cases without a database: server/automerge-chunk-coverage.test.mjs.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId, type StorageKey } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from './automergeStorage.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './testing/isolatedSchema.js'
import { ensureReadModelSchema } from './readModel/schema.js'

const connection = process.env.TEST_DATABASE_URL
type Doc = Record<string, unknown>

/** The real adapter; the next range read rejects when armed. */
class FailingAdapter extends PostgresStorageAdapter {
  failNext = false
  override async loadRange(prefix: StorageKey) {
    if (this.failNext) { this.failNext = false; throw new Error('storage read failed') }
    return super.loadRange(prefix)
  }
}

describe.skipIf(!connection)('a save never deletes what its document does not hold (PostgreSQL)', () => {
  let db: IsolatedSchemaDb
  const rejections: string[] = []
  const previous = process.listeners('unhandledRejection')
  const record = (error: unknown) => { rejections.push(String(error)) }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'partial_load')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT, version_id TEXT, registered_at TIMESTAMPTZ DEFAULT NOW())`)
    // A failed storage load is an unhandled rejection of the Repo, which the
    // server logs and survives (src/index.ts): so does this suite.
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', record)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterAll(async () => {
    process.off('unhandledRejection', record)
    for (const listener of previous) process.on('unhandledRejection', listener)
    vi.restoreAllMocks()
    await db.teardown()
  })

  const repoOn = (storage: PostgresStorageAdapter, saveDebounceRate = 5) => new Repo({ storage, network: [], saveDebounceRate })
  const adapter = () => new PostgresStorageAdapter({ db: db.pool })
  const rows = async (id: string) => (await db.pool.query<{ key: string; data: Buffer }>(
    `SELECT key, data FROM automerge_storage WHERE split_part(key, '/', 1) = $1
       AND split_part(key, '/', 2) <> 'sync-state' ORDER BY key`, [id])).rows
  /** A cold Repo (a restart) finds the document. */
  const cold = async (url: AutomergeUrl) => {
    const handle = await repoOn(adapter()).find<Doc>(url, { signal: AbortSignal.timeout(5_000) } as never)
    return handle.doc() as A.Doc<Doc>
  }

  /** A stored document: `old` is a copy without its last change. */
  async function stored() {
    const repo = repoOn(adapter())
    const handle = repo.create<Doc>({ a: 1 })
    await repo.flush()
    const old = A.clone(handle.doc() as A.Doc<Doc>)
    handle.change((d) => { d.only = 'in storage' })
    await repo.flush()
    return { old, url: handle.url as AutomergeUrl, id: handle.documentId as DocumentId, heads: A.getHeads(handle.doc() as A.Doc<Doc>) }
  }

  /** The document as the network delivers it while storage failed: the
   * query's own handle receives a peer's older copy, then two edits. */
  async function peerDelivers(repo: Repo, id: DocumentId, old: A.Doc<Doc>) {
    const handle = repo.synchronizer.docSynchronizers[id]!.query.handle as DocHandle<Doc>
    handle.update((d) => A.merge(d, A.clone(old)))
    for (let i = 0; i < 2; i += 1) {
      handle.change((d) => { d[`peer${i}`] = i })
      await repo.flush([id])
    }
  }

  it.each([
    ['evicted, then the re-read fails', true, 'fail', 1],
    ['evicted, control: the re-read succeeds', true, 'ok', 0],
    ['first read fails', false, 'fail', 1],
    ['first read, a truncated snapshot', false, 'truncated', 1],
  ] as const)('%s', async (_name, evicted, how, failures) => {
    const { old, url, id, heads } = await stored()
    const storage = new FailingAdapter({ db: db.pool })
    const repo = repoOn(storage)
    if (evicted) {
      expect((await repo.find<Doc>(url)).doc()).toMatchObject({ only: 'in storage' })
      await repo.removeFromCache(id)
    }
    if (how === 'truncated') {
      await db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key = $1',
        [(await rows(id)).find((row) => row.key.includes('/snapshot/'))!.key])
    }
    const before = await rows(id)
    const seen = rejections.length
    storage.failNext = how === 'fail'
    repo.findWithProgress(url)
    if (failures) await vi.waitFor(() => expect(rejections.length).toBe(seen + failures))
    else await repo.find(url)
    await peerDelivers(repo, id, old)

    const after = await rows(id)
    expect(await cold(url)).toMatchObject({ a: 1, peer0: 0, peer1: 1 })
    if (how === 'truncated') {
      for (const row of before) expect(after.some((kept) => kept.data.equals(row.data)), row.key).toBe(true)
      expect(after.filter((row) => row.key.includes('/unreadable/'))).toHaveLength(1)
    } else {
      expect(A.hasHeads(await cold(url), heads)).toBe(true)
    }
    expect(rejections.length).toBe(seen + failures)
  }, 30_000)

  it('a dropped handle whose armed save lands after the new handle saved', async () => {
    const { url, id } = await stored()
    const repo = repoOn(adapter(), 150)
    const first = await repo.find<Doc>(url)
    first.change((d) => { d.late = 'old handle' }) // arms the throttled save
    await repo.removeFromCache(id)
    const second = await repo.find<Doc>(url)
    expect(second).not.toBe(first)
    second.change((d) => { d.fresh = 'new handle' })
    await repo.flush([id])
    const heads = A.getHeads(second.doc() as A.Doc<Doc>)
    // The late save landed when a cold reader sees its change.
    await vi.waitFor(async () => expect(await cold(url)).toMatchObject({ late: 'old handle' }), { timeout: 5_000 })
    expect(A.hasHeads(await cold(url), heads)).toBe(true)
  }, 30_000)

  it('one truncated incremental row, no peer, one edit: the healthy rows are served, the bytes are set aside', async () => {
    const repo = repoOn(adapter())
    const text = Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-') // > 1 kB: edits are incremental rows
    const handle = repo.create<Doc>({ text })
    await repo.flush()
    for (let i = 0; i < 4; i += 1) { handle.change((d) => { d[`k${i}`] = i }); await repo.flush() }
    const url = handle.url as AutomergeUrl; const id = String(handle.documentId)
    const incrementals = (await rows(id)).filter((row) => row.key.includes('/incremental/'))
    expect(incrementals).toHaveLength(4)
    // The LAST change: the others do not depend on it.
    const last = A.getLastLocalChange(handle.doc() as A.Doc<Doc>)!
    const damaged = incrementals.find((row) => row.data.equals(Buffer.from(last)))!
    await db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key = $1', [damaged.key])

    const next = repoOn(adapter())
    const reopened = await next.find<Doc>(url)
    expect(reopened.doc()).toMatchObject({ k0: 0, k1: 1, k2: 2 })
    for (let i = 0; i < 40; i += 1) { reopened.change((d) => { d[`m${i}`] = 'x'.repeat(100) + i }); await next.flush() }
    const aside = (await rows(id)).filter((row) => row.key.includes('/unreadable/'))
    expect(aside.map((row) => row.data)).toEqual([damaged.data.subarray(0, damaged.data.length - 5)])
    // Out of the loaded range: the strict readers of the rows accept them again.
    const content = (await rows(id)).filter((row) => !row.key.includes('/unreadable/')).sort((a, b) => (a.key < b.key ? 1 : -1))
    expect(() => A.load(Buffer.concat(content.map((row) => row.data)))).not.toThrow()
    // Not an arrival, or no projection would ever cover it.
    expect((await db.pool.query(`SELECT 1 FROM automerge_storage WHERE split_part(key, '/', 2) = 'unreadable' AND arrival_seq IS NOT NULL`)).rowCount).toBe(0)
    expect(await cold(url)).toMatchObject({ k0: 0, k1: 1, k2: 2, m0: 'x'.repeat(100) + 0, m39: 'x'.repeat(100) + 39 })
  }, 30_000)
})
