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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import * as A from '@automerge/automerge'
import type { Pool } from 'pg'
import { MockLanguageModelV3 } from 'ai/test'
import { runAgentSequence } from './agent.js'
import { OVERLAY_SEGMENT_SIZE } from '../../overlaySegments.js'
import { TagRepository } from '../../tags/repository.js'
import { TechnologyRepository } from '../../technologies/repository.js'
import { patchInPlace } from './fieldChanges.js'
import { ModelSession, PARTIAL, findDiagram } from './modelOps.js'
import type { AiToolCtx } from './toolContext.js'
import { executeAiTool } from './toolRegistry.js'

/**
 * The AI reads an element, a colleague changes something else in it,
 * the AI writes. Every tool that updates an existing element, called through
 * `executeAiTool` on a real in-memory Automerge repo, on each plane:
 *
 *  - `monolith`: one model document;
 *  - `ordinary`: base shard plus overlay head, the head lacking the element;
 *  - `ordinary, held`: the head already holds it;
 *  - `summary`: the root carries `registrySummaryOnly`; the merge base goes to
 *    a recorded query. What is SERVED there is covered, on PostgreSQL, by
 *    `readModel/staticEpochForwardRetiredHead.integration.test.ts`.
 */

type Entity = Record<string, unknown>
type Coll = 'objects' | 'connections' | 'groups' | 'domains' | 'decisionRecords'
type Doc = Record<string, Record<string, Entity>>

const PLANES = ['monolith', 'ordinary', 'ordinary, held', 'summary', 'summary, held'] as const
type Plane = (typeof PLANES)[number]

const usage = (id: string, technologyId: string) => ({
  id, technologyId, catalogRevision: 1, role: 'protocol',
  snapshot: { schemaVersion: 1, name: technologyId, recommendedShapeTypes: ['app'], defaultRole: 'protocol' },
})

const seed = () => ({
  objects: {
    sys: { id: 'sys', type: 'system', name: 'Payments', position: { x: 0, y: 0 }, size: { width: 160, height: 100 } },
    a: {
      id: 'a', type: 'app', name: 'API', shortDescription: 'short', description: 'long', parentId: 'sys', status: 'live',
      tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'], properties: { p: '1' },
      technologyUsages: { u1: usage('u1', 'tech-1') }, technologyUsageOrder: ['u1'], icon: 'API',
      position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
    },
    b: { id: 'b', type: 'app', name: 'Web', parentId: 'sys', shortDescription: '', position: { x: 0, y: 0 }, size: { width: 160, height: 100 } },
    z: { id: 'z', type: 'system', name: 'Other', shortDescription: '' },
  } as Record<string, Entity>,
  connections: {
    k: {
      id: 'k', fromId: 'a', toId: 'b', label: 'calls', description: 'why', type: 'solid', kind: 'direct',
      tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'],
      technologyUsages: { u1: usage('u1', 'tech-1') }, technologyUsageOrder: ['u1'],
    },
  } as Record<string, Entity>,
  groups: {
    g: {
      id: 'g', name: 'Zone', color: '#fff', description: 'why', objectIds: ['a', 'z'], tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'],
      technologyUsages: { u1: usage('u1', 'tech-1') }, technologyUsageOrder: ['u1'],
    },
  } as Record<string, Entity>,
  domains: { d: { id: 'd', name: 'Commerce', color: '#fff', description: 'why' } } as Record<string, Entity>,
  decisionRecords: {
    r: { id: 'r', number: 1, title: 'Use ES', summary: 's', content: 'c', status: 'in-progress', updatedAt: '2026-01-01', history: [{ status: 'in-progress', date: '2026-01-01' }] },
  } as Record<string, Entity>,
})

interface World {
  ctx: AiToolCtx
  /** A colleague's edit, written the way the browser writes it. */
  colleague(coll: Coll, id: string, change: (entity: Entity) => void): Promise<void>
  colleagueDeletes(coll: Coll, id: string): Promise<void>
  /** Read from the documents, by a session of its own. */
  now(coll: Coll, id: string): Promise<Entity | undefined>
  bases: Array<Record<string, unknown>>
  /** Run while a tool waits for its merge base to be recorded. */
  duringBase: Array<() => Promise<void>>
  heads: { objects?: DocHandle<Doc>; meta?: DocHandle<Entity> }
  /** Where the user is, for `message`. */
  uiContext?: { view?: string; diagramId?: string; decisionRecordId?: string }
}

async function world(plane: Plane): Promise<World> {
  const repo = new Repo({})
  const model = seed()
  const diagram = repo.create<Entity>({
    name: 'D', type: 'container', objectIds: ['a'], connectionIds: [], groupIds: ['g'],
    layouts: { a: { position: { x: 1, y: 1 }, size: { width: 160, height: 100 } }, g: { position: { x: 5, y: 5 }, size: { width: 9, height: 9 } } },
    flows: {}, comments: {}, objectScopes: {},
  })
  const registry = repo.create<Entity>({ diagrams: { D: { id: 'D', name: 'D', type: 'container', docUrl: diagram.url, objectIds: ['a'], connectionIds: [], groupIds: ['g'] } } })
  const bases: Array<Record<string, unknown>> = []
  const duringBase: World['duringBase'] = []
  const heads: World['heads'] = {}
  const query = async (text: string, params?: unknown[]) => {
    if (text.includes('SET epoch_forward_bases')) {
      bases.push(JSON.parse(String(params![4])) as Record<string, unknown>)
      await duringBase.shift()?.()
    }
    return { rows: [], rowCount: 1 }
  }
  const db = { query, connect: async () => ({ query, release: () => {} }) } as unknown as Pool

  let rootUrl: AutomergeUrl
  let docOf: (coll: Coll) => Promise<{ change(fn: (doc: Doc) => void): void; doc(): Doc | undefined }>
  let deletes: World['colleagueDeletes']
  if (plane === 'monolith') {
    const doc = repo.create<Doc>({ ...model } as unknown as Doc)
    rootUrl = repo.create<Entity>({ modelUrl: doc.url, shardUrls: [registry.url] }).url
    docOf = async () => doc
    deletes = async (coll, id) => { doc.change((d) => { delete d[coll]![id] }) }
  } else {
    const held = plane.endsWith('held')
    const objects = repo.create<Doc>({ objects: model.objects } as unknown as Doc)
    const connections = repo.create<Doc>({ connections: model.connections } as unknown as Doc)
    const objectHead = repo.create<Doc>({ objects: held ? { a: model.objects.a! } : {}, writeBatchIds: [] } as unknown as Doc)
    const connectionHead = repo.create<Doc>({ connections: held ? { k: model.connections.k! } : {}, writeBatchIds: [] } as unknown as Doc)
    const meta = repo.create<Entity>({
      objectShardUrls: [objects.url, objectHead.url], editsObjectShardUrl: objectHead.url, editsObjectShardUrls: [objectHead.url],
      connectionShardUrls: [connections.url, connectionHead.url], editsConnectionShardUrl: connectionHead.url, editsConnectionShardUrls: [connectionHead.url],
      groups: model.groups, domains: model.domains, decisionRecords: model.decisionRecords, tagSnapshots: {},
      deletedObjectIds: [], deletedConnectionIds: [],
    })
    Object.assign(heads, { objects: objectHead, meta })
    rootUrl = repo.create<Entity>({
      modelMetaUrl: meta.url, shardUrls: [registry.url], ...(plane.startsWith('summary') ? { registrySummaryOnly: true } : {}),
    }).url
    docOf = async (coll) => (coll === 'objects' ? objectHead : coll === 'connections' ? connectionHead : meta) as never
    deletes = async (coll, id) => {
      const head = await docOf(coll)
      head.change((d) => { delete d[coll]![id] })
      if (coll !== 'objects' && coll !== 'connections') return
      meta.change((d) => { (d[coll === 'objects' ? 'deletedObjectIds' : 'deletedConnectionIds'] as string[]).push(id) })
    }
  }
  const now: World['now'] = async (coll, id) => {
    const read = await new ModelSession(repo, rootUrl).snapshot()
    return (read[coll] as Record<string, Entity>)[id]
  }
  return {
    bases,
    duringBase,
    heads,
    now,
    colleagueDeletes: deletes,
    colleague: async (coll, id, change) => {
      const handle = await docOf(coll)
      const whole = handle.doc()?.[coll]?.[id] ? undefined : await now(coll, id)
      handle.change((d) => {
        if (whole) d[coll]![id] = whole
        change(d[coll]![id]!)
      })
    },
    ctx: {
      repo, db, identity: null, workspace: { landscapeId: 'L', versionId: 'V' }, rootUrl, canWrite: true,
      orgId: 'org', userId: null, userLabel: 'AI', session: new ModelSession(repo, rootUrl),
    } as unknown as AiToolCtx,
  }
}

const addTag = (entity: Entity) => {
  (entity.tagAssignments as Entity).t2 = { tagId: 't2' };
  (entity.tagOrder as string[]).push('t2')
}
const addUsage = (entity: Entity) => {
  (entity.technologyUsages as Entity).u2 = usage('u2', 'tech-2');
  (entity.technologyUsageOrder as string[]).push('u2')
}

interface Case {
  tool: string
  coll: Coll
  id: string
  input: Entity
  colleague: (entity: Entity) => void
  both: Entity
}
const catalogCases = (['objects', 'connections', 'groups'] as const).flatMap((coll): Case[] => {
  const id = { objects: 'a', connections: 'k', groups: 'g' }[coll]
  const target = { targetKind: coll.slice(0, -1), targetId: id }
  const rename = (entity: Entity) => { entity.description = 'by a colleague' }
  return [
    { tool: 'assign_tags', coll, id, input: { ...target, tagIds: ['t9'] }, colleague: addTag,
      both: { tagAssignments: { t1: { tagId: 't1' }, t2: { tagId: 't2' }, t9: { tagId: 't9' } }, tagOrder: ['t1', 't2', 't9'] } },
    { tool: 'assign_tags', coll, id, input: { ...target, tagIds: ['t9'] }, colleague: rename,
      both: { description: 'by a colleague', tagOrder: ['t1', 't9'] } },
    { tool: 'remove_tags', coll, id, input: { ...target, tagIds: ['t1'] }, colleague: addTag,
      both: { tagAssignments: { t2: { tagId: 't2' } }, tagOrder: ['t2'] } },
    { tool: 'assign_technology', coll, id, input: { ...target, technologyId: 'tech-9' }, colleague: addUsage,
      both: { technologyUsages: { u1: expect.anything(), u2: expect.anything() }, technologyUsageOrder: ['u1', 'u2', expect.any(String)] } },
    { tool: 'assign_technology', coll, id, input: { ...target, technologyId: 'tech-9' }, colleague: rename,
      both: { description: 'by a colleague', technologyUsageOrder: ['u1', expect.any(String)] } },
    { tool: 'remove_technology', coll, id, input: { ...target, technologyId: 'tech-1' }, colleague: addUsage,
      both: { technologyUsages: { u2: usage('u2', 'tech-2') }, technologyUsageOrder: ['u2'] } },
  ]
})
const CASES: Case[] = [
  { tool: 'update_model_object', coll: 'objects', id: 'a', input: { id: 'a', name: 'By the AI' },
    colleague: (e) => { e.description = 'by a colleague' }, both: { name: 'By the AI', description: 'by a colleague' } },
  { tool: 'update_model_object', coll: 'objects', id: 'a', input: { id: 'a', properties: { ai: '1' } },
    colleague: (e) => { (e.properties as Entity).colleague = '1' }, both: { properties: { p: '1', ai: '1', colleague: '1' } } },
  { tool: 'update_model_object', coll: 'objects', id: 'a', input: { id: 'a', description: null },
    colleague: addTag, both: { tagOrder: ['t1', 't2'] } },
  { tool: 'update_connection', coll: 'connections', id: 'k', input: { id: 'k', label: 'By the AI' },
    colleague: (e) => { e.description = 'by a colleague' }, both: { label: 'By the AI', description: 'by a colleague' } },
  { tool: 'update_group', coll: 'groups', id: 'g', input: { id: 'g', name: 'By the AI' },
    colleague: (e) => { e.description = 'by a colleague' }, both: { name: 'By the AI', description: 'by a colleague' } },
  { tool: 'update_group', coll: 'groups', id: 'g', input: { id: 'g', addObjectIds: ['b'] },
    colleague: (e) => { (e.objectIds as string[]).push('sys') }, both: { objectIds: ['a', 'z', 'sys', 'b'] } },
  { tool: 'update_domain', coll: 'domains', id: 'd', input: { id: 'd', name: 'By the AI' },
    colleague: (e) => { e.description = 'by a colleague' }, both: { name: 'By the AI', description: 'by a colleague' } },
  { tool: 'update_decision_record', coll: 'decisionRecords', id: 'r', input: { id: 'r', title: 'By the AI' },
    colleague: (e) => { e.content = 'by a colleague' }, both: { title: 'By the AI', content: 'by a colleague' } },
  { tool: 'delete_model_object', coll: 'groups', id: 'g', input: { id: 'z' },
    colleague: (e) => { e.description = 'by a colleague'; (e.objectIds as string[]).push('b') }, both: { description: 'by a colleague', objectIds: ['a', 'b'] } },
  ...catalogCases,
]

const mockCatalogs = () => {
  vi.spyOn(TagRepository.prototype, 'resolveTags').mockImplementation(async (_org, ids) => ({
    resolved: ids.map((id) => ({ requestedId: id, tag: { id, value: id, color: '#fff', groupId: 'gr', groupName: 'Gr', version: 1, lifecycleStatus: 'active' } })),
    unresolvedIds: [],
  }) as never)
  vi.spyOn(TechnologyRepository.prototype, 'get').mockImplementation(async (_org, id) => ({
    technology: {
      id, scope: 'organization', lifecycleStatus: 'active',
      revision: { revision: 1, name: id, category: 'protocol', defaultRole: 'protocol', recommendedShapeTypes: ['app', 'group'], description: '' },
    },
  }) as never)
}

describe.each(PLANES)('%s: a colleague edits an element between the AI\'s read and its write', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })

  it.each(CASES.map((c, i) => [`${i + 1}. ${c.tool} on ${c.coll}`, c] as const))('%s: both changes are kept', async (_name, c) => {
    const w = await world(plane)
    await w.ctx.session.snapshot() // what the AI read
    await w.colleague(c.coll, c.id, c.colleague)
    await executeAiTool(w.ctx, c.tool, c.input)
    expect(await w.now(c.coll, c.id)).toMatchObject(c.both)
  })

  it.each(CASES.map((c, i) => [`${i + 1}. ${c.tool} on ${c.coll}`, c] as const))('%s: control, the AI reads after the colleague', async (_name, c) => {
    const w = await world(plane)
    await w.colleague(c.coll, c.id, c.colleague)
    await executeAiTool(w.ctx, c.tool, c.input)
    expect(await w.now(c.coll, c.id)).toMatchObject(c.both)
  })

  it('two tools of one step on the same object: both changes are kept', async () => {
    const w = await world(plane)
    await Promise.all([
      executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' }),
      executeAiTool(w.ctx, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t9'] }),
      executeAiTool(w.ctx, 'update_model_object', { id: 'a', status: 'down' }),
    ])
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', status: 'down', tagOrder: ['t1', 't9'] })
  })

  it('two tools of one step on the same connection: both changes are kept', async () => {
    const w = await world(plane)
    await Promise.all([
      executeAiTool(w.ctx, 'update_connection', { id: 'k', label: 'By the AI' }),
      executeAiTool(w.ctx, 'assign_tags', { targetKind: 'connection', targetId: 'k', tagIds: ['t9'] }),
    ])
    expect(await w.now('connections', 'k')).toMatchObject({ label: 'By the AI', tagOrder: ['t1', 't9'] })
  })

  it.each([
    ['objects', 'a', 'update_model_object', { id: 'a', name: 'By the AI' }],
    ['connections', 'k', 'update_connection', { id: 'k', label: 'By the AI' }],
    ['groups', 'g', 'update_group', { id: 'g', name: 'By the AI' }],
    ['domains', 'd', 'update_domain', { id: 'd', name: 'By the AI' }],
    ['decisionRecords', 'r', 'update_decision_record', { id: 'r', title: 'By the AI' }],
    ['objects', 'a', 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t9'] }],
    ['connections', 'k', 'assign_technology', { targetKind: 'connection', targetId: 'k', technologyId: 'tech-9' }],
    ['groups', 'g', 'remove_tags', { targetKind: 'group', targetId: 'g', tagIds: ['t1'] }],
  ] as const)('%s: an element a colleague deleted is not brought back, and the AI is told', async (coll, id, tool, input) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleagueDeletes(coll, id)
    await expect(executeAiTool(w.ctx, tool, input)).rejects.toThrow(/deleted/)
    expect(await w.now(coll, id)).toBeUndefined()
  })
})

/** The tools that write no element: played, so that "not touched" is not only read. */
describe.each(PLANES)('%s: the deletion tools', (plane) => {
  it.each([
    ['delete_model_object', { id: 'a' }],
    ['delete_connection', { id: 'k' }],
    ['delete_group', { id: 'g' }],
    ['delete_decision_record', { id: 'r' }],
    ['delete_diagram', { id: 'D' }],
  ] as const)('%s: what a colleague changed around it is kept', async (tool, input) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    const around = [['objects', 'b'], ['objects', 'sys'], ['connections', 'k'], ['groups', 'g'], ['domains', 'd'], ['decisionRecords', 'r']] as const
    for (const [coll, id] of around) await w.colleague(coll, id, (e) => { e.note = 'by a colleague' })
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => { (d.layouts as Record<string, Entity>).g = { position: { x: 70, y: 70 }, size: { width: 80, height: 80 } } })
    await executeAiTool(w.ctx, tool, input)
    const gone = { delete_model_object: 'k', delete_connection: 'k', delete_group: 'g', delete_decision_record: 'r', delete_diagram: '' }[tool]
    for (const [coll, id] of around) {
      if (id === gone) expect(await w.now(coll, id)).toBeUndefined()
      else expect(await w.now(coll, id)).toMatchObject({ note: 'by a colleague' })
    }
    if (tool !== 'delete_group') expect((doc.doc()!.layouts as Record<string, Entity>).g).toMatchObject({ position: { x: 70, y: 70 } })
  })

  it('a decision record a colleague approved since the AI read it is not deleted', async () => {
    const w = await world(plane)
    await executeAiTool(w.ctx, 'get_decision_record', { id: 'r' })
    await w.colleague('decisionRecords', 'r', (e) => { e.status = 'approved' })
    await expect(executeAiTool(w.ctx, 'delete_decision_record', { id: 'r' })).rejects.toThrow(/approved/)
    expect(await w.now('decisionRecords', 'r')).toMatchObject({ status: 'approved' })
  })

  it('a child a colleague added since is not orphaned: the deletion is refused', async () => {
    const w = await world(plane)
    await executeAiTool(w.ctx, 'get_model_object', { id: 'z' })
    await w.colleague('objects', 'b', (e) => { e.parentId = 'z' })
    await expect(executeAiTool(w.ctx, 'delete_model_object', { id: 'z' })).rejects.toThrow(/nested child/)
    expect(await w.now('objects', 'z')).toBeDefined()
  })

  it.each([
    ['delete_model_object', 'z'],
    ['delete_group', 'g'],
  ] as const)('%s: a connection a colleague attached to it since goes with it', async (tool, id) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('connections', 'k', (e) => { e.toId = id })
    await executeAiTool(w.ctx, tool, { id })
    expect(await w.now('connections', 'k')).toBeUndefined()
  })
})

describe('what a colleague set on a diagram', () => {
  it('a diagram a colleague deleted is not brought back, and the AI is told', async () => {
    const w = await world('monolith')
    await executeAiTool(w.ctx, 'get_diagram', { id: 'D' })
    const root = await w.ctx.repo.find<Entity>(w.ctx.rootUrl as AutomergeUrl)
    const shard = await w.ctx.repo.find<Entity>((root.doc()!.shardUrls as AutomergeUrl[])[0]!)
    shard.change((d) => { delete (d.diagrams as Record<string, Entity>).D })
    await expect(executeAiTool(w.ctx, 'update_diagram', { id: 'D', name: 'By the AI' })).rejects.toThrow(/D/)
    expect(shard.doc()!.diagrams).toEqual({})
  })

  it.each([
    ['reply_to_comment', { text: 'By the AI' }, false],
    ['resolve_comment', { reply: 'By the AI' }, true],
  ] as const)('%s: the reply a colleague added since is kept', async (tool, input, resolved) => {
    const w = await world('monolith')
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => { (d.comments as Record<string, Entity>).c = { id: 'c', text: 'why?', resolved: false, replies: [] } })
    await executeAiTool(w.ctx, 'get_diagram', { id: 'D' })
    doc.change((d) => { ((d.comments as Record<string, Entity>).c!.replies as Entity[]).push({ id: 'x', text: 'by a colleague' }) })
    await executeAiTool(w.ctx, tool, { diagramId: 'D', commentId: 'c', ...input })
    const comment = (doc.doc()!.comments as Record<string, Entity>).c!
    expect(JSON.stringify(comment)).toContain('by a colleague')
    expect(JSON.stringify(comment)).toContain('By the AI')
    expect(!!comment.resolved).toBe(resolved)
  })

  const layoutOf = async (w: World, id: string) =>
    ((await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!.doc.doc()!.layouts as Record<string, Entity>)[id]
  const resize = async (w: World, id: string, layout: Entity) => {
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => { (d.layouts as Record<string, Entity>)[id] = layout })
  }

  it('update_diagram moves an object: its size on the diagram is kept', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    await resize(w, 'a', { position: { x: 1, y: 1 }, size: { width: 400, height: 300 } })
    await executeAiTool(w.ctx, 'update_diagram', { id: 'D', placements: { a: { x: 50, y: 60 } } })
    expect(await layoutOf(w, 'a')).toEqual({ position: { x: 50, y: 60 }, size: { width: 400, height: 300 } })
  })

  it('update_diagram adds an object that is already there: its place is kept', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    await resize(w, 'a', { position: { x: 7, y: 8 }, size: { width: 400, height: 300 } })
    await executeAiTool(w.ctx, 'update_diagram', { id: 'D', addObjectIds: ['a'] })
    expect(await layoutOf(w, 'a')).toEqual({ position: { x: 7, y: 8 }, size: { width: 400, height: 300 } })
  })

  it('update_group attaches a group that is already there: its box is kept', async () => {
    const w = await world('monolith')
    await executeAiTool(w.ctx, 'update_group', { id: 'g', removeObjectIds: ['a'], addToDiagramId: 'D' })
    expect(await layoutOf(w, 'g')).toEqual({ position: { x: 5, y: 5 }, size: { width: 9, height: 9 } })
  })
})

describe.each(PLANES)('%s: a colleague changed the SAME field since the AI read it', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })

  it.each([
    ['update_model_object', 'objects', 'a', { id: 'a', name: 'By the AI', status: 'down' }, 'name'],
    ['update_connection', 'connections', 'k', { id: 'k', label: 'By the AI', status: 'down' }, 'label'],
    ['update_group', 'groups', 'g', { id: 'g', name: 'By the AI', color: '#000' }, 'name'],
    ['update_domain', 'domains', 'd', { id: 'd', name: 'By the AI', color: '#000' }, 'name'],
    ['update_decision_record', 'decisionRecords', 'r', { id: 'r', title: 'By the AI', status: 'approved' }, 'title'],
  ] as const)('%s: refused whole with the current value; repeated knowingly, it is written and says what it replaced', async (tool, coll, id, input, field) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague(coll, id, (e) => { e[field] = 'by a colleague' })
    const before = await w.now(coll, id)
    const refusal = await executeAiTool(w.ctx, tool, input).catch((error: unknown) => error)
    expect(refusal).toMatchObject({ status: 409, message: expect.stringContaining('by a colleague') })
    expect(await w.now(coll, id)).toEqual(before)
    expect(await executeAiTool(w.ctx, tool, input)).toMatchObject({ replaced: { [field]: 'by a colleague' } })
    expect(await w.now(coll, id)).toMatchObject({ [field]: 'By the AI' })
  })

  it('told to read again, the AI reads the current value, whole, and only then may replace it', async () => {
    const w = await world(plane)
    const long = `${'x'.repeat(2_500)} the end`
    await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })
    await w.colleague('objects', 'a', (e) => { e.description = long })
    const write = () => executeAiTool(w.ctx, 'update_model_object', { id: 'a', description: 'By the AI' })
    await expect(write()).rejects.toThrow(/ the end/)
    expect(await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })).toMatchObject({ object: { description: long } })
    expect(await write()).toMatchObject({ replaced: { description: long } })
  })

  it('told that the object was deleted, the AI no longer reads it', async () => {
    const w = await world(plane)
    await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })
    await w.colleagueDeletes('objects', 'a')
    await expect(executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })).rejects.toThrow(/deleted/)
    expect(JSON.stringify(await executeAiTool(w.ctx, 'get_model_object', { id: 'a' }))).toMatch(/no model object/)
  })

  it('two calls of one step on that field: the refusal of the first does not let the second through', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' })
    const calls = await Promise.allSettled(['One', 'Two'].map((name) => executeAiTool(w.ctx, 'update_model_object', { id: 'a', name })))
    expect(calls.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'by a colleague' })
  })

  it('a read running while the AI writes does not make its own write a conflict', async () => {
    const w = await world(plane)
    await executeAiTool(w.ctx, 'update_model_object', { id: 'z', name: 'Else' })
    const { session } = w.ctx
    const { epoch } = session
    const answer = await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'One' })
    await session.snapshot()
    await session.noteShown(epoch, answer) // the late end of a read begun before
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'Two' })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'Two' })
  })

  it('the same value on both sides is no conflict', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'a', (e) => { e.name = 'Same' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'Same', status: 'down' })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'Same', status: 'down' })
  })

  it('seen after the AI wrote something else in the same turn: still refused', async () => {
    const w = await world(plane)
    await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'z', name: 'Else' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', status: 'down' })
    await executeAiTool(w.ctx, 'get_model_object', { id: 'z' }) // another object: shows nothing of this one
    await expect(executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })).rejects.toThrow(/by a colleague/)
    // Read again, the new value is known.
    await executeAiTool(w.ctx, 'get_model_object', { id: 'a' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', status: 'down' })
  })

  it('what the AI itself wrote in the turn is no conflict', async () => {
    const w = await world(plane)
    const target = { targetKind: 'object', targetId: 'a' }
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'One' })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'Two' })
    await executeAiTool(w.ctx, 'assign_tags', { ...target, tagIds: ['t9'] })
    await executeAiTool(w.ctx, 'remove_tags', { ...target, tagIds: ['t9'] })
    await executeAiTool(w.ctx, 'assign_technology', { ...target, technologyId: 'tech-9' })
    await executeAiTool(w.ctx, 'assign_technology', { ...target, technologyId: 'tech-9', notes: 'n' })
    await executeAiTool(w.ctx, 'remove_technology', { ...target, technologyId: 'tech-9' })
    await executeAiTool(w.ctx, 'update_group', { id: 'g', addObjectIds: ['b'] })
    await executeAiTool(w.ctx, 'update_group', { id: 'g', removeObjectIds: ['b'] })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'Two', tagOrder: ['t1'], technologyUsageOrder: ['u1'] })
    expect(await w.now('groups', 'g')).toMatchObject({ objectIds: ['a', 'z'] })
  })

  it('a caller whose read is not known (REST, MCP: a session per call) is told what it replaced', async () => {
    const w = await world(plane)
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' })
    expect(await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' }))
      .toMatchObject({ replaced: { name: 'by a colleague' } })
  })

  it('a technology removed with the note a colleague left on it: the note is given back', async () => {
    const w = await world(plane)
    await w.colleague('objects', 'a', (e) => { ((e.technologyUsages as Record<string, Entity>).u1!).notes = 'by a colleague' })
    expect(await executeAiTool(w.ctx, 'remove_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-1' }))
      .toMatchObject({ replaced: { 'technologyUsages.u1': { notes: 'by a colleague' } } })
  })

  it('a member and a technology note a colleague changed: refused, nothing written', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('groups', 'g', (e) => { (e.objectIds as string[]).push('b') })
    await expect(executeAiTool(w.ctx, 'update_group', { id: 'g', removeObjectIds: ['b'], name: 'X' })).rejects.toThrow(/objectIds/)
    expect(await w.now('groups', 'g')).toMatchObject({ name: 'Zone', objectIds: ['a', 'z', 'b'] })
    await w.colleague('objects', 'a', (e) => { ((e.technologyUsages as Record<string, Entity>).u1!).notes = 'by a colleague' })
    await expect(executeAiTool(w.ctx, 'remove_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-1' })).rejects.toThrow(/by a colleague/)
    expect(await w.now('objects', 'a')).toMatchObject({ technologyUsageOrder: ['u1'] })
  })
})

describe('summary: the merge base is the value the write is made from', () => {
  it('a colleague edits during the wait for the base: recorded again, exactly, and both changes are kept', async () => {
    const w = await world('summary')
    const { objects: head } = w.heads
    // In the base shard, so that the head still lacks the object.
    const shard = await w.ctx.repo.find<Doc>((w.heads.meta!.doc()!.objectShardUrls as AutomergeUrl[])[0]!)
    w.duringBase.push(async () => { shard.change((d) => { d.objects!.a!.description = 'by a colleague' }) })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(w.bases).toHaveLength(2)
    expect(w.bases[1]).toEqual({ a: { ...seed().objects.a, description: 'by a colleague' } })
    expect(head!.doc()!.objects!.a).toEqual({ ...seed().objects.a, name: 'By the AI', description: 'by a colleague' })
  })

  it('a colleague writes the object into the head during the wait: changed in place there', async () => {
    const w = await world('summary')
    w.duringBase.push(() => w.colleague('objects', 'a', (e) => { e.description = 'by a colleague' }))
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(w.bases).toHaveLength(1)
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', description: 'by a colleague' })
  })

  it('a colleague changes the same field, or deletes the object, during the wait: refused', async () => {
    const w = await world('summary')
    w.duringBase.push(() => w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' }))
    await expect(executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })).rejects.toThrow(/by a colleague/)
    w.duringBase.push(() => w.colleagueDeletes('objects', 'b'))
    await expect(executeAiTool(w.ctx, 'update_model_object', { id: 'b', name: 'By the AI' })).rejects.toThrow(/deleted/)
    expect(w.heads.objects!.doc()!.objects!.b).toBeUndefined()
  })

  it('a value that never stops moving: refused after a few tries, nothing written', async () => {
    const w = await world('summary')
    const shard = await w.ctx.repo.find<Doc>((w.heads.meta!.doc()!.objectShardUrls as AutomergeUrl[])[0]!)
    for (let i = 0; i < 9; i += 1) w.duringBase.push(async () => { shard.change((d) => { d.objects!.a!.description = `v${i}` }) })
    await expect(executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })).rejects.toMatchObject({ status: 409 })
    expect(w.heads.objects!.doc()!.objects!.a).toBeUndefined()
  })

  it('the model is replaced by its next epoch during the wait: the write goes into that one', async () => {
    const w = await world('summary')
    const root = await w.ctx.repo.find<Entity>(w.ctx.rootUrl as AutomergeUrl)
    const old = w.heads.objects!
    const repo = w.ctx.repo as Repo
    const next = repo.create<Doc>({ objects: {}, writeBatchIds: [] } as unknown as Doc)
    const { objectShardUrls } = w.heads.meta!.doc() as { objectShardUrls: string[] }
    const meta = repo.create<Entity>({
      ...structuredClone(w.heads.meta!.doc()!), objectShardUrls: [objectShardUrls[0]!, next.url], editsObjectShardUrl: next.url, editsObjectShardUrls: [next.url],
    })
    w.duringBase.push(async () => { root.change((r) => { r.modelMetaUrl = meta.url }) })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(old.doc()!.objects!.a).toBeUndefined()
    expect(next.doc()!.objects!.a).toMatchObject({ name: 'By the AI' })
  })

  it('the head leaves memory during the wait: the write goes to the one in use', async () => {
    const w = await world('summary')
    const { documentId, url } = w.heads.objects!
    const bytes = await w.ctx.repo.export(documentId)
    w.duringBase.push(async () => {
      await (w.ctx.repo as Repo).removeFromCache(documentId)
      ;(w.ctx.repo as Repo).import<Doc>(bytes!, { docId: documentId })
    })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect((await w.ctx.repo.find<Doc>(url)).doc()!.objects!.a).toMatchObject({ name: 'By the AI' })
  })
})

describe('how the change is written', () => {
  it.each(['ordinary, held', 'summary, held'] as const)('%s: an edit made offline by a colleague on the held element merges with the AI\'s', async (plane) => {
    const w = await world(plane)
    const head = w.heads.objects!
    const before = A.clone(head.doc()! as A.Doc<Doc>)
    const offline = A.change(before, (d) => {
      d.objects!.a!.description = 'by a colleague'
      ;(d.objects!.a!.tagOrder as string[]).push('t2')
    })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    head.update((doc) => A.merge(doc, offline))
    expect(A.getConflicts(head.doc()!.objects!, 'a')).toBeUndefined()
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', description: 'by a colleague', tagOrder: ['t1', 't2'] })
  })

  it('ordinary, full head: an update goes into it, where a late edit of a colleague lands too', async () => {
    const w = await world('ordinary')
    const head = w.heads.objects!
    head.change((d) => { for (let i = 0; i < OVERLAY_SEGMENT_SIZE; i += 1) d.objects![`f${i}`] = { id: `f${i}` } })
    await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(w.heads.meta!.doc()!.editsObjectShardUrl).toBe(head.url)
    expect(head.doc()!.objects!.a).toMatchObject({ name: 'By the AI' })
    expect(w.bases).toEqual([])
  })

  it('lists: only the elements that differ are touched', () => {
    const touched: unknown[][] = []
    const list = ['a', 'b', 'c', 'd']
    const live = Object.assign([...list], { splice: (...args: Parameters<unknown[]['splice']>) => { touched.push(args); return Array.prototype.splice.apply(live, args) } })
    patchInPlace({ list: live }, { list }, { list: ['a', 'c', 'x', 'd'] })
    expect([...live]).toEqual(['a', 'c', 'x', 'd'])
    expect(touched).toEqual([[1, 1], [2, 0, 'x']])
  })
})

describe('the same field of a diagram', () => {
  it('name, place and scope a colleague changed: refused with nothing written, then written knowingly', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => {
      d.name = 'by a colleague'
      ;(d.layouts as Record<string, Entity>).a!.position = { x: 9, y: 9 }
      ;(d.objectScopes as Entity).a = 'external'
    })
    const before = structuredClone(doc.doc())
    const calls = [
      ['update_diagram', { id: 'D', name: 'By the AI', addObjectIds: ['b'] }, 'name'],
      ['update_diagram', { id: 'D', placements: { a: { x: 50, y: 60 } }, description: 'x' }, 'position.a.x'],
      ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'internal' }, 'scope.a'],
    ] as const
    for (const [tool, input, field] of calls) await expect(executeAiTool(w.ctx, tool, input)).rejects.toThrow(field)
    expect(doc.doc()).toEqual(before)
    expect(JSON.stringify(await executeAiTool(w.ctx, 'get_diagram', { id: 'D' }))).toContain('by a colleague')
    for (const [tool, input] of calls) expect(await executeAiTool(w.ctx, tool, input)).toHaveProperty('replaced')
    expect(doc.doc()).toMatchObject({ name: 'By the AI', layouts: { a: { position: { x: 50, y: 60 } } }, objectScopes: { a: 'internal' } })
  })
})

const relayWaits: Array<() => Promise<void>> = []
vi.mock('../../syncCells/aiToolCallRelay.js', async (original) => ({
  ...await original<object>(),
  relayPlacedAiToolCall: async () => { await relayWaits.shift()?.(); return { kind: 'local', reason: 'owner' } },
}))

/** Each one kills a mutant of the first version, or was red on it. */
describe.each(PLANES)('%s: what the AI was really shown', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  const run = (w: World, tool: string, input: Entity) => executeAiTool(w.ctx, tool, input)

  it.each([
    ['its parent', 'get_model_object', { id: 'sys' }],
    ['the diagram it is on', 'get_diagram', { id: 'D' }],
    ['a list that cuts it', 'list_model_objects', {}],
  ] as const)('the AI reads %s: a description it was not shown is not overwritten', async (_name, tool, input) => {
    const w = await world(plane)
    await run(w, 'get_model_object', { id: 'a' })
    const long = `${'x'.repeat(1_500)} the end`
    await w.colleague('objects', 'a', (e) => { e.description = long })
    await run(w, 'update_model_object', { id: 'z', name: 'Else' })
    expect(JSON.stringify(await run(w, tool, input))).not.toContain('the end')
    await expect(run(w, 'update_model_object', { id: 'a', description: 'By the AI' })).rejects.toThrow(/same field/)
    expect(await w.now('objects', 'a')).toMatchObject({ description: long })
  })

  it('a list shows the name: the AI may change it, not the rest', async () => {
    const w = await world(plane)
    await run(w, 'get_model_object', { id: 'a' })
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague'; (e.properties as Entity).p = '2' })
    await run(w, 'update_model_object', { id: 'z', name: 'Else' })
    await run(w, 'list_model_objects', {})
    await expect(run(w, 'update_model_object', { id: 'a', properties: { p: '3' } })).rejects.toThrow(/properties\.p/)
    await run(w, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', properties: { p: '2' } })
  })

  it('read again after a colleague cleared a field: the AI may set it', async () => {
    const w = await world(plane)
    await run(w, 'get_model_object', { id: 'a' })
    await w.colleague('objects', 'a', (e) => { delete e.description })
    await run(w, 'update_model_object', { id: 'z', name: 'Else' })
    await run(w, 'get_model_object', { id: 'a' })
    await run(w, 'update_model_object', { id: 'a', description: 'By the AI' })
    expect(await w.now('objects', 'a')).toMatchObject({ description: 'By the AI' })
  })

  it('two calls of one step, the second waits longer for its route: neither overwrites the colleague', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' })
    Object.assign(w.ctx, { relay: { calls: 'writes', ownership: () => undefined } })
    let refused!: () => void
    const first = new Promise<void>((resolve) => { refused = resolve })
    relayWaits.push(async () => {}, () => first)
    const calls = await Promise.allSettled([
      run(w, 'update_model_object', { id: 'a', name: 'One' }).finally(() => refused()),
      run(w, 'update_model_object', { id: 'a', name: 'Two' }),
    ])
    expect(calls.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'by a colleague' })
  })

  it('a read of the same step: the AI chose its write before seeing the answer, so it is refused', async () => {
    const w = await world(plane)
    await run(w, 'get_model_object', { id: 'a' })
    await w.colleague('objects', 'a', (e) => { e.name = 'by a colleague' })
    await run(w, 'update_model_object', { id: 'z', name: 'Else' })
    Object.assign(w.ctx, { relay: { calls: 'writes', ownership: () => undefined } })
    let seen!: () => void
    const read = new Promise<void>((resolve) => { seen = resolve })
    relayWaits.push(() => read)
    const calls = await Promise.allSettled([
      run(w, 'update_model_object', { id: 'a', name: 'By the AI' }),
      run(w, 'get_model_object', { id: 'a' }).finally(() => seen()),
    ])
    expect(calls.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'by a colleague' })
    await run(w, 'update_model_object', { id: 'a', name: 'By the AI' }) // the next step has seen it
  })

  it.each([
    ['domains', 'd', 'update_domain', { id: 'd', description: 'By the AI' }, (e: Entity) => { e.description = 'y'.repeat(3_000) }],
    ['groups', 'g', 'update_group', { id: 'g', description: 'By the AI' }, (e: Entity) => { e.description = 'y'.repeat(3_000) }],
    ['groups', 'g', 'update_group', { id: 'g', addObjectIds: ['z'] },
      (e: Entity) => { (e.objectIds as string[]).splice(1, 1, ...Array.from({ length: 400 }, (_, i) => `member-${i}`)) }],
  ] as const)('%s %s, %s: a long value no read tool returns whole is refused once, not for ever', async (coll, id, tool, input, colleague) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague(coll, id, colleague)
    await expect(run(w, tool, input)).rejects.toThrow(/same field/)
    await run(w, tool, input)
  })

  it.each([
    ['create_model_object', 'objects', { type: 'system', name: 'New', description: 'mine' }, 'update_model_object'],
    ['create_connection', 'connections', { fromId: 'a', toId: 'z', label: 'new', description: 'mine' }, 'update_connection'],
    ['create_group', 'groups', { name: 'New', description: 'mine' }, 'update_group'],
    ['create_domain', 'domains', { name: 'New', description: 'mine' }, 'update_domain'],
  ] as const)('%s, then a colleague edits it: the AI does not overwrite that either', async (create, coll, input, update) => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    const id = (JSON.stringify(await run(w, create, input)).match(/"id":"([^"]+)"/))![1]!
    await w.colleague(coll, id, (e) => { e.description = 'by a colleague' })
    await expect(run(w, update, { id, description: 'By the AI' })).rejects.toThrow(/by a colleague/)
  })

  it('refused, then changed again by the colleague: refused again; what the AI wrote, changed by the colleague: refused', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    for (const [name, colleague] of [['AI', 'v1'], ['AI', 'v2']] as const) {
      await w.colleague('objects', 'a', (e) => { e.name = colleague })
      await expect(run(w, 'update_model_object', { id: 'a', name })).rejects.toThrow(colleague)
    }
    await run(w, 'update_model_object', { id: 'a', name: 'AI' })
    await w.colleague('objects', 'a', (e) => { e.name = 'v3' })
    await expect(run(w, 'update_model_object', { id: 'a', name: 'AI two' })).rejects.toThrow('v3')
  })

  it('a member the colleague removed is not put back by an AI that still sees it there', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('groups', 'g', (e) => { (e.objectIds as string[]).splice(1, 1) })
    await expect(run(w, 'update_group', { id: 'g', addObjectIds: ['z'] })).rejects.toThrow(/objectIds/)
    expect(await w.now('groups', 'g')).toMatchObject({ objectIds: ['a'] })
  })

  it('a child the colleague moved out is not deleted with its old parent', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'b', (e) => { e.parentId = 'z' })
    await run(w, 'delete_model_object', { id: 'sys', deleteChildren: true })
    expect(await w.now('objects', 'b')).toMatchObject({ id: 'b' })
  })

  it('what the element is NOW decides: a change it no longer allows is refused, nothing written', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'z', (e) => { e.type = 'actor' })
    await expect(run(w, 'assign_technology', { targetKind: 'object', targetId: 'z', technologyId: 'tech-9' })).rejects.toThrow(/actor/)
    await w.colleague('connections', 'k', (e) => { e.toId = 'z' })
    await expect(run(w, 'update_connection', { id: 'k', fromId: 'z' })).rejects.toThrow(/must differ/)
    expect(await w.now('connections', 'k')).toMatchObject({ fromId: 'a', toId: 'z' })
  })
})

describe('which copy is written, and how', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  const run = (w: World, tool: string, input: Entity) => executeAiTool(w.ctx, tool, input)
  const create = (w: World, doc: Entity) => (w.ctx.repo as unknown as Repo).create<Doc>(doc as unknown as Doc)

  it.each(['ordinary, held', 'summary, held'] as const)('%s: a property a colleague added offline merges with the AI\'s', async (plane) => {
    const w = await world(plane)
    const head = w.heads.objects!
    const offline = A.change(A.clone(head.doc()! as A.Doc<Doc>), (d) => { (d.objects!.a!.properties as Entity).colleague = '1' })
    await run(w, 'update_model_object', { id: 'a', properties: { ai: '1' } })
    head.update((doc) => A.merge(doc, offline))
    expect(await w.now('objects', 'a')).toMatchObject({ properties: { p: '1', ai: '1', colleague: '1' } })
  })

  it('a member a colleague added offline merges with the removal of a deleted object', async () => {
    const w = await world('ordinary')
    const meta = w.heads.meta!
    const offline = A.change(A.clone(meta.doc()! as A.Doc<Entity>), (d) => { ((d.groups as Record<string, Entity>).g!.objectIds as string[]).push('b') })
    await run(w, 'delete_model_object', { id: 'z' })
    meta.update((doc) => A.merge(doc, offline))
    expect(await w.now('groups', 'g')).toMatchObject({ objectIds: ['a', 'b'] })
  })

  it('base shards that overlap: the last one is the value the AI changes', async () => {
    const w = await world('ordinary')
    const newer = create(w, { objects: { a: { ...seed().objects.a, description: 'newer shard' } } })
    w.heads.meta!.change((m) => { (m.objectShardUrls as string[]).splice(1, 0, newer.url) })
    await run(w, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI', description: 'newer shard' })
  })

  it('a decision record held by a shard: both changes kept; its tombstone: not brought back', async () => {
    const w = await world('ordinary')
    const shard = create(w, { decisionRecords: { q: { id: 'q', number: 2, title: 't', status: 'in-progress', content: 'c', history: [] } } })
    w.heads.meta!.change((m) => { m.decisionRecordShardUrls = [shard.url]; m.deletedDecisionRecordIds = [] })
    await w.ctx.session.snapshot()
    shard.change((d) => { d.decisionRecords!.q!.content = 'by a colleague' })
    await run(w, 'update_decision_record', { id: 'q', title: 'By the AI' })
    expect(await w.now('decisionRecords', 'q')).toMatchObject({ title: 'By the AI', content: 'by a colleague' })
    await w.ctx.session.snapshot()
    w.heads.meta!.change((m) => { (m.deletedDecisionRecordIds as string[]).push('q') })
    await expect(run(w, 'update_decision_record', { id: 'q', title: 'Two' })).rejects.toThrow(/deleted/)
  })

  it('summary: the head rotates during the wait: the new head gets its base too', async () => {
    const w = await world('summary')
    w.duringBase.push(async () => {
      const next = create(w, { objects: {}, writeBatchIds: [] })
      w.heads.meta!.change((m) => {
        ;(m.objectShardUrls as string[]).push(next.url);
        (m.editsObjectShardUrls as string[]).push(next.url)
        m.editsObjectShardUrl = next.url
      })
    })
    await run(w, 'update_model_object', { id: 'a', name: 'By the AI' })
    expect(w.bases).toHaveLength(2)
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'By the AI' })
  })

  it('summary: a head that declares forwarded ids only gets the id of the AI\'s write; one that declares none gets none', async () => {
    for (const [ids, expected] of [[{ forwardedBatchIds: ['x'] }, 2], [{}, 0]] as const) {
      const w = await world('summary')
      w.heads.objects!.change((d) => { delete (d as Entity).writeBatchIds; Object.assign(d, structuredClone(ids)) })
      await run(w, 'update_model_object', { id: 'a', name: 'By the AI' })
      expect(((w.heads.objects!.doc() as Entity).forwardedBatchIds as string[] | undefined) ?? []).toHaveLength(expected)
    }
  })

  it('the rules of an element still hold on an update: structure, shapes a technology is for', async () => {
    const w = await world('monolith')
    await expect(run(w, 'update_model_object', { id: 'sys', parentId: 'a' })).rejects.toThrow()
    await w.ctx.session.snapshot()
    await w.colleague('objects', 'b', (e) => { e.type = 'component' }) // fits an app, not a system
    await expect(run(w, 'update_model_object', { id: 'b', parentId: 'z' })).rejects.toThrow(/component/)
    await expect(run(w, 'assign_technology', { targetKind: 'object', targetId: 'sys', technologyId: 'tech-9' })).rejects.toThrow()
    expect(await w.now('objects', 'sys')).toEqual(seed().objects.sys)
  })

  it('a tag assigned again keeps what its assignment holds; a refused assignment leaves no tag copy', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', (e) => { ((e.tagAssignments as Record<string, Entity>).t1!).note = 'by a colleague' })
    await run(w, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t1', 't9'] })
    expect(await w.now('objects', 'a')).toMatchObject({ tagAssignments: { t1: { note: 'by a colleague' }, t9: { tagId: 't9' } } })
    await w.ctx.session.snapshot()
    await w.colleagueDeletes('objects', 'a')
    await expect(run(w, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t8'] })).rejects.toThrow(/deleted since/)
    expect((await new ModelSession(w.ctx.repo, w.ctx.rootUrl).snapshot()).tagSnapshots).not.toHaveProperty('t8')
  })

  it('the date a colleague\'s edit left on a decision record is no conflict', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    await w.colleague('decisionRecords', 'r', (e) => { e.content = 'by a colleague'; e.updatedAt = '2026-02-02' })
    await run(w, 'update_decision_record', { id: 'r', title: 'By the AI' })
    expect(await w.now('decisionRecords', 'r')).toMatchObject({ title: 'By the AI', content: 'by a colleague' })
  })

  it('objects the AI put on a diagram, took off or created there: it may place them, not what a colleague moved', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    const place = (id: string, x: number) => run(w, 'update_diagram', { id: 'D', placements: { [id]: { x, y: 0 } } })
    await run(w, 'update_diagram', { id: 'D', addObjectIds: ['z'] })
    await place('z', 10)
    await run(w, 'update_diagram', { id: 'D', removeObjectIds: ['a'] })
    await run(w, 'update_diagram', { id: 'D', addObjectIds: ['a'], placements: { a: { x: 20, y: 0 } } })
    const { created } = await run(w, 'create_model_object', { type: 'system', name: 'New', addToDiagramId: 'D' }) as { created: { id: string } }
    await place(created.id, 30)
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    for (const id of ['z', 'a', created.id]) {
      doc.change((d) => { (d.layouts as Record<string, Entity>)[id]!.position = { x: 99, y: 99 } })
      await expect(place(id, 40)).rejects.toThrow(/same field/)
    }
  })

  it('a diagram the AI created and a colleague renamed: the AI does not rename it over that', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    const id = (JSON.stringify(await run(w, 'create_diagram', { name: 'New', type: 'context', objectIds: ['z'] })).match(/"id":"([^"]+)"/))![1]!
    await run(w, 'update_diagram', { id, placements: { z: { x: 5, y: 5 } } })
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, id))!
    doc.change((d) => { d.name = 'by a colleague' })
    await expect(run(w, 'update_diagram', { id, name: 'By the AI' })).rejects.toThrow(/by a colleague/)
  })

  it('a diagram the AI changes twice in a turn: no conflict with itself', async () => {
    const w = await world('monolith')
    await run(w, 'update_diagram', { id: 'D', name: 'One', placements: { a: { x: 5, y: 5 } } })
    await run(w, 'update_diagram', { id: 'D', name: 'Two', placements: { a: { x: 6, y: 6 } } })
    await run(w, 'set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' })
    await run(w, 'set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: null })
    expect((await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!.doc.doc()).toMatchObject({ name: 'Two', layouts: { a: { position: { x: 6, y: 6 } } } })
  })

  it('update_diagram removes an object: a connection a colleague just drew to it goes with it', async () => {
    const w = await world('monolith')
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => { (d.objectIds as string[]).push('b') })
    await w.ctx.session.snapshot()
    doc.change((d) => { (d.connectionIds as string[]).push('k') })
    await run(w, 'update_diagram', { id: 'D', removeObjectIds: ['a'] })
    expect(doc.doc()!.connectionIds).toEqual([])
  })

  it('a diagram: read again, its new name is known, a position is not', async () => {
    const w = await world('monolith')
    await run(w, 'get_diagram', { id: 'D' })
    const { doc } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    doc.change((d) => { d.name = 'by a colleague'; (d.layouts as Record<string, Entity>).a!.position = { x: 9, y: 9 } })
    await run(w, 'update_model_object', { id: 'z', name: 'Else' })
    await run(w, 'get_diagram', { id: 'D' })
    await expect(run(w, 'update_diagram', { id: 'D', placements: { a: { x: 5, y: 5 } } })).rejects.toThrow(/position\.a/)
    await run(w, 'update_diagram', { id: 'D', name: 'By the AI' })
    expect(doc.doc()!.name).toBe('By the AI')
  })
})

/**
 * A conversation: the browser posts every message to a NEW server session,
 * while the AI still holds what it read in an earlier message. Played through
 * the real loop (`runAgentSequence`), the model being a script.
 */
type Call = readonly [tool: string, input: Entity]
interface Said { tool: string; output: Entity }

async function message(w: World, calls: readonly Call[]): Promise<Said[]> {
  w.ctx.session = new ModelSession(w.ctx.repo, w.ctx.rootUrl)
  const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } }
  const answers = [
    ...calls.map(([toolName, input], i) => ({
      content: [{ type: 'tool-call', toolCallId: `c${i}`, toolName, input: JSON.stringify(input) }], finishReason: { unified: 'tool-calls' }, usage, warnings: [],
    })),
    { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop' }, usage, warnings: [] },
  ]
  const { steps } = await runAgentSequence({
    ctx: w.ctx, cfg: { provider: 'openai-compatible', model: 'mock', baseUrl: null, apiKey: null }, prompt: 'go', maxSteps: 50,
    model: new MockLanguageModelV3({ doGenerate: answers as never }),
    ...(w.uiContext ? { uiContext: w.uiContext } : {}),
  })
  return steps.flatMap((step) => step.toolResults.map(({ toolName, output }) => ({ tool: toolName, output: output as Entity })))
}

const FIELDS = [
  ['objects', 'a', 'description', 'update_model_object', ['get_model_object', { id: 'a' }]],
  ['connections', 'k', 'description', 'update_connection', ['get_connection', { id: 'k' }]],
  ['groups', 'g', 'description', 'update_group', ['list_groups', {}]],
  ['domains', 'd', 'description', 'update_domain', ['list_domains', {}]],
  ['decisionRecords', 'r', 'content', 'update_decision_record', ['get_decision_record', { id: 'r' }]],
] as const

describe.each(PLANES)('%s: a conversation of several messages', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })

  it.each(FIELDS)('%s: read in message 1, changed by a colleague, written in message 2: refused once with her value', async (coll, id, field, tool, read) => {
    const w = await world(plane)
    await message(w, [read])
    await w.colleague(coll, id, (e) => { e[field] = 'by a colleague' })
    const write = [tool, { id, [field]: 'By the AI' }] as const
    expect(await message(w, [write])).toMatchObject([{ output: { error: expect.stringContaining('by a colleague') } }])
    expect(await w.now(coll, id)).toMatchObject({ [field]: 'by a colleague' })
    // Told in one message and repeated in it: a choice. Never a loop.
    expect(await message(w, [write, write])).toMatchObject([
      { output: { error: expect.stringContaining('by a colleague') } }, { output: { replaced: { [field]: 'by a colleague' } } },
    ])
    expect(await w.now(coll, id)).toMatchObject({ [field]: 'By the AI' })
  })

  it.each(FIELDS)('%s: a field the colleague CLEARED between two messages: refused, and said to have no value', async (coll, id, field, tool, read) => {
    const w = await world(plane)
    await message(w, [read])
    await w.colleague(coll, id, (e) => { delete e[field] })
    const write = [tool, { id, [field]: 'By the AI' }] as const
    const [first, second] = await message(w, [write, write])
    expect(first).toMatchObject({ output: { error: expect.stringMatching(/no value/) } })
    expect(second!.output).toMatchObject({ replaced: { [field]: null } })
    expect(await w.now(coll, id)).toMatchObject({ [field]: 'By the AI' })
  })

  it('a tag, a technology, a member and a property the colleague took off: not put back unasked', async () => {
    const calls = [
      ['objects', 'a', ['assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t1', 't9'] }], (e: Entity) => { delete (e.tagAssignments as Entity).t1; e.tagOrder = [] }],
      ['objects', 'a', ['assign_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-1' }], (e: Entity) => { delete (e.technologyUsages as Entity).u1; e.technologyUsageOrder = [] }],
      ['objects', 'a', ['update_model_object', { id: 'a', properties: { p: '1' } }], (e: Entity) => { delete (e.properties as Entity).p }],
      ['groups', 'g', ['update_group', { id: 'g', addObjectIds: ['a', 'z', 'b'] }], (e: Entity) => { (e.objectIds as string[]).splice(1, 1) }],
    ] as const
    for (const [coll, id, call, colleague] of calls) {
      const w = await world(plane)
      await w.colleague(coll, id, colleague)
      const before = await w.now(coll, id)
      expect(await message(w, [call]), call[0]).toMatchObject([{ output: { error: expect.any(String) } }])
      expect(await w.now(coll, id)).toEqual(before)
      const [, again] = await message(w, [call, call])
      expect(again!.output.error, call[0]).toBeUndefined()
      expect(again!.output.replaced, call[0]).toBeDefined()
    }
  })

  it('the refusal names only the field that moved, not the others of the call', async () => {
    const w = await world(plane)
    const said = await message(w, [['list_groups', {}], ['update_group', { id: 'g', name: 'One', addObjectIds: ['b'] }], ['update_group', { id: 'g', name: 'One', addObjectIds: ['b'] }]])
    expect(said.at(-1)!.output.error).toBeUndefined()
    await w.colleague('groups', 'g', (e) => { e.name = 'by a colleague' })
    const refusal = await executeAiTool(w.ctx, 'update_group', { id: 'g', name: 'Two', addObjectIds: ['sys'] }).catch((error: Error) => error.message)
    expect(refusal).toMatch(/by a colleague/)
    expect(refusal).not.toMatch(/objectIds/)
  })

  it('the artwork a colleague chose under the same icon name: refused, and `replaced` tells it', async () => {
    const w = await world(plane)
    await message(w, [['get_model_object', { id: 'a' }]])
    await w.colleague('objects', 'a', (e) => { e.iconAssignment = { source: 'technology', technologyUsageId: 'u1' } })
    const write = ['update_model_object', { id: 'a', icon: 'API' }] as const
    const [first, second] = await message(w, [write, write])
    expect(first).toMatchObject({ output: { error: expect.stringContaining('technologyUsageId') } })
    expect(second).toMatchObject({ output: { replaced: { 'iconAssignment.technologyUsageId': 'u1' } } })
  })

  it.each(['constructor', 'toString'])('a property named %s is a property like any other', async (key) => {
    const w = await world(plane)
    const write = ['update_model_object', { id: 'a', properties: { [key]: 'v' } }] as const
    const said = await message(w, [write, write])
    expect(said[1]!.output).toMatchObject({ replaced: { [`properties.${key}`]: null } })
    expect((await w.now('objects', 'a'))!.properties).toEqual({ p: '1', [key]: 'v' })
    expect(await executeAiTool({ ...w.ctx, session: new ModelSession(w.ctx.repo, w.ctx.rootUrl) }, 'update_model_object', { id: 'b', properties: { [key]: 'v' } })).toBeDefined()
  })

  it('an empty label, which a list shows as nothing, is known after that list', async () => {
    const w = await world(plane)
    const said = await message(w, [['list_model_objects', {}], ['update_model_object', { id: 'b', shortDescription: 'x' }]])
    expect(said[1]!.output.error).toBeUndefined()
  })

  it('a group renamed: its members, held twice or not at all, are neither asked about nor touched', async () => {
    for (const objectIds of [['a', 'a', 'z'], undefined]) {
      const w = await world(plane)
      await w.colleague('groups', 'g', (e) => { if (objectIds) e.objectIds = objectIds; else delete e.objectIds })
      const said = await message(w, [['list_groups', {}], ['update_group', { id: 'g', name: 'X' }]])
      expect(said[1]!.output.error).toBeUndefined()
      expect((await w.now('groups', 'g'))!.objectIds).toEqual(objectIds)
    }
  })

  it('told once, changed again by the colleague, repeated: refused again with the newer value', async () => {
    const w = await world(plane)
    const write = ['update_model_object', { id: 'a', name: 'By the AI' }] as const
    await message(w, [write])
    await w.colleague('objects', 'a', (e) => { e.name = 'v2' })
    expect(await message(w, [write])).toMatchObject([{ output: { error: expect.stringContaining('v2') } }])
    expect(await w.now('objects', 'a')).toMatchObject({ name: 'v2' })
  })

  it.each([
    ['list_model_objects', {}, 'update_model_object', { id: 'a', name: 'X', status: 'down', description: 'x', domainId: 'd' }],
    ['get_model_object', { id: 'a' }, 'update_model_object', { id: 'a', name: 'X', properties: { q: '1' }, shortDescription: 'x' }],
    ['search_model', { q: 'API' }, 'update_model_object', { id: 'a', name: 'X' }],
    ['list_model_objects', {}, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t9'] }],
    ['list_model_objects', {}, 'remove_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t1'] }],
    ['get_model_object', { id: 'a' }, 'remove_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-1' }],
    ['get_model_object', { id: 'a' }, 'assign_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-9' }],
    ['list_connections', {}, 'update_connection', { id: 'k', label: 'X', description: 'x', status: 'down' }],
    ['get_connection', { id: 'k' }, 'assign_technology', { targetKind: 'connection', targetId: 'k', technologyId: 'tech-9' }],
    ['list_groups', {}, 'update_group', { id: 'g', name: 'X', description: 'x', color: '#000' }],
    ['list_domains', {}, 'update_domain', { id: 'd', name: 'X', description: 'x', color: '#000' }],
    ['get_decision_record', { id: 'r' }, 'update_decision_record', { id: 'r', title: 'X', content: 'x', status: 'approved' }],
    ['get_diagram', { id: 'D' }, 'update_diagram', { id: 'D', name: 'X', description: 'x', addObjectIds: ['z'], placements: { z: { x: 1, y: 1 } } }],
    ['get_diagram', { id: 'D' }, 'set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
    ['list_diagrams', {}, 'update_diagram', { id: 'D', name: 'X' }],
  ] as const)('read in the same message with %s, then %s %s: written at once, no extra call', async (read, input, tool, change) => {
    const w = await world(plane)
    const [, written] = await message(w, [[read, input], [tool, change]])
    expect(written!.output.error).toBeUndefined()
  })

  it('every update tool on what was not read in the message: refused at most once', async () => {
    const target = { targetKind: 'object', targetId: 'a' }
    const calls: Call[] = [
      ['update_model_object', { id: 'a', name: 'X', description: 'x', icon: null, status: 'down', properties: { p: '2', q: '1' } }],
      ['update_connection', { id: 'k', label: 'X', type: 'dashed', status: 'down' }],
      ['update_group', { id: 'g', name: 'X', addObjectIds: ['b'], removeObjectIds: ['z'] }],
      ['update_domain', { id: 'd', name: 'X', description: null }],
      ['update_decision_record', { id: 'r', title: 'X', status: 'approved' }],
      ['assign_tags', { ...target, tagIds: ['t9'] }], ['remove_tags', { ...target, tagIds: ['t1'] }],
      ['assign_technology', { ...target, technologyId: 'tech-9' }], ['remove_technology', { ...target, technologyId: 'tech-1' }],
      ['update_diagram', { id: 'D', name: 'X', description: 'x', placements: { a: { x: 1, y: 2 } }, addObjectIds: ['z'] }],
      ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
    ]
    for (const call of calls) {
      const w = await world(plane)
      const [first, second] = await message(w, [call, call])
      expect(first!.output.error, call[0]).toBeDefined()
      expect(second!.output.error, call[0]).toBeUndefined()
    }
  })

  it('what the AI wrote or created in the message is known; the rest of that element is not', async () => {
    const w = await world(plane)
    const said = await message(w, [
      ['list_model_objects', {}],
      ['update_model_object', { id: 'a', name: 'One' }], ['update_model_object', { id: 'a', name: 'Two' }],
      ['update_model_object', { id: 'a', properties: { p: '2' } }],
      ['create_domain', { name: 'New' }],
    ])
    expect(said.map(({ output }) => !!output.error)).toEqual([false, false, false, true, false])
  })
})

describe('a diagram in a conversation of several messages', () => {
  const diagram = async (w: World) => (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!

  it('name, place and scope changed by a colleague between two messages: refused, nothing written', async () => {
    const w = await world('monolith')
    await message(w, [['get_diagram', { id: 'D' }]])
    const { doc } = await diagram(w)
    doc.change((d) => {
      d.name = 'by a colleague'
      ;(d.layouts as Record<string, Entity>).a!.position = { x: 9, y: 9 }
      ;(d.objectScopes as Entity).a = 'external'
    })
    const before = structuredClone(doc.doc())
    for (const call of [
      ['update_diagram', { id: 'D', name: 'By the AI' }],
      ['update_diagram', { id: 'D', placements: { a: { x: 50, y: 60 } } }],
      ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'internal' }],
    ] as const) expect(await message(w, [call])).toMatchObject([{ output: { error: expect.any(String) } }])
    expect(doc.doc()).toEqual(before)
  })

  it('the prompt shows the name of the open diagram, nothing else of it', async () => {
    const w = await world('monolith')
    w.uiContext = { view: 'diagram', diagramId: 'D' }
    const said = await message(w, [
      ['update_diagram', { id: 'D', name: 'X' }], ['update_diagram', { id: 'D', description: 'x' }],
      ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
    ])
    expect(said.map(({ output }) => !!output.error)).toEqual([false, true, true])
  })

  it('the prompt shows the title and the status of the open decision record, not its text', async () => {
    const w = await world('monolith')
    w.uiContext = { view: 'decision-records', decisionRecordId: 'r' }
    const said = await message(w, [['update_decision_record', { id: 'r', title: 'X', status: 'approved' }], ['update_decision_record', { id: 'r', content: 'x' }]])
    expect(said.map(({ output }) => !!output.error)).toEqual([false, true])
  })

  it.each([
    ['update_diagram', { id: 'D', name: 'By the AI' }],
    ['update_diagram', { id: 'D', placements: { a: { x: 5, y: 5 } } }],
    ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
    ['reply_to_comment', { diagramId: 'D', commentId: 'c', text: 'By the AI' }],
  ] as const)('%s: the diagram is deleted while its document opens: refused, and nothing says it was written', async (tool, input) => {
    const w = await world('monolith')
    const { doc, shard } = await diagram(w)
    doc.change((d) => { (d.comments as Record<string, Entity>).c = { id: 'c', text: 'why?', resolved: false, replies: [] } })
    await w.ctx.session.snapshot()
    const find = w.ctx.repo.find.bind(w.ctx.repo)
    Object.assign(w.ctx.repo, { find: async (url: AutomergeUrl) => {
      const found = await find(url)
      if (url === doc.url) shard.change((s) => { delete s.diagrams.D })
      return found
    } })
    await expect(executeAiTool(w.ctx, tool, input)).rejects.toMatchObject({ status: tool === 'reply_to_comment' ? 404 : 409, message: expect.stringMatching(/deleted/) })
    expect(doc.doc()).toMatchObject({ name: 'D' })
    expect(JSON.stringify(doc.doc())).not.toMatch(/By the AI|external/)
  })

  it.each([
    ['update_diagram', { id: 'D', name: 'By the AI' }],
    ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
  ] as const)('%s: a diagram deleted since the AI read it: a clear refusal (409)', async (tool, input) => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    ;(await diagram(w)).shard.change((s) => { delete s.diagrams.D })
    await expect(executeAiTool(w.ctx, tool, input)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/deleted/) })
  })

  it('an object a colleague took off the diagram is neither placed nor scoped there', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    const { doc } = await diagram(w)
    doc.change((d) => { d.objectIds = []; delete (d.layouts as Entity).a })
    for (let i = 0; i < 2; i += 1) {
      for (const [tool, input] of [
        ['update_diagram', { id: 'D', placements: { a: { x: 5, y: 5 } } }],
        ['set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' }],
      ] as const) await expect(executeAiTool(w.ctx, tool, input)).rejects.toThrow(/not on (the )?diagram/)
    }
    expect(doc.doc()!.layouts).not.toHaveProperty('a')
    expect(doc.doc()!.objectScopes).toEqual({})
    await executeAiTool(w.ctx, 'update_diagram', { id: 'D', addObjectIds: ['a'], placements: { a: { x: 5, y: 5 } } })
    await executeAiTool(w.ctx, 'update_diagram', { id: 'D', placements: { g: { x: 6, y: 6 } } }) // a group has a place too
    expect(doc.doc()!.layouts).toMatchObject({ a: { position: { x: 5, y: 5 } }, g: { position: { x: 6, y: 6 } } })
  })
})

describe.each(PLANES)('%s: `replaced` tells a caller whose read is not known everything', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  it('an empty or absent value, and the entries taken off or put back in a list', async () => {
    const w = await world(plane)
    await w.colleague('objects', 'a', (e) => { e.name = ''; delete e.description })
    expect(await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'X', description: 'x' }))
      .toMatchObject({ replaced: { name: '', description: null } })
    expect(await executeAiTool(w.ctx, 'update_group', { id: 'g', addObjectIds: ['b'], removeObjectIds: ['z'] }))
      .toMatchObject({ replaced: { objectIds: { added: ['b'], removed: ['z'] } } })
    expect(await executeAiTool(w.ctx, 'remove_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t1'] }))
      .toMatchObject({ replaced: { 'tagAssignments.t1': { tagId: 't1' } } })
    expect(await executeAiTool(w.ctx, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t9'] }))
      .toMatchObject({ replaced: { 'tagAssignments.t9': null } })
    expect(await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'X' })).not.toHaveProperty('replaced')
  })
})

/**
 * NOT FIXED, an older defect: the head lacks the element, and a colleague
 * and the AI each write it there, whole, before their copies of the head meet.
 * Two whole elements under one key do not merge: Automerge serves one, and the
 * other's fields are gone from what is served, whatever field they were.
 */
describe.each(['ordinary', 'summary'] as const)('%s: both write into a head that lacks the element', (plane) => {
  it.fails('NOT FIXED: another field the colleague changed is kept, whichever write wins', async () => {
    const kept: boolean[] = []
    for (const actor of ['00', 'ff']) {
      const w = await world(plane)
      const head = w.heads.objects!
      const hers = A.change(A.clone(head.doc()! as A.Doc<Doc>, { actor: actor.repeat(16) }), (d) => {
        d.objects!.a = { ...seed().objects.a!, description: 'by a colleague' }
      })
      await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' })
      head.update((doc) => A.merge(doc, hers))
      const { name, description } = (await w.now('objects', 'a'))!
      kept.push(name === 'By the AI' && description === 'by a colleague')
    }
    expect(kept).toEqual([true, true])
  })
})

/** A base shard can be listed after the head (`readModel/ordinaryShardPrecedence.ts`). The model
 * is read in the order of the list, so its older copy hides what the head has. */
describe.each(['ordinary, held', 'summary, held'] as const)('%s: a base shard listed after the head holds the element too', (plane) => {
  it.fails('NOT FIXED: what the AI is told is written is what is read', async () => {
    const w = await world(plane)
    const late = w.ctx.repo.create<Doc>({ objects: { a: seed().objects.a! } } as unknown as Doc)
    w.heads.meta!.change((meta) => { ((meta as unknown as Entity).objectShardUrls as string[]).push(late.url) })
    const answer = await executeAiTool(w.ctx, 'update_model_object', { id: 'a', name: 'By the AI' }).catch((error: Error) => ({ refused: error.message }))
    // Outside `expect`: a refusal, or a write elsewhere, must turn this case red, not keep it "failing".
    if ('refused' in (answer as Entity) || (w.heads.objects!.doc()!.objects!.a as Entity).name !== 'By the AI') return
    expect((await w.now('objects', 'a'))!.name).toBe('By the AI')
  })
})

/** `talk`: one message, with a colleague's edits possible
 * BETWEEN two of its calls; `seen` is all the AI was given. */
type Out = { error?: string; [k: string]: unknown }
function talk(w: World) {
  w.ctx.session = new ModelSession(w.ctx.repo, w.ctx.rootUrl)
  w.ctx.session.startMessage()
  const seen: string[] = []
  return {
    seen,
    call: async (tool: string, input: Entity): Promise<Out> => {
      let out: Out
      try { out = await executeAiTool(w.ctx, tool, input) as Out } catch (error) { out = { error: (error as Error).message } }
      seen.push(JSON.stringify(input), JSON.stringify(out), out.error ?? '')
      return out
    },
  }
}
/** The document that holds the groups. */
const findMeta = async (w: World) => {
  const root = (await w.ctx.repo.find<{ modelMetaUrl?: AutomergeUrl; modelUrl?: AutomergeUrl }>(w.ctx.rootUrl as AutomergeUrl)).doc()!
  return w.ctx.repo.find<Doc>((root.modelMetaUrl ?? root.modelUrl)!)
}
const diagramOf = async (w: World) => (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!.doc
const LONG = 'L'.repeat(200) + 'END'

describe('after a read in the same message', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  const cases: Array<[string, Coll | null, string, (e: Entity) => void, string, Entity, string, Entity]> = [
    ['label empty, list_model_objects', 'objects', 'a', (e) => { e.shortDescription = '' }, 'list_model_objects', {}, 'update_model_object', { id: 'a', shortDescription: 'x' }],
    ['description empty, list_model_objects', 'objects', 'a', (e) => { e.description = '' }, 'list_model_objects', {}, 'update_model_object', { id: 'a', description: 'x' }],
    ['label empty, get_model_object', 'objects', 'a', (e) => { e.shortDescription = '' }, 'get_model_object', { id: 'a' }, 'update_model_object', { id: 'a', shortDescription: 'x' }],
    ['description empty, list_connections', 'connections', 'k', (e) => { e.description = '' }, 'list_connections', {}, 'update_connection', { id: 'k', description: 'x' }],
    ['label empty, list_connections', 'connections', 'k', (e) => { e.label = '' }, 'list_connections', {}, 'update_connection', { id: 'k', label: 'x' }],
    ['description empty, list_domains', 'domains', 'd', (e) => { e.description = '' }, 'list_domains', {}, 'update_domain', { id: 'd', description: 'x' }],
    ['description empty, list_groups', 'groups', 'g', (e) => { e.description = '' }, 'list_groups', {}, 'update_group', { id: 'g', description: 'x' }],
    ['add a member, list_groups', 'groups', 'g', () => {}, 'list_groups', {}, 'update_group', { id: 'g', addObjectIds: ['b'] }],
    ['rename, group with no objectIds', 'groups', 'g', (e) => { delete e.objectIds }, 'list_groups', {}, 'update_group', { id: 'g', name: 'x' }],
    ['rename, group with a duplicate member', 'groups', 'g', (e) => { e.objectIds = ['a', 'z', 'a'] }, 'list_groups', {}, 'update_group', { id: 'g', name: 'x' }],
    ['technology, list_groups', 'groups', 'g', () => {}, 'list_groups', {}, 'assign_technology', { targetKind: 'group', targetId: 'g', technologyId: 'tech-9' }],
    ['technology, list_model_objects', 'objects', 'a', () => {}, 'list_model_objects', {}, 'assign_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-9' }],
    ['remove technology, list_connections', 'connections', 'k', () => {}, 'list_connections', {}, 'remove_technology', { targetKind: 'connection', targetId: 'k', technologyId: 'tech-1' }],
    ['tags in another order', 'objects', 'a', (e) => { e.tagAssignments = { t2: { tagId: 't2' }, t1: { tagId: 't1' } }; e.tagOrder = ['t1', 't2'] }, 'list_model_objects', {}, 'remove_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t1'] }],
    ['no tag at all', 'objects', 'a', (e) => { delete e.tagAssignments; delete e.tagOrder }, 'list_model_objects', {}, 'assign_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t9'] }],
    ['no properties', 'objects', 'a', (e) => { delete e.properties }, 'get_model_object', { id: 'a' }, 'update_model_object', { id: 'a', properties: { q: '1' } }],
    ['ADR without status, prompt aside', 'decisionRecords', 'r', (e) => { delete e.status; delete e.history }, 'get_decision_record', { id: 'r' }, 'update_decision_record', { id: 'r', status: 'approved' }],
    ['ADR status, list_decision_records', 'decisionRecords', 'r', () => {}, 'list_decision_records', {}, 'update_decision_record', { id: 'r', status: 'approved', title: 'x', summary: 'y' }],
    ['place of an object on it, get_diagram', null, 'D', () => {}, 'get_diagram', { id: 'D' }, 'update_diagram', { id: 'D', placements: { a: { x: 7, y: 7 } } }],
    ['long description, get_model_object', 'objects', 'a', (e) => { e.description = LONG }, 'get_model_object', { id: 'a' }, 'update_model_object', { id: 'a', description: 'x' }],
    ['icon, list_model_objects', 'objects', 'a', () => {}, 'list_model_objects', {}, 'update_model_object', { id: 'a', icon: null }],
  ]
  /** The answer names it, or leaves it out, without giving what it holds. */
  const NOT_SHOWN = new Set([
    'add a member, list_groups', 'technology, list_groups', 'technology, list_model_objects', 'remove technology, list_connections', 'place of an object on it, get_diagram',
  ])
  const play = (told: boolean) => async (...[, coll, id, prepare, read, input, tool, change]: (typeof cases)[number]) => {
    const w = await world('monolith')
    if (coll) await w.colleague(coll, id, prepare)
    const m = talk(w)
    expect((await m.call(read, input)).error).toBeUndefined()
    if (told) expect((await m.call(tool, change)).error).toMatch(/you have not read/)
    expect((await m.call(tool, change)).error).toBeUndefined()
  }
  it.each(cases.filter(([label]) => !NOT_SHOWN.has(label)))('%s: written at once', play(false))
  it.each(cases.filter(([label]) => NOT_SHOWN.has(label)))('%s: not shown by that tool, so told once', play(true))
})

describe('an entry the AI just created or wrote', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  it('the AI connects two objects in message 1, reads and tags the connection in message 2', async () => {
    const w = await world('monolith')
    const { created } = await talk(w).call('create_connection', { fromId: 'a', toId: 'z', label: 'x' }) as { created: { id: string } }
    const m = talk(w)
    await m.call('list_connections', {})
    expect((await m.call('assign_tags', { targetKind: 'connection', targetId: created.id, tagIds: ['t9'] })).error).toBeUndefined()
  })
  it('the AI creates an object with no label in message 1, reads and labels it in message 2', async () => {
    const w = await world('monolith')
    const { created } = await talk(w).call('create_model_object', { type: 'app', name: 'New', parentId: 'sys' }) as { created: { id: string } }
    const m = talk(w)
    await m.call('list_model_objects', {})
    expect((await m.call('update_model_object', { id: created.id, shortDescription: 'x' })).error).toBeUndefined()
  })
})

describe('silent loss', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })

  const bound = (e: Entity) => {
    e.type = 'store'
    e.icon = 'PostgreSQL'
    e.iconAssignment = { source: 'technology', mode: 'explicit', displayName: 'PostgreSQL', technologyUsageId: 'u1', catalogRevision: 1, iconLightPath: '/hers.svg' }
  }
  it('conversation: an icon of the same name that a colleague bound to a technology', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', bound)
    const m = talk(w)
    const out = await m.call('update_model_object', { id: 'a', icon: 'PostgreSQL' })
    const after = await w.now('objects', 'a')
    expect(!!out.error || !!out.replaced || (after!.iconAssignment as Entity).iconLightPath === '/hers.svg').toBe(true)
  })
  it('REST: the same, told in `replaced`', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', bound)
    const out = await executeAiTool(w.ctx, 'update_model_object', { id: 'a', icon: 'PostgreSQL' }) as Out
    expect(JSON.stringify(out)).toMatch(/hers|iconAssignment|replaced/)
  })
  it('conversation: an object with no label that a colleague left without one is not labelled unasked', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', (e) => { delete e.shortDescription })
    expect((await talk(w).call('update_model_object', { id: 'a', shortDescription: 'x' })).error).toMatch(/no value/)
  })
  // A list shows the icon's name, not the artwork that goes with it.
  const drawn = (path: string) => (e: Entity) => {
    e.iconAssignment = { source: 'technology', mode: 'explicit', displayName: 'API', technologyUsageId: 'u1', catalogRevision: 1, iconLightPath: path }
  }
  it.each(PLANES.flatMap((plane) => [
    [plane, 'objects', 'a', 'list_model_objects', 'update_model_object', { icon: null }],
    [plane, 'objects', 'a', 'list_model_objects', 'update_model_object', { icon: 'Redis', type: 'store' }],
    [plane, 'groups', 'g', 'list_groups', 'update_group', { icon: 'Redis' }],
  ] as const))('%s: the artwork drawn on %s "%s" after %s is told before %s %j takes it away', async (plane, coll, id, list, tool, change) => {
    for (const before of [undefined, '/v1.svg']) {
      const w = await world(plane)
      if (coll === 'groups') await w.colleague(coll, id, (e) => { e.icon = 'API' })
      if (before) await w.colleague(coll, id, drawn(before))
      const m = talk(w)
      await m.call(list, {})
      await w.colleague(coll, id, drawn('/hers.svg'))
      expect((await m.call(tool, { id, ...change })).error).toContain('/hers.svg')
      // She changes it again: the repeat must not take that one for the one told.
      await w.colleague(coll, id, drawn('/hers2.svg'))
      expect((await m.call(tool, { id, ...change })).error).toContain('/hers2.svg')
      const third = await m.call(tool, { id, ...change })
      expect(third.error).toBeUndefined()
      expect(JSON.stringify(third.replaced)).toContain('/hers2.svg')
    }
  })
  it('the artwork drawn after a refusal that named the icon only', async () => {
    const w = await world('monolith')
    const m = talk(w)
    expect((await m.call('update_model_object', { id: 'a', icon: null })).error).toContain('icon: "API"')
    await w.colleague('objects', 'a', drawn('/hers.svg'))
    expect((await m.call('update_model_object', { id: 'a', icon: null })).error).toContain('/hers.svg')
    expect((await m.call('update_model_object', { id: 'a', icon: null })).error).toBeUndefined()
  })
  it('the artwork of a removed technology, drawn again after the refusal', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', drawn('/v1.svg'))
    const m = talk(w)
    const remove = { targetKind: 'object', targetId: 'a', technologyId: 'tech-1' }
    expect((await m.call('remove_technology', remove)).error).toContain('/v1.svg')
    await w.colleague('objects', 'a', drawn('/hers.svg'))
    expect((await m.call('remove_technology', remove)).error).toContain('/hers.svg')
    expect((await m.call('remove_technology', remove)).error).toBeUndefined()
  })
  it('REST: the artwork that goes with an icon is given back in `replaced`', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', drawn('/hers.svg'))
    expect(JSON.stringify(((await executeAiTool(w.ctx, 'update_model_object', { id: 'a', icon: null })) as Out).replaced)).toContain('/hers.svg')
  })
  it('an icon without artwork, listed, is changed at once and nothing is said of the artwork', async () => {
    const w = await world('monolith')
    const m = talk(w)
    await m.call('list_model_objects', {})
    expect((await m.call('update_model_object', { id: 'a', icon: 'Redis', type: 'store' })).replaced).toEqual({ icon: 'API', type: 'app' })
  })
  it('truncated list: the tail the AI did not see is told before it is overwritten', async () => {
    for (const [coll, id, read, tool] of [
      ['objects', 'a', 'list_model_objects', 'update_model_object'], ['connections', 'k', 'list_connections', 'update_connection'],
      ['groups', 'g', 'list_groups', 'update_group'], ['domains', 'd', 'list_domains', 'update_domain'],
    ] as const) {
      const w = await world('monolith')
      await w.colleague(coll, id, (e) => { e.description = LONG })
      const m = talk(w)
      await m.call(read, {})
      expect((await m.call(tool, { id, description: 'x' })).error, tool).toContain(LONG)
      expect((await m.call(tool, { id, description: 'x' })).error, tool).toBeUndefined()
    }
  })
  it('an added object the colleague had already placed keeps her place', async () => {
    const w = await world('monolith')
    const doc = await diagramOf(w)
    const m = talk(w)
    await m.call('get_diagram', { id: 'D' })
    doc.change((d) => { (d.objectIds as string[]).push('z'); (d.layouts as Entity).z = { position: { x: 77, y: 78 }, size: { width: 1, height: 1 } } })
    await m.call('update_diagram', { id: 'D', addObjectIds: ['z'] })
    expect((doc.doc()!.layouts as Record<string, Entity>).z!.position).toEqual({ x: 77, y: 78 })
    expect((await m.call('update_diagram', { id: 'D', addObjectIds: ['z'], placements: { z: { x: 1, y: 1 } } })).error).toBeDefined()
    expect((await m.call('update_diagram', { id: 'D', addObjectIds: ['z'], placements: { z: { x: 1, y: 1 } } })).error).toBeUndefined()
  })
  it('two writes of one step on an unread field: both refused, then one repeat passes', async () => {
    const w = await world('monolith')
    const m = talk(w)
    const both = await Promise.all([m.call('update_model_object', { id: 'a', name: '1' }), m.call('update_model_object', { id: 'a', name: '2' })])
    expect(both.map((o) => !!o.error)).toEqual([true, true])
    expect((await m.call('update_model_object', { id: 'a', name: '1' })).error).toBeUndefined()
  })
  it('a read and a write of one step: the write is refused', async () => {
    const w = await world('monolith')
    const m = talk(w)
    const [, write] = await Promise.all([m.call('get_model_object', { id: 'a' }), m.call('update_model_object', { id: 'a', name: '1' })])
    expect(write.error).toBeDefined()
    expect((await m.call('update_model_object', { id: 'a', name: '1' })).error).toBeUndefined()
  })
  it('a read of one object does not show another', async () => {
    const w = await world('monolith')
    const m = talk(w)
    await m.call('get_model_object', { id: 'a' }) // names its parent and its peer
    expect((await m.call('update_model_object', { id: 'b', status: 'down', scope: 'external' })).error).toMatch(/status/)
    expect((await m.call('update_model_object', { id: 'a', status: 'down' })).error).toBeUndefined()
  })
  it('REST: a property named like a built-in one', async () => {
    const w = await world('monolith')
    expect(await executeAiTool(w.ctx, 'update_model_object', { id: 'a', properties: { constructor: 'x' } })).toMatchObject({ updated: { id: 'a' } })
  })
  it('conversation: a property named like a built-in one', async () => {
    const w = await world('monolith')
    const m = talk(w)
    const out: boolean[] = []
    for (let i = 0; i < 3; i += 1) out.push(!!(await m.call('update_model_object', { id: 'a', properties: { constructor: 'x' } })).error)
    expect(out, m.seen.join('|')).toEqual([true, false, false])
  })
  it('scope cleared, scope set, by two calls; a colleague in between', async () => {
    const w = await world('monolith')
    const doc = await diagramOf(w)
    const set = { diagramId: 'D', objectIds: ['a'], scope: 'external' }
    const m = talk(w)
    await m.call('get_diagram', { id: 'D' })
    expect((await m.call('set_object_scope_on_diagram', set)).error).toBeUndefined()
    doc.change((d) => { delete (d.objectScopes as Entity).a })
    expect((await m.call('set_object_scope_on_diagram', set)).error).toMatch(/no value/)
    expect((await m.call('set_object_scope_on_diagram', set)).error).toBeUndefined()
  })
  it('ADR: status approved by a colleague after the read', async () => {
    const w = await world('monolith')
    const m = talk(w)
    await m.call('get_decision_record', { id: 'r' })
    await w.colleague('decisionRecords', 'r', (e) => { e.status = 'approved'; (e.history as Entity[]).push({ status: 'approved', date: 'x' }) })
    expect((await m.call('update_decision_record', { id: 'r', status: 'rejected' })).error).toMatch(/approved/)
    expect((await m.call('update_decision_record', { id: 'r', status: 'rejected' })).error).toBeUndefined()
    expect(((await w.now('decisionRecords', 'r'))!.history as Entity[]).map((h) => h.status)).toEqual(['in-progress', 'approved', 'rejected'])
  })
})

describe('what kills mutants the first battery left alive', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  it('told one property and one technology note, the AI does not know the others', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', (e) => { delete (e.properties as Entity).q })
    const m = talk(w)
    await m.call('update_model_object', { id: 'a', properties: { p: '2' } })
    expect((await m.call('update_model_object', { id: 'a', properties: { p: '2' } })).error).toBeUndefined()
    expect((await m.call('update_model_object', { id: 'a', properties: { q: 'x' } })).error).toMatch(/no value/)
  })
  it('a tag added, then another removed, after one read of the list', async () => {
    const w = await world('monolith')
    const m = talk(w)
    const t = { targetKind: 'object', targetId: 'a' }
    await m.call('list_model_objects', {})
    expect((await m.call('assign_tags', { ...t, tagIds: ['t9'] })).error).toBeUndefined()
    expect((await m.call('remove_tags', { ...t, tagIds: ['t1'] })).error).toBeUndefined()
  })
  it('a list whose tag order forgets a tag: that tag was not shown', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', (e) => { (e.tagAssignments as Entity).t2 = { tagId: 't2' } })
    const m = talk(w)
    await m.call('list_model_objects', {})
    expect((await m.call('remove_tags', { targetKind: 'object', targetId: 'a', tagIds: ['t2'] })).error).toMatch(/t2/)
  })
  it('a legacy object described after a list: the refusal names the description only', async () => {
    const w = await world('monolith')
    await w.colleague('objects', 'a', (e) => { delete e.shortDescription })
    expect((await talk(w).call('update_model_object', { id: 'a', description: 'x' })).error).not.toMatch(/shortDescription/)
  })
  it('a REST caller is not told of the orders that follow', async () => {
    const w = await world('monolith')
    const out = await executeAiTool(w.ctx, 'assign_technology', { targetKind: 'object', targetId: 'a', technologyId: 'tech-9' }) as Out
    expect(Object.keys(out.replaced as Entity).every((key) => key.startsWith('technologyUsages.'))).toBe(true)
  })
  it('a diagram deleted and created again under the same id while its old document opens', async () => {
    const w = await world('monolith')
    const { doc, shard } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
    const other = w.ctx.repo.create<Entity>({ name: 'New' } as never)
    await w.ctx.session.snapshot()
    const find = w.ctx.repo.find.bind(w.ctx.repo)
    Object.assign(w.ctx.repo, { find: async (url: AutomergeUrl) => {
      const found = await find(url)
      if (url === doc.url) shard.change((s) => { s.diagrams.D!.docUrl = other.url })
      return found
    } })
    await expect(executeAiTool(w.ctx, 'update_diagram', { id: 'D', name: 'By the AI' })).rejects.toMatchObject({ status: 409 })
    expect(doc.doc()!.name).toBe('D')
  })
  it('a group sent to a diagram deleted meanwhile: said in the answer', async () => {
    for (const key of ['addToDiagramId', 'removeFromDiagramId']) {
      const w = await world('monolith')
      await w.ctx.session.snapshot()
      ;(await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!.shard.change((s) => { delete s.diagrams.D })
      expect(await executeAiTool(w.ctx, 'update_group', { id: 'g', name: 'X', [key]: 'D' })).toMatchObject({ deletedDiagrams: ['D'] })
    }
  })
  it('a connection sent to a diagram deleted meanwhile: refused if asked there, else not said to be there', async () => {
    for (const more of [{ addToDiagramId: 'D' }, {}]) {
      const w = await world('monolith')
      const { doc, shard } = (await findDiagram(w.ctx.repo, w.ctx.rootUrl, 'D'))!
      doc.change((d) => { (d.objectIds as string[]).push('z') })
      // Deleted while the tool opens the documents, after its own reading.
      const current = w.ctx.session.current.bind(w.ctx.session)
      w.ctx.session.current = async () => {
        const read = await current()
        if (!more.addToDiagramId) shard.change((s) => { delete s.diagrams.D })
        return read
      }
      if (more.addToDiagramId) shard.change((s) => { delete s.diagrams.D })
      const made = executeAiTool(w.ctx, 'create_connection', { fromId: 'a', toId: 'z', ...more })
      if (!more.addToDiagramId) expect(JSON.stringify(await made)).not.toContain('"D"')
      else {
        await expect(made).rejects.toMatchObject({ status: 404 })
        expect(Object.keys((await new ModelSession(w.ctx.repo, w.ctx.rootUrl).snapshot()).connections)).toEqual(['k'])
      }
    }
  })
  it('the AI put one object on a diagram: the places of the others were not shown to it', async () => {
    const w = await world('monolith')
    const m = talk(w)
    expect((await m.call('update_diagram', { id: 'D', addObjectIds: ['z'] })).error).toBeUndefined()
    expect((await m.call('update_diagram', { id: 'D', placements: { a: { x: 5, y: 5 } } })).error).toMatch(/you have not read/)
  })
  it('an object taken off after the snapshot is not scoped', async () => {
    const w = await world('monolith')
    await w.ctx.session.snapshot()
    const doc = await diagramOf(w)
    doc.change((d) => { d.objectIds = [] })
    await expect(executeAiTool(w.ctx, 'set_object_scope_on_diagram', { diagramId: 'D', objectIds: ['a'], scope: 'external' })).rejects.toMatchObject({ status: 409 })
    expect(doc.doc()!.objectScopes).toEqual({})
  })
  it('an object taken off by the same call is not placed', async () => {
    const w = await world('monolith')
    await expect(executeAiTool(w.ctx, 'update_diagram', { id: 'D', removeObjectIds: ['a'], placements: { a: { x: 5, y: 5 } } })).rejects.toThrow(/not on diagram/)
  })
})

/** Seeded, so that a failure can be played again. */
function rng(seedValue: number) {
  let s = seedValue
  return (n: number) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n) }
}
const TEXTS: Array<[Coll, string, string, string[]]> = [
  ['objects', 'a', 'update_model_object', ['name', 'description', 'shortDescription']],
  ['objects', 'b', 'update_model_object', ['name', 'description', 'shortDescription']],
  ['connections', 'k', 'update_connection', ['label', 'description']],
  ['groups', 'g', 'update_group', ['name', 'description', 'color']],
  ['domains', 'd', 'update_domain', ['name', 'description', 'color']],
  ['decisionRecords', 'r', 'update_decision_record', ['title', 'summary', 'content']],
]
const READS: Array<[string, Entity]> = [
  ['list_model_objects', {}], ['get_model_object', { id: 'a' }], ['get_model_object', { id: 'b' }], ['list_connections', {}], ['get_connection', { id: 'k' }],
  ['list_groups', {}], ['list_domains', {}], ['list_decision_records', {}], ['get_decision_record', { id: 'r' }], ['search_model', { q: 'v' }], ['get_diagram', { id: 'D' }],
]

/** A connection can end on a group, that is a frame. */
describe.each(PLANES)('%s: connections that end on a frame', (plane) => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  /** The colleague moves the end of `k` to the frame, and shows it on the diagram. */
  const draws = async (w: World) => {
    await w.colleague('connections', 'k', (e) => { e.toId = 'g' })
    const doc = await diagramOf(w)
    doc.change((d) => { (d.connectionIds as string[]).push('k') })
    return doc
  }

  it('an end the colleague moved to a frame stays there when the AI changes the label', async () => {
    const w = await world(plane)
    const m = talk(w)
    await m.call('get_connection', { id: 'k' })
    await draws(w)
    expect((await m.call('update_connection', { id: 'k', label: 'By the AI' })).error).toBeUndefined()
    expect(await w.now('connections', 'k')).toMatchObject({ fromId: 'a', toId: 'g', label: 'By the AI' })
  })

  it('that end is not moved again before the AI is told, by an object nor by a frame', async () => {
    for (const toId of ['z', 'g2']) {
      const w = await world(plane)
      const meta = await findMeta(w)
      meta.change((d) => { d.groups!.g2 = { id: 'g2', name: 'Other zone', objectIds: [] } })
      await message(w, [['get_connection', { id: 'k' }]])
      await draws(w)
      const write = ['update_connection', { id: 'k', toId }] as const
      const [first, second] = await message(w, [write, write])
      expect(first!.output.error).toMatch(/toId: "g"/)
      expect(second!.output).toMatchObject({ replaced: { toId: 'g' } })
      expect(await w.now('connections', 'k')).toMatchObject({ toId })
    }
  })

  it('moved to a frame at once after a read, list or detail', async () => {
    for (const read of [['get_connection', { id: 'k' }], ['list_connections', {}]] as const) {
      const w = await world(plane)
      const said = await message(w, [read, ['update_connection', { id: 'k', toId: 'g' }]])
      expect(said[1]!.output).toMatchObject({ replaced: { toId: 'b' } })
    }
  })

  it.each([['groups', 'g'], ['objects', 'z']] as const)('no connection is drawn or moved to one of the %s a colleague has just deleted', async (coll, id) => {
    const w = await world(plane)
    const before = Object.keys((await w.ctx.session.snapshot()).connections)
    await w.colleagueDeletes(coll, id)
    await expect(executeAiTool(w.ctx, 'update_connection', { id: 'k', toId: id })).rejects.toThrow(/no model object or group/)
    w.ctx.session = new ModelSession(w.ctx.repo, w.ctx.rootUrl)
    expect(await w.now('connections', 'k')).toMatchObject({ toId: 'b' })
    const later = await world(plane)
    await later.ctx.session.snapshot()
    await later.colleagueDeletes(coll, id)
    await expect(executeAiTool(later.ctx, 'create_connection', { fromId: 'a', toId: id })).rejects.toThrow(/no model object or group/)
    expect(Object.keys((await new ModelSession(later.ctx.repo, later.ctx.rootUrl).snapshot()).connections)).toEqual(before)
  })

  it('the other end too: kept when repeated on a frame that is now only a boundary, refused when it is new and deleted', async () => {
    const w = await world(plane)
    await w.colleague('connections', 'k', (e) => { e.fromId = 'g' })
    await w.colleague('groups', 'g', (e) => { e.parentObjectId = 'sys' })
    const update = (input: Entity) => executeAiTool(w.ctx, 'update_connection', { id: 'k', ...input })
    expect(await update({ fromId: 'g', label: 'x' })).toMatchObject({ updated: { id: 'k' } })
    await expect(update({ fromId: 'gone' })).rejects.toThrow(/no model object or group/)
    expect(await w.now('connections', 'k')).toMatchObject({ fromId: 'g', label: 'x' })
  })

  it('a frame taken off a diagram takes along the connection a colleague has just drawn to it', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    const doc = await draws(w)
    await executeAiTool(w.ctx, 'update_group', { id: 'g', removeFromDiagramId: 'D' })
    expect(doc.doc()!.connectionIds).toEqual([])
    expect(await w.now('connections', 'k')).toMatchObject({ toId: 'g' })
  })

  it('a deleted frame takes along the connection a colleague has just drawn to it', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    const doc = await draws(w)
    await executeAiTool(w.ctx, 'delete_group', { id: 'g' })
    expect(doc.doc()!.connectionIds).toEqual([])
    expect(await w.now('connections', 'k')).toBeUndefined()
  })

  it('a deleted object takes along its connection to a frame, and leaves the frame', async () => {
    const w = await world(plane)
    await w.ctx.session.snapshot()
    await draws(w)
    await executeAiTool(w.ctx, 'delete_model_object', { id: 'a' })
    expect(await w.now('connections', 'k')).toBeUndefined()
    expect(await w.now('groups', 'g')).toMatchObject({ objectIds: ['z'] })
  })
})

it('a property named `constructor` is taken away like another', () => {
  const live: Record<string, unknown> = { constructor: 'x', p: '1' }
  patchInPlace(live, { constructor: 'x', p: '1' }, { p: '1' })
  expect(Object.keys(live)).toEqual(['p'])
})

it('an answer that leaves a value out does not show it', async () => {
  const w = await world('monolith')
  const { session } = w.ctx
  session.startMessage()
  await session.snapshot()
  await session.noteShown(session.epoch, { id: 'a', name: 'API', description: undefined })
  expect(session.knownOf('objects', 'a', session.clock, undefined)).toEqual({ [PARTIAL]: true, id: 'a', name: 'API' })
})

describe('random conversations', () => {
  beforeEach(mockCatalogs)
  afterEach(() => { vi.restoreAllMocks() })
  it.each(PLANES)('%s: no value is overwritten that the AI was not given in this message; never two refusals in a row', async (plane) => {
    const lost: string[] = []
    const loops: string[] = []
    let writes = 0
    let refusals = 0
    for (let n = 1; n <= 40; n += 1) {
      const pick = rng(n * 7919)
      const w = await world(plane)
      let token = 0
      let m = talk(w)
      for (let step = 0; step < 25; step += 1) {
        const [coll, id, tool, fields] = TEXTS[pick(TEXTS.length)]!
        const field = fields[pick(fields.length)]!
        const kind = pick(10)
        if (kind === 0) m = talk(w)
        else if (kind <= 3) await w.colleague(coll, id, (e) => { e[field] = `v${token += 1}#${pick(3) === 0 && field !== 'shortDescription' ? LONG : ''}#` })
        else if (kind <= 5) await m.call(...READS[pick(READS.length)]!)
        else {
          const input = { id, [field]: `w${token += 1}#`, ...(pick(3) === 0 ? { [fields[0]!]: `w${token += 1}#` } : {}) }
          const before = (await w.now(coll, id))!
          const given = m.seen.join('\n')
          const hidden = Object.keys(input).filter((key) => key !== 'id' && typeof before[key] === 'string' && before[key] !== '' && !given.includes(JSON.stringify(before[key])))
          const out = await m.call(tool, input)
          const where = `seed ${n} step ${step} ${tool} ${JSON.stringify(input)}`
          if (!out.error) {
            writes += 1
            if (hidden.length) lost.push(`${where}: ${hidden.join()}`)
            continue
          }
          refusals += 1
          const again = await m.call(tool, input)
          if (again.error) loops.push(`${where}: ${again.error}`)
        }
      }
    }
    expect(writes).toBeGreaterThan(90)
    expect(refusals).toBeGreaterThan(50)
    expect(loops).toEqual([])
    expect(lost).toEqual([])
  }, 60_000)

  it('every tool, on elements that lack random fields: the second identical call always passes', async () => {
    const calls: Array<[Coll | null, string, string, Entity]> = [
      ['objects', 'a', 'update_model_object', { id: 'a', name: 'X', shortDescription: 's', description: 'x', icon: null, status: 'down', scope: 'external', properties: { p: '2', q: '1' }, parentId: null, domainId: 'd' }],
      ['objects', 'a', 'update_model_object', { id: 'a', icon: 'PostgreSQL', type: 'store' }],
      ['connections', 'k', 'update_connection', { id: 'k', label: 'X', type: 'dashed', status: 'down', description: null, fromId: 'sys' }],
      ['groups', 'g', 'update_group', { id: 'g', name: 'X', domainId: 'd', icon: 'PostgreSQL', addObjectIds: ['b'], removeObjectIds: ['z'], addToDiagramId: 'D' }],
      ['domains', 'd', 'update_domain', { id: 'd', name: 'X', color: '#111', description: null }],
      ['decisionRecords', 'r', 'update_decision_record', { id: 'r', title: 'X', summary: 'y', content: 'z', status: 'approved' }],
      ...(['object', 'connection', 'group'] as const).flatMap((kind): Array<[Coll | null, string, string, Entity]> => {
        const id = { object: 'a', connection: 'k', group: 'g' }[kind]
        const t = { targetKind: kind, targetId: id }
        return [
          [`${kind}s`, id, 'assign_tags', { ...t, tagIds: ['t1', 't9'] }], [`${kind}s`, id, 'remove_tags', { ...t, tagIds: ['t1'] }],
          [`${kind}s`, id, 'assign_technology', { ...t, technologyId: 'tech-1', notes: 'n', usedVersion: '2' }],
          [`${kind}s`, id, 'assign_technology', { ...t, technologyId: 'tech-9' }], [`${kind}s`, id, 'remove_technology', { ...t, technologyId: 'tech-1' }],
        ]
      }),
    ]
    const bad: string[] = []
    for (const [coll, id, tool, input] of calls) {
      for (let n = 0; n < 12; n += 1) {
        const pick = rng(n * 104729 + 1)
        const w = await world(PLANES[n % PLANES.length]!)
        await w.colleague(coll!, id, (e) => { for (const key of Object.keys(e)) if (!['id', 'type', 'fromId', 'toId'].includes(key) && pick(2)) delete e[key] })
        const m = talk(w)
        await m.call(tool, input)
        const second = await m.call(tool, input)
        if (second.error) bad.push(`${tool} ${n}: ${second.error}`)
      }
    }
    expect(bad).toEqual([])
  }, 60_000)
})
