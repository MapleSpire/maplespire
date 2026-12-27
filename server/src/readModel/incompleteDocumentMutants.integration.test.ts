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

/** Written for the mutants the other suites let live. */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import * as A from '@automerge/automerge'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { gcOrphanedDocs } from '../gc.js'
import { unblockIncompleteDocument } from '../maintenance/unblockIncompleteDocument.js'
import { bench, key, type Shard, surviveFailedLoads } from '../testing/incompleteDocumentBench.js'
import { rowIsBack } from './asideContent.mjs'
import { diagramStoredState } from './diagramStoredState.js'
import { DurableDecodeTransientError, durableHeadsDecoder } from './durableHeadsDecoder.js'
import { isStoredIncomplete, loadedShort } from './incompleteDocumentGuards.js'
import { ProjectorFleet } from './projectorService.js'

type Bench = Awaited<ReturnType<typeof bench>>
type Diagram = { flows: Record<string, { id: string; name: string; steps: Array<{ connectionId: string }> }>; objectIds: string[]; note: string }
type Registry = { diagrams: Record<string, { id: string; name: string; docUrl?: string }> }

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const flow = (n: number) => ({ id: `f${n}`, name: `F${n}`, steps: [{ connectionId: `c${n}` }] })
const repoOf = (t: Bench) => {
  loadedShort().clear()
  return new Repo({ storage: new PostgresStorageAdapter({ db: t.db.pool }), network: [], saveDebounceRate: 0 })
}
const command = (t: Bench, confirm?: string) => unblockIncompleteDocument({
  db: t.db.pool, storage: new PostgresStorageAdapter({ db: t.db.pool }), workspace: key, confirm, acceptedBy: 'qa' })
const until = async (check: () => Promise<boolean>, ms = 8_000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}
const cutRows = (t: Bench, id: string) => t.db.pool.query(
  'UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${id}/%`])
/** `act` once, at the first metadata read of the build's proof: every document has been read by then. */
const duringProof = (t: Bench, act: () => Promise<unknown>) => {
  const real = t.db.pool.query.bind(t.db.pool) as (...args: unknown[]) => Promise<unknown>
  let done = false
  const spy = vi.spyOn(t.db.pool, 'query').mockImplementation((async (...args: unknown[]) => {
    if (!done && String(args[0]).includes('octet_length(storage.data) AS octets')) { done = true; await act() }
    return real(...args)
  }) as never)
  return { spy, ran: () => done }
}

/** Two diagrams, each with one change that will be lost. */
async function diagrams(name: string) {
  const t = await bench(name)
  await t.db.pool.query('ALTER TABLE versions ADD COLUMN kind TEXT, ADD COLUMN base_manifest JSONB')
  const make = async () => {
    const handle = await t.create<Diagram>({ flows: { f0: flow(0) }, objectIds: [], note: t.text })
    const lost = await t.edit(handle, (d) => { d.flows.f1 = flow(1) })
    await t.edit(handle, (d) => { d.flows.f2 = flow(2) })
    return { handle, lost }
  }
  const [one, two] = [await make(), await make()]
  await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: one.handle.url }, d2: { id: 'd2', name: 'D2', docUrl: two.handle.url } } })
  await t.serve()
  const told = (repo: Repo, id: 'd1' | 'd2', forMs = 0) => diagramStoredState(t.db.pool, key, id, (id === 'd1' ? one : two).handle.documentId, repo, forMs)
  return { t, one, two, told }
}

const restoreRejections = surviveFailedLoads()
afterAll(restoreRejections)

describe('rowIsBack, for what a save really sets aside', () => {
  const decode = (change: Uint8Array) => { const { hash, deps } = A.decodeChange(change); return { hash: hash!, deps } }

  it('an increment of TWO changes, told by the bytes that are left of it', () => {
    const base = A.from<Record<string, unknown>>({ a: 1 })
    const doc = A.change(A.change(A.clone(base), (d) => { d.b = 1 }), (d) => { d.c = 1 })
    const row = A.saveSince(doc, A.getHeads(base))
    const damaged = row.subarray(0, row.length - 5)
    expect(rowIsBack(`incremental-${sha(damaged)}-${sha(row)}`, damaged, A.getAllChanges(doc), new Set(), decode)).toBe(true)
  })

  it('a snapshot of several heads, whatever order they came in', () => {
    for (let i = 0; i < 12; i += 1) {
      const base = A.from<Record<string, unknown>>({ i })
      let doc = A.clone(base)
      for (const k of ['p', 'q', 'r']) doc = A.merge(doc, A.change(A.clone(base), (d) => { d[k] = i }))
      expect(A.getHeads(doc)).toHaveLength(3)
      // The name automerge-repo gives it (`headsHash`).
      const name = `snapshot-${'0'.repeat(64)}-${sha(A.getHeads(doc).join(''))}`
      expect(rowIsBack(name, null, A.getAllChanges(doc), new Set(), decode)).toBe(true)
    }
  })
})

describe('the stored-state route, asserted on the source (index.ts cannot be loaded)', () => {
  it('access is checked before anything is judged, and only the owner gets the Repo', async () => {
    const source = await readFile(path.resolve(import.meta.dirname, '../index.ts'), 'utf8')
    const start = source.indexOf("if (req.query.view === 'stored-state') {")
    expect(start).toBeGreaterThan(0)
    const branch = source.slice(start, source.indexOf('res.json(state)', start))
    const access = branch.indexOf('checkWorkspaceAccess(pool, req, asked)')
    const judged = branch.indexOf('await diagramStoredState(')
    expect(access).toBeGreaterThan(0)
    expect(judged).toBeGreaterThan(access)
    expect(branch.slice(access, judged)).toContain("res.status(403).json({ error: 'forbidden' }); return")
    expect(branch).toContain('const owned = !syncCellOwnership?.enabled || syncCellOwnership.owns(asked)')
    expect(branch.slice(judged)).toContain('owned ? automergeRepo : null')
  })
})

describe.skipIf(!process.env.TEST_DATABASE_URL)('incomplete documents, what no other test held', () => {
  afterAll(async () => { await durableHeadsDecoder.close() })

  it('known incomplete, put back by hand, then a server that loads it whole and has no projector: told so, and the incident ends', async () => {
    const { t, one, told } = await diagrams('q_reopened')
    try {
      await t.cut(one.lost)
      const before = repoOf(t)
      await before.find(one.handle.url)
      expect(await told(before, 'd1')).toEqual({ incomplete: true })
      await before.shutdown()
      await t.putBack(one.lost)
      const after = repoOf(t)
      try {
        await after.find(one.handle.url)
        expect(loadedShort().has(one.handle.documentId)).toBe(false)
        expect(await told(after, 'd1')).toEqual({ incomplete: false })
        expect(await t.incidents()).toMatchObject([{ resolved: true }])
      } finally { await after.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('a slow judgement is shared until it ends, and answers for its own document only', async () => {
    const { t, one, two, told } = await diagrams('q_shared')
    try {
      await t.cut(one.lost)
      await t.cut(two.lost)
      const repo = repoOf(t)
      try {
        await repo.find(one.handle.url)
        await repo.find(two.handle.url)
        const real = repo.flush.bind(repo)
        const flush = vi.spyOn(repo, 'flush').mockImplementation(async (ids) => { await new Promise((resolve) => setTimeout(resolve, 600)); await real(ids) })
        const first = told(repo, 'd1', 100)
        await new Promise((resolve) => setTimeout(resolve, 350))
        expect(await Promise.all([first, told(repo, 'd1', 100)])).toEqual([{ incomplete: true }, { incomplete: true }])
        expect(flush).toHaveBeenCalledTimes(1)
        flush.mockRestore()
        expect(await told(repo, 'd1', 60_000)).toEqual({ incomplete: true })
        expect(await told(repo, 'd2', 60_000)).toEqual({ incomplete: true })
      } finally { await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('a judgement that never ends is not waited for for ever: a minute later, the next ask judges again', async () => {
    const { t, one, told } = await diagrams('q_stuck')
    try {
      await t.cut(one.lost)
      const repo = repoOf(t)
      try {
        await repo.find(one.handle.url)
        const flush = vi.spyOn(repo, 'flush').mockImplementationOnce(() => new Promise(() => {}))
        void told(repo, 'd1')
        expect(await until(async () => flush.mock.calls.length === 1)).toBe(true)
        const now = Date.now()
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000)
        try {
          const answer = await Promise.race([told(repo, 'd1'), new Promise((resolve) => setTimeout(() => resolve('still waiting'), 5_000))])
          expect(answer).toEqual({ incomplete: true })
        } finally { clock.mockRestore(); flush.mockRestore() }
      } finally { await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('the change that made the map of a shard comes back during the build: that build serves nothing', async () => {
    const t = await bench('q_map_during')
    try {
      const shard = await t.create<Record<string, unknown>>({ note: t.text })
      const lost = await t.edit(shard, (d) => { d.objects = { q: { id: 'q', name: 'q0', type: 'app' } } })
      await t.edit(shard, (d) => { (d.objects as Record<string, unknown>).r = { id: 'r', name: 'r0', type: 'app' } })
      await t.edit(t.meta, (d) => { d.objectShardUrls.push(shard.url) })
      await t.serve()
      const served = ['h=h0', 'q=q0', 'r=r0', 'x=x0']
      expect(await t.names()).toEqual(served)
      await t.cut(lost)
      const server = t.restart()
      const { spy, ran } = duringProof(t, () => t.putBack(lost))
      const first = await server.fleet.ensure(key).then(String, String)
      expect(ran()).toBe(true)
      expect(first).toContain('came back whole during the build')
      expect(await t.names()).toEqual(served)
      spy.mockRestore()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(served)
    } finally { await t.end() }
  }, 60_000)

  it('the same for the registry: no diagram goes missing, not even for a while', async () => {
    const t = await bench('q_registry_during')
    try {
      const d = (id: string) => ({ id, name: id.toUpperCase() })
      const lost = await t.edit(t.registry, (doc) => { (doc as unknown as Registry).diagrams.d1 = d('d1') })
      await t.edit(t.registry, (doc) => { (doc as unknown as Registry).diagrams.d2 = d('d2') })
      await t.serve()
      const ids = async () => (await t.db.pool.query<{ id: string }>('SELECT id FROM ro_diagrams ORDER BY id')).rows.map(({ id }) => id)
      expect(await ids()).toEqual(['d1', 'd2'])
      await t.cut(lost)
      const server = t.restart()
      const { spy, ran } = duringProof(t, () => t.putBack(lost))
      const first = await server.fleet.ensure(key).then(String, String)
      expect(ran()).toBe(true)
      expect([first.slice(0, 200), await ids()]).toEqual([expect.stringContaining('came back whole during the build'), ['d1', 'd2']])
      spy.mockRestore()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await ids()).toEqual(['d1', 'd2'])
    } finally { await t.end() }
  }, 60_000)

  it('a document that lost nothing is edited during the build: the build goes on', async () => {
    const t = await bench('q_edit_during')
    try {
      await t.serve()
      const server = t.restart()
      const { spy, ran } = duringProof(t, async () => {
        const live = await server.find<Shard>(t.a)
        live.change((d) => { d.objects.x!.name = 'x1' })
        await server.flush()
      })
      expect(await server.fleet.ensure(key).then(String, String)).toBe('true')
      expect(ran()).toBe(true)
      spy.mockRestore()
      expect(await until(async () => (await t.names()).includes('x=x1'))).toBe(true)
    } finally { await t.end() }
  }, 60_000)

  it('a refused workspace no longer lists the document: served, and its incident blocks nothing any more', async () => {
    const t = await bench('q_unlisted')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      await t.stop()
      await t.edit(t.meta, (d) => { d.objectShardUrls.splice(0, 1) })
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await t.incidents()).toMatchObject([{ document_id: t.a.documentId, state: 'observed', resolved: false }])
    } finally { await t.end() }
  }, 60_000)

  it.each(['NW3: an incident is open, the strict decode has no memory', 'NW4: the strict decode refuses, the reading of the damage has no memory'] as const)(
    '%s: refused at every attempt, never skipped as a transient failure', async (which) => {
      const open = which.startsWith('NW3')
      const t = await bench(open ? 'q_oom_open' : 'q_oom_first')
      try {
        const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
        await t.serve()
        await t.cut(lost)
        if (open) {
          await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
          await t.stop()
        }
        const server = t.restart()
        const real = durableHeadsDecoder.decode.bind(durableHeadsDecoder)
        const spy = open
          ? vi.spyOn(durableHeadsDecoder, 'decode').mockImplementation(async (id, ...rest) => {
              if (id === t.a.documentId) throw new DurableDecodeTransientError('out of memory')
              return real(id, ...rest)
            })
          : vi.spyOn(durableHeadsDecoder, 'inspect').mockRejectedValue(new DurableDecodeTransientError('out of memory'))
        const answers: string[] = []
        for (let attempt = 0; attempt < 6; attempt += 1) answers.push(await server.fleet.ensure(key).then(String, () => 'refused'))
        expect(answers).toEqual(Array.from({ length: 6 }, () => 'refused'))
        expect(await t.names()).toEqual(['h=h0', 'x=x1'])
        spy.mockRestore()
      } finally { await t.end() }
    }, 90_000)

  it('rows nobody can judge are named in the incident, so that they cannot just vanish', async () => {
    const t = await bench('q_undecodable')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      await t.cut(lost)
      const { DurableDecodeError } = await import('./durableHeadsDecoder.js')
      const inspect = vi.spyOn(durableHeadsDecoder, 'inspect').mockRejectedValue(new DurableDecodeError('trapped', 'refused'))
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      inspect.mockRestore()
      await t.stop()
      await t.db.pool.query('DELETE FROM automerge_storage WHERE data = $1', [Buffer.from(lost.subarray(0, lost.length - 5))])
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])
    } finally { await t.end() }
  }, 60_000)

  it('a summary workspace is told apart at the preview, and at the confirmation of one promoted in between', async () => {
    const t = await bench('q_static')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      await t.cut(lost)
      const preview = await command(t)
      expect(preview.outcome).toBe('preview')
      await t.db.pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ($1, $2, 'qa')`, [key.landscapeId, key.versionId])
      expect((await command(t)).outcome).toBe('static-workspace')
      expect((await command(t, (preview as { digest: string }).digest)).outcome).toBe('static-workspace')
      expect(await t.incidents()).toEqual([])
    } finally { await t.end() }
  }, 60_000)

  it.each(['meta', 'registry'] as const)('AD4: the %s cannot be opened: the command says no, and does not call it aside', async (which) => {
    const t = await bench(`q_unopenable_${which}`)
    try {
      await t.serve()
      await cutRows(t, t[which].documentId)
      expect(await command(t)).toMatchObject({ outcome: 'undecodable', aside: [], documents: [{ documentId: t[which].documentId }] })
    } finally { await t.end() }
  }, 60_000)

  it('a diagram that lost a part but opens is in the preview, never aside', async () => {
    const { t, one } = await diagrams('q_aside')
    try {
      await t.cut(one.lost)
      expect(await command(t)).toMatchObject({ outcome: 'preview', aside: [], documents: [{ documentId: one.handle.documentId, role: 'diagram' }] })
    } finally { await t.end() }
  }, 60_000)

  it('GC, a registry read short during the walk and whole before its end: what it may name is kept', async () => {
    const t = await bench('q_gc_during')
    try {
      await t.db.pool.query('CREATE TABLE landscape_versions (manifest JSONB)')
      await t.db.pool.query('CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT)')
      const named = await t.create<Diagram>({ flows: {}, objectIds: [], note: t.text })
      const lost = await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: named.url } } })
      await t.serve()
      await t.cut(lost)
      const repo = repoOf(t)
      const real = t.db.pool.query.bind(t.db.pool) as (...args: unknown[]) => Promise<unknown>
      let seen = false
      const spy = vi.spyOn(t.db.pool, 'query').mockImplementation((async (...args: unknown[]) => {
        // The inventory: the walk is over.
        if (!seen && String(args[0]).includes('MAX(updated_at) AS updated_at') && loadedShort().has(t.registry.documentId)) {
          seen = true
          await t.putBack(lost)
          loadedShort().delete(t.registry.documentId)
        }
        return real(...args)
      }) as never)
      try {
        const report = await gcOrphanedDocs(repo, { db: t.db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) })
        expect(seen).toBe(true)
        expect(report).toMatchObject({ aborted: false, deleted: 0, keptBehindIncomplete: 1 })
        expect((await real('SELECT 1 FROM automerge_storage WHERE key LIKE $1', [`${named.documentId}/%`]) as { rowCount: number }).rowCount).toBeGreaterThan(0)
      } finally { spy.mockRestore(); await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('GC, the damaged row of the registry has vanished and only the incident remembers it: what it may name is kept', async () => {
    const t = await bench('q_gc_incident')
    try {
      await t.db.pool.query('CREATE TABLE landscape_versions (manifest JSONB)')
      await t.db.pool.query('CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT)')
      const named = await t.create<Diagram>({ flows: {}, objectIds: [], note: t.text })
      const lost = await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: named.url } } })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.registry.documentId)
      await t.stop()
      // The last change: without its row, what is left reads as a whole, older document.
      await t.db.pool.query('DELETE FROM automerge_storage WHERE data = $1', [Buffer.from(lost.subarray(0, lost.length - 5))])
      const repo = repoOf(t)
      try {
        const report = await gcOrphanedDocs(repo, { db: t.db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) })
        expect(loadedShort().has(t.registry.documentId)).toBe(false)
        expect(report).toMatchObject({ aborted: false, deleted: 0, keptBehindIncomplete: 1 })
      } finally { await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('a document only this process knows to be short is incomplete for whoever deletes', async () => {
    const t = await bench('q_short_only')
    try {
      expect(await isStoredIncomplete(t.db.pool, t.a.documentId)).toBe(false)
      loadedShort().add(t.a.documentId)
      expect(await isStoredIncomplete(t.db.pool, t.a.documentId)).toBe(true)
    } finally { loadedShort().clear(); await t.end() }
  }, 60_000)

  it('the strict decoder never certifies an empty chunk, whoever asks', async () => {
    const whole = A.save(A.from({ a: 1 }))
    expect(await durableHeadsDecoder.decode('nd1', [whole])).toHaveLength(1)
    await expect(durableHeadsDecoder.decode('nd1', [whole, new Uint8Array()])).rejects.toThrow('empty durable chunk')
  })

  it.each(['middle', 'last'] as const)('AB2: a start that ADOPTS finds a shard damaged since (%s change): refused, without waiting for an edit', async (where) => {
    const t = await bench(`q_adopt_${where}`)
    const start = (repo: Repo) => new ProjectorFleet(repo, async () => t.root.url, {
      fallbackRootUrl: t.root.url, db: t.db.pool, isStaticWorkspace: async () => false, adopt: 'on' })
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      if (where === 'middle') await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
      let repo = repoOf(t)
      let fleet = start(repo)
      expect(await fleet.ensure(key)).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      fleet.stopAll()
      await repo.shutdown()
      const names = await t.names()
      await t.cut(lost)
      repo = repoOf(t)
      fleet = start(repo)
      try {
        const first = await fleet.ensure(key).then(String, String)
        const recorded = await until(async () => (await t.incidents()).length > 0, 6_000)
        expect({ first: first.slice(0, 80), recorded }).toEqual({ first: expect.any(String), recorded: true })
        expect(await until(async () => fleet.ensure(key).then(() => false, (error: unknown) => String(error).includes(t.a.documentId)))).toBe(true)
        expect(await t.names()).toEqual(names)
      } finally { fleet.stopAll(); await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)
})
