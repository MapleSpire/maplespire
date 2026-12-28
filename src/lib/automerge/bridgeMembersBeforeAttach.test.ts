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
 * A member (object, connection, group) put on or taken off a diagram
 * BEFORE its document is attached is written once when the document comes, and
 * the journal stops owing it. « Expand » does it on every use: it creates the
 * diagram, puts a group on it and opens it 300 ms later. With a slow server
 * the badge then said « Saving » for ever.
 *
 * Real Automerge documents on the module repo; only the network-facing
 * resolvers are replaced. `marie` is a colleague: her changes go straight to
 * the documents.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { getAllChanges } from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { DEFAULT_WORKSPACE_REF, workspaceRefKey, type WorkspaceRef } from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { isWorkspaceOpen, useAutomergeStatus } from '../../stores/automergeStatusStore'

const kv = new Map<string, unknown>()
/** What a read of the browser's own database does first: nothing, wait, fail. */
let beforeRead: (key: string) => void | Promise<unknown> = () => {}
/** The same, for a write. */
let beforeWrite: () => void | Promise<unknown> = () => {}
/** Each write of a members' journal: the workspace whose store it is in, the key. */
const journalWrites: string[] = []
vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: (namespace?: string) => ({
    get: async (key: string) => {
      await beforeRead(key)
      return kv.get(key)
    },
    set: async (key: string, value: unknown) => {
      if (key.includes('diagram-member-intents')) journalWrites.push(`${namespace} ${key}`)
      await beforeWrite()
      kv.set(key, value)
    },
    del: async (key: string) => {
      if (key.includes('diagram-member-intents')) journalWrites.push(`${namespace} ${key}`)
      await beforeWrite()
      kv.delete(key)
    },
    update: async (key: string, fn: (value: unknown) => unknown) => {
      await beforeWrite()
      kv.set(key, fn(kv.get(key)))
    },
  }),
}))

const mocks = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
}))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: mocks.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: mocks.fetchDiagramMeta,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: mocks.fetchDiagramRender,
}))

/** `ordinary` and `summary` read from the server and journal members;
 * `monolith` and `classic` do neither. */
type Arm = 'monolith' | 'classic' | 'ordinary' | 'summary'
const FROM_SERVER: Arm[] = ['ordinary', 'summary']

const box = (x: number) => ({ position: { x, y: 0 }, size: { width: 100, height: 50 } })
const plain = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const LINK = { id: 'k-ab', fromId: 'o-a', toId: 'o-b', label: 'a to b' }
const objectOf = (id: string) => ({
  id, type: 'system', name: id, position: { x: 0, y: 0 }, size: { width: 100, height: 50 },
  tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
})
const groupOf = (id: string) => ({
  id, name: id, color: '#EFEDE9', objectIds: [], position: { x: 0, y: 0 }, size: { width: 300, height: 200 },
  tagAssignments: {}, tagOrder: [],
})
const OBJECT_IDS = ['o-a', 'o-b', 'o-c', 'o-d']

interface Fixture {
  docs: Record<string, any>
  registry: any
  /** Holds back the document the open of `id` waits for, until released. */
  holdDocument(id: string): () => void
}

/** `full`: dg-3 also draws c and the group. */
function fixture(arm: Arm, full = false): Fixture {
  // Every diagram draws a and b; dg-2 does not draw their connection.
  const lists = (id: string) => (full && id === 'dg-3'
    ? { objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: ['k-ab'], groupIds: ['g-1'] }
    : { objectIds: ['o-a', 'o-b'], connectionIds: id === 'dg-3' ? ['k-ab'] : [], groupIds: [] })
  const docs: Record<string, any> = {}
  const metas: Record<string, any> = {}
  for (const id of ['dg-1', 'dg-2', 'dg-3']) {
    docs[id] = repo.create<any>({
      name: id, type: 'container', skinId: 'studio', ...lists(id),
      layouts: { 'o-a': box(10), 'o-b': box(20) }, comments: {}, flows: {}, checkpoints: [],
    })
    metas[id] = { id, name: id, type: 'container', docUrl: docs[id].url, ...lists(id) }
  }
  const registry = repo.create<any>({ diagrams: metas })
  const objects = Object.fromEntries(OBJECT_IDS.map((id) => [id, objectOf(id)]))
  const connections = { 'k-ab': { ...LINK } }
  const groups = { 'g-1': groupOf('g-1') }
  let root: any
  if (arm === 'monolith') {
    const model = repo.create<any>({ objects, connections, groups, domains: {}, tagSnapshots: {}, decisionRecords: {} })
    root = repo.create<any>({ modelUrl: model.url, shardUrls: [registry.url] })
    vi.spyOn(repoModule, 'getModelHandle').mockResolvedValue(model)
  } else {
    const objectBase = repo.create<any>({ objects })
    const connectionBase = repo.create<any>({ connections })
    const objectHead = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    const connectionHead = repo.create<any>({ connections: {}, writeHeadVersion: 1 })
    const meta = repo.create<any>({
      objectShardUrls: [objectBase.url], connectionShardUrls: [connectionBase.url],
      editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
      editsObjectShardUrl: objectHead.url, editsConnectionShardUrl: connectionHead.url,
      editsObjectShardUrls: [objectHead.url], editsConnectionShardUrls: [connectionHead.url],
      groups, domains: {}, tagSnapshots: {}, decisionRecords: {},
      deletedObjectIds: [], deletedConnectionIds: [],
    })
    root = repo.create<any>({
      modelUrl: '', modelMetaUrl: meta.url, shardUrls: [registry.url],
      ...(arm === 'summary'
        ? { registryWriteUrl: repo.create<any>({ diagrams: {} }).url, registrySummaryOnly: true }
        : {}),
    })
    const byUrl = new Map([objectBase, connectionBase, objectHead, connectionHead].map((handle) => [handle.url as string, handle]))
    vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(meta)
    vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(
      async (urls: any) => [...urls].map((url: string) => byUrl.get(url)).filter(Boolean) as any,
    )
  }
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue(arm === 'summary' ? [] : [registry])
  if (arm === 'summary') {
    mocks.fetchDiagramListPage.mockResolvedValue({ items: Object.values(metas), nextCursor: null, total: 3 })
    mocks.fetchDiagramMeta.mockImplementation(async (id: string) => (metas[id]
      ? { meta: metas[id], diagram: { ...plain(metas[id]), docUrl: undefined, layouts: {} }, comments: [], flows: [] }
      : undefined))
  }
  const gates = new Map<string, Promise<void>>()
  const find = repoModule.findDiagramHandle
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string, ...rest: any[]) => {
    await gates.get(url)
    return Object.values(docs).find((doc) => doc.url === url) ?? (find as any)(url, ...rest)
  })
  return {
    docs,
    registry,
    holdDocument(id) {
      let release = () => {}
      gates.set(docs[id].url, new Promise<void>((resolve) => { release = resolve }))
      return () => release()
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Past the 150 ms write debounce. */
const written = () => sleep(450)
const store = () => useModelStore.getState()
const shown = (id: string) => store().diagrams.find((d) => d.id === id) as any

let landscapeCounter = 0
let ref: WorkspaceRef = DEFAULT_WORKSPACE_REF

/** The open waits for the server's render: what a slow server holds back when
 * the document itself is in the browser (a diagram just created). */
function holdRender(): () => void {
  let release = () => {}
  const until = new Promise<void>((resolve) => { release = resolve })
  mocks.fetchDiagramRender.mockImplementation(async () => {
    await until
    throw new Error('offline in this suite')
  })
  return () => release()
}

async function boot(arm: Arm, full = false): Promise<Fixture> {
  const f = fixture(arm, full)
  ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'current' }
  await open(arm)
  return f
}

async function open(arm: Arm): Promise<void> {
  ;(await import('./workspace')).primeActiveWorkspaceRef(ref)
  if (FROM_SERVER.includes(arm)) localStorage.setItem('maplespire:bootFromServer', 'true')
  const { startBridge, isBootFromServerActive, isRegistrySummaryOnlyActive } = await import('./bridge')
  store().setCurrentDiagram('dg-1')
  await startBridge(ref)
  await attached('dg-1')
  await window4()
  // Against a void run: the arm is the one named, the model is on hand.
  expect(isBootFromServerActive()).toBe(FROM_SERVER.includes(arm))
  expect(isRegistrySummaryOnlyActive()).toBe(arm === 'summary')
  expect(await owed()).toBe(0)
}

/** The model's four objects, its connection and its group are in the window. */
async function window4(): Promise<void> {
  await seed()
  await written()
  expect(store().objects.map((o) => o.id)).toEqual(expect.arrayContaining(OBJECT_IDS))
  expect(store().groups.map((g) => g.id)).toContain('g-1')
}

async function seed(ids: readonly string[] = OBJECT_IDS): Promise<void> {
  const { seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
  for (const id of ids) seedObjectForEdit(objectOf(id) as any)
  seedConnectionForEdit({ ...LINK } as any)
}

/** `id` is on screen, its document not there yet, its entities in the window. */
async function painted(id: string): Promise<void> {
  await vi.waitFor(() => {
    expect(shown(id)).toBeTruthy()
    expect(useAutomergeStatus.getState().visualReady).toBe(true)
  })
  await seed()
  expect(await activeHandle(), 'void-run guard: not attached yet').toBeNull()
}

const activeHandle = async () => (await import('./bridge')).getActiveDiagramHandle()
async function attached(id: string): Promise<any> {
  // Every document of the suite is named after its diagram.
  await vi.waitFor(async () => {
    expect(shown(id)?.name).toBeTruthy()
    expect((await activeHandle())?.doc()?.name).toBe(shown(id).name)
  }, { timeout: 4_000 })
  return activeHandle()
}

/** What the badge counts for the members. */
async function owed(): Promise<number> {
  const { diagramMemberIntents } = await import('./diagramMemberIntents')
  return diagramMemberIntents.pendingCount(workspaceRefKey(ref))
}
/** Past the first retry of the journal's replay (2 s). */
const settled = () => vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 3_500, interval: 50 })

const members = (handle: any) => {
  const doc = plain(handle.doc())
  return { objectIds: doc.objectIds, connectionIds: doc.connectionIds, groupIds: doc.groupIds }
}
const changes = (handle: any) => getAllChanges(handle.doc()).length

/** Nothing keeps writing the document once it is up to date. */
async function quiet(handle: any): Promise<void> {
  await written()
  const before = changes(handle)
  await sleep(900)
  expect(changes(handle), 'the document is written no more').toBe(before)
}

/** « Expand » → create, as `ExpandMenu.tsx` does it: the calls of one click,
 * the open 300 ms later. */
async function expand(): Promise<{ diagramId: string; groupId: string }> {
  const diagramId = store().addDiagram({
    name: 'Inside a', type: 'container', parentObjectId: 'o-a', objectIds: [], connectionIds: [], groupIds: [],
  } as any)
  const groupId = store().addGroup({
    name: 'a', color: '#EFEDE9', parentObjectId: 'o-a', type: 'System', objectIds: [],
    position: { x: 80, y: 60 }, size: { width: 720, height: 480 },
  } as any)
  store().addGroupToDiagram(groupId, diagramId)
  await sleep(300)
  store().setCurrentDiagram(diagramId)
  return { diagramId, groupId }
}

/** dg-2 closed, after it was open once: a summary workspace lists here only
 * the diagrams this tab opened. */
async function closedDg2(): Promise<void> {
  store().setCurrentDiagram('dg-2')
  await attached('dg-2')
  store().setCurrentDiagram('dg-1')
  await attached('dg-1')
  await window4()
}

/** dg-3 seen from dg-1, whose window does not
 * hold the connection dg-3 lists. */
async function neighbour(arm: Arm): Promise<Fixture> {
  const f = await boot(arm, true)
  store().setCurrentDiagram('dg-3')
  await attached('dg-3')
  store().setCurrentDiagram('dg-1')
  await attached('dg-1')
  await window4()
  useModelStore.setState({ connections: [] })
  await written()
  expect(store().connections, 'void-run guard: not in this window').toEqual([])
  expect(shown('dg-3'), 'void-run guard: the store has its lists')
    .toMatchObject({ objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: ['k-ab'], groupIds: ['g-1'] })
  return f
}

const LAST_GESTURES = 'diagram-member-last-gestures:v1'
type ListName = 'objectIds' | 'connectionIds' | 'groupIds'

/** Another tab of this browser makes a gesture and tells the others. Its own
 * write is not played: the documents say so when they already do. `at`: its
 * time, now by default. */
async function otherTab(diagramId: string, list: ListName, id: string, present: boolean, at?: number): Promise<void> {
  const { DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
  const key = workspaceRefKey(ref)
  // Later than whatever was just done here, to the millisecond.
  if (at === undefined) await sleep(3)
  await noteLastGestures(key, [new DiagramMemberIntents('another-tab').record(key, {
    diagramId, diagramName: diagramId, list, id, entityName: id, present,
  }, at)])
}

/** The registry's copy says what the document says; the server owns the
 * registry of a summary workspace. */
function registryAgrees(arm: Arm, f: Fixture, id: string): void {
  if (arm !== 'ordinary') return
  const { objectIds, connectionIds, groupIds } = plain(f.registry.doc().diagrams[id])
  expect({ objectIds, connectionIds, groupIds }, 'the copy of the registry').toEqual(members(f.docs[id]))
}

/** A colleague, on another machine, changes the diagram's list. */
function colleague(handle: any, id: string, present: boolean): void {
  handle.change((d: any) => {
    const at = [...d.objectIds].map(String).indexOf(id)
    if (present) {
      if (at < 0) d.objectIds.push(id)
      d.layouts[id] = box(900)
    } else {
      if (at >= 0) d.objectIds.splice(at, 1)
      delete d.layouts[id]
    }
  })
}

/** A closed diagram opened, then another object put on it: a write pass over the lists. */
async function openAndAdd(id = 'dg-2'): Promise<any> {
  store().setCurrentDiagram(id)
  const handle = await attached(id)
  await seed()
  await written()
  store().addObjectToDiagram('o-d')
  await vi.waitFor(() => expect(members(handle).objectIds, 'void-run guard: the pass wrote').toContain('o-d'), { timeout: 4_000 })
  await settled()
  await sleep(300)
  return handle
}

/** Opens `id` while the server is slow, runs `gesture` before the document is
 * attached, then lets it come. */
async function beforeAttach(f: Fixture, id: string, gesture: () => void | Promise<void>): Promise<any> {
  const release = f.holdDocument(id)
  store().setCurrentDiagram(id)
  await sleep(0)
  await painted(id)
  await gesture()
  // Longer than the write delay: the pass finds no document to write.
  await written()
  expect(await activeHandle(), 'void-run guard: not attached yet').toBeNull()
  release()
  return attached(id)
}

describe('a member changed before the document of its diagram is attached', () => {
  beforeEach(async () => {
    beforeRead = () => {}
    beforeWrite = () => {}
    kv.clear()
    localStorage.clear()
    vi.clearAllMocks()
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    const { __resetIndexReady } = await import('../modelQuery/offlineIndex')
    __resetIndexReady()
    mocks.fetchDiagramRender.mockRejectedValue(new Error('offline in this suite'))
    mocks.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    mocks.fetchDiagramMeta.mockResolvedValue(undefined)
    resetStores()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    const { diagramMemberIntents } = await import('./diagramMemberIntents')
    diagramMemberIntents.__forgetInMemoryForTest(workspaceRefKey(ref))
    vi.restoreAllMocks()
    localStorage.clear()
    kv.clear()
  })

  function resetStores(): void {
    useModelStore.setState({
      objects: [], connections: [], groups: [], domains: [], tags: [],
      diagrams: [], comments: [], flows: [], decisionRecords: [],
      currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
      pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
      pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [], deletedDiagramIds: [],
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceContractStale: false,
    })
  }

  for (const arm of FROM_SERVER) {
    it(`[${arm}] 1. an object put on: in the document once, at its place, and owed no more`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        store().moveObject('o-c', { x: 640, y: 80 })
        store().addObjectToDiagram('o-c')
        expect(await owed()).toBe(1)
      })
      await settled()
      expect(members(handle)).toEqual({ objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [], groupIds: [] })
      expect(plain(handle.doc().layouts['o-c'].position)).toEqual(plain(shown('dg-2').layouts['o-c'].position))
      expect(shown('dg-2').objectIds).toEqual(['o-a', 'o-b', 'o-c'])
      await quiet(handle)
    })

    for (const [what, slow] of [['a slow server', true], ['a server that answers', false]] as const) {
      it(`[${arm}] 2. « Expand », ${what}: the group is on the new diagram once, and owed no more`, async () => {
        await boot(arm)
        const release = slow ? holdRender() : () => {}
        const { diagramId, groupId } = await expand()
        if (slow) {
          await sleep(700)
          expect(await activeHandle(), 'void-run guard: not attached yet').toBeNull()
          // A summary workspace may have written it while the diagram was closed.
          if (arm === 'ordinary') expect(await owed()).toBe(1)
        }
        release()
        const handle = await attached(diagramId)
        await settled()
        expect(members(handle)).toEqual({ objectIds: [], connectionIds: [], groupIds: [groupId] })
        expect(shown(diagramId).groupIds).toEqual([groupId])
        await quiet(handle)
      })
    }

    it(`[${arm}] 3. an object taken off: out of the document, and owed no more`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        store().removeObjectFromDiagram('o-b')
        expect(await owed()).toBe(1)
      })
      await settled()
      expect(members(handle)).toEqual({ objectIds: ['o-a'], connectionIds: [], groupIds: [] })
      expect(shown('dg-2').objectIds).toEqual(['o-a'])
      await quiet(handle)
    })

    it(`[${arm}] 4a. a connection drawn: in the document once, and owed no more`, async () => {
      const f = await boot(arm)
      let id = ''
      const handle = await beforeAttach(f, 'dg-2', async () => {
        id = store().addConnection({ fromId: 'o-a', toId: 'o-b', label: 'new' } as any)
        expect(await owed()).toBe(1)
      })
      await settled()
      expect(members(handle).connectionIds).toEqual([id])
      await quiet(handle)
    })

    it(`[${arm}] 4b. a connection taken off: out of the document, its ends stay, and owed no more`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-3', async () => {
        store().removeConnectionFromDiagram('k-ab')
        expect(await owed()).toBe(1)
      })
      await settled()
      expect(members(handle)).toEqual({ objectIds: ['o-a', 'o-b'], connectionIds: [], groupIds: [] })
      await quiet(handle)
    })

    it(`[${arm}] 5. the diagram left before its document came, then opened again: owed no more`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().addObjectToDiagram('o-c')
      expect(await owed()).toBe(1)
      await written()
      useModelStore.setState({ currentDiagramId: null })
      await sleep(20)
      store().setCurrentDiagram('dg-2')
      await sleep(100)
      release()
      const handle = await attached('dg-2')
      await settled()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c'])
      await quiet(handle)
    })

    it(`[${arm}] 6. a colleague puts another one on meanwhile: hers and mine are there`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().addObjectToDiagram('o-c')
        f.docs['dg-2'].change((d: any) => { d.objectIds.push('o-d'); d.layouts['o-d'] = box(900) })
      })
      await settled()
      expect([...members(handle).objectIds].sort()).toEqual(['o-a', 'o-b', 'o-c', 'o-d'])
      expect(plain(handle.doc().layouts['o-d'])).toEqual(box(900))
    })

    // My gesture was written while the diagram was closed; the session's own
    // record of it can outlive that. A colleague's later removal must win.
    for (const [what, next] of [
      ['opened', () => {}],
      ['opened, then its theme changed', () => { store().updateDiagram('dg-2', { skinId: 'c4' } as any) }],
      ['opened, then another object put on it', () => { store().addObjectToDiagram('o-d') }],
      ['opened, then a shape moved', () => { store().moveObject('o-a', { x: 333, y: 0 }) }],
    ] as const) {
      it(`[${arm}] 7. mine written with the diagram closed, taken off by a colleague, then ${what}: it stays off`, async () => {
        const f = await boot(arm)
        await closedDg2()
        store().addObjectToDiagram('o-c', 'dg-2')
        expect(await owed()).toBe(1)
        await vi.waitFor(async () => {
          expect(members(f.docs['dg-2']).objectIds).toContain('o-c')
          expect(await owed()).toBe(0)
        }, { timeout: 4_000 })
        colleague(f.docs['dg-2'], 'o-c', false)
        store().setCurrentDiagram('dg-2')
        const handle = await attached('dg-2')
        await written()
        expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
        next()
        await written()
        await sleep(300)
        expect(members(handle).objectIds).not.toContain('o-c')
        expect(Object.keys(plain(handle.doc().layouts)), 'nor a place for it').not.toContain('o-c')
      })
    }

    it(`[${arm}] 7b. « Expand », a colleague takes the group off, then I put an object on: the group stays off`, async () => {
      await boot(arm)
      const { diagramId, groupId } = await expand()
      const handle = await attached(diagramId)
      await sleep(2_600)
      expect(members(handle).groupIds, 'void-run guard: saved first').toEqual([groupId])
      handle.change((d: any) => { d.groupIds.splice(0, 1) })
      await seed()
      store().addObjectToDiagram('o-c')
      await written()
      await sleep(300)
      expect(members(handle)).toEqual({ objectIds: ['o-c'], connectionIds: [], groupIds: [] })
    })

    it(`[${arm}] 7c. taken off by me with the diagram closed, put back by a colleague, then another object put on: hers stays, at her place`, async () => {
      const f = await boot(arm)
      await closedDg2()
      store().removeObjectFromDiagram('o-b', 'dg-2')
      expect(await owed()).toBe(1)
      await settled()
      expect(members(f.docs['dg-2']).objectIds, 'void-run guard: written').toEqual(['o-a'])
      colleague(f.docs['dg-2'], 'o-b', true)
      const handle = await openAndAdd()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-d'])
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(900))
      if (arm === 'ordinary') expect(plain(f.registry.doc().diagrams['dg-2'].objectIds)).toEqual(['o-a', 'o-b', 'o-d'])
    })

    it(`[${arm}] 7d. put on, off and on again while the first is being written: it is there once`, async () => {
      const f = await boot(arm)
      await closedDg2()
      const release = f.holdDocument('dg-2')
      store().addObjectToDiagram('o-c', 'dg-2')
      await sleep(50)
      store().removeObjectFromDiagram('o-c', 'dg-2')
      store().addObjectToDiagram('o-c', 'dg-2')
      release()
      const handle = await openAndAdd()
      expect([...members(handle).objectIds].sort()).toEqual(['o-a', 'o-b', 'o-c', 'o-d'])
    })

    it(`[${arm}] 7e. put on and written, then taken off by me: it stays off`, async () => {
      const f = await boot(arm)
      await closedDg2()
      store().addObjectToDiagram('o-c', 'dg-2')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toContain('o-c'), { timeout: 4_000 })
      store().removeObjectFromDiagram('o-c', 'dg-2')
      const handle = await openAndAdd()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-d'])
    })

    it(`[${arm}] 7f. another tab took it off since: my older gesture is dropped, and no later write makes it`, async () => {
      const f = await boot(arm)
      await closedDg2()
      const { DiagramMemberIntents, noteLastGestures } = await import('./diagramMemberIntents')
      const key = workspaceRefKey(ref)
      store().addObjectToDiagram('o-c', 'dg-2')
      expect(await owed()).toBe(1)
      // Later than mine, and told before the replay of mine starts.
      for (const from = Date.now(); Date.now() < from + 3;);
      await noteLastGestures(key, [new DiagramMemberIntents('another-tab').record(key, {
        diagramId: 'dg-2', diagramName: 'dg-2', list: 'objectIds', id: 'o-c', entityName: 'o-c', present: false,
      })])
      await settled()
      expect(members(f.docs['dg-2']).objectIds, 'void-run guard: dropped, never written').toEqual(['o-a', 'o-b'])
      store().setCurrentDiagram('dg-2')
      const handle = await attached('dg-2')
      await seed()
      await written()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
      // A colleague puts it on at her place; mine must not come back over it.
      colleague(handle, 'o-c', true)
      store().addObjectToDiagram('o-d')
      await vi.waitFor(() => expect(members(handle).objectIds, 'void-run guard: the pass wrote').toContain('o-d'), { timeout: 4_000 })
      await sleep(300)
      expect(members(handle).objectIds).toContain('o-c')
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(900))
    })

    it(`[${arm}] 7l. a connection taken off by me with the diagram closed, put back by a colleague, then an object put on: hers stays`, async () => {
      const f = await boot(arm)
      store().setCurrentDiagram('dg-3')
      await attached('dg-3')
      await closedDg2()
      await window4()
      store().removeConnectionFromDiagram('k-ab', 'dg-3')
      await settled()
      expect(members(f.docs['dg-3']).connectionIds, 'void-run guard: written').toEqual([])
      f.docs['dg-3'].change((d: any) => { d.connectionIds.push('k-ab') })
      const handle = await openAndAdd('dg-3')
      expect(members(handle).connectionIds).toEqual(['k-ab'])
    })

    it(`[${arm}] 7m. one gesture of an earlier session and one of mine, before the document came: both saved, and owed no more`, async () => {
      const f = await boot(arm)
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      const handle = await beforeAttach(f, 'dg-2', async () => {
        diagramMemberIntents.record(workspaceRefKey(ref), {
          diagramId: 'dg-2', diagramName: 'dg-2', list: 'objectIds', id: 'o-d', entityName: 'o-d', present: true,
        })
        store().addObjectToDiagram('o-c')
        expect(await owed()).toBe(2)
      })
      await settled()
      expect(members(handle).objectIds.sort()).toEqual(['o-a', 'o-b', 'o-c', 'o-d'])
    })

    it(`[${arm}] 7g. the local save fails once: written later, and a colleague's removal still stands`, async () => {
      const f = await boot(arm)
      await closedDg2()
      const flush = vi.spyOn(repo, 'flush').mockRejectedValueOnce(new Error('disk full'))
      store().addObjectToDiagram('o-c', 'dg-2')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toContain('o-c'), { timeout: 4_000 })
      await sleep(100)
      expect(flush, 'void-run guard').toHaveBeenCalled()
      expect(await owed(), 'not lost: still in the journal').toBe(1)
      colleague(f.docs['dg-2'], 'o-c', false)
      const handle = await openAndAdd()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-d'])
    })

    it(`[${arm}] 7h. the tab closed right after the write: nothing is lost, nor made again over a colleague's removal`, async () => {
      const f = await boot(arm)
      await closedDg2()
      vi.spyOn(repo, 'flush').mockReturnValue(new Promise(() => {}))
      store().addObjectToDiagram('o-c', 'dg-2')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toContain('o-c'), { timeout: 4_000 })
      const { stopBridge, startBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      stopBridge()
      await sleep(50)
      expect(await owed(), 'void-run guard: no save was confirmed').toBe(1)
      diagramMemberIntents.__forgetInMemoryForTest(workspaceRefKey(ref))
      __resetBootCachedRootFallbackForTest()
      resetStores()
      vi.mocked(repo.flush).mockRestore()
      expect(members(f.docs['dg-2']).objectIds).toContain('o-c')
      colleague(f.docs['dg-2'], 'o-c', false)
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      const handle = await openAndAdd()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-d'])
    })

    // The gestures a replay leaves aside (`settled`, `covered`) are those carried
    // from another version: only a new session has them, and it owes nothing yet.
    it(`[${arm}] 7i. a session that starts again keeps no record of the last one's gestures`, async () => {
      const f = await boot(arm)
      await closedDg2()
      f.holdDocument('dg-2')
      store().addObjectToDiagram('o-c', 'dg-2')
      const { stopBridge, startBridge, __localDocEditsSizeForTest, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      expect(__localDocEditsSizeForTest(), 'void-run guard').toBe(1)
      stopBridge()
      expect(__localDocEditsSizeForTest()).toBe(0)
      __resetBootCachedRootFallbackForTest()
      resetStores()
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      expect(await owed(), 'the journal still has it').toBe(1)
      expect(__localDocEditsSizeForTest()).toBe(0)
    })

    it(`[${arm}] 7j. put on and written with the diagram closed, moved by a colleague while I edit: her place stays`, async () => {
      const f = await boot(arm)
      await closedDg2()
      store().addObjectToDiagram('o-c', 'dg-2')
      store().updateDiagram('dg-2', { layouts: { ...shown('dg-2').layouts, 'o-c': box(640) } } as any)
      await settled()
      expect(plain(f.docs['dg-2'].doc().layouts['o-c']), 'void-run guard: my place is written').toEqual(box(640))
      store().setCurrentDiagram('dg-2')
      const handle = await attached('dg-2')
      await seed()
      await written()
      colleague(handle, 'o-c', true)
      // Sooner than the refresh: the store still draws my place.
      expect(plain(shown('dg-2').layouts['o-c']), 'void-run guard').toEqual(box(640))
      store().addObjectToDiagram('o-d')
      await vi.waitFor(() => expect(members(handle).objectIds).toContain('o-d'), { timeout: 4_000 })
      await sleep(300)
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(900))
    })

    it(`[${arm}] 7k. put on and written with the diagram closed, then moved by me: my last place is kept`, async () => {
      const f = await boot(arm)
      await closedDg2()
      store().addObjectToDiagram('o-c', 'dg-2')
      await settled()
      expect(members(f.docs['dg-2']).objectIds, 'void-run guard: written').toContain('o-c')
      store().setCurrentDiagram('dg-2')
      const handle = await attached('dg-2')
      await seed()
      store().moveObject('o-c', { x: 777, y: 7 })
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts['o-c'].position)).toEqual({ x: 777, y: 7 })
    })

    // The store is a window: a listed connection it does not hold is not taken
    // off by a gesture on something else, whichever diagram lists it.
    const both = () => [{ type: 'object', id: 'o-c' }, { type: 'group', id: 'g-1' }]
    for (const [what, gesture, left] of [
      ['an object deleted', () => store().deleteObject('o-c'), ['o-c']],
      ['a selection deleted', () => { useModelStore.setState({ selectedItems: both() as any }); store().deleteSelectedItems() }, ['o-c', 'g-1']],
      ['an object taken off', () => store().removeObjectFromDiagram('o-c', 'dg-3'), ['o-c']],
      ['objects taken off', () => store().removeObjectsFromDiagram(['o-c'], 'dg-3'), ['o-c']],
      ['a group taken off', () => store().removeGroupFromDiagram('g-1', 'dg-3'), ['g-1']],
      ['groups taken off', () => store().removeGroupsFromDiagram(['g-1'], 'dg-3'), ['g-1']],
    ] as const) {
      it(`[${arm}] 13. ${what}, the diagram closed: opened next and edited, it keeps its connection`, async () => {
        const f = await neighbour(arm)
        gesture()
        expect(shown('dg-3').connectionIds, 'on screen').toEqual(['k-ab'])
        await written()
        store().setCurrentDiagram('dg-3')
        const handle = await attached('dg-3')
        await seed(['o-a', 'o-b', 'o-d'])
        await written()
        store().addObjectToDiagram('o-d')
        await vi.waitFor(() => expect(members(handle).objectIds, 'void-run guard: the pass wrote').toContain('o-d'), { timeout: 4_000 })
        await settled()
        await sleep(300)
        const gone: readonly string[] = left
        const wanted = {
          objectIds: ['o-a', 'o-b', 'o-c', 'o-d'].filter((id) => !gone.includes(id)),
          connectionIds: ['k-ab'],
          groupIds: ['g-1'].filter((id) => !gone.includes(id)),
        }
        const drawn = members(f.docs['dg-3'])
        expect({ ...drawn, objectIds: [...drawn.objectIds].sort() }).toEqual(wanted)
        expect(shown('dg-3').connectionIds, 'on screen').toEqual(['k-ab'])
        if (arm === 'ordinary') expect(plain(f.registry.doc().diagrams['dg-3'].connectionIds), 'the registry').toEqual(['k-ab'])
      })
    }

    it(`[${arm}] 13b. an object deleted, undone and deleted again: the closed diagram keeps its connection`, async () => {
      const f = await neighbour(arm)
      const { undoHistory } = await import('../history/undoHistory')
      const here = () => shown('dg-1').objectIds.includes('o-d')
      store().addObjectToDiagram('o-d')
      await settled()
      await written()
      store().deleteObject('o-d')
      await written()
      expect(undoHistory.undo()).toBe(true)
      await written()
      expect([here(), shown('dg-3').connectionIds], 'undone').toEqual([true, ['k-ab']])
      expect(undoHistory.redo()).toBe(true)
      await written()
      expect([here(), shown('dg-3').connectionIds], 'done again').toEqual([false, ['k-ab']])
      store().setCurrentDiagram('dg-3')
      const handle = await attached('dg-3')
      await seed(['o-a', 'o-b', 'o-c'])
      store().removeObjectFromDiagram('o-c')
      await vi.waitFor(() => expect(members(handle).objectIds, 'void-run guard: the pass wrote').not.toContain('o-c'), { timeout: 4_000 })
      await sleep(300)
      expect(members(f.docs['dg-3']).connectionIds).toEqual(['k-ab'])
    })

    // The connection itself is still in the model: nothing here knew it ended on
    // the object. So its id is not dangling, and it stays listed; without its
    // end, the canvas draws nothing for it (e2e/boot/members-before-attach.spec.ts).
    it(`[${arm}] 13c. an object deleted while a connection to it is not loaded: the object leaves, the id stays listed`, async () => {
      const f = await neighbour(arm)
      store().deleteObject('o-b')
      await written()
      store().setCurrentDiagram('dg-3')
      const handle = await attached('dg-3')
      await seed(['o-a', 'o-d'])
      await written()
      store().addObjectToDiagram('o-d')
      await vi.waitFor(() => expect(members(handle).objectIds).toContain('o-d'), { timeout: 4_000 })
      await sleep(300)
      expect(members(f.docs['dg-3']).objectIds).not.toContain('o-b')
      expect(store().objects.map((o) => o.id)).not.toContain('o-b')
      expect(members(f.docs['dg-3']).connectionIds).toEqual(['k-ab'])
    })

    it(`[${arm}] 8. nothing owed: an open writes nothing in the document`, async () => {
      const f = await boot(arm)
      const before = changes(f.docs['dg-2'])
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      await written()
      await sleep(300)
      expect(changes(f.docs['dg-2'])).toBe(before)
    })

    it(`[${arm}] 8b. an object of it deleted from the model beforehand: the journal owes the diagram nothing, the open writes nothing`, async () => {
      const f = await neighbour(arm)
      store().deleteObject('o-c')
      await written()
      const before = changes(f.docs['dg-3'])
      store().setCurrentDiagram('dg-3')
      await attached('dg-3')
      await written()
      await sleep(300)
      expect(changes(f.docs['dg-3'])).toBe(before)
    })

    // Summary only: an ordinary workspace loses a setting changed on a closed
    // diagram, with or without a member (not covered here).
    if (arm === 'summary') it(`[${arm}] 9b. both changed with the diagram closed, the member written by the replay: the setting is still owed, and saved at the open`, async () => {
      const f = await boot(arm)
      await closedDg2()
      store().updateDiagram('dg-2', { skinId: 'c4' } as any)
      store().addObjectToDiagram('o-c', 'dg-2')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toContain('o-c'), { timeout: 4_000 })
      expect(f.docs['dg-2'].doc().skinId, 'void-run guard: the setting waits for the open').not.toBe('c4')
      store().setCurrentDiagram('dg-2')
      const handle = await attached('dg-2')
      await vi.waitFor(() => expect(handle.doc().skinId).toBe('c4'), { timeout: 4_000 })
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c'])
    })

    it(`[${arm}] 9. a setting and a member changed before the document came: both are saved`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().updateDiagram('dg-2', { skinId: 'c4' } as any)
        store().addObjectToDiagram('o-c')
      })
      await settled()
      // The member is the replay's, the setting the write pass's, a debounce later.
      await vi.waitFor(() => expect(handle.doc().skinId).toBe('c4'), { timeout: 2_000 })
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c'])
      await quiet(handle)
    })

    // A member put on during the boot is not kept: nothing may offer it. The
    // canvas waits for `editReady`, « Expand » → create for the opening's end.
    it(`[${arm}] 10. during the boot, no gesture that puts a member on is open`, async () => {
      const f = fixture(arm)
      ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'current' }
      ;(await import('./workspace')).primeActiveWorkspaceRef(ref)
      localStorage.setItem('maplespire:bootFromServer', 'true')
      const release = f.holdDocument('dg-1')
      const { startBridge } = await import('./bridge')
      store().setCurrentDiagram('dg-1')
      const started = startBridge(ref)
      await vi.waitFor(() => expect(shown('dg-1')).toBeTruthy())
      await sleep(200)
      expect(await activeHandle(), 'void-run guard: not attached yet').toBeNull()
      expect([isWorkspaceOpen(), useAutomergeStatus.getState().editReady]).toEqual([false, false])
      release()
      await started
      await attached('dg-1')
      expect([isWorkspaceOpen(), useAutomergeStatus.getState().editReady]).toEqual([true, true])
    })

    const FULL = { objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: ['k-ab'], groupIds: ['g-1'] }
    const TAKE_OFF: Array<[ListName, string, () => void]> = [
      ['objectIds', 'o-c', () => store().removeObjectFromDiagram('o-c')],
      ['connectionIds', 'k-ab', () => store().removeConnectionFromDiagram('k-ab')],
      ['groupIds', 'g-1', () => store().removeGroupFromDiagram('g-1')],
    ]
    for (const [list, id, takeOff] of TAKE_OFF) {
      it(`[${arm}] 14a. ${id} taken off before the document came, then taken off and put back in another tab: it stays, here too`, async () => {
        const f = await boot(arm, true)
        const handle = await beforeAttach(f, 'dg-3', async () => {
          takeOff()
          expect(await owed()).toBe(1)
          await otherTab('dg-3', list, id, false)
          await otherTab('dg-3', list, id, true)
        })
        await settled()
        await written()
        expect(members(handle)).toEqual(FULL)
        expect(shown('dg-3')[list], 'on this screen').toEqual(FULL[list])
        registryAgrees(arm, f, 'dg-3')
        await quiet(handle)
      })

      it(`[${arm}] 14b. ${id} taken off before the document came, later than the other tab put it back: it goes`, async () => {
        const f = await boot(arm, true)
        const handle = await beforeAttach(f, 'dg-3', async () => {
          await otherTab('dg-3', list, id, true)
          await sleep(3)
          takeOff()
        })
        await settled()
        await written()
        expect(members(handle)).toEqual({ ...FULL, [list]: FULL[list].filter((x) => x !== id) })
        expect(shown('dg-3')[list], 'on this screen').not.toContain(id)
        registryAgrees(arm, f, 'dg-3')
      })
    }

    it(`[${arm}] 14c. an object put on before the document came, then put on and taken off in another tab: it is off, its place too`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        store().addObjectToDiagram('o-c')
        await otherTab('dg-2', 'objectIds', 'o-c', true)
        await otherTab('dg-2', 'objectIds', 'o-c', false)
      })
      await settled()
      await written()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
      expect(Object.keys(plain(handle.doc().layouts)), 'nor a place for it').not.toContain('o-c')
      expect(shown('dg-2').objectIds, 'on this screen').not.toContain('o-c')
      registryAgrees(arm, f, 'dg-2')
    })

    it(`[${arm}] 14d. the other tabs' gestures cannot be read: nothing is written, the open goes on, the gesture stays owed until they can`, async () => {
      const f = await boot(arm, true)
      beforeRead = (key) => { if (key === LAST_GESTURES) throw new Error('database closed') }
      const handle = await beforeAttach(f, 'dg-3', async () => {
        store().removeObjectFromDiagram('o-c')
        await otherTab('dg-3', 'objectIds', 'o-c', true)
      })
      await sleep(1_000)
      expect(await owed(), 'the badge says so').toBe(1)
      expect(members(handle)).toEqual(FULL)
      // What is done now has nothing to wait for.
      await seed()
      store().addObjectToDiagram('o-d')
      await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c', 'o-d']), { timeout: 2_000 })
      registryAgrees(arm, f, 'dg-3')
      beforeRead = () => {}
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 6_000, interval: 50 })
      await written()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c', 'o-d'])
    }, 15_000)

    it(`[${arm}] 14e. they never answer: the open goes on, and the gesture is made once they do`, async () => {
      const f = await boot(arm, true)
      beforeRead = (key) => (key === LAST_GESTURES ? new Promise(() => {}) : undefined)
      const handle = await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await sleep(1_000)
      expect([await owed(), members(handle).objectIds]).toEqual([1, ['o-a', 'o-b', 'o-c']])
      beforeRead = () => {}
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 9_000, interval: 50 })
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
    }, 20_000)

    it(`[${arm}] 14i. the browser's database neither reads nor writes: the gesture is on no disk, so it is made`, async () => {
      const f = await boot(arm, true)
      const handle = await beforeAttach(f, 'dg-3', () => {
        beforeRead = () => { throw new Error('database closed') }
        beforeWrite = () => { throw new Error('database closed') }
        store().removeObjectFromDiagram('o-c')
      })
      await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b']), { timeout: 2_000 })
      expect(uncompared(), 'said, and why').toEqual([expect.stringContaining('(not-on-disk, 1 failed readings)')])
    })

    it(`[${arm}] 14k. it answers neither: the open goes on, and the gesture is made all the same`, async () => {
      const f = await boot(arm, true)
      let answer = () => {}
      const until = new Promise<void>((resolve) => { answer = resolve })
      const handle = await beforeAttach(f, 'dg-3', () => {
        beforeRead = (key) => (key === LAST_GESTURES ? until : undefined)
        beforeWrite = () => until
        store().removeObjectFromDiagram('o-c')
      })
      try {
        await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b']), { timeout: 25_000, interval: 50 })
      } finally {
        // Later writes queue behind these.
        answer()
      }
    }, 30_000)

    it(`[${arm}] 14l. the other tabs' gestures cannot be read any more just before the write: it waits, and theirs wins`, async () => {
      const f = await boot(arm, true)
      let reads = 0
      const handle = await beforeAttach(f, 'dg-3', () => {
        store().removeObjectFromDiagram('o-c')
        beforeRead = async (key) => {
          if (key !== LAST_GESTURES || ++reads === 1) return
          if (reads === 2) await otherTab('dg-3', 'objectIds', 'o-c', true)
          throw new Error('database closed')
        }
      })
      await vi.waitFor(() => expect(reads, 'void-run guard').toBeGreaterThan(1), { timeout: 2_000 })
      await sleep(500)
      expect([await owed(), members(handle).objectIds]).toEqual([1, FULL.objectIds])
      beforeRead = () => {}
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 6_000, interval: 50 })
      await written()
      expect(members(handle)).toEqual(FULL)
    }, 15_000)

    /** The objects of dg-3 each screen drew while `run` ran: listed by the open
     * diagram, and loaded. The first one after an open is the copy the store
     * kept while the diagram was closed. */
    const screens = async (run: () => Promise<void>): Promise<string[]> => {
      const seen = new Set<string>()
      const stop = useModelStore.subscribe(() => {
        if (store().currentDiagramId !== 'dg-3' || !shown('dg-3')) return
        const loaded = new Set(store().objects.map(({ id }) => id))
        seen.add(shown('dg-3').objectIds.filter((id: string) => loaded.has(id)).join())
      })
      try { await run() } finally { stop() }
      return [...seen]
    }
    const uncompared = () => vi.mocked(console.error).mock.calls.map(([said]) => String(said))
      .filter((said) => said.includes("not compared with the other tabs' gestures"))
    const FAILURES: Array<[string, () => void | Promise<unknown>]> = [
      ['fail', () => { throw new Error('database closed') }],
      ['never answer', () => new Promise(() => {})],
    ]
    for (const [what, failure] of FAILURES) for (const closed of [false, true]) {
      it(`[${arm}] 14m. the readings ${what} for good, the diagram ${closed ? 'closed' : 'open'}: a few tries, then the gesture is written, and said`, async () => {
        const f = await boot(arm, true)
        let reads = 0
        beforeRead = (key) => {
          if (key !== LAST_GESTURES) return
          reads += 1
          return failure()
        }
        const release = f.holdDocument('dg-3')
        store().setCurrentDiagram('dg-3')
        await sleep(0)
        await painted('dg-3')
        store().removeObjectFromDiagram('o-c')
        const seen = await screens(async () => {
          await written()
          if (closed) store().setCurrentDiagram('dg-1')
          release()
          await attached(closed ? 'dg-1' : 'dg-3')
          // Each open asks for a replay at once: they are no tries of their own.
          // Opened again meanwhile, dg-3 is still as the user left it.
          for (const id of closed ? ['dg-2', 'dg-3', 'dg-2', 'dg-1'] : []) {
            store().setCurrentDiagram(id)
            await attached(id)
          }
          await sleep(what === 'fail' ? 1_000 : 4_500)
          expect([await owed(), members(f.docs['dg-3']).objectIds, uncompared()], 'it is tried again first').toEqual([1, FULL.objectIds, []])
          if (closed && what === 'fail') expect(reads, 'void-run guard: asked again and again').toBeGreaterThan(3)
          await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 28_000, interval: 50 })
          await written()
        })
        expect(members(f.docs['dg-3']).objectIds).toEqual(['o-a', 'o-b'])
        // Silent, the reading before the write fails late enough to count too.
        expect(uncompared(), 'said once').toEqual([expect.stringContaining(`(tries, ${what === 'fail' ? 3 : 4} failed readings)`)])
        expect(seen, 'void-run guard: the screen was watched').toContain('o-a,o-b')
        expect(seen.filter((ids) => ids.includes('o-c')), 'never back on this screen').toEqual([])
        registryAgrees(arm, f, 'dg-3')
      }, 45_000)
    }

    it(`[${arm}] 14n. the readings fail once, the diagram closed: the next one compares, and theirs wins`, async () => {
      const f = await boot(arm, true)
      let failed = 0
      beforeRead = (key) => { if (key === LAST_GESTURES && failed++ === 0) throw new Error('database closed') }
      const release = f.holdDocument('dg-3')
      store().setCurrentDiagram('dg-3')
      await sleep(0)
      await painted('dg-3')
      store().removeObjectFromDiagram('o-c')
      await written()
      await otherTab('dg-3', 'objectIds', 'o-c', true)
      store().setCurrentDiagram('dg-1')
      release()
      await attached('dg-1')
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 8_000, interval: 50 })
      expect(failed, 'void-run guard: read again').toBeGreaterThan(1)
      expect(members(f.docs['dg-3'])).toEqual(FULL)
      expect(uncompared()).toEqual([])
      // The copy kept while it was closed had my gesture: the next open starts from it.
      expect(shown('dg-3').objectIds, 'its closed copy').toEqual(FULL.objectIds)
      await openAndAdd('dg-3')
      expect(members(f.docs['dg-3']).objectIds).toEqual([...FULL.objectIds, 'o-d'])
      expect(shown('dg-3').objectIds, 'on this screen').toEqual([...FULL.objectIds, 'o-d'])
      registryAgrees(arm, f, 'dg-3')
    }, 20_000)

    it(`[${arm}] 14p. the readings failed for good once, then answered: a later gesture has all its tries again, and theirs wins`, async () => {
      const f = await boot(arm, true)
      beforeRead = (key) => { if (key === LAST_GESTURES) throw new Error('database closed') }
      await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 12_000, interval: 50 })
      expect(uncompared(), 'void-run guard').toHaveLength(1)
      beforeRead = () => {}
      store().setCurrentDiagram('dg-1')
      await attached('dg-1')
      let reads = 0
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().removeObjectFromDiagram('o-b')
        beforeRead = async (key) => {
          if (key !== LAST_GESTURES || ++reads !== 2) return
          await otherTab('dg-2', 'objectIds', 'o-b', true)
          throw new Error('database closed')
        }
      })
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 8_000, interval: 50 })
      await written()
      expect(reads, 'void-run guard: read again').toBeGreaterThan(2)
      expect(uncompared()).toHaveLength(1)
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
    }, 30_000)

    it(`[${arm}] 14q. the same while another diagram still waits for its document: theirs wins`, async () => {
      const f = await boot(arm, true)
      await closedDg2()
      beforeRead = (key) => { if (key === LAST_GESTURES) throw new Error('database closed') }
      const release = f.holdDocument('dg-3')
      store().setCurrentDiagram('dg-3')
      await sleep(0)
      await painted('dg-3')
      store().removeObjectFromDiagram('o-c')
      await sleep(7_500) // Three failures: at 0, 2 and 6 s.
      expect([await owed(), uncompared()], 'void-run guard: no document to write in').toEqual([1, []])
      let answered = 0
      beforeRead = (key) => { if (key === LAST_GESTURES) answered += 1 }
      store().addObjectToDiagram('o-d', 'dg-3')
      await vi.waitFor(() => expect(answered, 'void-run guard: they answer again').toBeGreaterThan(0), { timeout: 4_000 })
      await sleep(300)
      let failed = 0
      beforeRead = async (key) => {
        // Twice: the count not ended, the second would be the one before the write.
        if (key !== LAST_GESTURES || ++failed > 2) return
        if (failed === 1) await otherTab('dg-2', 'objectIds', 'o-b', true)
        throw new Error('database closed')
      }
      store().removeObjectFromDiagram('o-b', 'dg-2')
      await vi.waitFor(() => expect(failed, 'void-run guard: read again').toBeGreaterThan(2), { timeout: 9_000 })
      await written()
      expect(uncompared()).toEqual([])
      expect(members(f.docs['dg-2']).objectIds).toEqual(['o-a', 'o-b'])
      release()
      await attached('dg-3')
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 12_000, interval: 50 })
    }, 45_000)

    it(`[${arm}] 14o. the tab closed while the readings are tried again: the gesture is on the disk, and made at the next start`, async () => {
      const f = await boot(arm, true)
      beforeRead = (key) => { if (key === LAST_GESTURES) throw new Error('database closed') }
      await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await sleep(500)
      expect([await owed(), members(f.docs['dg-3']).objectIds], 'void-run guard: still waiting').toEqual([1, FULL.objectIds])
      const { stopBridge, startBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      stopBridge()
      await sleep(50)
      diagramMemberIntents.__forgetInMemoryForTest(workspaceRefKey(ref))
      __resetBootCachedRootFallbackForTest()
      resetStores()
      beforeRead = () => {}
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      await vi.waitFor(() => expect(members(f.docs['dg-3']).objectIds).toEqual(['o-a', 'o-b']), { timeout: 6_000 })
      await settled()
    }, 20_000)

    it(`[${arm}] 14r. two failed readings, then the session starts again: it has all its tries, and theirs wins`, async () => {
      const f = await boot(arm, true)
      let failures = 0
      const refuse = (key: string) => {
        if (key !== LAST_GESTURES) return
        failures += 1
        throw new Error('database closed')
      }
      beforeRead = refuse
      await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await vi.waitFor(() => expect(failures, 'void-run guard').toBe(2), { timeout: 4_000, interval: 50 })
      const { stopBridge, startBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      stopBridge()
      // Far enough from the last failure for the next one to count.
      await sleep(1_900)
      await otherTab('dg-3', 'objectIds', 'o-c', true)
      __resetBootCachedRootFallbackForTest()
      resetStores()
      failures = 0
      beforeRead = (key) => { if (failures < 2) refuse(key) }
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 12_000, interval: 50 })
      expect(failures, 'void-run guard: refused again').toBe(2)
      expect(uncompared()).toEqual([])
      expect(members(f.docs['dg-3']).objectIds).toEqual(FULL.objectIds)
    }, 30_000)

    for (const what of ['cut and pasted on it', 'another one of its own'] as const) {
      it(`[${arm}] 14s. the browser's database is dead and a first diagram has no document yet: the gesture on a second one (${what}) is made at once`, async () => {
        const f = await boot(arm, true)
        await closedDg2()
        const release = f.holdDocument('dg-3')
        store().setCurrentDiagram('dg-3')
        await sleep(0)
        await painted('dg-3')
        beforeRead = () => { throw new Error('database closed') }
        beforeWrite = () => { throw new Error('database closed') }
        store().removeObjectFromDiagram('o-c')
        if (what === 'cut and pasted on it') store().addObjectToDiagram('o-c', 'dg-2')
        else {
          store().removeObjectFromDiagram('o-b', 'dg-2')
          store().addObjectToDiagram('o-b', 'dg-2')
          store().removeObjectFromDiagram('o-b', 'dg-2')
        }
        const there = what === 'cut and pasted on it' ? ['o-a', 'o-b', 'o-c'] : ['o-a']
        // On no disk: closed now, the tab would lose it. The first retry comes after 2 s.
        await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toEqual(there), { timeout: 1_200, interval: 20 })
        expect(members(f.docs['dg-3']), 'void-run guard: the first one still waits').toEqual(FULL)
        expect(await activeHandle()).toBeNull()
        expect(uncompared()[0], 'void-run guard: the database was dead').toContain('(not-on-disk, ')
        release()
        const handle = await attached('dg-3')
        await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b']), { timeout: 8_000, interval: 50 })
        await written()
        expect(members(f.docs['dg-2']).objectIds, 'and stays so').toEqual(there)
        // The server of this suite never learns of a write: in a summary workspace
        // the closed copy goes back to its list (as before this change).
        if (arm === 'ordinary') expect(shown('dg-2').objectIds, 'its closed copy').toEqual(there)
        registryAgrees(arm, f, 'dg-2')
        registryAgrees(arm, f, 'dg-3')
      }, 20_000)
    }

    it(`[${arm}] 14u. two closed diagrams, the readings fail just before the first write: one try for both, then both are made`, async () => {
      const f = await boot(arm, true)
      await closedDg2()
      store().setCurrentDiagram('dg-3')
      await attached('dg-3')
      store().setCurrentDiagram('dg-1')
      await attached('dg-1')
      await window4()
      let reads = 0
      beforeRead = (key) => { if (key === LAST_GESTURES && ++reads > 1) throw new Error('database closed') }
      store().removeObjectFromDiagram('o-c', 'dg-3')
      store().removeObjectFromDiagram('o-b', 'dg-2')
      await sleep(1_200)
      expect(reads, 'the second diagram asks nothing more').toBe(2)
      expect([await owed(), members(f.docs['dg-3']).objectIds, members(f.docs['dg-2']).objectIds]).toEqual([2, FULL.objectIds, ['o-a', 'o-b']])
      beforeRead = () => {}
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 6_000, interval: 50 })
      expect([members(f.docs['dg-3']).objectIds, members(f.docs['dg-2']).objectIds]).toEqual([['o-a', 'o-b'], ['o-a']])
      expect(uncompared()).toEqual([])
    }, 15_000)

    it(`[${arm}] 14t. the reading fails after another workspace was opened: nothing is written in that one's journal`, async () => {
      const f = await boot(arm, true)
      let fail = () => {}
      const answer = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('database closed')) })
      answer.catch(() => {})
      let asked = 0
      beforeRead = (key) => {
        if (key !== LAST_GESTURES) return
        asked += 1
        return answer
      }
      await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await vi.waitFor(() => expect(asked, 'void-run guard: being read').toBeGreaterThan(0), { timeout: 1_000 })
      const { stopBridge } = await import('./bridge')
      const unread = () => vi.mocked(console.warn).mock.calls.filter(([said]) => String(said).includes('gestures cannot be read')).length
      expect(unread(), 'void-run guard: not given up yet').toBe(0)
      stopBridge()
      ;(await import('./workspace')).primeActiveWorkspaceRef({ landscapeId: 'another-one', versionId: 'v-9' })
      await sleep(100)
      journalWrites.length = 0
      fail()
      await sleep(300)
      expect(unread(), 'void-run guard: it failed after the switch').toBe(1)
      expect(journalWrites).toEqual([])
      expect(await owed(), 'void-run guard: there was something to write').toBe(1)
    })

    it(`[${arm}] 14j. left before the document came, written by the replay, put back by a colleague: the registry keeps up`, async () => {
      const f = await boot(arm, true)
      const release = f.holdDocument('dg-3')
      store().setCurrentDiagram('dg-3')
      await sleep(0)
      await painted('dg-3')
      store().removeObjectFromDiagram('o-c')
      await written()
      store().setCurrentDiagram('dg-1')
      release()
      await attached('dg-1')
      await settled()
      expect(members(f.docs['dg-3']).objectIds, 'void-run guard: written').toEqual(['o-a', 'o-b'])
      colleague(f.docs['dg-3'], 'o-c', true)
      await openAndAdd('dg-3')
      expect(members(f.docs['dg-3']).objectIds).toEqual(['o-a', 'o-b', 'o-c', 'o-d'])
      registryAgrees(arm, f, 'dg-3')
    })

    it(`[${arm}] 14f. the other tab puts it back while this one is about to write: it stays`, async () => {
      const f = await boot(arm, true)
      let reads = 0
      const handle = await beforeAttach(f, 'dg-3', async () => {
        store().removeObjectFromDiagram('o-c')
        // Told between the first reading and the one before the write.
        beforeRead = async (key) => {
          if (key === LAST_GESTURES && ++reads === 2) await otherTab('dg-3', 'objectIds', 'o-c', true)
        }
      })
      await settled()
      await written()
      expect(reads, 'void-run guard').toBeGreaterThan(1)
      expect(members(handle)).toEqual(FULL)
      expect(shown('dg-3').objectIds, 'on this screen').toContain('o-c')
    })

    it(`[${arm}] 14g. put back by me while the other tabs are being read: my last gesture is the one kept`, async () => {
      const f = await boot(arm, true)
      let release = () => {}
      const until = new Promise<void>((resolve) => { release = resolve })
      const handle = await beforeAttach(f, 'dg-3', () => {
        store().removeObjectFromDiagram('o-c')
        beforeRead = (key) => (key === LAST_GESTURES ? until : undefined)
      })
      await seed()
      store().addObjectToDiagram('o-c')
      release()
      await settled()
      await written()
      expect(members(handle)).toEqual(FULL)
      await quiet(handle)
    })

    it(`[${arm}] 14h. one tab, no gesture elsewhere: written as soon as the document is there`, async () => {
      const f = await boot(arm, true)
      const handle = await beforeAttach(f, 'dg-3', () => store().removeObjectFromDiagram('o-c'))
      await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b']), { timeout: 450, interval: 20 })
    })

    const place = (id: string, x: number, on = 'dg-3') => {
      store().updateDiagram(on, { layouts: { ...shown(on).layouts, [id]: box(x) } } as any)
    }

    it(`[${arm}] 15a. taken off and put on again elsewhere before the document came: saved where I put it`, async () => {
      const f = await boot(arm, true)
      const handle = await beforeAttach(f, 'dg-3', async () => {
        store().removeObjectFromDiagram('o-c')
        store().addObjectToDiagram('o-c')
        place('o-c', 640)
      })
      await settled()
      expect(members(handle)).toEqual(FULL)
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(640))
      expect(plain(shown('dg-3').layouts['o-c'])).toEqual(box(640))
      expect(await owed()).toBe(0)
      await quiet(handle)
    })

    it(`[${arm}] 15b. taken off, put back where it was, moved by a colleague meanwhile: her place stays`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().removeObjectFromDiagram('o-b')
        store().addObjectToDiagram('o-b')
        colleague(f.docs['dg-2'], 'o-b', true)
      })
      await settled()
      expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(900))
    })

    it(`[${arm}] 15c. taken off, put on, off and on again elsewhere, before any write: the last place is saved`, async () => {
      const f = await boot(arm, true)
      const handle = await beforeAttach(f, 'dg-3', async () => {
        for (let turn = 0; turn < 2; turn += 1) {
          store().removeObjectFromDiagram('o-c')
          store().addObjectToDiagram('o-c')
          place('o-c', 640)
        }
      })
      await settled()
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(640))
    })

    for (const [what, last, x] of [['later in another tab, at its own place', 'theirs', 900], ['earlier in another tab', 'mine', 640]] as const) {
      it(`[${arm}] 15e. taken off and put on again elsewhere, and ${what}: ${last} is saved`, async () => {
        const f = await boot(arm)
        const mine = async () => {
          store().removeObjectFromDiagram('o-b')
          store().addObjectToDiagram('o-b')
          place('o-b', 640, 'dg-2')
          await sleep(3)
        }
        const handle = await beforeAttach(f, 'dg-2', async () => {
          if (last === 'theirs') await mine()
          await otherTab('dg-2', 'objectIds', 'o-b', false)
          await otherTab('dg-2', 'objectIds', 'o-b', true)
          colleague(f.docs['dg-2'], 'o-b', true)
          await sleep(3)
          if (last === 'mine') await mine()
        })
        await settled()
        expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
        expect(plain(handle.doc().layouts['o-b'])).toEqual(box(x))
      })
    }

    it(`[${arm}] 15d. put on where an earlier place of it was left behind: saved where I put it`, async () => {
      const f = await boot(arm)
      f.docs['dg-2'].change((d: any) => { d.layouts['o-c'] = box(50) })
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().addObjectToDiagram('o-c')
        place('o-c', 640, 'dg-2')
      })
      await settled()
      expect(members(handle).objectIds).toContain('o-c')
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(640))
    })

    it(`[${arm}] 12. the tab closed before the document came: saved at the next start`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().addObjectToDiagram('o-c')
      expect(await owed()).toBe(1)
      await sleep(50)
      const { stopBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      stopBridge()
      await sleep(50)
      diagramMemberIntents.__forgetInMemoryForTest(workspaceRefKey(ref))
      __resetBootCachedRootFallbackForTest()
      resetStores()
      release()
      expect(members(f.docs['dg-2']).objectIds).toEqual(['o-a', 'o-b'])
      const { startBridge } = await import('./bridge')
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 5_000 })
      await settled()
    })
  }

  for (const arm of ['monolith', 'classic'] as Arm[]) {
    it(`[${arm}] 11. boot-from-server off: « Expand » is saved, and nothing is journaled`, async () => {
      await boot(arm)
      const { diagramId, groupId } = await expand()
      expect(await owed()).toBe(0)
      const handle = await attached(diagramId)
      await written()
      expect(members(handle)).toEqual({ objectIds: [], connectionIds: [], groupIds: [groupId] })
      await quiet(handle)
    })
  }
})
