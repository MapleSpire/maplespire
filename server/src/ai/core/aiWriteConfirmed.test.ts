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
 * A write tool answers "done" only for what is stored.
 *
 * Every door (`/api/ai/tools/:name`, `/mcp`, the agent loops) runs
 * `executeAiTool`, so it is asked here. "Stored" is always read by a cold Repo
 * on the same storage. The Repo's own delayed save is pushed out of the test
 * (`saveDebounceRate`), so what is stored when the tool answers is what the
 * tool itself waited for.
 */
import { Repo, type AutomergeUrl } from '@automerge/automerge-repo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installBootstrapOwnership } from '../../bootstrapScope.js'
import { TagRepository } from '../../tags/repository.js'
import { TechnologyRepository } from '../../technologies/repository.js'
import { openAiWorkspace } from '../../testing/aiWorkspace.js'
import { executeAiTool, listAiTools } from './toolRegistry.js'

/** One accepted call per write tool that edits documents. */
const CALLS: Record<string, unknown> = {
  create_model_object: { type: 'system', name: 'New', addToDiagramId: 'D1' },
  update_model_object: { id: 's1', name: 'Payments 2' },
  set_object_scope_on_diagram: { diagramId: 'D1', objectIds: ['s1'], scope: 'external' },
  delete_model_object: { id: 's3' },
  create_connection: { fromId: 's2', toId: 's1', label: 'reads' },
  update_connection: { id: 'c1', label: 'syncs 2' },
  delete_connection: { id: 'c1' },
  create_group: { name: 'Edge', objectIds: ['s2'] },
  update_group: { id: 'g1', name: 'Core 2' },
  delete_group: { id: 'g1' },
  create_domain: { name: 'Finance' },
  update_domain: { id: 'm1', name: 'Commerce 2' },
  create_decision_record: { title: 'Use queues' },
  update_decision_record: { id: 'a1', title: 'Use events 2' },
  delete_decision_record: { id: 'a2' },
  create_diagram: { name: 'Three', type: 'context', objectIds: ['s1'] },
  update_diagram: { id: 'D1', name: 'One 2' },
  delete_diagram: { id: 'D2' },
  resolve_comment: { diagramId: 'D1', commentId: 'k1', reply: 'done' },
  reply_to_comment: { diagramId: 'D1', commentId: 'k1', text: 'noted' },
  assign_tags: { targetKind: 'object', targetId: 's2', tagIds: ['t2'] },
  remove_tags: { targetKind: 'object', targetId: 's1', tagIds: ['t1'] },
  assign_technology: { targetKind: 'connection', targetId: 'c1', technologyId: 'tech-2' },
  remove_technology: { targetKind: 'connection', targetId: 'c1', technologyId: 'tech-1' },
  create_architecture: {
    actors: [{ name: 'Buyer', description: 'Buys' }],
    systems: [{ name: 'Shop', description: 'Sells' }],
    connections: [{ from: 'Buyer', to: 'Shop', label: 'orders from' }],
  },
}

/** They write versions and drafts through PostgreSQL, not documents through
 *  `modelOps`; a merge has its own case below. */
const ELSEWHERE = ['create_draft', 'create_version', 'merge_draft', 'set_default_version']

function mockCatalogs(): void {
  vi.spyOn(TagRepository.prototype, 'resolveTags').mockResolvedValue({
    resolved: [{ requestedId: 't2', canonicalTagId: 't2', redirected: false, tag: {
      id: 't2', orgId: 'org', groupId: 'g', groupName: 'G', value: 'Encrypted', color: '#2563EB', lifecycleStatus: 'active',
      canonicalTagId: null, version: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    } }],
    unresolvedIds: [],
  } as never)
  vi.spyOn(TechnologyRepository.prototype, 'get').mockResolvedValue({
    technology: {
      id: 'tech-2', scope: 'public', ownerOrgId: null, lifecycleStatus: 'active', canonicalTechnologyId: null,
      canonicalTechnologyName: null, redirectedFromIds: [], orgState: 'enabled', orgOverride: null,
      revision: { revision: 1, status: 'approved', privateApproved: true, name: 'gRPC', description: null, aliases: [],
        category: 'Protocol', iconLightPath: null, iconDarkPath: null, recommendedShapeTypes: ['app'], defaultRole: 'protocol',
        createdAt: '2026-01-01T00:00:00Z' },
    },
    resolution: { requestedId: 'tech-2', canonicalTechnologyId: 'tech-2', redirected: false, path: ['tech-2'] },
  } as never)
}

afterEach(() => { vi.restoreAllMocks() })

describe('a write tool answers once its write is stored', () => {
  it('every write tool the registry serves has a case', () => {
    expect([...Object.keys(CALLS), ...ELSEWHERE].sort())
      .toEqual(listAiTools().filter((def) => def.mode === 'write').map((def) => def.name).sort())
  })

  describe.each(['monolith', 'sharded'] as const)('%s model', (shape) => {
    it.each(Object.keys(CALLS))('%s', async (name) => {
      mockCatalogs()
      const { ctx, heads, notStored } = await openAiWorkspace(shape)
      const before = heads()
      await executeAiTool(ctx(), name, CALLS[name])
      const changed = [...heads()].filter(([id, now]) => String(before.get(id)) !== String(now))
      expect(changed, 'the call wrote nothing: this case proves nothing').not.toHaveLength(0)
      expect(await notStored()).toEqual([])
    })
  })
})

describe('a cell that no longer holds the workspace', () => {
  it.each(Object.keys(CALLS))('%s is refused, not answered as done', async (name) => {
    mockCatalogs()
    const { ctx, storage } = await openAiWorkspace('sharded')
    // The lease is gone when the call runs: a process that slept through its
    // lease, or a call admitted just before it moved.
    storage.held = false
    await expect(executeAiTool(ctx(), name, CALLS[name])).rejects.toThrow()
    expect(storage.refused, 'refused for another reason than the lease').toBeGreaterThan(0)
  })
})

describe('the lease goes while a tool reads', () => {
  /** The lease as the cell knows it. */
  function lease(held: () => boolean, token: () => string = () => '7') {
    return installBootstrapOwnership({
      required: () => true,
      current: () => ({ enabled: true, owns: held, ownsPartition: held, fencingToken: token }),
    })
  }

  it.each(['monolith', 'sharded'] as const)('nothing is changed, not even in memory (%s model)', async (shape) => {
    const { ctx, heads } = await openAiWorkspace(shape)
    const before = heads()
    const uninstall = lease(() => false)
    try {
      await expect(executeAiTool(ctx(), 'update_model_object', CALLS.update_model_object)).rejects.toMatchObject({ name: 'WriteAuthorityUnavailableError' })
    } finally { uninstall() }
    expect(heads()).toEqual(before)
  })

  it('no diagram is created for nothing', async () => {
    const { ctx, heads } = await openAiWorkspace('sharded')
    const before = [...heads().keys()]
    const uninstall = lease(() => false)
    try {
      await expect(executeAiTool(ctx(), 'create_diagram', { name: 'Three', type: 'context' })).rejects.toMatchObject({ name: 'WriteAuthorityUnavailableError' })
    } finally { uninstall() }
    expect([...heads().keys()]).toEqual(before)
  })

  it('half-way, or taken back at another fencing token: stopped there, and the answer says a part was applied', async () => {
    for (const how of ['gone', 'taken back']) {
      const { ctx, heads, notStored } = await openAiWorkspace('sharded')
      const before = heads()
      const changed = () => [...before].some(([id, was]) => heads().get(id)!.join() !== was.join())
      const install = () => (how === 'gone' ? lease(() => !changed()) : lease(() => true, () => (changed() ? '8' : '7')))
      const uninstall = install()
      try {
        await expect(executeAiTool(ctx(), 'create_architecture', CALLS.create_architecture)).rejects.toMatchObject({
          name: 'PartialWriteError', cause: { name: 'WriteAuthorityLostError' },
        })
      } finally { uninstall() }
      expect((await notStored()).length).toBeGreaterThan(0)
    }
  })

  it('a read asks nothing of the lease', async () => {
    const { ctx } = await openAiWorkspace('sharded')
    const uninstall = lease(() => false)
    try {
      await expect(executeAiTool(ctx(), 'list_model_objects', {})).resolves.toBeDefined()
    } finally { uninstall() }
  })
})

describe('the workspace leaves and comes back during a call', () => {
  it('an edit dropped with its document is not answered as done', async () => {
    // The Repo's normal delay, so that the refused background save is real.
    const { ctx, repo, storage, d1, d2, refresh, notStored } = await openAiWorkspace('monolith', 20)
    let moved = false
    const run = ctx()
    // `delete_connection` reads everything, edits D1, then has to read D2
    // again: D2 leaves memory between the two reads.
    const current = run.session.current.bind(run.session)
    run.session.current = async () => {
      const model = await current()
      await repo.removeFromCache(d2.documentId)
      return model
    }
    storage.beforeLoad = async (documentId) => {
      if (documentId !== d2.documentId || moved) return
      moved = true
      storage.held = false
      await new Promise((resolve) => setTimeout(resolve, 100))
      await refresh()
      storage.held = true
    }
    const answer = await executeAiTool(run, 'delete_connection', { id: 'c1' }).then(() => 'done', () => 'refused')
    expect(moved, 'the workspace never moved: this case proves nothing').toBe(true)
    expect(storage.refused).toBeGreaterThan(0)
    const reader = new Repo({ storage, network: [] })
    const stored = (await reader.find<{ connectionIds: string[] }>(d1.url as AutomergeUrl)).doc().connectionIds
    expect({ answer, stored }).not.toEqual({ answer: 'done', stored: ['c1'] })
    expect(answer === 'done' ? await notStored() : []).toEqual([])
  })
})
