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

// The ways an incomplete stored document got past the refusal of
// incomplete documents (`incompleteDocumentRefusal.integration.test.ts`). In each, a
// workspace was served again with values gone and nobody having decided it.
import { MessageChannel, type MessagePort } from 'node:worker_threads'
import { afterAll, describe, expect, it, vi } from 'vitest'
import * as A from '@automerge/automerge'
import { NetworkAdapter, Repo, type Message, type PeerId, type PeerMetadata } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { bench, key, type Shard, surviveFailedLoads } from '../testing/incompleteDocumentBench.js'
import { DurableDecodeTransientError, durableHeadsDecoder } from './durableHeadsDecoder.js'
import { loadedShort } from './incompleteDocumentGuards.js'

const connection = process.env.TEST_DATABASE_URL

/** Two repos in one process, over a pair of message ports. */
class PortNetworkAdapter extends NetworkAdapter {
  constructor(private readonly port: MessagePort) { super() }
  isReady() { return true }
  async whenReady() {}
  connect(peerId: PeerId, peerMetadata?: PeerMetadata) {
    this.peerId = peerId
    const seen = new Set<string>()
    this.port.on('message', (message: Message & { peerMetadata?: PeerMetadata }) => {
      if (message.type !== 'hello') { this.emit('message', message); return }
      if (seen.has(message.senderId)) return
      seen.add(message.senderId)
      this.port.postMessage({ type: 'hello', senderId: peerId, peerMetadata })
      this.emit('peer-candidate', { peerId: message.senderId, peerMetadata: message.peerMetadata ?? {} })
    })
    this.port.postMessage({ type: 'hello', senderId: peerId, peerMetadata })
  }
  send(message: Message) { this.port.postMessage(message) }
  disconnect() { this.port.close() }
}

const restoreRejections = surviveFailedLoads()
afterAll(restoreRejections)
afterAll(async () => { await durableHeadsDecoder.close() })

describe.skipIf(!connection)('an incomplete stored document never serves again by itself', () => {
  // A small save appends a row; a large one rewrites the whole document.
  it.each(['small', 'full'])('the LAST change is damaged, then a %s save: still refused, nothing recedes, and it heals when the change comes back', async (save) => {
    const t = await bench(`last_${save}`)
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])
      await t.cut(lost)
      const damaged = Buffer.from(lost).subarray(0, lost.length - 5)

      const { fleet, find, flush } = t.restart()
      await expect(fleet.ensure(key)).rejects.toThrow()
      // Nothing depends on the lost change, so after this save the document
      // has no missing dependency: only the row set aside tells.
      const again = await find(t.a)
      again.change((d) => { d.objects.z = { id: 'z', name: 'z0', type: 'app', ...(save === 'full' ? { description: t.text + t.text } : {}) } })
      await flush()
      again.change((d) => { d.objects.z!.name = 'z1' })
      await flush()
      expect(await t.aside(t.a)).toBe(1)
      expect((await t.db.pool.query('SELECT 1 FROM automerge_storage WHERE data = $1', [damaged])).rowCount).toBe(1)

      for (let attempt = 0; attempt < 2; attempt += 1) await expect(fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])

      again.update((d) => A.applyChanges(d, [lost])[0])
      await flush()
      expect(await fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x1', 'z=z1'])
    } finally { await t.end() }
  }, 60_000)

  it('the ModelMeta is incomplete: refused like a shard, no group leaves the served rows', async () => {
    const t = await bench('meta')
    try {
      const lost = await t.edit(t.meta, (d) => { d.groups.lost = { id: 'lost', name: 'Lost' } })
      await t.edit(t.meta, (d) => { d.groups.orphan = { id: 'orphan', name: 'Orphan' } })
      await t.serve()
      expect(await t.rows('ro_groups')).toEqual(['g0', 'lost', 'orphan'])
      await t.cut(lost)

      const { fleet } = t.restart()
      await expect(fleet.ensure(key)).rejects.toThrow(t.meta.documentId)
      expect(await t.rows('ro_groups')).toEqual(['g0', 'lost', 'orphan'])
    } finally { await t.end() }
  }, 60_000)

  it.each(['root', 'registry'] as const)('the %s is incomplete: refused by name, the served rows stay', async (role) => {
    const t = await bench(role)
    try {
      const lost = await t.edit(t[role], (d) => { d.first = 1 })
      await t.edit(t[role], (d) => { d.second = 2 })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t[role].documentId)
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
    } finally { await t.end() }
  }, 60_000)

  it.each(['middle', 'last'])('a stored row (%s) is empty: refused, though Automerge reads past it, and after a save too', async (where) => {
    const t = await bench(`empty_${where}`)
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      if (where === 'middle') await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
      await t.serve()
      const served = await t.names()
      expect((await t.db.pool.query(`UPDATE automerge_storage SET data = '' WHERE data = $1`, [Buffer.from(lost)])).rowCount).toBe(1)
      const server = t.restart()
      await expect(server.fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      const live = await server.find(t.a)
      live.change((d) => { d.objects.z = { id: 'z', name: 'z0', type: 'app', description: t.text + t.text } })
      await server.flush()
      await t.stop()
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.names()).toEqual(served)
    } finally { await t.end() }
  }, 60_000)

  /** x1's row cut, y after it: refused, named, the served rows kept. */
  async function holed(name: string) {
    const t = await bench(name)
    const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
    await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
    await t.serve()
    await t.cut(lost)
    const server = t.restart()
    await expect(server.fleet.ensure(key)).rejects.toThrow(t.a.documentId)
    return { t, lost, server }
  }
  const SERVED = ['h=h0', 'x=x1', 'y=y0']

  it('the row is put back in storage under a running server: rebuilt from it, never from its short memory', async () => {
    const { t, lost, server } = await holed('back_in_storage')
    try {
      await t.putBack(lost)
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(SERVED)
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
      expect(loadedShort().has(t.a.documentId)).toBe(false)
    } finally { await t.end() }
  }, 60_000)

  it('put back between the read of the shard and the proof, no incident known: that build serves nothing, the next one does', async () => {
    const t = await bench('back_during')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
      await t.serve()
      await t.cut(lost)
      const server = t.restart()
      const real = t.db.pool.query.bind(t.db.pool) as (...args: unknown[]) => Promise<unknown>
      let done = false
      // The proof's first metadata read: every shard has been read by then.
      const spy = vi.spyOn(t.db.pool, 'query').mockImplementation((async (...args: unknown[]) => {
        if (!done && String(args[0]).includes('octet_length(storage.data) AS octets')) { done = true; await t.putBack(lost) }
        return real(...args)
      }) as never)
      await expect(server.fleet.ensure(key)).rejects.toThrow('came back whole during the build')
      expect(await t.names()).toEqual(SERVED)
      spy.mockRestore()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(SERVED)
    } finally { await t.end() }
  }, 60_000)

  it('an emptied row: refused, and once a client returns its change, served and closed', async () => {
    const t = await bench('emptied')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
      await t.serve()
      expect((await t.db.pool.query(`UPDATE automerge_storage SET data = '' WHERE data = $1`, [Buffer.from(lost)])).rowCount).toBe(1)
      const server = t.restart()
      await expect(server.fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      const live = await server.find(t.a)
      live.update((d) => A.applyChanges(d, [lost])[0])
      await server.flush()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(SERVED)
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
      // Stored empty for good, and a new process still finds it whole.
      expect(await t.restart().fleet.ensure(key)).toBe(true)
    } finally { await t.end() }
  }, 60_000)

  it('the decoder runs out of memory on it, again and again: refused each time', async () => {
    const { t, server } = await holed('memory')
    try {
      vi.spyOn(durableHeadsDecoder, 'inspect').mockRejectedValue(new DurableDecodeTransientError('out of memory'))
      for (let attempt = 0; attempt < 5; attempt += 1) await expect(server.fleet.ensure(key)).rejects.toThrow()
      expect(await t.names()).toEqual(SERVED)
    } finally { await t.end() }
  }, 60_000)

  it('a shard that lost the change which made its map: refused, not left out as a defect', async () => {
    const t = await bench('no_map')
    try {
      const shard = await t.create<Record<string, unknown>>({ note: t.text })
      const lost = await t.edit(shard, (d) => { d.objects = { q: { id: 'q', name: 'q0', type: 'app' } } })
      await t.edit(shard, (d) => { (d.objects as Record<string, unknown>).r = { id: 'r', name: 'r0', type: 'app' } })
      await t.edit(t.meta, (d) => { d.objectShardUrls.push(shard.url) })
      await t.serve()
      const served = ['h=h0', 'q=q0', 'r=r0', 'x=x0']
      expect(await t.names()).toEqual(served)
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(shard.documentId)
      expect(await t.names()).toEqual(served)
      expect(await t.incidents()).toMatchObject([{ document_id: shard.documentId, state: 'blocking' }])
    } finally { await t.end() }
  }, 60_000)

  it('the damaged row vanishes after it was seen: still refused, the incident stays open', async () => {
    const t = await bench('vanished')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      await t.stop()
      await t.db.pool.query('DELETE FROM automerge_storage WHERE data = $1', [Buffer.from(lost.subarray(0, lost.length - 5))])
      const server = t.restart()
      await expect(server.fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])
      expect(await t.incidents()).toMatchObject([{ state: 'blocking', resolved: false }])
      const back = await server.find(t.a)
      back.update((d) => A.applyChanges(d, [lost])[0])
      await server.flush()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])
    } finally { await t.end() }
  }, 60_000)

  it('the snapshot is damaged: no server opens the document, and it is named all the same; a client that has it all heals it', async () => {
    const t = await bench('snapshot')
    try {
      await t.serve()
      const more = A.change(A.clone(t.a.doc() as A.Doc<Shard>), (d) => { d.objects.n = { id: 'n', name: 'n0', type: 'app' } })
      await t.db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${t.a.documentId}/%`])
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.incidents()).toMatchObject([{ document_id: t.a.documentId, state: 'blocking' }])
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
      await t.stop()

      const { port1, port2 } = new MessageChannel()
      const server = new Repo({ storage: new PostgresStorageAdapter({ db: t.db.pool }), network: [new PortNetworkAdapter(port1)], saveDebounceRate: 0, sharePolicy: async () => true })
      const client = new Repo({ network: [new PortNetworkAdapter(port2)], sharePolicy: async () => true })
      client.import(A.save(more), { docId: t.a.documentId })
      for (let i = 0; i < 100 && await t.aside(t.a) === 0; i += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); await server.flush() }
      expect(await t.aside(t.a)).toBe(1)
      await server.shutdown()
      await client.shutdown()
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'n=n0', 'x=x0'])
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
    } finally { await t.end() }
  }, 60_000)

  it('a root no server can open: once known, refused without waiting for it', async () => {
    const t = await bench('root_unopenable')
    try {
      await t.serve()
      await t.stop()
      await t.db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${t.root.documentId}/%`])
      const server = t.restart()
      await expect(server.fleet.ensure(key)).rejects.toThrow(t.root.documentId)
      expect(await t.incidents()).toMatchObject([{ document_id: t.root.documentId, state: 'blocking' }])
      const find = vi.spyOn(server.repo, 'find')
      const findWithProgress = vi.spyOn(server.repo, 'findWithProgress')
      await expect(server.fleet.ensure(key)).rejects.toThrow(t.root.documentId)
      expect([...find.mock.calls, ...findWithProgress.mock.calls]).toEqual([])
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
    } finally { await t.end() }
  }, 120_000)

  it('two documents are damaged: one refusal names both', async () => {
    const t = await bench('two')
    try {
      const lostA = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      const lostB = await t.edit(t.b, (d) => { d.objects.h!.name = 'h1' })
      await t.serve()
      await t.cut(lostA)
      await t.cut(lostB)

      const refusal = await t.restart().fleet.ensure(key).then(() => 'served', (error: unknown) => String(error))
      expect(refusal).toContain(t.a.documentId)
      expect(refusal).toContain(t.b.documentId)
      expect(await t.names()).toEqual(['h=h1', 'x=x1'])
    } finally { await t.end() }
  }, 60_000)

  it('control: the same workspace undamaged is served after a restart', async () => {
    const t = await bench('control')
    try {
      await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.edit(t.meta, (d) => { d.groups.kept = { id: 'kept', name: 'Kept' } })
      await t.serve()
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x1'])
      expect(await t.rows('ro_groups')).toEqual(['g0', 'kept'])
    } finally { await t.end() }
  }, 60_000)
})
