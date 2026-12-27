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

import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as A from '@automerge/automerge'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { gcOrphanedDocs } from '../gc.js'
import { checkStoredDocuments } from '../maintenance/checkStoredDocuments.js'
import { readModelUntrustworthyReason } from '../maintenance/referenceIntegrityDocuments.js'
import { lossDigest, unblockIncompleteDocument } from '../maintenance/unblockIncompleteDocument.js'
import { ensureHealthyWorkspaceRoot } from '../maintenance/workspaceRootGuard.js'
import { bench, key, type Meta, type Shard, surviveFailedLoads } from '../testing/incompleteDocumentBench.js'
import { prepareDocumentWatermarkProofs } from './arrivalWatermark.js'
import { compactOverlay } from './compaction.js'
import { DiagramDocumentGuard, loadedShort } from './incompleteDocumentGuards.js'
import { acceptIncident, loadOpenIncidents, recordIncomplete, releaseUnlistedIncidents, resolveIncident } from './incompleteDocumentStore.js'
import { overlayClearScanStore } from './overlayClearRematerialize.js'

type Bench = Awaited<ReturnType<typeof bench>>
const Z = '0'.repeat(64), O = '1'.repeat(64)
const LOST = `incremental-${Z}-${O}`
const context = { key, roleOf: () => 'shard' as const }
const none = { missing: [], orphans: [], heads: [], unreadable: [] }
const repoOf = (t: Bench) => new Repo({ storage: new PostgresStorageAdapter({ db: t.db.pool }), network: [], saveDebounceRate: 0 })
const proof = (db: never, id: string) => prepareDocumentWatermarkProofs(db, [{ documentId: id, drainPendingSaves: async () => {} }], undefined, context)
const setAside = (t: Bench, id: string) => t.db.pool.query('INSERT INTO automerge_storage (key, data) VALUES ($1, $2)', [`${id}/unreadable/${LOST}`, Buffer.from('damaged')])
const accept = (t: Bench, id: string, over: object = {}) => acceptIncident(t.db.pool, {
  documentId: id, key, role: 'shard', ...none, unreadable: [LOST], digest: 'd', acceptedBy: 'qa', watermarkPost: '1000000', ...over })
const record = (t: Bench, id: string, watermarkPost: string, over: object = {}) => recordIncomplete(t.db.pool, {
  documentId: id, context, state: 'blocking', seen: { ...none, missing: ['m1'] }, judged: null, watermarkPost, ...over })
const main = async (t: Bench, entry: string, ...args: string[]) => {
  const url = new URL(process.env.TEST_DATABASE_URL!)
  url.searchParams.set('options', `-csearch_path=${t.db.schema}`)
  return promisify(execFile)(process.execPath, ['--import', 'tsx', `src/maintenance/${entry}.ts`, ...args], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DATABASE_URL: url.toString() },
  }).then(() => 0, (error: { code: number }) => error.code)
}
const damage = async (t: Bench) => {
  const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
  await t.serve()
  await t.cut(lost)
  return lost
}
const using = async (name: string, run: (t: Bench) => Promise<void>) => { const t = await bench(name); try { await run(t) } finally { loadedShort().clear(); await t.end() } }

const restoreRejections = surviveFailedLoads()
afterAll(restoreRejections)
describe.skipIf(!process.env.TEST_DATABASE_URL)('incomplete documents: lines one mutant each would remove unseen', () => {
  it('a segment whose LAST row is empty is not folded', () => using('r_nt1', async (t) => {
    const seed = repoOf(t)
    const objects = seed.create<Shard>({ objects: { x: { id: 'x', name: 'x9', type: 'app', description: t.text } } })
    const meta = await seed.find<Meta & Record<string, unknown>>(t.meta.url)
    meta.change((d) => { d.objectShardUrls = [t.a.url, t.b.url, objects.url]; d.editsObjectShardUrl = objects.url; d.editsObjectShardUrls = [objects.url] })
    await seed.flush()
    objects.change((d) => { d.objects.lost = { id: 'lost', name: 'lost', type: 'app' } })
    await seed.flush()
    const lost = A.getLastLocalChange(objects.doc() as A.Doc<Shard>)!
    await seed.shutdown()
    expect((await t.db.pool.query("UPDATE automerge_storage SET data = '' WHERE data = $1", [Buffer.from(lost)])).rowCount).toBe(1)
    loadedShort().clear()
    const repo = repoOf(t)
    expect(await compactOverlay(repo, t.root.url, { mode: 'apply', incomplete: new Set() })).toMatchObject({ incompleteCollections: ['objects'], objectsFolded: 0 })
    await repo.shutdown()
  }), 60_000)

  it('bytes set aside before any projector ran: refused though the load remembered the content rows', () => using('r_w2', async (t) => {
    await damage(t)
    const server = repoOf(t)
    const handle = await server.find<Shard>(t.a.url)
    handle.change((d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
    await server.flush()
    await server.shutdown()
    expect(await t.aside(t.a)).toBe(1)
    expect(await t.incidents()).toEqual([])
    await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
  }), 60_000)

  it('every row of a document with an incident is gone: refused', () => using('r_w6', async (t) => {
    await damage(t)
    await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
    await t.stop()
    await t.db.pool.query('DELETE FROM automerge_storage WHERE key LIKE $1', [`${t.a.documentId}/%`])
    await expect(proof(t.db.pool as never, t.a.documentId)).rejects.toMatchObject({ name: 'IncompleteStoredDocumentsError' })
  }), 60_000)

  it('the incident cannot be written: the same refusal, by name', () => using('r_w9', async (t) => {
    await damage(t)
    const db = { query: (sql: string, args: unknown[]) => /INSERT INTO read_model_incomplete/.test(sql) ? Promise.reject(new Error('disk full')) : t.db.pool.query(sql, args) }
    await expect(proof(db as never, t.a.documentId)).rejects.toMatchObject({ name: 'IncompleteStoredDocumentsError' })
  }), 60_000)

  it('a refusal is said once, not at each attempt', () => using('r_w10', async (t) => {
    await damage(t)
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (let i = 0; i < 3; i += 1) await expect(proof(t.db.pool as never, t.a.documentId)).rejects.toThrow()
    expect(said.mock.calls.filter(([line]) => String(line).includes('stored_document_incomplete'))).toHaveLength(1)
  }), 60_000)

  it('a late edit is not written back into a collection known incomplete', () => using('r_c1', async (t) => {
    const pass = (incomplete: string[]) => compactOverlay(repo, t.root.url, { mode: 'apply', incomplete: new Set(incomplete), clearScans: overlayClearScanStore(t.db.pool, key) })
    const repo = repoOf(t)
    const segment = repo.create<Shard>({ objects: { n: { id: 'n', name: 'n0', type: 'app', description: t.text } } })
    const meta = await repo.find<Meta & Record<string, unknown>>(t.meta.url)
    meta.change((d) => { d.objectShardUrls = [t.a.url, t.b.url, segment.url]; d.editsObjectShardUrl = segment.url; d.editsObjectShardUrls = [segment.url] })
    await repo.flush()
    const offline = A.clone(segment.doc() as A.Doc<Shard>)
    expect(await pass([])).toMatchObject({ objectsFolded: 1 })
    segment.update((d) => A.merge(d, A.change(offline, (o) => { o.objects.n!.name = 'n1' }) as never))
    await repo.flush()
    const names = async () => Promise.all([...(meta.doc() as Meta & { editsObjectShardUrl: string }).objectShardUrls].map(async (url) => (await repo.find<Shard>(url as never)).doc().objects.n?.name))
    const refused = await pass([t.a.documentId])
    expect(refused).toMatchObject({ incompleteCollections: ['objects'] })
    expect(refused.objectsRematerialized).toBeUndefined()
    expect(await names()).not.toContain('n1')
    await pass([])
    expect(await names()).toContain('n1')
    await repo.shutdown()
  }), 60_000)

  it('a diagram with bytes set aside by an earlier process: not projected; accepted: projected', () => using('r_g5', async (t) => {
    const d = await t.create<Record<string, unknown>>({ flows: {}, objectIds: [], note: t.text })
    await t.serve()
    await setAside(t, d.documentId)
    const repo = repoOf(t)
    const handle = await repo.find(d.url)
    expect(loadedShort().size).toBe(0)
    expect(await new DiagramDocumentGuard(t.db.pool, key, async () => {}).mayProject(handle)).toBe(false)
    await accept(t, d.documentId, { role: 'diagram' })
    expect(await new DiagramDocumentGuard(t.db.pool, key, async () => {}).mayProject(handle)).toBe(true)
    await repo.shutdown()
  }), 60_000)

  it('the incident of a document GC deletes ends with it', () => using('r_gc4', async (t) => {
    await t.db.pool.query('CREATE TABLE landscape_versions (manifest JSONB)')
    await t.db.pool.query('CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT)')
    const orphan = await t.create<Record<string, unknown>>({ note: t.text })
    await t.serve()
    await record(t, orphan.documentId, '1', { state: 'observed' })
    const repo = repoOf(t)
    expect(await gcOrphanedDocs(repo, { db: t.db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) })).toMatchObject({ aborted: false, deleted: 1 })
    expect(await t.incidents()).toMatchObject([{ document_id: orphan.documentId, resolved: true }])
    await repo.shutdown()
  }), 60_000)

  it('a document the rebuild lists keeps refusing', () => using('r_i7', async (t) => {
    await record(t, 'doc-1', '5'); await record(t, 'doc-2', '5')
    await releaseUnlistedIncidents(t.db.pool, key, ['doc-1'], '9')
    expect((await t.incidents()).map(({ document_id, state }) => [document_id, state])).toEqual([['doc-1', 'blocking'], ['doc-2', 'observed']])
  }), 60_000)

  it('a rebuild releases nothing a newer proof saw', () => using('r_i8', async (t) => {
    await record(t, 'doc-1', '9')
    await releaseUnlistedIncidents(t.db.pool, key, [], '5')
    expect(await t.incidents()).toMatchObject([{ state: 'blocking' }])
  }), 60_000)

  it('an acceptance comes after the proofs already running, and keeps its heads', () => using('r_i9', async (t) => {
    await record(t, 'doc-1', '3')
    const judged = (await loadOpenIncidents(t.db.pool, ['doc-1'])).get('doc-1')!
    await accept(t, 'doc-1', { missing: ['m1'], unreadable: [], heads: [], watermarkPost: '7' })
    expect(await resolveIncident(t.db.pool, judged, '5')).toBe(false)
    await accept(t, 'doc-1', { missing: ['m1'], unreadable: [], heads: ['h1'], watermarkPost: '8' })
    expect((await loadOpenIncidents(t.db.pool, ['doc-1'])).get('doc-1')!.accepted!.heads).toEqual(['h1'])
  }), 60_000)

  it('a lazy version copy whose pinned row is gone is found', () => using('r_k2', async (t) => {
    await t.serve()
    await t.db.pool.query(`INSERT INTO read_model_version_copies (landscape_id, version_id, source_version_id, mode, root_document_id) VALUES ('l', 'copy', 'v1', 'version', 'r')`)
    await t.db.pool.query(`INSERT INTO read_model_version_copy_documents (landscape_id, version_id, source_document_id, kind, copy_document_id, state) VALUES ('l', 'copy', 'src', 'diagram', 'the-copy', 'lazy')`)
    await t.db.pool.query(`INSERT INTO read_model_version_copy_pins (landscape_id, version_id, source_document_id, key) VALUES ('l', 'copy', 'src', 'src/snapshot/gone')`)
    expect((await checkStoredDocuments(t.db.pool)).affected).toMatchObject([{ documentId: 'the-copy', reason: 'lost-copy-chunk' }])
  }), 60_000)

  it('a damaged diagram is served all the same', () => using('r_k3', async (t) => {
    const d = await t.create<Record<string, unknown>>({ flows: {}, objectIds: [], note: t.text })
    const lost = await t.edit(d, (x) => { x.note = 'n' })
    await t.serve(); await t.cut(lost)
    expect((await checkStoredDocuments(t.db.pool)).affected).toMatchObject([{ documentId: d.documentId, role: 'diagram', effect: 'served-incomplete' }])
  }), 60_000)

  it('a summary workspace is served all the same', () => using('r_k4', async (t) => {
    await damage(t)
    await t.db.pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'qa')`, [key.landscapeId, key.versionId])
    expect((await checkStoredDocuments(t.db.pool)).affected).toMatchObject([{ role: 'shard', effect: 'served-incomplete' }])
  }), 60_000)

  it('PostgreSQL refuses the check any write', () => using('r_k5', async (t) => {
    let answer = ''
    const db = { connect: async () => {
      const client = await t.db.pool.connect()
      return { release: (e?: Error) => client.release(e), query: async (sql: string, args?: unknown[]) => {
        const result = await client.query(sql, args as never)
        if (sql.startsWith('BEGIN')) answer = (await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only
        return result
      } }
    } }
    await checkStoredDocuments(db as never)
    expect(answer).toBe('on')
  }), 60_000)

  it('PostgreSQL fails in the middle: the check fails, it is not an undecided document', () => using('r_k6', async (t) => {
    let reads = 0
    const db = { connect: async () => {
      const client = await t.db.pool.connect()
      return { release: (e?: Error) => client.release(e), query: async (sql: string, args?: unknown[]) => {
        if (Array.isArray(args) && args[0] === t.b.documentId && (reads += 1)) throw Object.assign(new Error('cancelled'), { code: '57014' })
        return client.query(sql, args as never)
      } }
    } }
    await expect(checkStoredDocuments(db as never)).rejects.toThrow('cancelled')
    expect(reads).toBe(1)
  }), 60_000)

  it('the check command exits 1 when a document is damaged', () => using('r_k7', async (t) => {
    await damage(t)
    expect(await main(t, 'checkStoredDocumentsMain')).toBe(1)
  }), 60_000)

  it('the digest names the workspace and the damaged bytes', () => {
    const document = (unreadable: string[]) => ({ documentId: 'd', role: 'shard', gone: [], trace: { ...none, unreadable } }) as never
    expect(lossDigest(key, [document(['one'])])).not.toBe(lossDigest(key, [document(['two'])]))
    expect(lossDigest(key, [document(['one'])])).not.toBe(lossDigest({ ...key, versionId: 'v2' }, [document(['one'])]))
  })

  it('two documents, the second acceptance fails: neither is accepted', () => using('r_u9', async (t) => {
    const one = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
    const two = await t.edit(t.b, (d) => { d.objects.h!.name = 'h1' })
    await t.serve(); await t.cut(one); await t.cut(two)
    const call = (confirm?: string) => unblockIncompleteDocument({ db: t.db.pool, storage: new PostgresStorageAdapter({ db: t.db.pool }), workspace: key, confirm, acceptedBy: 'qa' })
    const preview = await call() as { digest: string; documents: Array<{ documentId: string }> }
    expect(preview.documents).toHaveLength(2)
    const last = preview.documents[1]!.documentId
    await t.db.pool.query(`ALTER TABLE read_model_incomplete_documents ADD CONSTRAINT qa_refuse CHECK (NOT (document_id = '${last}' AND state = 'accepted'))`)
    await expect(call(preview.digest)).rejects.toThrow('qa_refuse')
    expect((await t.incidents()).filter(({ state }) => state === 'accepted')).toEqual([])
  }), 60_000)

  it.each([['the acceptance is audited', true, 0], ['accepted without its audit line: exit 3', false, 3]] as const)('%s', (_name, table, code) => using(`r_u${code}`, async (t) => {
    await damage(t)
    if (table) await t.db.pool.query(`CREATE TABLE audit_log (org_id TEXT, actor_user_id TEXT, impersonator_user_id TEXT, action TEXT, target_kind TEXT, target_id TEXT, detail JSONB)`)
    const preview = await unblockIncompleteDocument({ db: t.db.pool, storage: new PostgresStorageAdapter({ db: t.db.pool }), workspace: key, acceptedBy: 'qa' }) as { digest: string }
    const running = main(t, 'unblockIncompleteDocumentMain', '--landscape', key.landscapeId, '--version', key.versionId, '--confirm', preview.digest)
    for (let i = 0; i < 200 && !(await t.incidents()).some(({ state }) => state === 'accepted'); i += 1) await new Promise((r) => setTimeout(r, 100))
    await t.restart().fleet.ensure(key)
    expect(await running).toBe(code)
    if (table) expect((await t.db.pool.query('SELECT action, target_id FROM audit_log')).rows).toEqual([{ action: 'workspace.incomplete_document_accepted', target_id: `${key.landscapeId}/${key.versionId}` }])
  }), 100_000)

  it('a refused registry is named as one', () => using('r_p8', async (t) => {
    const lost = await t.edit(t.registry, (d) => { d.note = 'n' })
    await t.serve(); await t.cut(lost)
    await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.registry.documentId)
    expect(await t.incidents()).toMatchObject([{ document_id: t.registry.documentId, role: 'registry' }])
  }), 60_000)

  it('a degenerate root with an incident is not repaired, though nothing was loaded short', () => using('r_rg', async (t) => {
    await record(t, t.root.documentId, '1')
    const repo = repoOf(t)
    const root = await repo.find<Record<string, unknown>>(t.root.url)
    root.change((d) => { delete d.shardUrls; delete d.modelMetaUrl })
    const repair = vi.fn()
    await expect(ensureHealthyWorkspaceRoot(t.db.pool, repo, key, t.root.url, { repair: repair as never })).rejects.toMatchObject({ name: 'IncompleteStoredDocumentsError' })
    expect(repair).not.toHaveBeenCalled()
    await repo.shutdown()
  }), 60_000)

  it('reference repair says why it refuses', () => using('r_ri', async (t) => {
    await t.serve()
    await record(t, t.a.documentId, '1')
    expect(await readModelUntrustworthyReason(t.db.pool, key)).toContain('incomplete')
  }), 60_000)
})
