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

import { describe, expect, it } from 'vitest'
import { getHeads } from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { changeEntity } from '../ai/core/entityUpdates.js'
import { withWriteLedger } from '../durableWrites.js'
import { adoptScalarMetaUrls } from '../modelMetaUrls.js'
import { applyChangeset } from './applyMerge.js'
import { materializeFullModel, type HeadsMap } from './materialize.js'
import { diffModels } from './merge.js'
import { materializeSparseDraftModels } from './sparse.js'

/**
 * A base shard listed AFTER the write head, holding an older copy. A
 * browser that loads the shards makes that list when it adds a shard
 * (`src/lib/automerge/bridgeShardReadOrder.test.ts` drives the real one).
 * What was written last, in the head, is what every server reader must see.
 */
type Entity = Record<string, unknown>
type Shard = { objects?: Record<string, Entity>; connections?: Record<string, Entity> }
type Meta = Record<string, unknown>

const object = (name: string): Entity => ({ id: 'o', name, type: 'system' })
const connection = (label: string): Entity => ({ id: 'c', fromId: 'o', toId: 'p', label })

/** `[first base, retired overlay, write head, late base]` for both kinds. */
async function lateShardWorld({ scalar = false, meta: more = {} as Meta, head = {} as Shard, retired = {} as Shard } = {}) {
  const repo = new Repo({})
  const shard = (value: Shard) => repo.create<Shard>(value)
  const base = { objects: shard({ objects: { p: { id: 'p', name: 'P', type: 'system' } } }), connections: shard({ connections: {} }) }
  const old = { objects: shard({ objects: retired.objects ?? {} }), connections: shard({ connections: retired.connections ?? {} }) }
  const heads = { objects: shard({ objects: head.objects ?? {} }), connections: shard({ connections: head.connections ?? {} }) }
  const late = { objects: shard({ objects: { o: object('Before') } }), connections: shard({ connections: { c: connection('Before') } }) }
  const listed = (kind: 'objects' | 'connections') => [base[kind].url, old[kind].url, heads[kind].url, late[kind].url]
  const meta = repo.create<Meta>({
    objectShardUrls: listed('objects'), connectionShardUrls: listed('connections'),
    editsObjectShardUrls: [old.objects.url, heads.objects.url], editsConnectionShardUrls: [old.connections.url, heads.connections.url],
    editsObjectShardUrl: heads.objects.url, editsConnectionShardUrl: heads.connections.url,
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, deletedObjectIds: [], deletedConnectionIds: [], ...more,
  })
  if (scalar) meta.change((doc) => { adoptScalarMetaUrls(doc) })
  const root = repo.create<Meta>({ modelMetaUrl: meta.url, shardUrls: [] })
  const place = { repo, rootUrl: root.url as string, workspace: { landscapeId: 'l', versionId: 'v' }, db: { query: async () => ({ rows: [], rowCount: 1 }) } as never }
  /** The writer of the AI tools and of the Git sync. */
  const write = async (value: string) => {
    await changeEntity(place, 'objects', 'o', (current) => ({ next: { ...current, name: value } }))
    await changeEntity(place, 'connections', 'c', (current) => ({ next: { ...current, label: value } }))
  }
  const read = async (atHeads?: HeadsMap) => {
    const { objects, connections } = await materializeFullModel(repo, root.url, atHeads)
    return [(objects.o as Entity | undefined)?.name, (connections.c as Entity | undefined)?.label]
  }
  const everything = [root, meta, ...Object.values(base), ...Object.values(old), ...Object.values(heads), ...Object.values(late)] as DocHandle<unknown>[]
  const now = (): HeadsMap => Object.fromEntries(everything.map((handle) => [handle.url, getHeads(handle.doc() as never)]))
  return { repo, root, place, meta, base, old, heads, late, write, read, now }
}

describe('a base shard listed after the write head', () => {
  it.each([false, true])('the full model shows what the AI or the Git sync wrote (scalar list: %s)', async (scalar) => {
    const w = await lateShardWorld({ scalar })
    expect(await w.read()).toEqual(['Before', 'Before'])
    await w.write('After')
    expect(w.heads.objects.doc().objects!.o).toMatchObject({ name: 'After' })
    expect(w.heads.connections.doc().connections!.c).toMatchObject({ label: 'After' })
    expect(await w.read()).toEqual(['After', 'After'])
    // And what is written next starts from it.
    await w.write('Again')
    expect(await w.read()).toEqual(['Again', 'Again'])
  })

  it('a retired overlay is over the late shard too, and under the head', async () => {
    const retired = { objects: { o: object('Retired') }, connections: { c: connection('Retired') } }
    expect(await (await lateShardWorld({ retired })).read()).toEqual(['Retired', 'Retired'])
    const head = { objects: { o: object('Head') }, connections: { c: connection('Head') } }
    expect(await (await lateShardWorld({ retired, head })).read()).toEqual(['Head', 'Head'])
  })

  it('the comparison of a draft sees the change, and the merge brings it', async () => {
    const draft = await lateShardWorld()
    const base = await materializeFullModel(draft.repo, draft.root.url, draft.now())
    const fork = draft.now()
    await draft.write('After')
    const theirs = await materializeFullModel(draft.repo, draft.root.url)
    // The fork is still read as it was.
    expect(await draft.read(fork)).toEqual(['Before', 'Before'])

    const parent = await lateShardWorld()
    const ours = await materializeFullModel(parent.repo, parent.root.url)
    const { changes } = diffModels(base, ours, theirs)
    expect(changes.map(({ kind, collection, id }) => `${kind} ${collection} ${id}`).sort()).toEqual(['updated connection c', 'updated object o'])
    await applyChangeset(parent.repo, parent.root.url, theirs, ours, changes)
    expect(await parent.read()).toEqual(['After', 'After'])
  })

  it('a past instant is ranked by its own list, not by that of today', async () => {
    const w = await lateShardWorld()
    await w.write('After')
    const then = w.now()
    // Since: the overlays became ordinary base shards, and a new head took over.
    const next = w.repo.create<Shard>({ objects: { o: object('Later') } })
    w.meta.change((doc) => {
      doc.editsObjectShardUrls = [next.url]
      doc.editsObjectShardUrl = next.url
      ;(doc.objectShardUrls as string[]).push(next.url)
    })
    expect(await w.read()).toEqual(['Later', 'After'])
    expect(await w.read(then)).toEqual(['After', 'After'])
  })

  it('a deletion stays one, wherever the copies are', async () => {
    const copies = { objects: { o: object('Head') }, connections: { c: connection('Head') } }
    const w = await lateShardWorld({ head: copies, retired: copies, meta: { deletedObjectIds: ['o'], deletedConnectionIds: ['c'] } })
    expect(await w.read()).toEqual([undefined, undefined])
  })

  it('with no overlay named, the list alone decides', async () => {
    const w = await lateShardWorld({ head: { objects: { o: object('Head') } } })
    w.meta.change((doc) => { for (const field of ['editsObjectShardUrls', 'editsObjectShardUrl']) delete doc[field] })
    expect((await w.read())[0]).toBe('Before')
    // The pointer alone, as an early build left it, names the head.
    w.meta.change((doc) => { doc.editsObjectShardUrl = w.heads.objects.url })
    expect((await w.read())[0]).toBe('Head')
  })

  it('a sparse draft reads its write head over the segments listed after it', async () => {
    const w = await lateShardWorld({ head: { objects: { o: object('Head') }, connections: { c: connection('Head') } } })
    const [late, lateConnections] = [w.late.objects.url, w.late.connections.url]
    const sparse = async () => {
      const db = { query: async () => ({ rows: [] }) } as never
      const manifest = { schema: 2, mode: 'sparse-static', rootUrl: w.root.url, diagramBases: {} } as never
      const { theirs } = await materializeSparseDraftModels(w.repo, db, 'l', 'd', w.root.url, 'v', manifest)
      return [(theirs.objects.o as Entity).name, (theirs.connections.c as Entity).label]
    }
    w.meta.change((doc) => {
      ;(doc.editsObjectShardUrls as string[]).push(late)
      ;(doc.editsConnectionShardUrls as string[]).push(lateConnections)
    })
    expect(await sparse()).toEqual(['Head', 'Head'])
    // An early draft has no segment list: every listed shard is read.
    w.meta.change((doc) => { delete doc.editsObjectShardUrls; delete doc.editsConnectionShardUrls })
    expect(await sparse()).toEqual(['Head', 'Head'])
  })

  it('a write that changes nothing copies nothing in the head, and still waits for the value it found', async () => {
    const w = await lateShardWorld()
    const heads = getHeads(w.heads.objects.doc() as never)
    let written = 0
    const same = () => changeEntity(w.place, 'objects', 'o', (current) => ({ next: { ...current }, written: () => { written += 1 } }))
    await same()
    expect(getHeads(w.heads.objects.doc() as never)).toEqual(heads)
    expect(w.heads.objects.doc()!.objects).toEqual({})
    w.repo.flush = async () => { throw new Error('storage is down') }
    await expect(withWriteLedger(w.repo, async (confirm) => { await same(); await confirm() }))
      .rejects.toMatchObject({ reason: 'refused', documentIds: [w.late.objects.documentId] })
    expect(written).toBe(2)
  })
})
