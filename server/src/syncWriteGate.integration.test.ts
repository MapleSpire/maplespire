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

import { describe, it, expect } from 'vitest'
import { createServer, type Server } from 'node:http'
import { WebSocketServer } from 'ws'
import { applyChanges, clone, decodeSyncMessage, decodeSyncState, encodeSyncMessage, encodeSyncState, getChanges, getHeads, getMissingDeps, init, initSyncState, save } from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle, type DocumentId, type PeerId } from '@automerge/automerge-repo'
import type { Chunk, StorageAdapterInterface, StorageKey } from '@automerge/automerge-repo'
import { NodeWSServerAdapter, BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'
import { AuthenticatedWSServerAdapter, residentDocOf } from './automergeServer.js'
import { syncedHandle } from './automergeRepoCompat.js'
import { createSyncWriteGate } from './syncWriteGate.js'
import { isCaughtUp } from './automergeServiceLatency.js'

/**
 * END-TO-END proof of the sync write enforcement over real WebSockets: two
 * genuine client repos (a "viewer" and a "writer", distinguished by peer id)
 * sync against a server repo running the REAL AuthenticatedWSServerAdapter +
 * syncWriteGate wiring from automergeServer.ts. This is the browser-equivalent
 * attack path — a client that ignores its read-only UI and mutates the doc
 * directly — and must show:
 *
 *   1. the viewer still READS the doc (and receives the writer's later edits);
 *   2. the viewer's own change is never applied server-side, never persisted,
 *      and never relayed to the writer;
 *   3. the writer's edits flow normally end-to-end.
 *
 * No Postgres needed: the RBAC verdict is stubbed per peer id; the DB-backed
 * verdict itself is covered in rbac/docScope.write.test.ts.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(fn: () => T, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const v = fn()
    if (ok(v) || Date.now() - start > ms) return v
    await sleep(25)
  }
}

interface DocShape {
  title: string
  hacked?: string
  fromWriter?: string
}

/** A browser's disk: the documents, and what each peer was known to have. */
class MemoryStorage implements StorageAdapterInterface {
  readonly data = new Map<string, Uint8Array>()
  async load(key: StorageKey) { return this.data.get(key.join('/')) }
  async save(key: StorageKey, value: Uint8Array) { this.data.set(key.join('/'), value) }
  async remove(key: StorageKey) { this.data.delete(key.join('/')) }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    return [...this.data].filter(([key]) => key.startsWith(prefix.join('/'))).map(([key, data]) => ({ key: key.split('/'), data }))
  }
  async removeRange(prefix: StorageKey) { for (const key of this.data.keys()) if (key.startsWith(prefix.join('/'))) this.data.delete(key) }
}

async function makeGatedServer({ storage, verdict, announce = true }: { announce?: boolean; storage?: StorageAdapterInterface; verdict?: (peerId: string) => Promise<void> } = {}) {
  const http: Server = createServer()
  const wss = new WebSocketServer({ noServer: true })
  http.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)))
  type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
  const adapter = new AuthenticatedWSServerAdapter(wss as unknown as WssParam)
  // Same shape as automergeServer.ts's production wiring; only the RBAC lookup
  // is stubbed (peer ids starting with "writer" hold the write grant).
  const granted = new Set<string>()
  const droppedPeers = new Set<string>()
  let dropped = 0
  adapter.writeGate = createSyncWriteGate({
    stage: () => 'on',
    canWrite: async (peerId) => {
      await verdict?.(peerId)
      return peerId.startsWith('writer') || granted.has(peerId)
    },
    onDropped: ({ senderId, documentId, data }) => {
      dropped += 1
      droppedPeers.add(senderId)
      adapter.noteDroppedWrite(senderId, String(documentId), data)
    },
  })
  const repo = new Repo({ network: [adapter], storage, shareConfig: { announce: async () => announce, access: async () => true } })
  adapter.residentDoc = residentDocOf(repo)
  await new Promise<void>((res) => http.listen(0, '127.0.0.1', res))
  const port = (http.address() as { port: number }).port
  return {
    repo,
    port,
    wss,
    granted,
    droppedPeers,
    dropped: () => dropped,
    close: async () => {
      wss.close()
      http.closeAllConnections?.()
      await new Promise<void>((res) => http.close(() => res()))
    },
  }
}

function makeClient(port: number, peerId: string) {
  const adapter = new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${port}`)
  const repo = new Repo({ network: [adapter], sharePolicy: async () => true, peerId: peerId as PeerId })
  return {
    repo,
    adapter,
    close: () => {
      try {
        adapter.disconnect()
      } catch {
        /* ignore */
      }
    },
  }
}

describe('sync write gate — end-to-end over real WebSockets', () => {
  it('serves one explicitly requested document to 50 simultaneous cold peers', async () => {
    const http: Server = createServer()
    const wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)))
    const serverAdapter = new NodeWSServerAdapter(wss)
    const serverRepo = new Repo({
      network: [serverAdapter],
      shareConfig: {
        announce: async () => false,
        access: async () => true,
      },
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as { port: number }).port
    const serverHandle = serverRepo.create<DocShape>({ title: 'fanout-ready' })
    const clients = Array.from({ length: 50 }, (_, index) => makeClient(port, `fanout-${index}`))
    try {
      const handles = await Promise.all(clients.map(({ repo }) => repo.find<DocShape>(serverHandle.url)))
      expect(handles).toHaveLength(50)
      expect(handles.every((handle) => handle.doc()?.title === 'fanout-ready')).toBe(true)
      expect(serverRepo.synchronizer.metrics()[serverHandle.documentId]?.peers).toHaveLength(50)
    } finally {
      for (const client of clients) client.close()
      await Promise.all(clients.map(({ repo }) => repo.shutdown().catch(() => undefined)))
      await serverRepo.shutdown().catch(() => undefined)
      wss.close()
      http.closeAllConnections?.()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  }, 30_000)

  it('binds a peer identity before Repo evaluates selective access', async () => {
    const http: Server = createServer()
    const wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)))
    type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
    const knownPeers = new Set<string>()
    const adapter = new AuthenticatedWSServerAdapter(wss as unknown as WssParam)
    adapter.setPeerCandidateBinder((peerId) => knownPeers.add(peerId))
    const serverRepo = new Repo({
      network: [adapter],
      shareConfig: {
        announce: async () => false,
        access: async (peerId) => {
          await sleep(5)
          return peerId !== undefined && knownPeers.has(peerId)
        },
      },
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as { port: number }).port
    const serverHandle = serverRepo.create<DocShape>({ title: 'identity-ready' })
    const client = makeClient(port, 'bound-before-policy')
    try {
      const handle = await client.repo.find<DocShape>(serverHandle.url)
      expect(handle.doc()?.title).toBe('identity-ready')
      expect(knownPeers).toContain('bound-before-policy')
    } finally {
      client.close()
      await client.repo.shutdown().catch(() => undefined)
      await serverRepo.shutdown().catch(() => undefined)
      wss.close()
      http.closeAllConnections?.()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  }, 30_000)

  it('viewer reads but cannot persist/relay; writer edits flow; viewer keeps receiving', async () => {
    const server = await makeGatedServer()
    const serverHandle = server.repo.create<DocShape>({ title: 'v1' })
    await serverHandle.whenReady()
    const url = serverHandle.url as AutomergeUrl

    const viewer = makeClient(server.port, 'viewer-1')
    const writer = makeClient(server.port, 'writer-1')
    try {
      // 1. Both clients can READ the doc.
      const viewerHandle = await viewer.repo.find<DocShape>(url)
      await viewerHandle.whenReady()
      expect(viewerHandle.doc()?.title).toBe('v1')
      const writerHandle = await writer.repo.find<DocShape>(url)
      await writerHandle.whenReady()
      expect(writerHandle.doc()?.title).toBe('v1')

      // 2. The viewer tampers with the doc locally (a client that bypassed its
      //    read-only UI) — the change must never reach the server or the writer.
      viewerHandle.change((d) => {
        d.hacked = 'by-viewer'
      })
      expect(viewerHandle.doc()?.hacked).toBe('by-viewer') // local echo exists…
      await sleep(700) // …give the sync every chance to (wrongly) propagate
      expect(serverHandle.doc()?.hacked).toBeUndefined()
      expect(writerHandle.doc()?.hacked).toBeUndefined()

      // 3. The writer's edit flows end-to-end…
      writerHandle.change((d) => {
        d.title = 'v2-by-writer'
      })
      const serverTitle = await until(() => serverHandle.doc()?.title, (t) => t === 'v2-by-writer')
      expect(serverTitle).toBe('v2-by-writer')

      // 4. …and the viewer still RECEIVES it (read path alive after the drop).
      const viewerTitle = await until(() => viewerHandle.doc()?.title, (t) => t === 'v2-by-writer')
      expect(viewerTitle).toBe('v2-by-writer')

      // 5. Even after full convergence, the tampered field exists nowhere but
      //    the viewer's own local copy.
      await sleep(400)
      expect(serverHandle.doc()?.hacked).toBeUndefined()
      expect(writerHandle.doc()?.hacked).toBeUndefined()
    } finally {
      viewer.close()
      writer.close()
      await server.close()
    }
  }, 30000)

  it('a refused edit leaves no exchange without end, and the news still arrives', async () => {
    const server = await makeGatedServer()
    const serverHandle = server.repo.create<DocShape>({ title: 'v1' })
    const viewer = makeClient(server.port, 'viewer-1')
    try {
      const viewerHandle = await viewer.repo.find<DocShape>(serverHandle.url)
      await viewerHandle.whenReady()
      let messages = 0
      for (const socket of server.wss.clients) socket.on('message', () => { messages += 1 })
      const quiet = async () => { await sleep(300); const before = messages; await sleep(700); return messages - before }

      viewerHandle.change((d) => { d.hacked = 'by-viewer' })
      await until(() => messages, (n) => n > 0)
      expect(await until(() => server.dropped(), (n) => n > 0), 'VACUITY: the edit was refused').toBeGreaterThan(0)
      expect(await quiet(), 'messages of the tab after the refusal').toBe(0)
      for (const title of ['v2', 'v3', 'v4']) {
        serverHandle.change((d) => { d.title = title })
        expect(await until(() => viewerHandle.doc()?.title, (t) => t === title)).toBe(title)
        expect(await quiet(), `messages of the tab after ${title}`).toBe(0)
      }
      expect(serverHandle.doc()?.hacked).toBeUndefined()
    } finally {
      viewer.close()
      await server.close()
    }
  }, 30_000)

  it('closed before it answered, the right given back, opened again in the same connection: the waiting edit arrives', async () => {
    const server = await makeGatedServer({ storage: new MemoryStorage() })
    const serverHandle = server.repo.create<DocShape>({ title: 'v1' })
    const storage = new MemoryStorage()
    const adapter = new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${server.port}`)
    const repo = new Repo({ network: [adapter], storage, saveDebounceRate: 10, sharePolicy: async () => true, peerId: 'viewer-1' as PeerId })
    try {
      const viewerHandle = await repo.find<DocShape>(serverHandle.url)
      await viewerHandle.whenReady()
      viewerHandle.change((d) => { d.hacked = 'waiting' })
      await until(() => server.dropped(), (n) => n > 0)
      await sleep(400)
      const stored = () => [...storage.data.keys()].filter((key) => key.includes('sync-state'))
      expect(stored().length, 'VACUITY: the tab keeps its sync state').toBeGreaterThan(0)

      // The next message with no change is the server's question: the tab closes the document on it.
      const emit = adapter.emit.bind(adapter)
      let closing: Promise<void> | undefined
      let sentAfter = 0
      const send = adapter.send.bind(adapter)
      adapter.send = (message) => { if (closing) sentAfter += 1; send(message) }
      adapter.emit = ((event: string, message: { type?: string; data?: Uint8Array }) => {
        if (event === 'message' && message.type === 'sync' && !closing && decodeSyncMessage(message.data!).changes.length === 0) {
          closing = repo.removeFromCache(serverHandle.documentId)
          return true
        }
        return emit(event as never, message as never)
      }) as typeof adapter.emit
      serverHandle.change((d) => { d.title = 'v2' })
      await until(() => closing, Boolean)
      expect(closing, 'VACUITY: closed on the question').toBeTruthy()
      await closing
      await sleep(300)
      expect(sentAfter, 'VACUITY: the server waits for an answer').toBe(0)
      expect(serverHandle.doc()?.hacked).toBeUndefined()

      const [socket] = server.wss.clients
      server.granted.add('viewer-1')
      const again = await repo.find<DocShape>(serverHandle.url)
      expect(again.doc()?.hacked, 'VACUITY: the edit is on his disk').toBe('waiting')
      expect(await until(() => serverHandle.doc()?.hacked, (v) => v === 'waiting')).toBe('waiting')
      expect([...server.wss.clients], 'the same connection').toEqual([socket])
      await sleep(300)
      const before = sentAfter
      await sleep(700)
      expect(sentAfter - before, 'and the exchange ends').toBe(0)
    } finally {
      adapter.disconnect()
      await server.close()
    }
  }, 30_000)

  it('the right given back while the tab stays open: at the next edit of somebody else the waiting edit arrives, and the exchange ends', async () => {
    const server = await makeGatedServer()
    // Large, with a history: the tab must send what waits, not its whole copy.
    const serverHandle = server.repo.create<DocShape & { rows: string[] }>({ title: 'v0', rows: Array.from({ length: 4_000 }, (_, n) => `row ${n} ${Math.random()}`) })
    for (let n = 0; n < 30; n += 1) serverHandle.change((d) => { d.title = `h${n}` })
    const viewer = makeClient(server.port, 'viewer-1')
    try {
      const viewerHandle = await viewer.repo.find<DocShape>(serverHandle.url)
      await viewerHandle.whenReady()
      let messages = 0
      let largest = 0
      for (const socket of server.wss.clients) socket.on('message', (data: Buffer) => { messages += 1; largest = Math.max(largest, data.byteLength) })
      viewerHandle.change((d) => { d.hacked = 'waiting' })
      serverHandle.change((d) => { d.title = 'v2' })
      await until(() => viewerHandle.doc()?.title, (t) => t === 'v2')
      await sleep(300)
      expect(server.dropped(), 'VACUITY: refused').toBeGreaterThan(0)
      expect(serverHandle.doc()?.hacked).toBeUndefined()
      server.granted.add('viewer-1')
      serverHandle.change((d) => { d.title = 'v3' })
      expect(await until(() => serverHandle.doc()?.hacked, (v) => v === 'waiting')).toBe('waiting')
      await sleep(300)
      const before = messages
      await sleep(700)
      expect(messages - before, 'messages of the tab at rest').toBe(0)
      expect(largest, 'bytes of the largest message of the tab').toBeLessThan(2_000)
      viewerHandle.change((d) => { d.hacked = 'and the next one' })
      expect(await until(() => serverHandle.doc()?.hacked, (v) => v === 'and the next one')).toBe('and the next one')
    } finally {
      viewer.close()
      await server.close()
    }
  }, 30_000)

  it('a change that never comes does not hold back the accepted edits of the others', async () => {
    const server = await makeGatedServer()
    const serverHandle = server.repo.create<Record<string, string>>({ title: 'v1' })
    const viewer = makeClient(server.port, 'viewer-1')
    const writers = ['writer-1', 'writer-2', 'writer-3'].map((id) => makeClient(server.port, id))
    try {
      const refused = await viewer.repo.find<Record<string, string>>(serverHandle.url)
      const handles = await Promise.all(writers.map(async ({ repo }) => repo.find<Record<string, string>>(serverHandle.url)))
      await Promise.all([refused, ...handles].map((handle) => handle.whenReady()))
      // Only his second edit gets in, built on the first; then he is gone.
      const before = clone(refused.doc())
      refused.change((d) => { d.refused = 'yes' })
      refused.change((d) => { d.next = 'yes' })
      const built = getChanges(before, refused.doc())[1]!
      viewer.close()
      serverHandle.update((doc) => applyChanges(doc, [built])[0])
      expect(getMissingDeps(serverHandle.doc(), []), 'VACUITY: one change is lacking').toHaveLength(1)
      for (let n = 0; n < 9; n += 1) {
        handles[n % 3]!.change((d) => { d[`edit${n}`] = 'yes' })
        await sleep(50)
      }
      const edits = (doc: object) => Object.keys(doc).filter((key) => key.startsWith('edit')).length
      expect(await until(() => edits(serverHandle.doc()), (n) => n === 9)).toBe(9)
      for (const handle of handles) expect(await until(() => edits(handle.doc()), (n) => n === 9)).toBe(9)
      let messages = 0
      for (const socket of server.wss.clients) socket.on('message', () => { messages += 1 })
      await sleep(700)
      expect(messages, 'messages of the tabs at rest').toBe(0)
    } finally {
      for (const writer of writers) writer.close()
      viewer.close()
      await server.close()
    }
  }, 30_000)

  it.each([
    ['in the same connection', false],
    ['after a reconnection', true],
  ])('two refused tabs, the right given back, each edits again: everything arrives, and the exchange ends (%s)', async (_what, reconnects) => {
    const server = await makeGatedServer()
    const serverHandle = server.repo.create<Record<string, string>>({ title: 'v1' })
    const tabs = ['viewer-1', 'viewer-2'].map((id) => ({ id, ...makeClient(server.port, id) }))
    const readerId = 'viewer-3'
    const bystander = makeClient(server.port, readerId)
    const peerIds = [...tabs.map(({ id }) => id), readerId]
    const shared = new Map<string, readonly string[]>()
    const trackShared = ({ documentId, peerId, syncState }: {
      documentId: string; peerId: string; syncState: { sharedHeads: readonly string[] }
    }) => {
      if (documentId === serverHandle.documentId) shared.set(peerId, syncState.sharedHeads)
    }
    server.repo.synchronizer.on('sync-state', trackShared)
    try {
      const handles = await Promise.all(tabs.map(async ({ repo }) => repo.find<Record<string, string>>(serverHandle.url)))
      await Promise.all(handles.map((handle) => handle.whenReady()))
      const reader = await bystander.repo.find<Record<string, string>>(serverHandle.url)
      await reader.whenReady()
      const clients = [...handles, reader]
      handles.forEach((handle, n) => handle.change((d) => { d[`waiting${n}`] = 'yes' }))
      expect(await until(() => tabs.every(({ id }) => server.droppedPeers.has(id)), Boolean)).toBe(true)
      serverHandle.change((d) => { d.title = 'v2' })
      expect(await until(() => clients.every((handle) => handle.doc().title === 'v2'), Boolean)).toBe(true)
      await sleep(300)
      expect(serverHandle.doc()).toEqual({ title: 'v2' })
      const initial = [...server.wss.clients]
      expect(initial).toHaveLength(3)
      if (reconnects) for (const socket of initial) socket.close()
      for (const { id } of tabs) server.granted.add(id)
      handles.forEach((handle, n) => handle.change((d) => { d[`next${n}`] = 'yes' }))
      const all = { title: 'v2', waiting0: 'yes', waiting1: 'yes', next0: 'yes', next1: 'yes' }
      await until(() => Object.keys(serverHandle.doc() ?? {}).length, (n) => n === 5, 12_000)
      expect(serverHandle.doc()).toEqual(all)
      // Both writers can already see the edits while the reader is still
      // reconnecting, or a final acknowledgement is travelling back. Count
      // idle traffic only once the server has proof for every peer.
      const heads = getHeads(serverHandle.doc())
      const pending = () => peerIds.filter((id) => !isCaughtUp(heads, shared.get(id) ?? []))
      expect(await until(pending, (ids) => !ids.length), 'peers missing the final heads').toEqual([])
      for (const handle of clients) expect(handle.doc()).toEqual(all)
      const sockets = [...server.wss.clients]
      expect(sockets).toHaveLength(3)
      if (reconnects) expect(sockets.some((socket) => initial.includes(socket))).toBe(false)
      let messages = 0
      for (const socket of sockets) socket.on('message', () => { messages += 1 })
      await sleep(700)
      expect(sockets.every((socket) => socket.readyState === socket.OPEN)).toBe(true)
      expect(messages, 'messages of the tabs at rest').toBe(0)
    } finally {
      server.repo.synchronizer.off('sync-state', trackShared)
      for (const tab of tabs) tab.close()
      bystander.close()
      await server.close()
    }
  }, 30_000)

  it.each([
    ['starts its sync over', false],
    ['opens the document again with the sync state it kept', true],
  ])('the right given back in the same connection: the waiting edit arrives once the client %s', async (_what, kept) => {
    const server = await makeGatedServer()
    const serverHandle = server.repo.create<DocShape>({ title: 'v1' })
    const viewer = makeClient(server.port, 'viewer-1')
    try {
      const viewerHandle = await viewer.repo.find<DocShape>(serverHandle.url)
      await viewerHandle.whenReady()
      viewerHandle.change((d) => { d.hacked = 'waiting' })
      serverHandle.change((d) => { d.title = 'v2' })
      await until(() => viewerHandle.doc()?.title, (t) => t === 'v2')
      await sleep(300)
      expect(serverHandle.doc()?.hacked, 'VACUITY: refused').toBeUndefined()
      const [socket] = server.wss.clients
      server.granted.add('viewer-1')
      // What `resetDocumentSyncState` does after three answers "not durable".
      const synchronizer = viewer.repo.synchronizer.docSynchronizers[serverHandle.documentId]
      const state = kept
        ? decodeSyncState(encodeSyncState({ ...initSyncState(), sharedHeads: getHeads(serverHandle.doc()!) }))
        : initSyncState()
      for (const peerId of viewer.repo.synchronizer.peers) synchronizer.addPeer(peerId, Promise.resolve(state))
      expect(await until(() => serverHandle.doc()?.hacked, (v) => v === 'waiting')).toBe('waiting')
      expect([...server.wss.clients], 'the same connection').toEqual([socket])
    } finally {
      viewer.close()
      await server.close()
    }
  }, 30_000)

  describe('a page that has nothing yet, while others hold a refused edit', () => {
    /** As in production: the server says nothing of a document before it is asked. */
    const asked = { announce: false }
    /** A tab that CONNECTS with an edit the server does not have. */
    const comesWithAnEdit = (port: number, peerId: string, doc: DocHandle<DocShape>) => {
      const tab = makeClient(port, peerId)
      const copy = tab.repo.import<DocShape>(save(doc.doc()), { docId: doc.documentId })
      copy.change((d) => { d.hacked = peerId })
      return { ...tab, copy }
    }
    /** How long a page with nothing in memory waits, in ms; Infinity when it gives up. */
    const opens = async (port: number, url: AutomergeUrl, title: string, giveUpMs = 3_000) => {
      const page = makeClient(port, `reader-${Math.random()}`)
      try {
        const from = Date.now()
        return await Promise.race([
          page.repo.find<DocShape>(url).then((handle) => {
            expect(handle.doc()?.title).toBe(title)
            expect(handle.doc()?.hacked).toBeUndefined()
            return Date.now() - from
          }),
          sleep(giveUpMs).then(() => Infinity),
        ])
      } finally {
        page.close()
        await page.repo.shutdown().catch(() => undefined)
      }
    }

    it.each([1, 2, 3])('%i such tab(s) connected: it opens at once, and they still get the news', async (count) => {
      const server = await makeGatedServer(asked)
      const doc = server.repo.create<DocShape>({ title: 'v1' })
      const tabs = Array.from({ length: count }, (_, i) => comesWithAnEdit(server.port, `viewer-${i}`, doc))
      try {
        await until(() => server.dropped(), (n) => n >= count)
        expect(server.dropped(), 'VACUITY: every edit was refused').toBeGreaterThanOrEqual(count)
        expect(await opens(server.port, doc.url, 'v1')).toBeLessThan(1_000)
        doc.change((d) => { d.title = 'v2' })
        for (const tab of tabs) expect(await until(() => tab.copy.doc()?.title, (t) => t === 'v2')).toBe('v2')
        expect(await opens(server.port, doc.url, 'v2')).toBeLessThan(1_000)
        expect(doc.doc()?.hacked).toBeUndefined()
      } finally {
        for (const tab of tabs) tab.close()
        await server.close()
      }
    }, 30_000)

    it('the server just started and the tab is the first to name the document: the same', async () => {
      const storage = new MemoryStorage()
      const before = await makeGatedServer({ storage, ...asked })
      const doc = before.repo.create<DocShape>({ title: 'v1' })
      await before.repo.flush()
      await before.close()
      const server = await makeGatedServer({ storage, ...asked })
      const tab = comesWithAnEdit(server.port, 'viewer', doc)
      try {
        await until(() => server.dropped(), (n) => n > 0)
        expect(server.dropped(), 'VACUITY: the edit was refused').toBeGreaterThan(0)
        expect(await opens(server.port, doc.url, 'v1')).toBeLessThan(1_000)
      } finally {
        tab.close()
        await server.close()
      }
    }, 30_000)

    it('the server forgot the tab, which announces its edit again in the same connection: the same', async () => {
      const server = await makeGatedServer(asked)
      const doc = server.repo.create<DocShape>({ title: 'v1' })
      const tab = comesWithAnEdit(server.port, 'viewer', doc)
      try {
        await until(() => server.dropped(), (n) => n > 0)
        await sleep(200)
        const dropped = server.dropped()
        const [here] = Object.values(tab.repo.synchronizer.docSynchronizers)
        const [serverPeer] = tab.repo.peers
        server.repo.synchronizer.docSynchronizers[doc.documentId as DocumentId].removePeer('viewer' as PeerId)
        here.removePeer(serverPeer)
        here.addPeer(serverPeer, Promise.resolve(undefined))
        await until(() => server.dropped(), (n) => n > dropped)
        expect(server.dropped(), 'VACUITY: refused again').toBeGreaterThan(dropped)
        expect(server.repo.synchronizer.docSynchronizers[doc.documentId as DocumentId].hasPeer('viewer' as PeerId), 'VACUITY: it is back').toBe(true)
        expect(await opens(server.port, doc.url, 'v1')).toBeLessThan(1_000)
      } finally {
        tab.close()
        await server.close()
      }
    }, 30_000)

    it('the server has nothing of the document yet: the page waits for the content, and is not told there is none', async () => {
      const server = await makeGatedServer(asked)
      const tab = makeClient(server.port, 'viewer')
      const copy = tab.repo.create<DocShape>({ title: 'v1' })
      const page = makeClient(server.port, 'reader')
      try {
        await until(() => server.dropped(), (n) => n > 0)
        expect(server.dropped(), 'VACUITY: the first write was refused').toBeGreaterThan(0)
        let answer = 'waiting'
        void page.repo.find<DocShape>(copy.url).then(
          (handle) => { answer = String(handle.doc()?.title) },
          (error: unknown) => { answer = String(error) },
        )
        await sleep(500)
        expect(answer).toBe('waiting')
        server.granted.add('viewer')
        copy.change((d) => { d.title = 'v2' })
        expect(await until(() => answer, (a) => a !== 'waiting')).toBe('v2')
        server.granted.delete('viewer')
        const dropped = server.dropped()
        copy.change((d) => { d.hacked = 'viewer' })
        await until(() => server.dropped(), (n) => n > dropped)
        expect(server.dropped(), 'VACUITY: refused again').toBeGreaterThan(dropped)
        expect(await opens(server.port, copy.url, 'v2')).toBeLessThan(1_000)
      } finally {
        tab.close()
        page.close()
        await server.close()
      }
    }, 30_000)

    it("it hears the news at once while a colleague's edit is on its way", async () => {
      let accept!: () => void
      const accepted = new Promise<void>((resolve) => { accept = resolve })
      let heard = 0
      const server = await makeGatedServer({ ...asked, verdict: async (peerId) => { if (peerId === 'writer' && (heard += 1) > 1) await accepted } })
      const doc = server.repo.create<DocShape>({ title: 'v1' })
      const tab = comesWithAnEdit(server.port, 'viewer', doc)
      const colleague = makeClient(server.port, 'writer')
      try {
        await until(() => server.dropped(), (n) => n > 0)
        expect(server.dropped(), 'VACUITY: the edit was refused').toBeGreaterThan(0)
        const copy = colleague.repo.import<DocShape>(save(doc.doc()), { docId: doc.documentId })
        copy.change((d) => { d.fromWriter = 'yes' })
        await until(() => heard, (n) => n > 1)
        expect(heard, 'VACUITY: the edit is on its way').toBeGreaterThan(1)
        doc.change((d) => { d.title = 'v2' })
        const from = Date.now()
        expect(await until(() => tab.copy.doc()?.title, (t) => t === 'v2', 2_000)).toBe('v2')
        expect(Date.now() - from).toBeLessThan(500)
        expect(await opens(server.port, doc.url, 'v2', 300), 'a new page still waits for that edit').toBe(Infinity)
        accept()
        expect(await until(() => tab.copy.doc()?.fromWriter, Boolean)).toBe('yes')
        expect(await opens(server.port, doc.url, 'v2')).toBeLessThan(1_000)
      } finally {
        accept()
        tab.close()
        colleague.close()
        await server.close()
      }
    }, 30_000)

    it('refused once, then accepted: what it sends in two parts is waited for, the page opens on the whole', async () => {
      const server = await makeGatedServer(asked)
      const tab = makeClient(server.port, 'viewer')
      const network = tab.adapter as unknown as { send: (message: { type: string; documentId?: string; data?: Uint8Array }) => void }
      const send = network.send.bind(network)
      const copy = tab.repo.create<DocShape>({ title: 'v1' })
      // Two changes from the start: the first message names the second one.
      copy.change((d) => { d.title = 'v2' })
      let rest: (() => void) | undefined
      network.send = (message) => {
        // Silent between the two parts: only the first one speaks for the rest.
        if (rest) return
        const sync = message.type === 'sync' && message.data ? decodeSyncMessage(message.data) : null
        if (!sync || sync.changes.length === 0 || !server.granted.has('viewer')) return send(message)
        const all = getChanges(init<DocShape>(), copy.doc())
        const part = (changes: Uint8Array[]) => send({ ...message, data: encodeSyncMessage({ ...sync, changes }) })
        part(all.slice(0, 1))
        rest = () => { part(all.slice(1)); network.send = send }
      }
      const servers = () => (syncedHandle(server.repo, copy.documentId)?.doc() as DocShape | undefined)?.title
      try {
        await until(() => server.dropped(), (n) => n > 0)
        expect(server.dropped(), 'VACUITY: refused first').toBeGreaterThan(0)
        server.granted.add('viewer')
        copy.change((d) => { d.title = 'v3' })
        expect(await until(servers, (title) => title === 'v1'), 'VACUITY: the server has a part').toBe('v1')
        expect(await opens(server.port, copy.url, 'v3', 500), 'as the library does').toBe(Infinity)
        rest!()
        expect(await opens(server.port, copy.url, 'v3')).toBeLessThan(1_000)
      } finally {
        tab.close()
        await server.close()
      }
    }, 30_000)

    it('an edit on its way, not refused, is still waited for: the page opens on it', async () => {
      let accept!: () => void
      const accepted = new Promise<void>((resolve) => { accept = resolve })
      let heard = 0
      // Its first message only names the edit; the next one carries it.
      const server = await makeGatedServer({ ...asked, verdict: async (peerId) => { if (peerId === 'writer' && (heard += 1) > 1) await accepted } })
      const doc = server.repo.create<DocShape>({ title: 'v1' })
      const tab = makeClient(server.port, 'writer')
      const copy = tab.repo.import<DocShape>(save(doc.doc()), { docId: doc.documentId })
      copy.change((d) => { d.title = 'v2' })
      try {
        await until(() => heard, (n) => n > 1)
        expect(heard, 'VACUITY: the edit is on its way').toBeGreaterThan(1)
        expect(await opens(server.port, doc.url, 'v1', 500), 'as the library does').toBe(Infinity)
        accept()
        expect(await opens(server.port, doc.url, 'v2')).toBeLessThan(1_000)
      } finally {
        tab.close()
        await server.close()
      }
    }, 30_000)
  })

  it("without a write gate installed (AUTH=off wiring) the same tamper DOES propagate — proving the gate is what blocks it", async () => {
    const http: Server = createServer()
    const wss = new WebSocketServer({ noServer: true })
    http.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)))
    type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
    const adapter = new AuthenticatedWSServerAdapter(wss as unknown as WssParam) // writeGate stays null
    const repo = new Repo({ network: [adapter], sharePolicy: async () => true })
    await new Promise<void>((res) => http.listen(0, '127.0.0.1', res))
    const port = (http.address() as { port: number }).port

    const serverHandle = repo.create<DocShape>({ title: 'open' })
    await serverHandle.whenReady()
    const client = makeClient(port, 'viewer-2')
    try {
      const clientHandle = await client.repo.find<DocShape>(serverHandle.url as AutomergeUrl)
      await clientHandle.whenReady()
      clientHandle.change((d) => {
        d.hacked = 'legacy-open-mode'
      })
      const propagated = await until(() => serverHandle.doc()?.hacked, (v) => v === 'legacy-open-mode')
      expect(propagated).toBe('legacy-open-mode') // AUTH=off stays byte-identical
    } finally {
      client.close()
      wss.close()
      http.closeAllConnections?.()
      await new Promise<void>((res) => http.close(() => res()))
    }
  }, 30000)
})
