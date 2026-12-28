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

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Repo,
  type Chunk,
  type StorageAdapterInterface,
  type StorageKey,
} from '@automerge/automerge-repo'
import { ensureRootDoc, type RootBootstrapDeps } from './automergeServer.js'
import { findReadyDocument } from './automergeRepoCompat.js'
import { DEMO_SEED } from './demoSeed.gen.js'
import type { WorkspaceContent } from './workspaceDocuments.js'

// Two properties. When `root_url` is published, every document the root reaches
// is ALREADY in storage, with the first content: a client can only find the root
// through `root_url`, so no client can ever observe a partial workspace. And the
// workspace is SPLIT, with its write heads, like every other one: a root without
// `modelMetaUrl` opens in the old boot mode on every client. The witness
// reads STORAGE through a second Repo — not the bootstrapping Repo's memory,
// which holds everything whether or not it was flushed.

class MemoryStorage implements StorageAdapterInterface {
  private readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()

  async load(key: StorageKey): Promise<Uint8Array | undefined> {
    return this.entries.get(key.join('/'))?.data.slice()
  }

  /** Saves left before this process "stops": every later one fails. */
  savesLeft = Infinity
  documentSaves = 0

  async save(key: StorageKey, data: Uint8Array): Promise<void> {
    // The Repo writes its own id at construction, which no caller awaits.
    if (key[0] !== 'storage-adapter-id') {
      if (this.savesLeft <= 0) throw new Error('process stopped')
      this.savesLeft -= 1
      this.documentSaves += 1
      // A real write takes time: without this, a publish that did not wait for
      // the flush would find everything already here.
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    this.entries.set(key.join('/'), { key: [...key], data: data.slice() })
  }

  async remove(key: StorageKey): Promise<void> {
    this.entries.delete(key.join('/'))
  }

  async loadRange(keyPrefix: StorageKey): Promise<Chunk[]> {
    return [...this.entries.values()]
      .filter(({ key }) => keyPrefix.every((part, index) => key[index] === part))
      .map(({ key, data }) => ({ key: [...key], data: data.slice() }))
  }

  async removeRange(keyPrefix: StorageKey): Promise<void> {
    for (const [text, { key }] of this.entries) {
      if (keyPrefix.every((part, index) => key[index] === part)) this.entries.delete(text)
    }
  }
}

type Doc = Record<string, unknown>
type Entry = Doc & { docUrl: string }

/** Everything a cold client would load, read from STORAGE only. Throws when a
 *  document the root reaches is not in storage. */
async function readPublishedWorkspace(storage: MemoryStorage, rootUrl: string) {
  const reader = new Repo({ network: [], storage })
  const read = async (url: string) => (await findReadyDocument<Doc>(reader, url)).doc() as Doc
  const root = await read(rootUrl) as { modelUrl: string; modelMetaUrl: string; shardUrls: string[] }
  const monolith = await read(root.modelUrl)
  const meta = await read(root.modelMetaUrl) as Doc & {
    objectShardUrls: string[]; connectionShardUrls: string[]
    editsObjectShardUrl: string; editsConnectionShardUrl: string
  }
  const objectShards = await Promise.all(meta.objectShardUrls.map(read))
  const connectionShards = await Promise.all(meta.connectionShardUrls.map(read))
  const entries: Entry[] = []
  for (const url of root.shardUrls) {
    entries.push(...Object.values((await read(url)).diagrams as Record<string, Entry>))
  }
  const diagramDocs = new Map<string, Doc>()
  for (const entry of entries) diagramDocs.set(String(entry.id), await read(entry.docUrl))
  return {
    root, monolith, meta, objectShards, connectionShards, entries, diagramDocs,
    objects: Object.assign({}, ...objectShards.map((s) => s.objects)) as Doc,
    connections: Object.assign({}, ...connectionShards.map((s) => s.connections)) as Doc,
  }
}

const EMPTY_MODEL = { objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {} }

/** The shape every workspace of this server is born with. */
function expectSplitWithWriteHeads(seen: Awaited<ReturnType<typeof readPublishedWorkspace>>) {
  expect(seen.monolith).toEqual(EMPTY_MODEL)
  expect(seen.meta.objectShardUrls.at(-1)).toBe(seen.meta.editsObjectShardUrl)
  expect(seen.meta.connectionShardUrls.at(-1)).toBe(seen.meta.editsConnectionShardUrl)
  expect(seen.objectShards.at(-1)).toEqual({ objects: {}, writeBatchIds: [] })
  expect(seen.connectionShards.at(-1)).toEqual({ connections: {}, writeBatchIds: [] })
}

function database(storage: MemoryStorage) {
  const meta = new Map<string, string>()
  const published: Array<Awaited<ReturnType<typeof readPublishedWorkspace>>> = []
  const deps = (overrides: Partial<RootBootstrapDeps> = {}): RootBootstrapDeps => ({
    getMeta: async (key) => meta.get(key) ?? null,
    publishRootUrl: async (url) => {
      // Read storage AT THE MOMENT of publication, before the write lands.
      published.push(await readPublishedWorkspace(storage, url))
      if (!meta.has('root_url')) meta.set('root_url', url)
      return meta.get('root_url')!
    },
    readLegacy: async () => null,
    seedDemo: true,
    ...overrides,
  })
  return { deps, meta, published }
}

// A long debounce: only the explicit flush saves, so a refused save rejects there
// and not in a background timer.
const server = (storage: MemoryStorage) => new Repo({ network: [], storage, saveDebounceRate: 60_000 })

function expectWholeDemo(seen: Awaited<ReturnType<typeof readPublishedWorkspace>>) {
  expectSplitWithWriteHeads(seen)
  expect(Object.keys(DEMO_SEED.model.objects).length).toBeGreaterThan(0)
  expect(seen.objects).toEqual(DEMO_SEED.model.objects)
  expect(seen.connections).toEqual(DEMO_SEED.model.connections)
  for (const collection of ['groups', 'domains', 'tagSnapshots', 'decisionRecords']) {
    expect(seen.meta[collection], collection).toEqual(DEMO_SEED.model[collection])
  }
  expect(seen.entries).toHaveLength(DEMO_SEED.diagrams.length)
  for (const { meta, doc } of DEMO_SEED.diagrams) {
    expect(seen.entries.find((e) => e.id === meta.id))
      .toEqual({ ...meta, docUrl: expect.stringMatching(/^automerge:\w+$/) })
    expect(seen.diagramDocs.get(meta.id)).toEqual(doc)
  }
}

describe('ensureRootDoc on a fresh database', () => {
  it('publishes root_url only once storage holds the whole demo, split, with its write heads', async () => {
    const storage = new MemoryStorage()
    const { deps, meta, published } = database(storage)

    const rootUrl = await ensureRootDoc(server(storage), deps())

    expect(meta.get('root_url')).toBe(rootUrl)
    expect(published).toHaveLength(1)
    expectWholeDemo(published[0])
  })

  it('a legacy migration wins over the demo, even when it brings neither object nor diagram', async () => {
    const storage = new MemoryStorage()
    const { deps, published } = database(storage)
    const legacy: WorkspaceContent = {
      model: { domains: { legacy: { id: 'legacy', name: 'Kept' } } }, diagrams: [],
    }

    await ensureRootDoc(server(storage), deps({ readLegacy: async () => legacy }))

    const [seen] = published
    expectSplitWithWriteHeads(seen)
    expect(seen.meta.domains).toEqual({ legacy: { id: 'legacy', name: 'Kept' } })
    expect(seen.objects).toEqual({})
    expect(seen.entries).toEqual([])
  })

  it('with DEMO_SEED off (the cold server) publishes an EMPTY split workspace', async () => {
    const storage = new MemoryStorage()
    const { deps, published } = database(storage)

    await ensureRootDoc(server(storage), deps({ seedDemo: false }))

    const [seen] = published
    expectSplitWithWriteHeads(seen)
    expect(seen.objects).toEqual({})
    expect(seen.connections).toEqual({})
    expect(seen.entries).toEqual([])
    expect(seen.root.shardUrls).toHaveLength(1)
  })

  it('returns an existing root_url and creates nothing', async () => {
    const storage = new MemoryStorage()
    const repo = server(storage)
    const { deps, meta, published } = database(storage)
    meta.set('root_url', 'automerge:existing')

    await expect(ensureRootDoc(repo, deps())).resolves.toBe('automerge:existing')
    expect(published).toHaveLength(0)
    expect(Object.keys(repo.handles)).toHaveLength(0)
  })
})

describe('ensureRootDoc stopped part way', () => {
  it('stopped after any number of saves, publishes nothing, and the next boot creates the whole workspace', async () => {
    const counting = new MemoryStorage()
    await ensureRootDoc(server(counting), database(counting).deps())
    const total = counting.documentSaves
    // One save per document at least: root, empty model, meta, 4 shards, registry, diagrams.
    expect(total).toBeGreaterThanOrEqual(8 + DEMO_SEED.diagrams.length)

    for (let stopAt = 0; stopAt < total; stopAt += 1) {
      const storage = new MemoryStorage()
      const { deps, meta, published } = database(storage)
      storage.savesLeft = stopAt
      await expect(ensureRootDoc(server(storage), deps()), `stopped at save ${stopAt}`).rejects.toThrow()
      expect(meta.size, `stopped at save ${stopAt}`).toBe(0)
      expect(published).toHaveLength(0)

      storage.savesLeft = Infinity
      const rootUrl = await ensureRootDoc(server(storage), deps())
      expect(meta.get('root_url')).toBe(rootUrl)
      expectWholeDemo(published[0])
    }
  })

  it.each([
    ['before the publish lands', false],
    ['after it landed, before the answer', true],
  ])('stopped %s, the next boot serves one whole workspace', async (_when, landed) => {
    const storage = new MemoryStorage()
    const { deps, meta } = database(storage)
    await expect(ensureRootDoc(server(storage), deps({
      publishRootUrl: async (url) => {
        if (landed) meta.set('root_url', url)
        throw new Error('process stopped')
      },
    }))).rejects.toThrow('process stopped')
    const before = meta.get('root_url')

    const rootUrl = await ensureRootDoc(server(storage), deps())

    if (landed) expect(rootUrl).toBe(before)
    expect(meta.get('root_url')).toBe(rootUrl)
    expectWholeDemo(await readPublishedWorkspace(storage, rootUrl))
  })
})

describe('DEMO_SEED', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([['off', false], ['on', true], [undefined, true]])('%s reaches the boot of the server', async (setting, seeded) => {
    vi.stubEnv('DEMO_SEED', setting)
    vi.resetModules()
    const { rootBootstrapDeps } = await import('./automergeServer.js')
    expect(rootBootstrapDeps.seedDemo).toBe(seeded)
  })
})
