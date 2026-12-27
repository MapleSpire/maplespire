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

import { Repo, type StorageAdapterInterface, type StorageKey } from '@automerge/automerge-repo'
import { describe, expect, it } from 'vitest'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { UnconfirmedWriteError } from '../durableWrites.js'
import { confirmModel, ModelMovedError, writeModelChanges, type WriteChangesArgs } from './modelWriter.js'

type Named = Record<string, { id: string; name: string; description?: string }>

/** Keeps what it is given, unless `refuses`. */
class Memory implements StorageAdapterInterface {
  refuses = false
  readonly held = new Map<string, Uint8Array>()
  async load(key: StorageKey) { return this.held.get(key.join('/')) }
  async save(key: StorageKey, data: Uint8Array) {
    if (this.refuses) throw new Error('refused')
    this.held.set(key.join('/'), data)
  }
  async remove(key: StorageKey) { this.held.delete(key.join('/')) }
  async loadRange(prefix: StorageKey) {
    return [...this.held].map(([key, data]) => ({ key: key.split('/'), data })).filter(({ key }) => prefix.every((part, at) => key[at] === part))
  }
  async removeRange(prefix: StorageKey) { for (const { key } of await this.loadRange(prefix)) await this.remove(key) }
}

const item = (id: string) => ({ id, name: `Item ${id}`, description: 'Before' })
const patch = (description: string) => ({ set: { description }, expect: { description: 'Before' } })

/** `a` is in the segment that takes the writes, `b` only in the shard under it. */
async function workspace({ summary = false } = {}) {
  const storage = new Memory()
  const repo = new Repo({ storage })
  const shard = repo.create<{ objects: Named }>({ objects: { a: item('a'), b: item('b') } })
  const head = repo.create<{ objects: Named }>({ objects: { a: item('a') } })
  const meta = repo.create({ objectShardUrls: [shard.url, head.url], connectionShardUrls: [], editsObjectShardUrl: head.url })
  const root = repo.create({ modelMetaUrl: meta.url, shardUrls: [], ...(summary ? { registrySummaryOnly: true } : {}) })
  await repo.flush()
  const app = { objects: { a: item('a'), b: item('b') }, connections: {}, tagSnapshots: {} }
  /** Run while the write waits for PostgreSQL to keep its merge base. */
  const duringBase: Array<() => void> = []
  const bases: unknown[] = []
  const query = async (text: string, params?: unknown[]) => {
    if (text.includes('SET epoch_forward_bases')) {
      bases.push(JSON.parse(String(params![4])))
      duringBase.shift()?.()
    }
    return { rows: [], rowCount: 1 }
  }
  const write = (objects: Record<string, ReturnType<typeof patch>>, over: Partial<WriteChangesArgs> = {}) => writeModelChanges({
    repo, db: { query, connect: async () => ({ query, release: () => {} }) } as never, rootUrl: root.url, workspace: { landscapeId: 'l', versionId: 'v' },
    changes: { objects, connections: {}, newObjects: {}, newConnections: {}, newTags: {}, remove: [] } as unknown as WriteChangesArgs['changes'],
    isObject: () => true, app, readModel: async () => app, checkpoint: async () => {}, mayChange: () => {}, ...over,
  })
  /** What a server that starts now reads. */
  const stored = async () => (await findReadyDocument<{ objects: Named }>(new Repo({ storage }), head.url)).doc()!.objects
  const confirm = () => confirmModel({ repo, rootUrl: root.url, mayChange: () => {} })
  return { storage, shard, head, meta, write, confirm, stored, duringBase, bases }
}

describe('writeModelChanges', () => {
  it('answers once the changes are stored', async () => {
    const { write, stored } = await workspace()
    await write({ a: patch('From Git'), b: patch('From Git') })
    expect(await stored()).toEqual({ a: { ...item('a'), description: 'From Git' }, b: { ...item('b'), description: 'From Git' } })
  })

  it('changes nothing in memory once the workspace belongs to another server', async () => {
    const { head, write } = await workspace()
    const mayChange = () => { throw new Error('ownership moved') }
    await expect(write({ a: patch('From Git') }, { mayChange })).rejects.toThrow('ownership moved')
    await expect(write({ b: patch('From Git') }, { mayChange })).rejects.toThrow('ownership moved')
    expect(head.doc().objects).toEqual({ a: item('a') })
  })

  // `b` is not in the segment that takes the writes: it goes there whole.
  it('keeps the other field that someone changes in an item while it is being copied', async () => {
    const { head, write, duringBase, bases } = await workspace({ summary: true })
    duringBase.push(() => head.change((doc) => { doc.objects.b = { ...item('b'), name: 'By someone' } }))
    await write({ b: patch('From Git') })
    expect(head.doc().objects.b).toEqual({ id: 'b', name: 'By someone', description: 'From Git' })
    expect(bases).toEqual([{ b: item('b') }])
  })

  it('names on the screen the item that moved, and gives its id to the logs', async () => {
    const { head, write, duringBase } = await workspace({ summary: true })
    duringBase.push(() => head.change((doc) => { doc.objects.b = { ...item('b'), description: 'By someone' } }))
    await expect(write({ b: patch('From Git') })).rejects.toMatchObject({ message: 'description of b changed while the sync was reading', shown: 'description of "Item b" changed while the sync was reading' })
  })

  it('stops when someone changes the same field while the item is being copied', async () => {
    const { head, write, duringBase } = await workspace({ summary: true })
    duringBase.push(() => head.change((doc) => { doc.objects.b = { ...item('b'), description: 'By someone' } }))
    await expect(write({ b: patch('From Git') })).rejects.toBeInstanceOf(ModelMovedError)
    expect(head.doc().objects.b.description).toBe('By someone')
  })

  it('leaves to the next pass an item that never stops moving', async () => {
    const { shard, head, write, duringBase, bases } = await workspace({ summary: true })
    for (let n = 0; n < 9; n += 1) duringBase.push(() => shard.change((doc) => { doc.objects.b.name = `By someone ${n}` }))
    await expect(write({ b: patch('From Git') })).rejects.toBeInstanceOf(ModelMovedError)
    expect(bases).toHaveLength(5)
    expect(head.doc().objects.b).toBeUndefined()
  })

  it('does not bring back an item that someone deletes while it is being copied', async () => {
    const { head, meta, write, duringBase } = await workspace({ summary: true })
    duringBase.push(() => meta.change((doc) => { (doc as { deletedObjectIds?: string[] }).deletedObjectIds = ['b'] }))
    await expect(write({ b: patch('From Git') })).rejects.toBeInstanceOf(ModelMovedError)
    expect(head.doc().objects.b).toBeUndefined()
    expect((meta.doc() as { deletedObjectIds?: string[] }).deletedObjectIds).toEqual(['b'])
  })

  it('deletes nothing that someone edits during its last wait', async () => {
    const { head, write } = await workspace()
    const model = () => ({ objects: { ...structuredClone(head.doc().objects), b: item('b') }, connections: {}, tagSnapshots: {} })
    let waits = 0
    const deleting = (editedAt?: number) => write({}, {
      changes: { objects: {}, connections: {}, newObjects: {}, newConnections: {}, newTags: {}, remove: ['a'] } as unknown as WriteChangesArgs['changes'],
      readModel: async () => model() as never,
      checkpoint: async () => {
        waits += 1
        if (waits === editedAt) head.change((doc) => { doc.objects.a.description = 'By someone' })
      },
    })
    await deleting()
    expect(head.doc().objects.a).toBeUndefined()
    const last = waits
    head.change((doc) => { doc.objects.a = item('a') })
    waits = 0
    await expect(deleting(last)).rejects.toMatchObject({ name: 'ModelMovedError', shown: 'something of "Item a" changed while the sync was reading' })
    expect(head.doc().objects.a.description).toBe('By someone')
  })

  it('does not answer either, with nothing left to change, while what a refused run left in memory is not stored', async () => {
    const { storage, head, write, confirm, stored } = await workspace()
    storage.refuses = true
    await expect(write({ a: patch('From Git') })).rejects.toBeInstanceOf(UnconfirmedWriteError)
    expect(head.doc().objects.a.description).toBe('From Git')
    await expect(write({})).rejects.toBeInstanceOf(UnconfirmedWriteError)
    await expect(confirm()).rejects.toBeInstanceOf(UnconfirmedWriteError)
    storage.refuses = false
    expect((await stored()).a.description).toBe('Before')
    await write({})
    expect((await stored()).a.description).toBe('From Git')
  })
})
