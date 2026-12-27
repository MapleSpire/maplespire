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

// What must not make a loss permanent while a document is incomplete.
import { diagramStoredState } from './diagramStoredState.js'
import { repairDegenerateRoots } from '../maintenance/degenerateRootRepair.js'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { Doc } from '@automerge/automerge'
import * as A from '@automerge/automerge'
import { Repo } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { gcOrphanedDocs } from '../gc.js'
import { readModelUntrustworthyReason } from '../maintenance/referenceIntegrityDocuments.js'
import { ensureHealthyWorkspaceRoot } from '../maintenance/workspaceRootGuard.js'
import { bench, key, type Meta, type Shard, surviveFailedLoads } from '../testing/incompleteDocumentBench.js'
import { compactOverlay } from './compaction.js'
import { durableHeadsDecoder } from './durableHeadsDecoder.js'
import { gatherIncompleteDocuments, incompleteDocumentsOf, loadedShort } from './incompleteDocumentGuards.js'
import { overlayClearScanStore } from './overlayClearRematerialize.js'

type Bench = Awaited<ReturnType<typeof bench>>
type Diagram = { flows: Record<string, { id: string; name: string; steps: Array<{ connectionId: string }> }>; objectIds: string[]; note: string }

const repoOf = (t: Bench) => new Repo({ storage: new PostgresStorageAdapter({ db: t.db.pool }), network: [], saveDebounceRate: 0 })
const flows = async (t: Bench) => (await t.db.pool.query<{ row: string }>(
  `SELECT flow_id || ':' || connection_id AS row FROM ro_connection_flows ORDER BY 1`)).rows.map(({ row }) => row)
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('never happened')
}

const restoreRejections = surviveFailedLoads()
afterAll(restoreRejections)
describe.skipIf(!process.env.TEST_DATABASE_URL)('guards around an incomplete stored document', () => {
  afterAll(async () => { await durableHeadsDecoder.close() })

  it.each(['middle', 'last'] as const)('a diagram document (%s change damaged): its flow rows stay, the workspace is served, and the return is applied', async (where) => {
    const t = await bench(`diagram_${where}`)
    try {
      const seed = repoOf(t)
      const diagram = seed.create<Diagram>({ flows: { f0: { id: 'f0', name: 'F0', steps: [{ connectionId: 'c0' }] } }, objectIds: [], note: t.text })
      await seed.flush()
      await t.db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [diagram.documentId, key.landscapeId, key.versionId])
      const edit = async (change: (d: Diagram) => void) => {
        diagram.change(change)
        await seed.flush()
        return A.getLastLocalChange(diagram.doc() as Doc<Diagram>)!
      }
      const lost = await edit((d) => { d.flows.f1 = { id: 'f1', name: 'F1', steps: [{ connectionId: 'c1' }] } })
      if (where === 'middle') await edit((d) => { d.flows.f2 = { id: 'f2', name: 'F2', steps: [{ connectionId: 'c2' }] } })
      await seed.flush()
      await seed.shutdown()
      await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: diagram.url } } })
      const whole = where === 'middle' ? ['f0:c0', 'f1:c1', 'f2:c2'] : ['f0:c0', 'f1:c1']
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      await until(async () => (await flows(t)).length === whole.length)
      await t.stop()
      await t.cut(lost)

      let server = t.restart()
      expect(await server.fleet.ensure(key), 'the workspace is served').toBe(true)
      await until(async () => (await t.incidents()).length === 1)
      expect(await t.incidents()).toEqual([{ document_id: diagram.documentId, role: 'diagram', state: 'observed', resolved: false }])
      expect(await flows(t)).toEqual(whole)
      expect([...await incompleteDocumentsOf(t.db.pool, key)], 'no maintenance of it').toEqual([diagram.documentId])
      // Edited since: still nothing taken away.
      const live = await server.find<Diagram>(diagram)
      live.change((d) => { d.objectIds.push('x') })
      await server.flush()
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(await flows(t)).toEqual(whole)
      await t.stop()

      // The bytes are set aside by now for `last`: another process still knows.
      server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      const back = await server.find<Diagram>(diagram)
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(await flows(t)).toEqual(whole)
      back.update((doc: Doc<Diagram>) => A.applyChanges(doc, [lost])[0])
      back.change((d) => { d.flows.f3 = { id: 'f3', name: 'F3', steps: [{ connectionId: 'c3' }] } })
      await server.flush()
      await until(async () => (await flows(t)).includes('f3:c3'))
      expect(await flows(t)).toEqual([...whole, 'f3:c3'])
      // On the canvas: what was lost, what was added meanwhile and since, once each.
      expect(Object.keys(back.doc().flows).sort()).toEqual([...whole, 'f3:c3'].map((row) => row.split(':')[0]))
      expect([...back.doc().objectIds]).toEqual(['x'])
      expect([...await incompleteDocumentsOf(t.db.pool, key)]).toEqual([])
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
    } finally { await t.end() }
  }, 120_000)

  it('a diagram whose row is put back in storage: its short memory deletes nothing, the flows are read again', async () => {
    const t = await bench('diagram_back')
    try {
      const diagram = await t.create<Diagram>({ flows: { f0: { id: 'f0', name: 'F0', steps: [{ connectionId: 'c0' }] } }, objectIds: [], note: t.text })
      const lost = await t.edit(diagram, (d) => { d.flows.f1 = { id: 'f1', name: 'F1', steps: [{ connectionId: 'c1' }] } })
      await t.edit(diagram, (d) => { d.flows.f2 = { id: 'f2', name: 'F2', steps: [{ connectionId: 'c2' }] } })
      await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: diagram.url } } })
      await t.serve()
      const whole = ['f0:c0', 'f1:c1', 'f2:c2']
      expect(await flows(t)).toEqual(whole)
      await t.cut(lost)
      const server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      await until(async () => (await t.incidents()).length === 1)
      await t.putBack(lost)
      const live = await server.find<Diagram>(diagram)
      live.change((d) => { d.objectIds.push('x') })
      await server.flush()
      await until(async () => (await t.incidents())[0]!.resolved)
      expect(await flows(t)).toEqual(whole)
      // What the user has on screen: everything once, their own edit kept.
      expect(Object.keys(live.doc().flows).sort()).toEqual(['f0', 'f1', 'f2'])
      expect([...live.doc().objectIds]).toEqual(['x'])
    } finally { await t.end() }
  }, 60_000)

  it('a diagram short in memory, its row put back BEFORE the projector attaches: its flows are read again without an edit', async () => {
    const t = await bench('diagram_attach')
    try {
      const flow = (n: number) => ({ id: `f${n}`, name: `F${n}`, steps: [{ connectionId: `c${n}` }] })
      const diagram = await t.create<Diagram>({ flows: { f0: flow(0) }, objectIds: [], note: t.text })
      const lost = await t.edit(diagram, (d) => { d.flows.f1 = flow(1) })
      await t.edit(diagram, (d) => { d.flows.f2 = flow(2) })
      await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: diagram.url } } })
      await t.serve()
      const whole = ['f0:c0', 'f1:c1', 'f2:c2']
      await t.cut(lost)
      const server = t.restart()
      await server.find<Diagram>(diagram)
      expect(loadedShort().has(diagram.documentId)).toBe(true)
      await t.putBack(lost)
      // Rows behind the document: edits refused while it was incomplete.
      await t.db.pool.query('DELETE FROM ro_connection_flows')
      expect(await server.fleet.ensure(key)).toBe(true)
      await until(async () => (await flows(t)).length === 3)
      expect(await flows(t)).toEqual(whole)
    } finally { await t.end() }
  }, 60_000)

  it('what the canvas is told of a diagram: the incident, judged on the spot when no projector watches; never of another document', async () => {
    const t = await bench('diagram_told')
    try {
      await t.db.pool.query('ALTER TABLE versions ADD COLUMN kind TEXT, ADD COLUMN base_manifest JSONB')
      const diagram = await t.create<Diagram>({ flows: { f0: { id: 'f0', name: 'F0', steps: [{ connectionId: 'c0' }] } }, objectIds: [], note: t.text })
      const whole = await t.create<Diagram>({ flows: {}, objectIds: [], note: t.text })
      const lost = await t.edit(diagram, (d) => { d.flows.f1 = { id: 'f1', name: 'F1', steps: [{ connectionId: 'c1' }] } })
      const lostShard = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: diagram.url }, d2: { id: 'd2', name: 'D2', docUrl: whole.url } } })
      await t.serve()
      await t.stop()
      await t.cut(lost)
      await t.cut(lostShard)
      // A server with no projector on this workspace.
      const repo = repoOf(t)
      try {
        const told = (id: string, documentId: string, by: typeof repo | null = repo) => diagramStoredState(t.db.pool, key, id, documentId, by, 0)
        expect(await told('d1', diagram.documentId), 'not loaded: nothing is claimed').toEqual({ incomplete: false })
        const live = await repo.find<Diagram>(diagram.url)
        await repo.find(whole.url)
        await repo.find(t.a.url)
        expect(await told('d1', diagram.documentId, null), 'not the owner: writes nothing').toEqual({ incomplete: false })
        expect(await t.incidents()).toEqual([])
        expect(await told('d1', diagram.documentId)).toEqual({ incomplete: true })
        expect(await told('d1', diagram.documentId, null)).toEqual({ incomplete: true })
        expect(await told('d2', whole.documentId)).toEqual({ incomplete: false })
        // A segment named as if it were the diagram's document.
        expect(await told('d1', t.a.documentId)).toBeNull()
        expect(await told('nope', diagram.documentId)).toBeNull()
        expect(await t.incidents()).toMatchObject([{ document_id: diagram.documentId, state: 'observed' }])
        live.update((doc) => A.applyChanges(doc as Doc<Diagram>, [lost])[0])
        await repo.flush()
        expect(await told('d1', diagram.documentId)).toEqual({ incomplete: false })
        expect(await t.incidents()).toMatchObject([{ resolved: true }])
      } finally { await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('a diagram opened in a sparse draft: told, and the incident names the draft and its document; asked by many, judged once', async () => {
    const t = await bench('diagram_draft')
    try {
      await t.db.pool.query('ALTER TABLE versions ADD COLUMN kind TEXT, ADD COLUMN base_manifest JSONB')
      const clone = await t.create<Diagram>({ flows: {}, objectIds: [], note: t.text })
      const lost = await t.edit(clone, (d) => { d.flows.f1 = { id: 'f1', name: 'F1', steps: [{ connectionId: 'c1' }] } })
      const draft = { landscapeId: key.landscapeId, versionId: 'draft-1' }
      await t.db.pool.query('INSERT INTO versions (landscape_id, id, kind, base_manifest) VALUES ($1, $2, $3, $4)', [draft.landscapeId, draft.versionId, 'draft', { diagramBases: { d1: { docUrl: clone.url } } }])
      await t.stop()
      await t.cut(lost)
      const repo = repoOf(t)
      try {
        const live = await repo.find<Diagram>(clone.url)
        const told = (id = 'd1', forMs = 60_000) => diagramStoredState(t.db.pool, draft, id, clone.documentId, repo, forMs)
        const flush = vi.spyOn(repo, 'flush')
        expect(await Promise.all([told(), told(), told()])).toEqual([{ incomplete: true }, { incomplete: true }, { incomplete: true }])
        expect(await told()).toEqual({ incomplete: true })
        expect(flush).toHaveBeenCalledTimes(1)
        flush.mockRestore()
        expect(await told('nope')).toBeNull()
        const { rows } = await t.db.pool.query('SELECT version_id, document_id, role, state FROM read_model_incomplete_documents')
        expect(rows).toEqual([{ version_id: 'draft-1', document_id: clone.documentId, role: 'diagram', state: 'observed' }])
        live.update((doc) => A.applyChanges(doc as Doc<Diagram>, [lost])[0])
        await repo.flush()
        // The shared answer is held for a while, then asked again.
        expect(await told()).toEqual({ incomplete: true })
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
        try {
          vi.spyOn(repo, 'flush').mockRejectedValueOnce(new Error('storage away'))
          await expect(told()).rejects.toThrow('storage away')
          expect(await told()).toEqual({ incomplete: false })
        } finally { now.mockRestore() }
      } finally { await repo.shutdown() }
    } finally { await t.end() }
  }, 60_000)

  it('bytes set aside and not back are known without an incident, by GC and by maintenance; once back, no more', async () => {
    const t = await bench('aside_only')
    try {
      await t.db.pool.query(`CREATE TABLE landscape_versions (manifest JSONB)`)
      await t.db.pool.query(`CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT)`)
      const named = await t.create({ flows: {}, note: t.text })
      const lost = await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: named.url } } })
      await t.serve()
      await t.db.pool.query('TRUNCATE read_model_incomplete_documents')
      await t.cut(lost)
      const visit = async (change: (d: Record<string, unknown>) => void, apply?: Uint8Array) => {
        const repo = repoOf(t)
        const registry = await repo.find<Record<string, unknown>>(t.registry.url)
        if (apply) registry.update((doc) => A.applyChanges(doc as Doc<Record<string, unknown>>, [apply])[0])
        registry.change(change)
        await repo.flush()
        await repo.shutdown()
        loadedShort().clear()
      }
      const gc = async () => {
        const repo = repoOf(t)
        try { return await gcOrphanedDocs(repo, { db: t.db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) }) } finally { await repo.shutdown() }
      }
      await visit((d) => { d.touch = t.text + t.text })
      expect(await t.aside(t.registry)).toBe(1)
      expect(await t.incidents()).toEqual([])
      expect([...await incompleteDocumentsOf(t.db.pool, key)]).toEqual([t.registry.documentId])
      expect(await gc()).toMatchObject({ aborted: false, deleted: 0, keptBehindIncomplete: 1 })
      await visit((d) => { d.touch = 1 }, lost)
      expect([...await incompleteDocumentsOf(t.db.pool, key)]).toEqual([])
      expect(await gc()).toMatchObject({ aborted: false, deleted: 0, keptBehindIncomplete: 0 })
    } finally { await t.end() }
  }, 60_000)

  it('root repair, by the operator script too, refuses to copy an incomplete ModelMeta', async () => {
    const t = await bench('root_script')
    try {
      const lost = await t.edit(t.meta, (d) => { d.groups.g1 = { id: 'g1', name: 'G1' } })
      await t.edit(t.root, (d) => { delete d.shardUrls })
      await t.serve().catch(() => undefined)
      await t.stop()
      const audit = async () => {
        loadedShort().clear()
        const repo = repoOf(t)
        try { return (await repairDegenerateRoots(t.db.pool, repo)).workspaces[0]!.issues } finally { await repo.shutdown() }
      }
      await t.db.pool.query('ALTER TABLE versions ADD label TEXT, ADD parent_version_id TEXT, ADD base_manifest JSONB')
      const whole = await audit()
      await t.cut(lost)
      expect(await audit()).toEqual([...whole, `stored-document-incomplete:${t.meta.documentId}`])
    } finally { await t.end() }
  }, 60_000)

  it.each(['root', 'registry'] as const)('root repair names an incomplete %s among what stops it', async (which) => {
    const t = await bench(`root_script_${which}`)
    try {
      const registry = await t.create<Record<string, unknown>>({ diagrams: {}, note: t.text })
      await t.db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [registry.documentId, key.landscapeId, key.versionId])
      await t.edit(t.root, (d) => { delete d.shardUrls })
      const document = which === 'root' ? t.root : registry
      const lost = await t.edit(document as typeof t.root, (d) => { (d as unknown as Record<string, unknown>).lost = 1 })
      await t.stop()
      const audit = async () => {
        loadedShort().clear()
        const repo = repoOf(t)
        try { return (await repairDegenerateRoots(t.db.pool, repo)).workspaces[0]!.issues } finally { await repo.shutdown() }
      }
      await t.db.pool.query('ALTER TABLE versions ADD label TEXT, ADD parent_version_id TEXT, ADD base_manifest JSONB')
      const whole = await audit()
      await t.cut(lost)
      expect(await audit()).toEqual([...whole, `stored-document-incomplete:${document.documentId}`])
    } finally { await t.end() }
  }, 60_000)

  it('compaction: the collection of the incomplete segment is left alone, the other one is folded', async () => {
    const t = await bench('compaction')
    try {
      const repo = repoOf(t)
      const base = repo.create<Record<string, unknown>>({ connections: { k: { id: 'k', name: 'old' } } })
      const head = repo.create<Record<string, unknown>>({ connections: { k: { id: 'k', name: 'new' } } })
      const objects = repo.create<Shard>({ objects: { x: { id: 'x', name: 'x9', type: 'app' } } })
      const meta = await repo.find<Meta & Record<string, unknown>>(t.meta.url)
      meta.change((d) => {
        d.connectionShardUrls = [base.url, head.url]
        d.editsConnectionShardUrl = head.url
        d.editsConnectionShardUrls = [head.url]
        d.objectShardUrls = [t.a.url, t.b.url, objects.url]
        d.editsObjectShardUrl = objects.url
        d.editsObjectShardUrls = [objects.url]
      })
      await repo.flush()
      const run = (incomplete: string[]) => compactOverlay(repo, t.root.url, { mode: 'apply', incomplete: new Set(incomplete) })
      const nameOfX = async () => ((await repo.find<Shard>(t.a.url)).doc().objects.x!).name

      expect(await run([t.meta.documentId])).toMatchObject({ skippedReason: 'stored_document_incomplete', objectsFolded: 0, connectionsFolded: 0 })
      expect(await run([t.root.documentId])).toMatchObject({ skippedReason: 'stored_document_incomplete' })
      expect(await run([objects.documentId])).toMatchObject({ incompleteCollections: ['objects'], objectsFolded: 0, connectionsFolded: 1 })
      expect(await nameOfX()).toBe('x0')
      expect(Object.keys(objects.doc().objects)).toEqual(['x'])
      // Whole again: the pass that was refused is done.
      const after = await run([])
      expect(after).toMatchObject({ objectsFolded: 1 })
      expect(after.incompleteCollections).toBeUndefined()
      expect(await nameOfX()).toBe('x9')
      await repo.shutdown()
    } finally { await t.end() }
  }, 60_000)

  it.each(['segment', 'base'] as const)('compaction: a %s FIRST loaded short by the pass itself is not folded nor cleared', async (which) => {
    const t = await bench(`compaction_${which}`)
    try {
      const seed = repoOf(t)
      const objects = seed.create<Shard>({ objects: { x: { id: 'x', name: 'x9', type: 'app', description: t.text } } })
      const meta = await seed.find<Meta & Record<string, unknown>>(t.meta.url)
      meta.change((d) => {
        d.objectShardUrls = [t.a.url, t.b.url, objects.url]
        d.editsObjectShardUrl = objects.url
        d.editsObjectShardUrls = [objects.url]
      })
      await seed.flush()
      const target = which === 'segment' ? objects : await seed.find<Shard>(t.a.url)
      target.change((d) => { d.objects.lost = { id: 'lost', name: 'lost', type: 'app' } })
      await seed.flush()
      const lost = A.getLastLocalChange(target.doc() as Doc<Shard>)!
      await seed.shutdown()
      await t.cut(lost)
      loadedShort().clear()
      const repo = repoOf(t)
      const stored = await t.stored()
      // Nothing known before the pass: no incident, no document loaded.
      expect(await incompleteDocumentsOf(t.db.pool, key)).toEqual(new Set())
      expect(await compactOverlay(repo, t.root.url, { mode: 'apply', incomplete: new Set() }))
        .toMatchObject({ incompleteCollections: ['objects'], objectsFolded: 0 })
      await repo.flush()
      expect(await t.stored()).toEqual(stored)
      await repo.shutdown()
    } finally { await t.end() }
  }, 60_000)

  it('compaction: a late edit of a cleared entry whose home is loaded short by the pass is not given up: written once the home is whole', async () => {
    const t = await bench('compaction_late_edit')
    try {
      const pass = (repo: Repo) => compactOverlay(repo, t.root.url, { mode: 'apply', incomplete: new Set(), clearScans: overlayClearScanStore(t.db.pool, key) })
      const seed = repoOf(t)
      const segment = seed.create<Shard>({ objects: { n: { id: 'n', name: 'n0', type: 'app', description: t.text } } })
      const meta = await seed.find<Meta & Record<string, unknown>>(t.meta.url)
      meta.change((d) => {
        d.objectShardUrls = [t.a.url, t.b.url, segment.url]
        d.editsObjectShardUrl = segment.url
        d.editsObjectShardUrls = [segment.url]
      })
      await seed.flush()
      // Someone offline still has the entry the pass is about to clear.
      const offline = A.clone(segment.doc() as Doc<Shard>)
      expect(await pass(seed)).toMatchObject({ objectsFolded: 1 })
      await seed.flush()
      const homes = await Promise.all([t.a, t.b].map((shard) => seed.find<Shard>(shard.url)))
      const home = homes.find((shard) => shard.doc().objects.n)!
      expect(home).toBeDefined()
      const lost = A.getLastLocalChange(home.doc() as Doc<Shard>)!
      segment.update((d) => A.merge(d, A.change(offline, (o) => { o.objects.n!.name = 'n1' }) as never))
      await seed.flush()
      await seed.shutdown()
      await t.cut(lost)

      const short = repoOf(t)
      expect((await pass(short)).rematerializeFailed).toEqual(['objects: stored document incomplete'])
      await short.shutdown()
      await t.putBack(lost)
      // Another process: its marks start empty.
      loadedShort().clear()
      const whole = repoOf(t)
      expect((await pass(whole)).rematerializeFailed).toBeUndefined()
      await whole.flush()
      // Written back to the write head, or folded by the same pass.
      const listed = (await whole.find<Meta & { editsObjectShardUrl: string }>(t.meta.url)).doc()
      const names = await Promise.all([...listed.objectShardUrls, listed.editsObjectShardUrl].map(async (url) => (await whole.find<Shard>(url)).doc().objects.n?.name))
      expect(names).toContain('n1')
      await whole.shutdown()
    } finally { await t.end() }
  }, 60_000)

  it('GC: what an incomplete registry may have named is kept and counted, an orphan of another workspace goes', async () => {
    const t = await bench('gc')
    try {
      await t.db.pool.query(`CREATE TABLE landscape_versions (manifest JSONB)`)
      await t.db.pool.query(`CREATE TABLE automerge_meta (key TEXT PRIMARY KEY, value TEXT)`)
      const seed = repoOf(t)
      const [named, unclaimed, foreign] = [seed.create({ flows: {} }), seed.create({ flows: {} }), seed.create({ flows: {} })]
      await seed.flush()
      const claim = (id: string, version: string) => t.db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [id, key.landscapeId, version])
      await claim(named!.documentId, key.versionId)
      await claim(foreign!.documentId, 'another')
      await seed.shutdown()
      const lost = await t.edit(t.registry, (d) => { d.diagrams = { d1: { id: 'd1', name: 'D1', docUrl: named!.url } } })
      const stored = async (id: string) => (await t.db.pool.query('SELECT 1 FROM automerge_storage WHERE key LIKE $1', [`${id}/%`])).rowCount! > 0
      const gc = async () => {
        const repo = repoOf(t)
        try { return await gcOrphanedDocs(repo, { db: t.db.pool, minimumAgeMs: 0, now: new Date(Date.now() + 60_000) }) } finally { await repo.shutdown() }
      }
      await t.cut(lost)
      const first = await gc()
      expect(first).toMatchObject({ aborted: false, keptBehindIncomplete: 2, deleted: 1 })
      expect([await stored(named!.documentId), await stored(unclaimed!.documentId), await stored(foreign!.documentId)]).toEqual([true, true, false])
      // The change is back: the diagram is named again, the real orphan goes.
      await t.db.pool.query('UPDATE automerge_storage SET data = $2 WHERE data = $1', [Buffer.from(lost.subarray(0, lost.length - 5)), Buffer.from(lost)])
      expect(await gc()).toMatchObject({ aborted: false, keptBehindIncomplete: 0, deleted: 1 })
      expect([await stored(named!.documentId), await stored(unclaimed!.documentId)]).toEqual([true, false])
    } finally { await t.end() }
  }, 60_000)

  it('reference repair and root repair refuse, and say which document', async () => {
    const t = await bench('repairs')
    try {
      const lost = await t.edit(t.root, (d) => { d.note2 = 'x' })
      await t.serve()
      expect(await readModelUntrustworthyReason(t.db.pool, key)).toBeNull()
      expect(await gatherIncompleteDocuments(t.db.pool, key)).toEqual([])
      await t.cut(lost)
      const repo = repoOf(t)
      await repo.find(t.root.url)
      expect(loadedShort().has(t.root.documentId)).toBe(true)
      expect([...await incompleteDocumentsOf(t.db.pool, key)]).toEqual([t.root.documentId])
      expect(await readModelUntrustworthyReason(t.db.pool, key)).toContain(t.root.documentId)
      expect(await gatherIncompleteDocuments(t.db.pool, key)).toEqual([{ documentId: t.root.documentId, role: 'unknown', state: 'observed' }])
      // Still well formed: no repair is asked for, so nothing refuses.
      const repair = vi.fn()
      expect(await ensureHealthyWorkspaceRoot(t.db.pool, repo, key, t.root.url, { repair })).toBe(t.root.url)
      const live = await repo.find<Record<string, unknown>>(t.root.url)
      live.change((d) => { delete d.shardUrls })
      await expect(ensureHealthyWorkspaceRoot(t.db.pool, repo, key, t.root.url, { repair })).rejects.toThrow(t.root.documentId)
      expect(repair).not.toHaveBeenCalled()
      await repo.shutdown()
    } finally { await t.end() }
  }, 60_000)
})
