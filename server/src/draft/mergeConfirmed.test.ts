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

/**
 * A second cause of loss: `repo.flush` resolves for a change that is nowhere. The
 * documents a merge has changed are dropped when the cell takes the workspace
 * back; the flush then finds the stored version, with nothing to save.
 *
 * No PostgreSQL here. The same loss behind the real fence, with two cells, is
 * not tested here.
 */
import { Repo, type Chunk, type StorageAdapterInterface, type StorageKey } from '@automerge/automerge-repo'
import { describe, expect, it } from 'vitest'
import { requireMergeOwners } from '../syncCells/mergeOwners.js'
import { whileOwned, applyChangesetDurably } from './applyMerge.js'
import type { FullModel } from './materialize.js'

class Storage implements StorageAdapterInterface {
  readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()
  held = true
  beforeLoad: ((documentId: string) => Promise<void>) | null = null
  async load(key: StorageKey) { return this.entries.get(key.join('/'))?.data.slice() }
  async save(key: StorageKey, data: Uint8Array) {
    if (!this.held) throw new Error('refused by the fence')
    this.entries.set(key.join('/'), { key: [...key], data: data.slice() })
  }
  async remove(key: StorageKey) { this.entries.delete(key.join('/')) }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    await this.beforeLoad?.(prefix[0]!)
    return [...this.entries.values()].filter(({ key }) => prefix.every((part, i) => key[i] === part))
      .map(({ key, data }) => ({ key: [...key], data: data.slice() }))
  }
  async removeRange(prefix: StorageKey) {
    for (const [text, { key }] of this.entries) if (prefix.every((part, i) => key[i] === part)) this.entries.delete(text)
  }
}

describe('a merge whose documents are dropped before its flush', () => {
  it.each([[true, 'moves'], [false, 'stays (control)']] as const)('workspace %s: %s', async (moves) => {
    const storage = new Storage()
    const repo = new Repo({ storage, network: [], saveDebounceRate: 20 })
    const make = (name: string) => repo.create<{ name: string; layouts: Record<string, unknown> }>({ name, layouts: {} })
    const [d1, d2] = [make('old d1'), make('old d2')]
    const root = repo.create({ shardUrls: [] as string[] })
    await repo.flush()
    // D2 has to be read once D1 is changed.
    await repo.removeFromCache(d2.documentId)
    let read = false
    storage.beforeLoad = async (documentId) => {
      if (documentId !== d2.documentId || read) return
      read = true
      if (!moves) return
      storage.held = false
      await new Promise((resolve) => setTimeout(resolve, 100))
      // `evictWorkspaceDocumentCache`, for this document.
      d1.removeAllListeners('heads-changed')
      await repo.removeFromCache(d1.documentId)
      storage.held = true
    }
    const model = (prefix: string) => ({
      objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, missing: [],
      diagrams: Object.fromEntries(([['d1', d1], ['d2', d2]] as const).map(([id, handle]) => [id, {
        meta: { id, docUrl: handle.url },
        detail: { settings: { name: `${prefix} ${id}` }, objectIds: [], connectionIds: [], groupIds: [], layouts: {}, flows: {} },
      }])),
    }) as unknown as FullModel
    const answer = await applyChangesetDurably(repo, root.url, model('new'), model('old'),
      ['d1', 'd2'].map((id) => ({ kind: 'updated' as const, collection: 'diagram' as const, id, label: id })))
      .then(() => 'done', () => 'refused')
    expect(read).toBe(true)
    const cold = new Repo({ storage, network: [] })
    const names = await Promise.all([d1, d2].map(async (handle) => (await cold.find<{ name: string }>(handle.url)).doc().name))
    if (moves) expect({ answer, names }).not.toEqual({ answer: 'done', names: ['old d1', 'new d2'] })
    else expect({ answer, names }).toEqual({ answer: 'done', names: ['new d1', 'new d2'] })
  })
})

describe('a merge refused half-way and asked again', () => {
  const open = async () => {
    const storage = new Storage()
    const first = new Repo({ storage, network: [], saveDebounceRate: 20 })
    const root = first.create({ shardUrls: [] as string[] })
    const draftDoc = first.create({ name: 'New', layouts: {} })
    await first.flush()
    const empty = { objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, missing: [], diagrams: {} }
    const theirs = { ...empty, diagrams: { n1: { id: 'n1', meta: { id: 'n1', name: 'New', type: 'context', docUrl: draftDoc.url } } } } as unknown as FullModel
    const merge = (repo: Repo, options = {}) => applyChangesetDurably(repo, root.url, theirs, empty as unknown as FullModel,
      [{ kind: 'created', collection: 'diagram', id: 'n1', label: 'n1' }], options)
    const stored = async () => {
      const cold = new Repo({ storage, network: [] })
      const { shardUrls } = (await cold.find<{ shardUrls: string[] }>(root.url)).doc()
      const registries = await Promise.all(shardUrls.map(async (url) => (await cold.find<{ diagrams: object }>(url as typeof root.url)).doc().diagrams))
      return registries.map((diagrams) => Object.keys(diagrams))
    }
    return { storage, first, root, merge, stored }
  }

  it.each(['the other cell', 'the same cell'] as const)('on %s: one registry, one diagram, also once the first cell saves again', async (where) => {
    const { storage, first, root, merge, stored } = await open()
    // Refused at the link from the root to its new registry.
    const save = storage.save.bind(storage)
    storage.save = async (key, data) => {
      if (key[0] === root.documentId) throw new Error('refused by the fence')
      return save(key, data)
    }
    await expect(merge(first)).rejects.toThrow('refused')
    expect(first.handles[root.documentId]!.doc(), 'the refused link stayed in memory').toEqual({ shardUrls: [] })
    storage.save = save

    await merge(where === 'the same cell' ? first : new Repo({ storage, network: [] }))
    // Whatever the first cell kept goes to storage now.
    first.handles[root.documentId]!.change((d) => { (d as { touched?: boolean }).touched = true })
    await first.flush()
    expect(await stored()).toEqual([['n1']])
  })

  it('stops at the first change made without the lease, and says whether something was changed', async () => {
    const { first, merge, stored } = await open()
    const asked: boolean[] = []
    await expect(merge(first, { beforeChange: (changed: boolean) => {
      asked.push(changed)
      if (asked.length === 2) throw new Error('lease lost')
    } })).rejects.toThrow('lease lost')
    expect(asked).toEqual([false, true])
    expect(await stored()).toEqual([[]])
    await merge(first)
    expect(await stored()).toEqual([['n1']])
  })

  it('stops at the change after the parent\'s lease moved to another cell', async () => {
    const { first, merge, stored } = await open()
    let token = '1'
    const [parent, draft] = ['parent', 'draft'].map((versionId) => ({ landscapeId: 'l', versionId }))
    const owners = await requireMergeOwners({
      ownership: { enabled: true, owns: () => true, ownsPartition: () => true, fencingToken: () => token } as never,
      db: { query: async () => ({ rows: [] }) } as never, parent: parent!, draft: draft!,
    })
    const check = whileOwned(owners)
    let asked = 0
    const refusal = await merge(first, { beforeChange: (changed: boolean) => {
      asked += 1
      if (asked === 2) token = '2'
      check(changed)
    } }).then(() => null, (error: unknown) => error)
    expect(asked, 'a change was made without the lease').toBe(2)
    expect(refusal).toMatchObject({ name: 'WriteAuthorityLostError' })
    expect(await stored()).toEqual([[]])
  })
})
