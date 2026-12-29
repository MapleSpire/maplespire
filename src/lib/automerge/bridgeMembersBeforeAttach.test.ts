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

import { change as changeDoc, clone as cloneDoc, decodeChange, getAllChanges, merge as mergeDocs } from '@automerge/automerge'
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
let beforeWrite: (key: string) => void | Promise<unknown> = () => {}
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
      await beforeWrite(key)
      kv.set(key, value)
    },
    del: async (key: string) => {
      if (key.includes('diagram-member-intents')) journalWrites.push(`${namespace} ${key}`)
      await beforeWrite(key)
      kv.delete(key)
    },
    update: async (key: string, fn: (value: unknown) => unknown) => {
      await beforeWrite(key)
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
/** Where every diagram of the fixture draws them. Before the document comes the
 * diagram has no places: the server's render says them in the object, in a
 * summary workspace. An ordinary one's gives the object's own place instead. */
const DRAWN_AT: Record<string, number> = { 'o-a': 10, 'o-b': 20 }
const objectOf = (id: string) => ({
  id, type: 'system', name: id, position: { x: ref === DEFAULT_WORKSPACE_REF ? DRAWN_AT[id] ?? 0 : 0, y: 0 }, size: { width: 100, height: 50 },
  tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
})
const groupOf = (id: string) => ({
  id, name: id, color: '#EFEDE9', objectIds: [], position: { x: 0, y: 0 }, size: { width: 300, height: 200 },
  tagAssignments: {}, tagOrder: [],
})
const OBJECT_IDS = ['o-a', 'o-b', 'o-c', 'o-d']
/** What a test gives a diagram's document beside the usual, from its first change. */
let madeWith: (id: string) => Record<string, unknown> = () => ({})
/** The places the server's answer of a first opening has, where it has them. */
let firstPaint: (id: string) => Record<string, unknown> = () => ({})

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
  // Drawn an hour ago: a place given in this very second has no order with mine.
  const clock = Date.now()
  const hourAgo = vi.spyOn(Date, 'now').mockReturnValue(clock - 3_600_000)
  for (const id of ['dg-1', 'dg-2', 'dg-3']) {
    docs[id] = repo.create<any>({
      name: id, type: 'container', skinId: 'studio', ...lists(id),
      layouts: { 'o-a': box(10), 'o-b': box(20) }, comments: {}, flows: {}, checkpoints: [], ...madeWith(id),
    })
    metas[id] = { id, name: id, type: 'container', docUrl: docs[id].url, ...lists(id), ...('groupIds' in madeWith(id) ? { groupIds: ['g-1'] } : {}) }
  }
  hourAgo.mockRestore()
  expect(decodeChange(getAllChanges(docs['dg-2'].doc())[0]).time, 'void-run guard: an hour ago').toBeLessThan(clock / 1000 - 3_000)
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
      ? { meta: metas[id], diagram: { ...plain(metas[id]), docUrl: undefined, layouts: {}, ...firstPaint(id) }, comments: [], flows: [] }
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

async function open(arm: Arm, left = 0): Promise<void> {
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
  expect(await owed()).toBeLessThanOrEqual(left)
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

/** Another person's change, under their own actor, dated by their clock. */
function someoneElse(handle: any, atMs: number, fn: (doc: any) => void): void {
  handle.update((doc: any) => mergeDocs(doc, changeDoc(cloneDoc(doc), { time: Math.floor(atMs / 1000) }, fn)))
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
    // The summary tests share one workspace: a place sent by one hides the next one's.
    const { pendingPlacementIntents } = await import('./placementIntents')
    for (const id of ['dg-1', 'dg-2', 'dg-3']) pendingPlacementIntents.acknowledge(workspaceRefKey(ref), id, Number.MAX_SAFE_INTEGER)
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

    /** No storage of the browser takes or gives anything. */
    const noStorage = (failure: () => void | Promise<unknown>) => {
      beforeRead = failure
      beforeWrite = failure
      // A browser that blocks storage throws on the property itself.
      vi.spyOn(globalThis, 'localStorage', 'get').mockImplementation(() => { throw new DOMException('refused', 'SecurityError') })
    }
    const uncompared = () => vi.mocked(console.error).mock.calls.map(([said]) => String(said))
      .filter((said) => said.includes("not compared with the other tabs' gestures"))
    const FAILURES: Array<[string, () => void | Promise<unknown>]> = [
      ['fail', () => { throw new Error('database closed') }],
      ['never answer', () => new Promise(() => {})],
    ]
    for (const [what, failure] of FAILURES) {
      it(`[${arm}] 14i. no storage of the browser can be used, its readings ${what}: the gesture is made all the same, at once, and said`, async () => {
        const f = await boot(arm, true)
        let answer = () => {}
        const until = new Promise<void>((resolve) => { answer = resolve })
        const handle = await beforeAttach(f, 'dg-3', () => {
          noStorage(() => Promise.race([failure(), until]))
          store().removeObjectFromDiagram('o-c')
        })
        try {
          await vi.waitFor(() => expect(members(handle).objectIds).toEqual(['o-a', 'o-b']), { timeout: 1_500, interval: 20 })
          expect(uncompared(), 'said once').toHaveLength(1)
        } finally {
          // The next session's own writes queue behind these.
          answer()
        }
      })
    }

    it(`[${arm}] 14l. the other tabs' gestures cannot be read any more just before the write, one made meanwhile: theirs wins`, async () => {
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
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 1_500, interval: 20 })
      await written()
      expect(reads, 'void-run guard').toBeGreaterThan(1)
      expect(members(handle)).toEqual(FULL)
      expect(uncompared()).toEqual([])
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
    for (const [what, failure] of FAILURES) for (const closed of [false, true]) {
      it(`[${arm}] 14m. the readings ${what} for good, the diagram ${closed ? 'left, then opened again' : 'open'}: the gesture is made, and nothing flickers`, async () => {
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
          for (const id of closed ? ['dg-2', 'dg-3', 'dg-2', 'dg-3'] : []) {
            store().setCurrentDiagram(id)
            await attached(id)
          }
          await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 2_000, interval: 20 })
          await written()
        })
        expect(members(f.docs['dg-3']).objectIds).toEqual(['o-a', 'o-b'])
        expect(reads, 'void-run guard: the database was asked').toBeGreaterThan(0)
        expect(uncompared()).toEqual([])
        expect(seen, 'void-run guard: the screen was watched').toContain('o-a,o-b')
        expect(shown('dg-3').objectIds, 'on this screen in the end').toEqual(['o-a', 'o-b'])
        // Opened again after the write, a summary diagram is drawn from the
        // server's copy first. This suite never updates that copy.
        if (!closed || arm !== 'summary') {
          expect(seen.filter((ids) => ids.includes('o-c')), 'never back on this screen').toEqual([])
        }
        registryAgrees(arm, f, 'dg-3')
      }, 20_000)
    }

    it(`[${arm}] 14n. the readings fail, the diagram closed: theirs wins, on the closed copy too`, async () => {
      const f = await boot(arm, true)
      let failed = 0
      beforeRead = (key) => { if (key === LAST_GESTURES) { failed += 1; throw new Error('database closed') } }
      const release = f.holdDocument('dg-3')
      store().setCurrentDiagram('dg-3')
      await sleep(0)
      await painted('dg-3')
      store().removeObjectFromDiagram('o-c')
      await written()
      expect(shown('dg-3').objectIds, 'void-run guard: mine is on the screen').toEqual(['o-a', 'o-b'])
      await otherTab('dg-3', 'objectIds', 'o-c', true)
      store().setCurrentDiagram('dg-1')
      release()
      await attached('dg-1')
      await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 2_000, interval: 20 })
      expect(failed, 'void-run guard').toBeGreaterThan(0)
      expect(members(f.docs['dg-3'])).toEqual(FULL)
      // The copy kept while it was closed had my gesture: the next open starts from it.
      expect(shown('dg-3').objectIds, 'its closed copy').toEqual(FULL.objectIds)
      await openAndAdd('dg-3')
      expect(members(f.docs['dg-3']).objectIds).toEqual([...FULL.objectIds, 'o-d'])
      expect(shown('dg-3').objectIds, 'on this screen').toEqual([...FULL.objectIds, 'o-d'])
      registryAgrees(arm, f, 'dg-3')
    }, 20_000)

    for (const what of ['cut and pasted on it', 'another one of its own'] as const) {
      it(`[${arm}] 14s. the browser's database is dead and a first diagram has no document yet: the gesture on a second one (${what}) is made at once`, async () => {
        const f = await boot(arm, true)
        await closedDg2()
        const release = f.holdDocument('dg-3')
        store().setCurrentDiagram('dg-3')
        await sleep(0)
        await painted('dg-3')
        let refused = 0
        beforeRead = () => { refused += 1; throw new Error('database closed') }
        beforeWrite = () => { throw new Error('database closed') }
        store().removeObjectFromDiagram('o-c')
        if (what === 'cut and pasted on it') store().addObjectToDiagram('o-c', 'dg-2')
        else {
          store().removeObjectFromDiagram('o-b', 'dg-2')
          store().addObjectToDiagram('o-b', 'dg-2')
          store().removeObjectFromDiagram('o-b', 'dg-2')
        }
        const there = what === 'cut and pasted on it' ? ['o-a', 'o-b', 'o-c'] : ['o-a']
        // The first retry comes after 2 s.
        await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toEqual(there), { timeout: 1_200, interval: 20 })
        expect(members(f.docs['dg-3']), 'void-run guard: the first one still waits').toEqual(FULL)
        expect(await activeHandle()).toBeNull()
        expect(refused, 'void-run guard: the database was dead').toBeGreaterThan(0)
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

    // a failing browser database delays no gesture, and undoes nobody's.
    let refusals = 0
    const BROKEN: Array<[string, () => void | Promise<unknown>]> = [
      ...FAILURES,
      ['fail every other time', () => { if (refusals % 2 === 1) throw new Error('database closed') }],
    ]
    for (const [what, failure] of BROKEN) for (const theirs of [false, true]) {
      it(`[${arm}] 16a. the readings ${what}${theirs ? ', another tab made a later gesture: theirs wins' : ''}, without any wait`, async () => {
        const f = await boot(arm, true)
        refusals = 0
        beforeRead = (key) => {
          if (key !== LAST_GESTURES) return
          refusals += 1
          return failure()
        }
        const handle = await beforeAttach(f, 'dg-3', async () => {
          store().removeObjectFromDiagram('o-c')
          if (theirs) await otherTab('dg-3', 'objectIds', 'o-c', true)
        })
        await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 1_000, interval: 20 })
        expect(members(handle).objectIds).toEqual(theirs ? FULL.objectIds : ['o-a', 'o-b'])
        await written()
        expect(members(handle).objectIds, 'and stays so').toEqual(theirs ? FULL.objectIds : ['o-a', 'o-b'])
        registryAgrees(arm, f, 'dg-3')
      }, 15_000)
    }

    it(`[${arm}] 16b. a connection drawn to an object that still waits to be saved: the document never lists it without its ends`, async () => {
      const f = await boot(arm)
      beforeRead = (key) => (key === LAST_GESTURES ? new Promise(() => {}) : undefined)
      const handle = await beforeAttach(f, 'dg-2', () => store().addObjectToDiagram('o-c'))
      const lone: string[] = []
      let id = ''
      const look = () => {
        const { objectIds, connectionIds } = members(handle)
        if (connectionIds.includes(id) && !objectIds.includes('o-c')) lone.push(`${connectionIds} without o-c`)
      }
      handle.on('change', look)
      try {
        await seed()
        const waiting = !members(handle).objectIds.includes('o-c')
        id = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'new' } as any)
        await written()
        look()
        beforeRead = () => {}
        // Not at the journal's next retry, 2 s after the gesture.
        await vi.waitFor(() => expect(members(handle).connectionIds).toEqual([id]), { timeout: 1_000, interval: 20 })
        await vi.waitFor(async () => expect(await owed()).toBe(0), { timeout: 12_000, interval: 50 })
        expect(members(handle)).toEqual({ objectIds: ['o-a', 'o-b', 'o-c'], connectionIds: [id], groupIds: [] })
        expect(lone, `the object waited when the connection was drawn: ${waiting}`).toEqual([])
      } finally { handle.off('change', look) }
    }, 25_000)

    it(`[${arm}] 16e. an object and a connection to it put on before the document came, the object taken off in another tab since: the connection is not written alone`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        store().addObjectToDiagram('o-c')
        store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'new' } as any)
        await otherTab('dg-2', 'objectIds', 'o-c', false)
      })
      await settled()
      await written()
      expect(members(handle)).toEqual({ objectIds: ['o-a', 'o-b'], connectionIds: [], groupIds: [] })
      expect(shown('dg-2').connectionIds, 'nor on the screen').toEqual([])
      registryAgrees(arm, f, 'dg-2')
    })

    it(`[${arm}] 16f. an object and a connection to it put on an open diagram: the same change has both`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', () => {})
      await settled()
      const seen: string[][] = []
      const look = () => {
        const { objectIds, connectionIds } = members(handle)
        if (objectIds.includes('o-c')) seen.push(connectionIds)
      }
      handle.on('change', look)
      try {
        store().addObjectToDiagram('o-c')
        const id = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'new' } as any)
        await written()
        expect(seen[0], 'the first change with the object').toEqual([id])
      } finally { handle.off('change', look) }
    })

    it(`[${arm}] 16g. a connection to an object already in the document, its gesture not acknowledged yet: the write pass writes it`, async () => {
      const f = await boot(arm)
      const { LocalDocEdits } = await import('./localDocEdits')
      const handle = await beforeAttach(f, 'dg-2', () => store().addObjectToDiagram('o-c'))
      await vi.waitFor(() => expect(members(handle).objectIds).toContain('o-c'), { timeout: 3_500, interval: 5 })
      // Written, and the server has not said it has it yet.
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      const { getHeads } = await import('@automerge/automerge')
      const pending = diagramMemberIntents.pending.bind(diagramMemberIntents)
      vi.spyOn(diagramMemberIntents, 'pending').mockImplementation((...asked) => [...pending(...asked).filter(({ id }) => id !== 'o-c'), {
        workspaceKey: workspaceRefKey(ref), diagramId: 'dg-2', diagramName: 'dg-2', list: 'objectIds', id: 'o-c', entityName: 'o-c',
        present: true, revision: 1, recordedAt: Date.now(), expressedIn: { doc: getHeads(handle.doc()) },
      } as any])
      const inDocument: boolean[] = []
      const settle = LocalDocEdits.prototype.settle
      vi.spyOn(LocalDocEdits.prototype, 'settle').mockImplementation(function (this: any, diagramId, marks) {
        const list = marks?.kind === 'node' ? marks.children.get('connectionIds') : undefined
        if (list?.kind === 'members' && list.present.has(id)) inDocument.push(members(handle).connectionIds.includes(id))
        return settle.call(this, diagramId, marks)
      })
      const id = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'new' } as any)
      await written()
      expect(inDocument, 'its mark is let go once it is in the document, by the write pass').not.toContain(false)
      expect(members(handle).connectionIds).toEqual([id])
    })

    it(`[${arm}] 16c. the database dead, an object cut from a ready diagram and pasted on one that waits, the tab closed: the paste is made at the next start`, async () => {
      const f = await boot(arm, true)
      await closedDg2()
      store().setCurrentDiagram('dg-3')
      await attached('dg-3')
      await window4()
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      beforeRead = () => { throw new Error('database closed') }
      beforeWrite = () => { throw new Error('database closed') }
      store().removeObjectFromDiagram('o-c', 'dg-3')
      store().addObjectToDiagram('o-c', 'dg-2')
      await vi.waitFor(() => expect(members(f.docs['dg-3']).objectIds, 'void-run guard: the cut is saved').toEqual(['o-a', 'o-b']), { timeout: 2_000 })
      expect(await activeHandle(), 'void-run guard: the paste still waits').toBeNull()
      const { stopBridge, startBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      stopBridge()
      await sleep(50)
      diagramMemberIntents.__forgetInMemoryForTest(workspaceRefKey(ref))
      __resetBootCachedRootFallbackForTest()
      resetStores()
      beforeRead = () => {}
      beforeWrite = () => {}
      release()
      store().setCurrentDiagram('dg-1')
      await startBridge(ref)
      await attached('dg-1')
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds).toEqual(['o-a', 'o-b', 'o-c']), { timeout: 6_000 })
      expect(members(f.docs['dg-3']).objectIds).toEqual(['o-a', 'o-b'])
      await settled()
    }, 25_000)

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
          // A document dates a place to the second.
          someoneElse(f.docs['dg-2'], Date.now() + (last === 'mine' ? -1_100 : 0), (d) => { d.layouts['o-b'] = box(900) })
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

    // between two people, the latest place wins. Mine is 640, theirs 900.
    const HERS: Array<[string, (d: any) => void]> = [
      ['a new place', (d) => { d.layouts['o-b'] = box(900) }],
      ['the same one, moved', (d) => { d.layouts['o-b'].position.x = 900 }],
    ]
    for (const [how, move] of HERS) for (const [when, after, x] of [
      ['later', 1_500, 900], ['in the same second: no order, hers', 0, 900], ['a minute earlier', -60_000, 640],
      ['by a clock an hour ahead', 3_600_000, 900],
    ] as const) {
      it(`[${arm}] 17a. taken off and put on again elsewhere, moved by a colleague ${when} (${how}): ${x === 640 ? 'mine' : 'hers'}, in the document and on the screen`, async () => {
        const f = await boot(arm)
        const handle = await beforeAttach(f, 'dg-2', () => {
          store().removeObjectFromDiagram('o-b')
          store().addObjectToDiagram('o-b')
          place('o-b', 640, 'dg-2')
          someoneElse(f.docs['dg-2'], Date.now() + after, move)
        })
        await settled()
        await written()
        expect(members(handle).objectIds).toEqual(['o-a', 'o-b'])
        expect(plain(handle.doc().layouts['o-b'])).toEqual(box(x))
        expect(plain(shown('dg-2').layouts['o-b']), 'on this screen').toEqual(box(x))
        await openAndAdd('dg-2')
        expect(plain(handle.doc().layouts['o-b']), 'and no later write changes it').toEqual(box(x))
      })
    }

    it(`[${arm}] 17b. put on again, moved by a colleague, then moved by me: my last move is the later one`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        store().removeObjectFromDiagram('o-b')
        store().addObjectToDiagram('o-b')
        place('o-b', 500, 'dg-2')
        someoneElse(f.docs['dg-2'], Date.now(), HERS[0][1])
        await sleep(1_100)
        place('o-b', 640, 'dg-2')
      })
      await settled()
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(640))
    })

    for (const [when, after, x] of [['before I moved it', -60_000, 640], ['after', 1_500, 900]] as const) {
      it(`[${arm}] 17c. put on by both, moved by me, hers placed ${when}: the later one`, async () => {
        const f = await boot(arm)
        const handle = await beforeAttach(f, 'dg-2', () => {
          store().addObjectToDiagram('o-c')
          place('o-c', 640, 'dg-2')
          someoneElse(f.docs['dg-2'], Date.now() + after, (d) => { d.objectIds.push('o-c'); d.layouts['o-c'] = box(900) })
        })
        await settled()
        expect(members(handle).objectIds).toEqual(['o-a', 'o-b', 'o-c'])
        expect(plain(handle.doc().layouts['o-c'])).toEqual(box(x))
      })
    }

    it(`[${arm}] 17d. moved in 2D and in 3D, a colleague later in 3D only: each layer keeps its latest`, async () => {
      const f = await boot(arm)
      f.docs['dg-2'].change((d: any) => { d.layouts3d = { 'o-a': box(1), 'o-b': box(2) } })
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().removeObjectFromDiagram('o-b')
        store().addObjectToDiagram('o-b')
        place('o-b', 640, 'dg-2')
        store().updateDiagram('dg-2', { layouts3d: { ...shown('dg-2').layouts3d, 'o-b': box(650) } } as any)
        someoneElse(f.docs['dg-2'], Date.now() + 1_500, (d) => { d.layouts3d['o-b'] = box(900) })
      })
      await settled()
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(640))
      expect(plain(handle.doc().layouts3d['o-b'])).toEqual(box(900))
    })

    it(`[${arm}] 17e. taken off and put on again elsewhere in 2D, a diagram with 3D places: the 3D one stays, as on an open diagram`, async () => {
      const f = await boot(arm)
      for (const id of ['dg-1', 'dg-2']) f.docs[id].change((d: any) => { d.layouts3d = { 'o-a': box(1), 'o-b': box(2) } })
      const gesture = (on: string) => {
        store().removeObjectFromDiagram('o-b', on)
        store().addObjectToDiagram('o-b', on)
        place('o-b', 640, on)
      }
      await seed()
      gesture('dg-1')
      await written()
      const handle = await beforeAttach(f, 'dg-2', () => gesture('dg-2'))
      await settled()
      const places = (doc: any) => plain([doc.layouts['o-b'], doc.layouts3d['o-b']])
      expect(places(f.docs['dg-1'].doc()), 'open').toEqual([box(640), box(2)])
      expect(places(handle.doc()), 'not there yet').toEqual([box(640), box(2)])
    })

    // The places' own journal: a shape moved, whoever put it on.
    for (const [when, after, x] of [
      ['later', 1_500, 900], ['in the same second: no order, hers', 0, 900], ['a minute earlier', -60_000, 640],
    ] as const) {
      it(`[${arm}] 18a. moved by me before the document came, by a colleague ${when}: ${x === 640 ? 'mine' : 'hers'}, in the document and on the screen`, async () => {
        const f = await boot(arm)
        const handle = await beforeAttach(f, 'dg-2', () => {
          store().moveObject('o-b', { x: 640, y: 0 })
          someoneElse(f.docs['dg-2'], Date.now() + after, (d) => { d.layouts['o-b'] = box(900) })
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts['o-b'].position)).toEqual({ x, y: 0 })
        expect(plain(shown('dg-2').layouts['o-b'].position), 'on this screen').toEqual({ x, y: 0 })
        await openAndAdd('dg-2')
        expect(plain(handle.doc().layouts['o-b'].position), 'and no later write changes it').toEqual({ x, y: 0 })
      })
    }

    it(`[${arm}] 18l. mine loses: once it is offered, nothing is left to save`, async () => {
      const f = await boot(arm)
      await beforeAttach(f, 'dg-2', () => {
        store().moveObjectsBatch([{ id: 'o-b', position: { x: 640, y: 0 } }])
        someoneElse(f.docs['dg-2'], Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
      })
      const { __pendingDurabilityCountForTest } = await import('./bridge')
      const { pendingPlacementIntents } = await import('./placementIntents')
      const { pendingEntityIntents } = await import('./entityIntents')
      await vi.waitFor(async () => expect({
        all: __pendingDurabilityCountForTest(), members: await owed(), places: pendingPlacementIntents.serialize(workspaceRefKey(ref)),
        entities: pendingEntityIntents.pendingCount(workspaceRefKey(ref)),
      }).toEqual({ all: 0, members: 0, places: [], entities: 0 }), { timeout: 5_000 })
    }, 15_000)

    for (const [when, after] of [['since', 1_500], ['before, the shape having had no place', -60_000]] as const) {
      it(`[${arm}] 18zm. mine loses to a place given ${when}: the badge does not stay on « Saving… »`, async () => {
        const f = await boot(arm)
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (_i: any, init?: any) => {
          const { documents } = JSON.parse(String(init?.body ?? '{}'))
          if (!documents) throw new TypeError('Failed to fetch')
          return new Response(JSON.stringify({ documents: documents.map(({ documentId }: any) => ({ documentId, durable: true })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        })
        const status = () => useAutomergeStatus.getState().status
        const now = Date.now
        // Alone too: the hour of a write is what the clock is compared with.
        store().moveObjectsBatch([{ id: 'o-a', position: { x: 5, y: 0 } }])
        await vi.waitFor(() => expect(f.docs['dg-1'].doc().layouts['o-a'].position.x, 'void-run guard: written once').toBe(5), { timeout: 4_000 })
        await beforeAttach(f, 'dg-2', async () => {
          if (after < 0) f.docs['dg-2'].change((d: any) => { delete d.layouts['o-b'] })
          someoneElse(f.docs['dg-2'], now() + after, (d) => { d.layouts['o-b'] = box(900) })
          if (after < 0) vi.spyOn(Date, 'now').mockImplementation(() => now() - 3_600_000)
          store().moveObjectsBatch([{ id: 'o-b', position: { x: 640, y: 0 } }])
          if (after < 0) vi.mocked(Date.now).mockRestore()
          await sleep(300)
          expect(status(), 'void-run guard: connected, and owed').toBe('saving')
        })
        const { pendingPlacementIntents } = await import('./placementIntents')
        await vi.waitFor(() => expect(pendingPlacementIntents.serialize(workspaceRefKey(ref)), 'void-run guard: offered').toEqual([]), { timeout: 5_000 })
        expect(plain(f.docs['dg-2'].doc().layouts['o-b'].position), 'void-run guard: hers').toEqual({ x: 900, y: 0 })
        await vi.waitFor(() => expect(status()).toBe('ready'), { timeout: 5_000 })
      }, 20_000)
    }

    for (const threeD of [false, true]) for (const [times, mine] of [[2, false], [1, true], [0, true]] as const) {
      it(`[${arm}] 18zo. opened, left, then opened again and moved ${threeD ? 'in 3D ' : ''}before its document came; someone else moved it ${times} time(s) in between: ${mine ? 'mine' : 'theirs, whatever the hour'}`, async () => {
        const f = await bootApart(threeD)
        const layer = threeD ? 'layouts3d' : 'layouts'
        store().setCurrentDiagram('dg-2')
        const handle = await attached('dg-2')
        await settled()
        store().setCurrentDiagram('dg-1')
        await attached('dg-1')
        await settled()
        expect(shown('dg-2').layouts?.['o-b'], 'void-run guard: the closed diagram does not say it').toBeUndefined()
        for (let turn = 1; turn <= times; turn += 1) someoneElse(handle, Date.now() - (30 - turn) * 60_000, (d) => { d[layer]['o-b'] = box(300 + turn) })
        await beforeAttach(f, 'dg-2', () => {
          const move = () => store().moveObject('o-b', { x: 640, y: 0 })
          if (threeD) in3d(move)
          else move()
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc()[layer]['o-b'].position.x)).toBe(mine ? 640 : 302)
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        if (mine) expect(useEpochOverridesStore.getState().rows).toEqual([])
        else expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', space: threeD ? '3d' : '2d', position: { x: 640, y: 0 } })])
      }, 20_000)
    }

    /** dg-2 opened, seen, then left; `meanwhile` on it while it is open. */
    const seenThenLeft = async (meanwhile: (handle: any) => void | Promise<void> = () => {}) => {
      store().setCurrentDiagram('dg-2')
      const handle = await attached('dg-2')
      await settled()
      await meanwhile(handle)
      store().setCurrentDiagram('dg-1')
      await attached('dg-1')
      await settled()
      return handle
    }
    const rowsNow = async () => (await import('../../stores/epochOverridesStore')).useEpochOverridesStore.getState().rows

    it(`[${arm}] 18zr. someone else moved it twice while I watched, then I left and opened again: mine, whatever the server said at the first opening`, async () => {
      firstPaint = (id) => (id === 'dg-2' ? { layouts: { 'o-a': box(10), 'o-b': box(77) } } : {})
      try {
        const f = await bootApart()
        const handle = await seenThenLeft(async (open) => {
          await sleep(2_600) // past the echo of the opening's own write
          useAutomergeStatus.getState().setStatus('ready') // a colleague's change is drawn then only
          for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(open, Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
          await vi.waitFor(() => expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: I saw it').toBe(100), { timeout: 6_000 })
        })
        if (arm === 'summary') expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: the store has the first opening').toBe(77)
        await beforeAttach(f, 'dg-2', () => store().moveObject('o-b', { x: 640, y: 0 }))
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(640)
        expect(await rowsNow()).toEqual([])
      } finally { firstPaint = () => ({}) }
    }, 20_000)

    for (const [id, layer] of [['o-b', 'layouts'], ['o-b', 'layouts3d'], ['g-1', 'layouts'], ['g-1', 'layouts3d']] as const) it(`[${arm}] 18zs. ${id} (${layer}) moved by me on the closed diagram, then by someone else from there, then by me again: mine, the later`, async () => {
      const f = await bootApart()
      if (layer === 'layouts3d') someoneElse(f.docs['dg-2'], Date.now() - 60 * 60_000, (d) => { d.layouts3d = { 'o-b': box(2) } })
      if (id === 'g-1') someoneElse(f.docs['dg-2'], Date.now() - 60 * 60_000, (d) => { d.layouts['g-1'] = box(77) })
      const move = (x: number) => {
        const run = () => (id === 'g-1' ? store().updateGroup(id, box(x) as any) : store().moveObject(id, { x, y: 0 }))
        return layer === 'layouts3d' ? in3d(run) : run()
      }
      const handle = await seenThenLeft()
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      await move(300)
      expect(await activeHandle(), 'void-run guard: not attached').toBeNull()
      store().setCurrentDiagram('dg-1')
      release()
      await attached('dg-1')
      // A first gesture in 3D asks for no write by itself (18zO).
      if (layer === 'layouts3d') (repoModule.repo.networkSubsystem as any).emit('message', { peerId: 'server' })
      await vi.waitFor(() => expect(plain(handle.doc()[layer][id].position.x), 'void-run guard: written closed').toBe(300), { timeout: 8_000 })
      await settled()
      someoneElse(handle, Date.now(), (d) => { d[layer][id] = box(900) })
      await sleep(2_100)
      await beforeAttach(f, 'dg-2', () => move(640))
      await written()
      await sleep(300)
      expect(plain(handle.doc()[layer][id].position.x)).toBe(640)
      expect(await rowsNow()).toEqual([])
    }, 25_000)

    it(`[${arm}] 18zI. a place written on a diagram never opened belongs to its document: not seen in another of the same id`, async () => {
      const f = await bootApart()
      const { seenPlace, keepSeenPlacesOf } = await import('./placementIntents')
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().moveObject('o-b', { x: 300, y: 0 })
      expect(await activeHandle(), 'void-run guard: not attached').toBeNull()
      store().setCurrentDiagram('dg-1')
      release()
      await attached('dg-1')
      const handle = f.docs['dg-2']
      await vi.waitFor(() => expect(plain(handle.doc().layouts['o-b'].position.x), 'void-run guard: written closed').toBe(300), { timeout: 8_000 })
      await settled()
      keepSeenPlacesOf('dg-2', handle.url)
      expect(seenPlace('dg-2', '2d', 'o-b')?.position.x, 'kept for its own document').toBe(300)
      keepSeenPlacesOf('dg-2', 'automerge:another')
      expect(seenPlace('dg-2', '2d', 'o-b')).toBeUndefined()
    }, 20_000)

    it(`[${arm}] 18zK. a place carried onto a diagram never opened belongs to its document too`, async () => {
      const { DIAGRAM_MEMBER_JOURNAL_LAYOUT: journal } = await import('./diagramMemberIntents')
      madeWith = (id) => (id === 'dg-2' ? { groupIds: [] } : {})
      const f = fixture(arm)
      madeWith = () => ({})
      ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'current' }
      kv.set(journal.registryKey, ['closed-tab'])
      kv.set(journal.keyOfTab('closed-tab'), [{
        workspaceKey: workspaceRefKey(ref), diagramId: 'dg-2', diagramName: 'dg-2', list: 'groupIds', id: 'g-1', entityName: 'g-1',
        present: true, revision: 1, recordedAt: Date.now() - 6 * 60_000, carried: true, sourceDocId: 'elsewhere', sourceFirstChange: 'another',
        layout: box(500),
      }])
      await open(arm, 1)
      await vi.waitFor(() => expect(members(f.docs['dg-2']).groupIds, 'void-run guard: written closed').toContain('g-1'), { timeout: 6_000 })
      const { seenPlace, keepSeenPlacesOf } = await import('./placementIntents')
      keepSeenPlacesOf('dg-2', f.docs['dg-2'].url)
      expect(seenPlace('dg-2', '2d', 'g-1')?.position.x, 'kept for its own document').toBe(500)
      keepSeenPlacesOf('dg-2', 'automerge:another')
      expect(seenPlace('dg-2', '2d', 'g-1')).toBeUndefined()
    }, 20_000)

    // An ordinary workspace's document has it before the journal can be read.
    if (arm === 'summary') it(`[${arm}] 18zJ. first move in 3D of an open diagram without a 3D layer: its 2D place is no start`, async () => {
      const f = await bootApart()
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      await settled()
      expect(f.docs['dg-2'].doc().layouts3d, 'void-run guard: no 3D').toBeUndefined()
      expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: its 2D place is on the screen').toBe(77)
      const { pendingPlacementIntents } = await import('./placementIntents')
      let recorded: any
      await in3d(() => {
        store().moveObject('o-b', { x: 640, y: 0 })
        // At once: the document is open, and the write soon takes it.
        recorded = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').find(({ id, space }) => id === 'o-b' && space === '3d')
      })
      expect(recorded?.position.x, 'void-run guard: recorded').toBe(640)
      expect(recorded.knew).toEqual([])
    }, 15_000)

    /** The first places in 3D of dg-2, given before its document comes, then left. */
    const firstIn3dThenLeft = async (f: Fixture, gesture: () => void, threeD = true, stay = 0) => {
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      expect(f.docs['dg-2'].doc().layouts3d, 'void-run guard: no 3D').toBeUndefined()
      if (threeD) await in3d(gesture)
      else gesture()
      await sleep(stay)
      expect(await activeHandle(), 'void-run guard: not attached').toBeNull()
      store().setCurrentDiagram('dg-1')
      await attached('dg-1')
      return release
    }

    it(`[${arm}] 18zM. several shapes and a group placed in 3D for the first time, then left before the document comes: all written, and only them`, async () => {
      const f = await bootApart()
      const release = await firstIn3dThenLeft(f, () => {
        store().moveObject('o-a', { x: 300, y: 0 })
        store().moveObject('o-b', { x: 310, y: 0 })
        store().updateGroup('g-1', box(320) as any)
      })
      release()
      const doc = () => f.docs['dg-2'].doc()
      await vi.waitFor(() => expect(Object.keys(doc().layouts3d ?? {}).sort()).toEqual(['g-1', 'o-a', 'o-b']), { timeout: 8_000 })
      expect(['o-a', 'o-b', 'g-1'].map((id) => doc().layouts3d[id].position.x)).toEqual([300, 310, 320])
      expect(['o-a', 'o-b', 'g-1'].map((id) => doc().layouts[id].position.x), '2D stays').toEqual([10, 77, 4])
      expect(await rowsNow()).toEqual([])
    }, 20_000)

    // An ordinary workspace reads every address in its registry.
    if (arm === 'summary') for (const answers of [false, true]) it(`[${arm}] 18zY. a place waits for a closed diagram of unknown address, the server ${answers ? 'would say it' : 'fails'}: ten sync messages ask it nothing, the place is kept`, async () => {
      const f = fixture(arm)
      ref = DEFAULT_WORKSPACE_REF
      const { items } = await mocks.fetchDiagramListPage()
      mocks.fetchDiagramListPage.mockResolvedValue({ items: items.filter(({ id }: any) => id !== 'dg-2'), nextCursor: null, total: 2 })
      await open(arm, 1)
      await settled()
      const { pendingPlacementIntents } = await import('./placementIntents')
      const key = workspaceRefKey(ref)
      pendingPlacementIntents.record(key, 'dg-2', '2d', { objects: [{ id: 'o-b', ...box(710) }] }, () => undefined)
      const answer = mocks.fetchDiagramMeta.getMockImplementation()!
      if (!answers) mocks.fetchDiagramMeta.mockImplementation(async (id: string) => {
        if (id === 'dg-2') throw new Error('503')
        return answer(id)
      })
      const asked = () => mocks.fetchDiagramMeta.mock.calls.filter(([id]) => id === 'dg-2').length
      const before = asked()
      const looked = vi.spyOn(pendingPlacementIntents, 'snapshot')
      for (let message = 0; message < 10; message += 1) {
        ;(repoModule.repo.networkSubsystem as any).emit('message', { peerId: 'server' })
        await sleep(50)
      }
      await sleep(500)
      expect(looked.mock.calls.filter(([, id]) => id === 'dg-2').length, 'void-run guard: a pass for each message').toBeGreaterThanOrEqual(10)
      looked.mockRestore()
      expect(asked() - before).toBe(0)
      expect(pendingPlacementIntents.placesFor(key, 'dg-2').map(({ id, position }) => [id, position?.x])).toEqual([['o-b', 710]])
      expect(plain(f.docs['dg-2'].doc().layouts['o-b'].position.x)).toBe(20)
      // Its address known, by opening it: the place goes.
      mocks.fetchDiagramMeta.mockImplementation(answer)
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      await vi.waitFor(() => expect(plain(f.docs['dg-2'].doc().layouts['o-b'].position.x)).toBe(710), { timeout: 8_000 })
    }, 20_000)

    // Still owed by see its measure: the departure itself should write it.
    for (const threeD of [false, true]) it(`[${arm}] 18zO. placed in ${threeD ? '3D' : '2D'}, waited, then left before the document comes: kept in the journal, written at the next sync message`, async () => {
      const f = await bootApart()
      // Past the pass the gesture asks for, which skips the open diagram.
      const release = await firstIn3dThenLeft(f, () => store().moveObject('o-b', { x: 300, y: 0 }), threeD, 2_600)
      release()
      await sleep(3_000)
      const { pendingPlacementIntents } = await import('./placementIntents')
      expect(pendingPlacementIntents.pendingDiagramIds(workspaceRefKey(ref))).toEqual(['dg-2'])
      expect(plain(f.docs['dg-2'].doc()[threeD ? 'layouts3d' : 'layouts']?.['o-b']?.position.x)).toBe(threeD ? undefined : 77)
      ;(repoModule.repo.networkSubsystem as any).emit('message', { peerId: 'server' })
      await vi.waitFor(() => expect(plain(f.docs['dg-2'].doc()[threeD ? 'layouts3d' : 'layouts']?.['o-b']?.position.x)).toBe(300), { timeout: 8_000 })
      expect(await rowsNow()).toEqual([])
    }, 20_000)

    for (const [who, wait, x] of [['nobody else', null, 300], ['someone else made the 3D layer before me', -20 * 60_000, 300], ['someone else made it after me', 1_100, 900]] as const) {
      it(`[${arm}] 18zN. placed in 3D for the first time, left, then back before the document comes, ${who}: ${x === 300 ? 'mine, written once' : 'theirs, mine to review'}`, async () => {
        const f = await bootApart()
        const handle = f.docs['dg-2']
        const written3d: number[] = []
        const theirs = () => someoneElse(handle, Date.now() + Math.min(wait!, 0), (d) => { d.layouts3d = { 'o-b': box(900) } })
        const release = await firstIn3dThenLeft(f, () => store().moveObject('o-b', { x: 300, y: 0 }))
        if (wait !== null) {
          await sleep(Math.max(wait, 0))
          theirs()
        }
        handle.on('change', ({ patches }: any) => {
          if (patches.some(({ path }: any) => path[0] === 'layouts3d')) written3d.push(handle.doc().layouts3d['o-b'].position.x)
        })
        store().setCurrentDiagram('dg-2')
        await sleep(0)
        await painted('dg-2')
        expect(await activeHandle(), 'void-run guard: back, not attached').toBeNull()
        release()
        await attached('dg-2')
        // Past the pass that writes the closed diagrams.
        await sleep(3_000)
        expect(plain(handle.doc().layouts3d['o-b'].position.x)).toBe(x)
        expect(written3d).toEqual(x === 300 ? [300] : [])
        if (x === 300) expect(await rowsNow()).toEqual([])
        else expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', space: '3d', position: { x: 300, y: 0 } })])
      }, 25_000)
    }

    for (const drawn of [true, false]) it(`[${arm}] 18zL. taken off before the document comes, ${drawn ? 'drawn there by the server: that is its place in the diagram' : 'the server silent: the place shown is its own, and not the diagram\'s'}`, async () => {
      const f = await bootApart()
      if (drawn) serverDraws()
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      let left: any
      await beforeAttach(f, 'dg-2', () => {
        expect(shown('dg-2').layouts?.['o-b'], 'void-run guard: the diagram does not say it').toBeUndefined()
        store().removeObjectFromDiagram('o-b')
        left = (diagramMemberIntents.pending(workspaceRefKey(ref), 'dg-2') as any[]).find(({ id }) => id === 'o-b')?.leftAt
      })
      expect(left?.layout, 'void-run guard: a place').toBeDefined()
      if (drawn) expect(left.layout.position.x, 'void-run guard: drawn').toBe(77)
      // An ordinary workspace's render has the object's own place.
      expect(left.ownPlace).toBe(drawn && arm === 'summary' ? undefined : true)
    }, 15_000)

    // ModelMeta's groups are drawn, and not the render's, where it has them.
    if (arm === 'summary') for (const [id, inModel, x] of [['o-b', true, 640], ['g-1', false, 640], ['g-1', true, 100]] as const) {
      it(`[${arm}] 18zt. ${id} moved twice by someone else while I was away, the server says it when I come back${id === 'g-1' ? `, the group ${inModel ? 'drawn from the model' : 'not in the model'}` : ''}: ${x === 640 ? 'mine, I saw it' : 'theirs, I did not see it'}`, async () => {
        const f = await bootApart()
        if (!inModel) (await (repoModule as any).findModelMetaHandle()).change((d: any) => { delete d.groups })
        const handle = await seenThenLeft()
        for (const [ago, at] of [[30, 90], [20, 100]]) someoneElse(handle, Date.now() - ago * 60_000, (d) => { d.layouts[id] = box(at) })
        mocks.fetchDiagramRender.mockImplementation(async (diagram: string) => ({
          projectionGeneration: 2, connections: [],
          objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), ...box(one === id ? 100 : 10) })),
          groups: diagram === 'dg-2' ? [{ ...groupOf('g-1'), ...box(id === 'g-1' ? 100 : 4) }] : [],
        }))
        await beforeAttach(f, 'dg-2', async () => {
          await sleep(100)
          if (id === 'g-1') {
            const drawn = shown('dg-2').layouts?.[id] ?? store().groups.find((group) => group.id === id)
            expect(drawn?.position?.x === 100, 'void-run guard: on the screen').toBe(!inModel)
            store().updateGroup('g-1', box(640) as any)
          } else store().moveObject('o-b', { x: 640, y: 0 })
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts[id].position.x)).toBe(x)
        if (x === 640) expect(await rowsNow()).toEqual([])
        else expect((await placesRow()).places).toEqual([expect.objectContaining({ id, position: { x: 640, y: 0 } })])
      }, 20_000)
    }

    if (arm === 'summary') for (const id of ['o-b', 'g-1']) {
      it(`[${arm}] 18zv. ${id} moved twice by someone else while I was away, the server says it and the screen still has the first opening: theirs, I did not see it`, async () => {
        firstPaint = (diagram) => (diagram === 'dg-2' ? { layouts: { 'o-a': box(10), 'o-b': box(77), 'g-1': box(4) } } : {})
        try {
          const f = await bootApart()
          const handle = await seenThenLeft()
          for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(handle, Date.now() - ago * 60_000, (d) => { d.layouts[id] = box(x) })
          mocks.fetchDiagramRender.mockImplementation(async (diagram: string) => ({
            projectionGeneration: 2, connections: [],
            objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), ...box(one === id ? 100 : 10) })),
            groups: diagram === 'dg-2' ? [{ ...groupOf('g-1'), ...box(id === 'g-1' ? 100 : 4) }] : [],
          }))
          await beforeAttach(f, 'dg-2', async () => {
            await sleep(100)
            expect(shown('dg-2').layouts[id].position.x, 'void-run guard: drawn where it was at first').toBe(id === 'g-1' ? 4 : 77)
            if (id === 'g-1') store().updateGroup('g-1', box(640) as any)
            else store().moveObject('o-b', { x: 640, y: 0 })
          })
          await written()
          await sleep(300)
          expect(plain(handle.doc().layouts[id].position.x)).toBe(100)
          expect((await placesRow()).places).toEqual([expect.objectContaining({ id, position: { x: 640, y: 0 } })])
        } finally { firstPaint = () => ({}) }
      }, 20_000)
    }

    if (arm === 'summary') it(`[${arm}] 18zD. moved twice by someone else, opened for the first time, the server's render says it and the screen the diagram's own places: theirs, I did not see it`, async () => {
      firstPaint = (diagram) => (diagram === 'dg-2' ? { layouts: { 'o-a': box(10), 'o-b': box(77), 'g-1': box(4) } } : {})
      try {
        const f = await bootApart()
        for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(f.docs['dg-2'], Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
        mocks.fetchDiagramRender.mockImplementation(async () => ({
          projectionGeneration: 2, connections: [], groups: [], objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), ...box(one === 'o-b' ? 100 : 10) })),
        }))
        expect(shown('dg-2')?.layouts, 'void-run guard: never opened').toBeUndefined()
        const handle = await beforeAttach(f, 'dg-2', () => {
          expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: drawn where the diagram says').toBe(77)
          store().moveObject('o-b', { x: 640, y: 0 })
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(100)
        expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 } })])
      } finally { firstPaint = () => ({}) }
    }, 20_000)

    if (arm === 'summary') it(`[${arm}] 18zE. moved twice by someone else while I was away, drawn where the server says for want of a place of its own, though another shape has one: mine, I saw it`, async () => {
      firstPaint = (diagram) => (diagram === 'dg-2' ? { layouts: { 'o-a': box(10) } } : {})
      try {
        const f = await bootApart()
        const handle = await seenThenLeft()
        for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(handle, Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
        mocks.fetchDiagramRender.mockImplementation(async () => ({
          projectionGeneration: 2, connections: [], groups: [], objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), ...box(one === 'o-b' ? 100 : 10) })),
        }))
        await beforeAttach(f, 'dg-2', async () => {
          await sleep(100)
          expect(Object.keys(shown('dg-2').layouts), 'void-run guard: a place for the other alone').toEqual(['o-a'])
          expect(store().objects.find(({ id }) => id === 'o-b')?.position.x, 'void-run guard: drawn where the server says').toBe(100)
          store().moveObject('o-b', { x: 640, y: 0 })
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(640)
        expect(await rowsNow()).toEqual([])
      } finally { firstPaint = () => ({}) }
    }, 20_000)

    if (arm === 'summary') it(`[${arm}] 18zx. renamed by me on another diagram, moved twice by someone else while I was away, the server says it and the screen has my copy: theirs, I did not see it`, async () => {
      const f = await bootApart()
      const handle = await seenThenLeft()
      await window4()
      store().updateObject('o-b', { name: 'renamed' })
      await written()
      for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(handle, Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
      mocks.fetchDiagramRender.mockImplementation(async () => ({
        projectionGeneration: 2, connections: [], groups: [],
        objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), ...box(one === 'o-b' ? 100 : 10) })),
      }))
      await beforeAttach(f, 'dg-2', async () => {
        await sleep(100)
        const drawn = shown('dg-2').layouts?.['o-b'] ?? store().objects.find(({ id }) => id === 'o-b')
        expect(drawn?.position?.x, 'void-run guard: my copy on the screen').not.toBe(100)
        expect(store().objects.find(({ id }) => id === 'o-b')?.name, 'void-run guard: mine').toBe('renamed')
        store().moveObject('o-b', { x: 640, y: 0 })
      })
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(100)
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 } })])
    }, 20_000)

    for (const id of ['o-b', 'g-1']) {
      it(`[${arm}] 18zw. ${id} taken off the closed diagram, then put on again elsewhere, by me; then moved by someone else from there, then by me: mine, the later`, async () => {
        const f = await bootApart()
        const handle = await seenThenLeft()
        await window4()
        const list = id === 'g-1' ? 'groupIds' : 'objectIds'
        const was = plain(handle.doc().layouts[id].position.x)
        if (id === 'g-1') store().removeGroupFromDiagram(id, 'dg-2')
        else store().removeObjectFromDiagram(id, 'dg-2')
        await settled()
        await vi.waitFor(() => expect(plain(handle.doc()[list]), 'void-run guard: off').not.toContain(id), { timeout: 4_000 })
        if (id === 'g-1') store().addGroupToDiagram(id, 'dg-2')
        else store().addObjectToDiagram(id, 'dg-2')
        await settled()
        await vi.waitFor(() => expect(plain(handle.doc()[list]), 'void-run guard: on again').toContain(id), { timeout: 4_000 })
        expect(plain(handle.doc().layouts[id].position.x), 'void-run guard: elsewhere').not.toBe(was)
        someoneElse(handle, Date.now(), (d) => { d.layouts[id] = box(900) })
        await sleep(2_100)
        await beforeAttach(f, 'dg-2', () => {
          if (id === 'g-1') store().updateGroup('g-1', box(640) as any)
          else store().moveObject('o-b', { x: 640, y: 0 })
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc().layouts[id].position.x)).toBe(640)
        expect(await rowsNow()).toEqual([])
      }, 30_000)
    }

    for (const layer of ['layouts', 'layouts3d'] as const) for (const placed of [false, true]) {
      it(`[${arm}] 18zF. g-1 carried onto the closed diagram (${layer}), ${placed ? 'which had a place for it' : 'its place written'}, moved twice since by someone else, then by me: ${placed ? 'mine, the later: I had given no place' : 'theirs, mine to review'}`, async () => {
        const { DIAGRAM_MEMBER_JOURNAL_LAYOUT: journal } = await import('./diagramMemberIntents')
        madeWith = (id) => (id === 'dg-2' ? {
          groupIds: [],
          layouts: { 'o-a': box(10), 'o-b': box(77), ...(placed ? { 'g-1': box(333) } : {}) },
          layouts3d: { 'o-a': box(1), 'o-b': box(2), ...(placed ? { 'g-1': box(333) } : {}) },
        } : {})
        const f = fixture(arm)
        madeWith = () => ({})
        ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'current' }
        kv.set(journal.registryKey, ['closed-tab'])
        kv.set(journal.keyOfTab('closed-tab'), [{
          workspaceKey: workspaceRefKey(ref), diagramId: 'dg-2', diagramName: 'dg-2', list: 'groupIds', id: 'g-1', entityName: 'g-1',
          present: true, revision: 1, recordedAt: Date.now() - 6 * 60_000, carried: true, sourceDocId: 'elsewhere', sourceFirstChange: 'another',
          layout: box(500), layout3d: box(500),
        }])
        await open(arm, 1)
        const handle = f.docs['dg-2']
        await vi.waitFor(() => expect(members(handle).groupIds, 'void-run guard: written closed').toContain('g-1'), { timeout: 6_000 })
        expect(plain(handle.doc()[layer]['g-1'].position.x), 'void-run guard: its place').toBe(placed ? 333 : 500)
        await sleep(1_100)
        for (const x of [700, 900]) someoneElse(handle, Date.now(), (d) => { d[layer]['g-1'] = box(x) })
        await sleep(2_100)
        const { useUIStore } = await import('../../stores/uiStore')
        await beforeAttach(f, 'dg-2', () => {
          useUIStore.setState({ canvasViewMode: layer === 'layouts3d' ? '3d' : '2d' })
          try { store().updateGroup('g-1', box(640) as any) } finally { useUIStore.setState({ canvasViewMode: '2d' }) }
        })
        await written()
        await sleep(300)
        expect(plain(handle.doc()[layer]['g-1'].position.x)).toBe(placed ? 640 : 900)
        if (placed) expect(await rowsNow()).toEqual([])
        else expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'g-1', position: { x: 640, y: 0 } })])
      }, 30_000)
    }

    it(`[${arm}] 18zy. open, a shape with no place in its document gets one from someone else: I start from that one`, async () => {
      const f = await bootApart()
      serverDraws()
      const handle = f.docs['dg-2']
      someoneElse(handle, Date.now() - 30 * 60_000, (d) => { delete d.layouts['o-b'] })
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      await settled()
      await sleep(2_600)
      useAutomergeStatus.getState().setStatus('ready')
      const drawAgain = async (change: (d: any) => void) => {
        const drawn = mocks.fetchDiagramRender.mock.calls.length
        someoneElse(handle, Date.now() - 20 * 60_000, change)
        await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length, 'void-run guard: the server drew it again').toBeGreaterThan(drawn), { timeout: 6_000 })
        await sleep(100)
      }
      await drawAgain((d) => { d.layouts['o-a'] = box(11) })
      expect(shown('dg-2').layouts?.['o-b'], 'void-run guard: no place yet').toBeUndefined()
      await drawAgain((d) => { d.layouts['o-b'] = box(300) })
      expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: the screen has hers').toBe(300)
      const { pendingPlacementIntents } = await import('./placementIntents')
      store().moveObject('o-b', { x: 640, y: 0 })
      expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').map((place) => place.knew)).toEqual([[box(300)]])
    }, 25_000)

    it(`[${arm}] 18zG. put on before the attach, then moved by someone else and drawn here: I start from theirs, not from where I had put it`, async () => {
      const f = await bootApart()
      serverDraws()
      const handle = f.docs['dg-2']
      await seed()
      await beforeAttach(f, 'dg-2', () => store().addObjectToDiagram('o-d', 'dg-2'))
      await attached('dg-2')
      await settled()
      await vi.waitFor(() => expect(handle.doc().layouts['o-d'], 'void-run guard: put on with its place').toBeTruthy(), { timeout: 6_000 })
      expect(plain(handle.doc().layouts['o-d'].position.x), 'void-run guard: elsewhere').not.toBe(900)
      await sleep(2_600)
      useAutomergeStatus.getState().setStatus('ready')
      const drawn = mocks.fetchDiagramRender.mock.calls.length
      someoneElse(handle, Date.now() - 20 * 60_000, (d) => { d.layouts['o-d'] = box(900) })
      await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length, 'void-run guard: the server drew it again').toBeGreaterThan(drawn), { timeout: 6_000 })
      await vi.waitFor(() => expect(shown('dg-2').layouts['o-d'].position.x, 'void-run guard: the screen has hers').toBe(900), { timeout: 3_000 })
      const { pendingPlacementIntents } = await import('./placementIntents')
      store().moveObject('o-d', { x: 640, y: 0 })
      const [place] = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').filter(({ id }) => id === 'o-d')
      expect(place.knew?.[0]).toMatchObject({ position: { x: 900 } })
    }, 25_000)

    it(`[${arm}] 18zu. opened again, its document here, the server's render still late: I start from the document's place`, async () => {
      const f = await bootApart()
      serverDraws()
      const handle = await seenThenLeft()
      someoneElse(handle, Date.now() - 30 * 60_000, (d) => { d.layouts['o-b'] = box(300) })
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      await settled()
      await sleep(2_600)
      useAutomergeStatus.getState().setStatus('ready')
      const drawn = mocks.fetchDiagramRender.mock.calls.length
      someoneElse(f.docs['dg-2'], Date.now() - 20 * 60_000, (d) => { d.layouts['o-a'] = box(11) })
      await vi.waitFor(() => expect(mocks.fetchDiagramRender.mock.calls.length, 'void-run guard: the server drew it again').toBeGreaterThan(drawn), { timeout: 6_000 })
      await sleep(100)
      expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: the screen has hers').toBe(300)
      const { pendingPlacementIntents } = await import('./placementIntents')
      store().moveObject('o-b', { x: 640, y: 0 })
      expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').map((place) => place.knew)).toEqual([[box(300)]])
    }, 20_000)

    // A summary workspace keeps the document it knew.
    if (arm === 'ordinary') it(`[${arm}] 18zz. left, then deleted and created again elsewhere with the same id: the places of the old document are not seen in the new one`, async () => {
      const f = await bootApart()
      const old = await seenThenLeft()
      const { seenPlace } = await import('./placementIntents')
      expect(seenPlace('dg-2', '2d', 'o-b')?.position.x, 'void-run guard: remembered').toBe(77)
      const hourAgo = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000)
      const again: any = repo.create<any>({ ...plain(old.doc()), layouts: { 'o-a': box(10), 'o-b': box(900) } })
      hourAgo.mockRestore()
      f.docs['dg-2'] = again
      f.registry.change((d: any) => { delete d.diagrams['dg-2'] })
      await settled()
      f.registry.change((d: any) => { d.diagrams['dg-2'] = { id: 'dg-2', name: 'dg-2', type: 'container', docUrl: again.url, objectIds: ['o-a', 'o-b'], connectionIds: [], groupIds: ['g-1'] } })
      await settled()
      expect(await beforeAttach(f, 'dg-2', () => store().moveObject('o-b', { x: 640, y: 0 })), 'void-run guard: the new document').toBe(again)
      await written()
      await sleep(300)
      expect(plain(again.doc().layouts['o-b'].position.x)).toBe(640)
      expect(await rowsNow()).toEqual([])
      expect(plain(old.doc().layouts['o-b'].position.x), 'the old one is left alone').toBe(77)
    }, 20_000)

    it(`[${arm}] 18zA. moved twice by someone else and not drawn yet when I left: theirs, I did not see it`, async () => {
      const f = await bootApart()
      let answer = () => {}
      const handle = await seenThenLeft(async (open) => {
        await sleep(2_600)
        useAutomergeStatus.getState().setStatus('ready')
        // The server is slow to draw dg-2 again.
        const drawn = new Promise<void>((resolve) => { answer = resolve })
        const usual = mocks.fetchDiagramRender.getMockImplementation() as any
        mocks.fetchDiagramRender.mockImplementation(async (id: string, ...rest: any[]) => {
          if (id === 'dg-2') await drawn
          return usual?.(id, ...rest)
        })
        for (const [ago, x] of [[30, 90], [20, 900]]) someoneElse(open, Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
        await sleep(400)
        expect(shown('dg-2').layouts['o-b'].position.x, 'void-run guard: not drawn').toBe(77)
      })
      answer()
      await settled()
      await beforeAttach(f, 'dg-2', () => store().moveObject('o-b', { x: 640, y: 0 }))
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(900)
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 } })])
    }, 25_000)

    it(`[${arm}] 18zB. left without a 3D layer, then placed twice in 3D by someone else, then by me in 3D: mine, the later; a 2D place is no 3D start`, async () => {
      const f = await bootApart()
      const handle = await seenThenLeft()
      expect(handle.doc().layouts3d, 'void-run guard: no 3D').toBeUndefined()
      someoneElse(handle, Date.now() - 30 * 60_000, (d) => { d.layouts3d = { 'o-b': box(90) } })
      someoneElse(handle, Date.now() - 20 * 60_000, (d) => { d.layouts3d['o-b'] = box(100) })
      await beforeAttach(f, 'dg-2', () => in3d(() => store().moveObject('o-b', { x: 640, y: 0 })))
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts3d['o-b'].position.x)).toBe(640)
      expect(await rowsNow()).toEqual([])
    }, 20_000)

    it(`[${arm}] 18zC. one shape moved by me on the closed diagram, another by someone else twice: what I wrote is all I know of it, theirs stays`, async () => {
      const f = await bootApart()
      const handle = await seenThenLeft()
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().moveObject('o-a', { x: 300, y: 0 })
      expect(await activeHandle(), 'void-run guard: not attached').toBeNull()
      store().setCurrentDiagram('dg-1')
      for (const [ago, x] of [[30, 90], [20, 100]]) someoneElse(handle, Date.now() - ago * 60_000, (d) => { d.layouts['o-b'] = box(x) })
      release()
      await attached('dg-1')
      await vi.waitFor(() => expect(plain(handle.doc().layouts['o-a'].position.x), 'void-run guard: written closed').toBe(300), { timeout: 8_000 })
      await settled()
      await beforeAttach(f, 'dg-2', () => store().moveObject('o-b', { x: 640, y: 0 }))
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts['o-b'].position.x)).toBe(100)
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 } })])
    }, 25_000)

    it(`[${arm}] 18zp. the places of a diagram left are forgotten with the workspace: another version has the same ids`, async () => {
      await boot(arm)
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      store().setCurrentDiagram('dg-1')
      await attached('dg-1')
      const { seenPlace } = await import('./placementIntents')
      expect(seenPlace('dg-2', '2d', 'o-b'), 'void-run guard: kept').toBeDefined()
      ;(await import('./bridge')).stopBridge()
      expect(['dg-1', 'dg-2'].map((id) => seenPlace(id, '2d', 'o-b'))).toEqual([undefined, undefined])
    }, 15_000)

    // As before and not a gesture of the screen: a shape not loaded is
    // not drawn, so nobody can pick it. Undo refuses an object it does not hold.
    it.fails(`[${arm}] 18zq. an object listed but not loaded, taken off by a program, then undone: it is back`, async () => {
      await boot(arm)
      const { undoHistory } = await import('../history/undoHistory')
      await sleep(300)
      useModelStore.setState({ objects: store().objects.filter((o: any) => o.id !== 'o-b') } as any)
      undoHistory.clear() // that was no gesture: undone, it would bring the object back
      store().removeObjectFromDiagram('o-b')
      undoHistory.seal()
      if (shown('dg-1').objectIds.includes('o-b')) return // void: `it.fails` says it
      await sleep(700)
      undoHistory.undo()
      expect(shown('dg-1').objectIds).toContain('o-b')
    }, 15_000)

    /** A place a closed tab left in the journal, `ago` ms old. */
    const leftPlace = async (diagramId: string, ago: number, more: object = {}) => {
      const { PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
      kv.set(layout.registryKey, ['closed-tab'])
      kv.set(layout.keyOfTab('closed-tab'), [{
        workspaceKey: workspaceRefKey(ref), diagramId, space: '2d', revision: 1, recordedAt: Date.now() - ago, kind: 'object', id: 'o-b', ...box(640), seen: box(20), ...more,
      }])
    }
    /** The same tab had put `id` on dg-1. */
    const leftMember = async (id: string, more: object) => {
      const { DIAGRAM_MEMBER_JOURNAL_LAYOUT: layout } = await import('./diagramMemberIntents')
      kv.set(layout.registryKey, ['closed-tab'])
      kv.set(layout.keyOfTab('closed-tab'), [{
        workspaceKey: workspaceRefKey(ref), diagramId: 'dg-1', diagramName: 'dg-1', list: 'objectIds', id, entityName: id,
        present: true, revision: 1, recordedAt: Date.now() - 6 * 60_000, ...more,
      }])
    }
    const bootWith = async (left: (f: Fixture) => Promise<void>, members = 0) => {
      const f = fixture(arm)
      ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'current' }
      await left(f)
      await open(arm, members)
      return f
    }
    const MIN = 60_000
    for (const on of ['dg-1', 'dg-2']) for (const [what, ago, hers, more, x] of [
      ['a colleague moved it since', 10 * MIN, 5 * MIN, {}, 900],
      ['a colleague had moved it before', 5 * MIN, 10 * MIN, {}, 640],
      ['the document is a copy made since', 90 * MIN, 0, {}, 640],
      ['carried from another version, a colleague moved it since', 10 * MIN, 5 * MIN, { carried: true }, 900],
    ] as const) {
      it(`[${arm}] 18b. a place a closed tab left for ${on === 'dg-1' ? 'the open diagram' : 'a closed one'}, ${what}: ${x === 640 ? 'it is written' : 'hers stays'}`, async () => {
        const f = await bootWith(async (docs) => {
          await leftPlace(on, ago, more)
          if (hers) someoneElse(docs.docs[on], Date.now() - hers, (d) => { d.layouts['o-b'] = box(900) })
        })
        const { pendingPlacementIntents, PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
        await vi.waitFor(() => expect(kv.get(layout.keyOfTab('closed-tab')), 'void-run guard: adopted').toEqual([]), { timeout: 4_000 })
        // A summary session learns where a closed diagram's document is when it opens it.
        if (arm === 'summary' && on === 'dg-2') {
          store().setCurrentDiagram(on)
          await attached(on)
        }
        await vi.waitFor(() => expect(pendingPlacementIntents.pendingDiagramIds(workspaceRefKey(ref))).toEqual([]), { timeout: 6_000 })
        await written()
        expect(plain(f.docs[on].doc().layouts['o-b'])).toEqual(box(x))
      }, 15_000)
    }

    // Owner's rule, 2026-12-28: the version I started from first, the hour only
    // from the same one. Each `hers` is [minutes ago, x], one change each.
    for (const [what, ago, hers, more, x] of [
      ['Marie at version 11, me still at version 2, my move the later one', 5, [[20, 300], [10, 900]], { seen: box(20) }, 900],
      ['the same, my clock an hour ahead', -60, [[20, 300], [10, 900]], { seen: box(20) }, 900],
      ['the same, my clock an hour behind', 65, [[20, 300], [10, 900]], { seen: box(20) }, 900],
      ['I knew her last place, my clock an hour behind', 65, [[20, 300], [10, 900]], { seen: box(900) }, 640],
      ['both from the same place, mine later', 5, [[10, 900]], { seen: box(20) }, 640],
      ['both from the same place, hers later', 15, [[10, 900]], { seen: box(20) }, 900],
      ['both from the same place after an earlier one, mine later', 5, [[20, 300], [10, 900]], { seen: box(300) }, 640],
      ['from the same place, mine in the future', -5, [[10, 900]], { seen: box(20) }, 900],
      // The version I started from is not known: the hour, unless nobody else placed it here.
      ['nothing says what I saw, hers later', 5, [[20, 300], [3, 900]], { seen: undefined }, 900],
      ['nothing says what I saw, mine in the future', -5, [[10, 900]], { seen: undefined }, 900],
      ['nothing says what I saw, mine later', 5, [[20, 300], [10, 900]], { seen: undefined }, 640],
      ['nothing says what I saw, nobody moved it', 5, [], { seen: undefined }, 640],
      ['nothing says what I saw, nobody moved it, my clock two hours behind', 125, [], { seen: undefined }, 640],
      ['carried by the version before, nobody moved it', 125, [], { seen: undefined, carried: true }, 640],
      ['carried from another version, she moved it there since', 5, [[20, 300], [10, 900]], { seen: box(20), carried: true }, 900],
      ['carried, the copy has the place I saw', 5, [], { seen: box(20), carried: true }, 640],
      ['carried, the copy has the place I saw before my last move but one', 5, [], { seen: box(500), own: [box(20)], carried: true }, 640],
    ] as const) {
      it(`[${arm}] 18q. ${what}: ${x === 640 ? 'mine is written, no row' : 'hers stays, mine is to review'}`, async () => {
        const f = await bootWith(async (docs) => {
          await leftPlace('dg-1', ago * MIN, more)
          for (const [then, to] of hers) someoneElse(docs.docs['dg-1'], Date.now() - then * MIN, (d) => { d.layouts['o-b'] = box(to) })
        })
        const { pendingPlacementIntents, PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
        await vi.waitFor(() => expect(kv.get(layout.keyOfTab('closed-tab')), 'void-run guard: adopted').toEqual([]), { timeout: 4_000 })
        await vi.waitFor(() => expect(pendingPlacementIntents.pendingDiagramIds(workspaceRefKey(ref))).toEqual([]), { timeout: 6_000 })
        await written()
        expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(x))
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        if (x === 900) expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', ...box(640) })])
        else expect(useEpochOverridesStore.getState().rows).toEqual([])
      }, 15_000)
    }

    for (const [what, moves, x] of [['she moved it there', 900, 900], ['nobody did', 0, 640]] as const) {
      it(`[${arm}] 18s. a place sent to the version before, put back once the diagram is open, ${what}: ${x === 640 ? 'mine is written' : 'hers stays, mine is to review'}`, async () => {
        const f = fixture(arm)
        ref = { landscapeId: `members-attach-${++landscapeCounter}`, versionId: 'V2' }
        await leftPlace('dg-1', 5 * MIN, { sent: { workspace: `${ref.landscapeId}/V1`, carriers: [{ documentId: 'elsewhere', heads: ['h'] }] } })
        if (moves) for (const to of [300, moves]) someoneElse(f.docs['dg-1'], Date.now() - 10 * MIN, (d) => { d.layouts['o-b'] = box(to) })
        let answer = () => {}
        const until = new Promise<void>((resolve) => { answer = resolve })
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          if (String(input).includes('durable-heads')) await until
          throw new Error('offline in this suite')
        })
        await open(arm)
        await attached('dg-1')
        await written()
        const { pendingPlacementIntents } = await import('./placementIntents')
        expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-1'), 'void-run guard: not back yet').toEqual([])
        expect(pendingPlacementIntents.sentCount(workspaceRefKey(ref)), 'void-run guard: the version before is asked').toBe(1)
        answer()
        await vi.waitFor(() => expect(pendingPlacementIntents.pendingDiagramIds(workspaceRefKey(ref))).toEqual([]), { timeout: 6_000 })
        await sleep(800)
        expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(x))
        expect(plain(shown('dg-1').layouts['o-b']), 'on the screen').toEqual(box(x))
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        if (x === 900) await placesRow()
        else expect(useEpochOverridesStore.getState().rows).toEqual([])
      }, 20_000)
    }

    it(`[${arm}] 18t. another tab of this browser, opened after mine, moved it twice before me: mine, no row`, async () => {
      const f = await boot(arm)
      // Where I started from is known: by anyone else, 300 would be a version I never saw.
      serverDraws()
      const { noteLocalActor, copiedLocalActors } = await import('./memberJournalCopy')
      const other = 'ab'.repeat(16)
      const handle = await beforeAttach(f, 'dg-2', async () => {
        noteLocalActor(workspaceRefKey(ref), other)
        for (const x of [300, 900]) f.docs['dg-2'].update((doc: any) => mergeDocs(doc, changeDoc(cloneDoc(doc, { actor: other }), { time: Math.floor(Date.now() / 1000) - 60 }, (d: any) => { d.layouts['o-b'] = box(x) })))
        store().moveObject('o-b', { x: 640, y: 0 })
      })
      await written()
      await sleep(300)
      expect(plain(handle.doc().layouts['o-b'].position)).toEqual({ x: 640, y: 0 })
      const { placesGiven } = await import('./diagramMemberHistory')
      expect([...copiedLocalActors(workspaceRefKey(ref))], 'mine is told to the other tabs').toContain(placesGiven(handle.doc())('layouts', 'o-b')!.by)
      const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
      expect(useEpochOverridesStore.getState().rows).toEqual([])
    })

    it(`[${arm}] 18u. moved in 3D on a diagram that has no 3D yet, someone else's move of another shape made it since: mine, no row`, async () => {
      const f = await boot(arm)
      const handle = await attached('dg-1')
      const { pendingPlacementIntents } = await import('./placementIntents')
      store().applyDiagramLayout('dg-1', { 'o-b': box(640) } as any, [], '3d')
      const knew = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-1').map((place) => [place.space, place.knew])
      expect(knew, 'it had no place in 3D').toEqual([['3d', []]])
      expect(handle.doc().layouts3d, 'void-run guard: no 3D there yet').toBeUndefined()
      someoneElse(handle, Date.now() + 5_000, (d) => { d.layouts3d = { 'o-a': box(333), 'o-b': box(20) } })
      await written()
      await sleep(300)
      expect(plain(f.docs['dg-1'].doc().layouts3d['o-b'])).toEqual(box(640))
    })

    /** dg-2 draws b elsewhere than dg-1 does, as two diagrams do. */
    const bootApart = async (threeD = false) => {
      madeWith = (id) => (id === 'dg-2' ? {
        layouts: { 'o-a': box(10), 'o-b': box(77), 'g-1': box(4) }, groupIds: ['g-1'],
        ...(threeD ? { layouts3d: { 'o-a': box(1), 'o-b': box(2), 'g-1': box(3) } } : {}),
      } : {})
      try { return await boot(arm) } finally { madeWith = () => ({}) }
    }
    const serverDraws = () => mocks.fetchDiagramRender.mockImplementation(async (id: string) => ({
      projectionGeneration: 1, connections: [], groups: [{ ...groupOf('g-1'), ...box(4) }],
      objects: ['o-a', 'o-b'].map((one) => ({ ...objectOf(one), position: { x: one === 'o-a' ? 10 : id === 'dg-2' ? 77 : 20, y: 0 } })),
    }))
    const in3d = async (run: () => void) => {
      const { useUIStore } = await import('../../stores/uiStore')
      useUIStore.setState({ canvasViewMode: '3d' })
      try { run() } finally { useUIStore.setState({ canvasViewMode: '2d' }) }
    }
    const offAndOn = () => { store().removeObjectFromDiagram('o-b'); store().addObjectToDiagram('o-b'); store().moveObject('o-b', { x: 640, y: 0 }) }
    for (const [what, server, threeD, id, gesture, expected] of [
      ['b moved, the server drew the diagram', true, false, 'o-b', () => store().moveObject('o-b', { x: 640, y: 0 }), [640]],
      ['b moved, the server does not answer', false, false, 'o-b', () => store().moveObject('o-b', { x: 640, y: 0 }), [640]],
      ['b moved in 3D', true, true, 'o-b', () => in3d(() => store().moveObject('o-b', { x: 640, y: 0 })), [77, 640]],
      ['the group moved', true, false, 'g-1', () => store().updateGroup('g-1', box(640) as any), [640]],
      ['the group moved in 3D', true, true, 'g-1', () => in3d(() => store().updateGroup('g-1', box(640) as any)), [4, 640]],
      ['b moved in 2D and in 3D, opened before', true, true, 'o-b', () => {
        store().moveObject('o-b', { x: 640, y: 0 })
        return in3d(() => store().moveObject('o-b', { x: 650, y: 0 }))
      }, [640, 650]],
      ['b taken off, put on again and moved', true, false, 'o-b', offAndOn, [640]],
      ['b taken off, put on again and moved, the server does not answer', false, false, 'o-b', offAndOn, [640]],
    ] as Array<[string, boolean, boolean, string, () => void | Promise<void>, number[]]>) {
      it(`[${arm}] 18v. nobody else, before the document came: ${what}: written, no row`, async () => {
        const f = await bootApart(threeD)
        expect(plain(f.docs['dg-2'].doc().layouts['o-b']), 'void-run guard: not where dg-1 has it').toEqual(box(77))
        if (server) serverDraws()
        if (what.includes('opened before')) await closedDg2()
        await beforeAttach(f, 'dg-2', gesture)
        await written()
        await sleep(300)
        const doc = f.docs['dg-2'].doc()
        expect([doc.layouts[id], ...(threeD ? [doc.layouts3d[id]] : [])].map((place) => place.position.x)).toEqual(expected)
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        expect(useEpochOverridesStore.getState().rows).toEqual([])
      }, 15_000)
    }

    for (const [when, after, x, rows] of [['nobody else', 0, 77, 0], ['she moved it after', 1_500, 900, 0], ['she moved it before', -60_000, 900, 0]] as const) {
      it(`[${arm}] 18w. moved before the document came, then undone, ${when}: my move is nowhere`, async () => {
        const f = await bootApart()
        serverDraws()
        const { undoHistory } = await import('../history/undoHistory')
        await beforeAttach(f, 'dg-2', () => {
          undoHistory.seal()
          store().moveObject('o-b', { x: 640, y: 0 })
          undoHistory.seal()
          expect(undoHistory.undo(), 'void-run guard').toBe(true)
          if (after) someoneElse(f.docs['dg-2'], Date.now() + after, (d) => { d.layouts['o-b'] = box(900) })
        })
        await written()
        await sleep(300)
        expect(plain(f.docs['dg-2'].doc().layouts['o-b'].position.x)).toBe(x)
        expect(shown('dg-2')?.layouts?.['o-b']?.position.x, 'on the screen').toBe(x)
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        expect(useEpochOverridesStore.getState().rows).toHaveLength(rows)
      }, 15_000)
    }

    it(`[${arm}] 18w. a group resized before the document came, then undone: its size is automatic again`, async () => {
      const f = await bootApart()
      serverDraws()
      const { undoHistory } = await import('../history/undoHistory')
      const { pendingPlacementIntents } = await import('./placementIntents')
      const automatic = () => store().groups.find(({ id }) => id === 'g-1')?.autoSize ?? true
      await beforeAttach(f, 'dg-2', () => {
        expect(automatic(), 'void-run guard').toBe(true)
        undoHistory.seal()
        store().updateGroup('g-1', { ...box(640), autoSize: false } as any)
        expect(automatic(), 'void-run guard: fixed').toBe(false)
        undoHistory.seal()
        expect(undoHistory.undo(), 'void-run guard').toBe(true)
        expect(pendingPlacementIntents.pendingCount(workspaceRefKey(ref)), 'nothing is owed').toBe(0)
      })
      await written()
      expect([automatic(), f.docs['dg-2'].doc().layouts['g-1'].position.x]).toEqual([true, 4])
    }, 15_000)

    it(`[${arm}] 18x. mine loses while the review is still taking another place: it is on the disk before its gesture is let go`, async () => {
      let answer = () => {}
      const until = new Promise<void>((resolve) => { answer = resolve })
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 10 * MIN)
        someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
        beforeWrite = (key) => (key.startsWith('repoint-overrides') ? until : undefined)
      })
      await beforeAttach(f, 'dg-2', () => {
        store().removeObjectFromDiagram('o-b')
        store().addObjectToDiagram('o-b')
        place('o-b', 640, 'dg-2')
        someoneElse(f.docs['dg-2'], Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
      })
      await written()
      await sleep(300)
      const { PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
      const kept = [...kv.entries()].filter(([key]) => key !== layout.registryKey && key.startsWith(layout.registryKey.replace(/:tabs$/, '')))
        .flatMap(([, value]) => (Array.isArray(value) ? value : [])).filter(({ passed }) => passed).map(({ diagramId }) => diagramId)
      answer()
      expect(kept).toContain('dg-2')
    }, 15_000)

    it(`[${arm}] 18c. a place written late says when it was given: a later one is not taken for older`, async () => {
      const f = await bootWith(() => leftPlace('dg-1', 10 * MIN))
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 6_000 })
      const { placesGiven } = await import('./diagramMemberHistory')
      const at = placesGiven(f.docs['dg-1'].doc())('layouts', 'o-b')!.at!
      expect(Math.round((Date.now() - at) / MIN)).toBe(10)
    }, 15_000)

    it(`[${arm}] 18d. a group resized by a closed tab, moved by a colleague since: hers stays`, async () => {
      const f = await bootWith(async (docs) => {
        docs.docs['dg-1'].change((d: any) => { d.groupIds.push('g-1'); d.layouts['g-1'] = box(1) })
        docs.registry.change((d: any) => { d.diagrams['dg-1'].groupIds.push('g-1') })
        await leftPlace('dg-1', 10 * MIN, { kind: 'group', id: 'g-1', autoSize: false })
        someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['g-1'] = box(900) })
      })
      const { pendingPlacementIntents } = await import('./placementIntents')
      await vi.waitFor(() => expect(pendingPlacementIntents.pendingDiagramIds(workspaceRefKey(ref))).toEqual([]), { timeout: 6_000 })
      await written()
      expect(plain(f.docs['dg-1'].doc().layouts['g-1'])).toEqual(box(900))
    }, 15_000)

    it(`[${arm}] 18e. a clock behind: nobody moved the shape since the place I saw, so mine is written`, async () => {
      const f = await bootWith(async (docs) => {
        someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
        await leftPlace('dg-1', 10 * MIN, { seen: box(900) })
      })
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 6_000 })
    }, 15_000)

    it(`[${arm}] 18f. a move notes the place it leaves, the first one of a drag`, async () => {
      await boot(arm)
      const before = plain(shown('dg-1').layouts['o-b'])
      store().moveObject('o-b', { x: 500, y: 0 })
      store().moveObject('o-b', { x: 640, y: 0 })
      const { pendingPlacementIntents } = await import('./placementIntents')
      expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-1')).toEqual([
        expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 }, knew: [before] }),
      ])
    })

    it(`[${arm}] 18y. renamed on another diagram, then moved here before the document came: the screen drew it elsewhere, nothing says where it was here`, async () => {
      const f = await bootApart()
      serverDraws()
      const { pendingPlacementIntents } = await import('./placementIntents')
      store().updateObject('o-b', { name: 'renamed' } as any)
      await written()
      let knew: unknown
      await beforeAttach(f, 'dg-2', () => {
        expect(store().objects.find(({ id }) => id === 'o-b'), 'void-run guard: the copy edited there').toMatchObject({ name: 'renamed', position: { x: arm === 'summary' ? 20 : 0 } })
        store().moveObjectsBatch([{ id: 'o-b', position: { x: 640, y: 0 } }])
        knew = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').map((place) => place.knew)
      })
      expect(knew).toEqual([[]])
      await written()
      expect(plain(f.docs['dg-2'].doc().layouts['o-b'])).toEqual(box(640))
    }, 15_000)

    for (const times of [1, 3]) it(`[${arm}] 18z. someone else opened the 3D, then moved the shape in 2D, ${times} time(s): my place in 3D is written, no row`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 30 * MIN, { space: '3d', seen: undefined })
        someoneElse(docs.docs['dg-1'], Date.now() - 10 * MIN, (d) => { d.layouts3d = { 'o-a': box(333), 'o-b': box(20) } })
        for (let turn = 1; turn <= times; turn += 1) someoneElse(docs.docs['dg-1'], Date.now() - (9 - turn) * MIN, (d) => { d.layouts['o-b'] = box(900 + turn) })
      })
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts3d['o-b'])).toEqual(box(640)), { timeout: 6_000 })
      const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
      expect(useEpochOverridesStore.getState().rows).toEqual([])
    }, 15_000)

    for (const server of [true, false]) it(`[${arm}] 18r. moved before the document came, the server ${server ? 'drew the diagram: the place noted is the one drawn' : 'does not answer: no place is noted'}`, async () => {
      const f = await bootApart()
      if (server) serverDraws()
      const { pendingPlacementIntents } = await import('./placementIntents')
      let knew: unknown
      await beforeAttach(f, 'dg-2', () => {
        expect(shown('dg-2').layouts?.['o-b'], 'void-run guard: no place in the diagram yet').toBeUndefined()
        store().moveObjectsBatch([{ id: 'o-b', position: { x: 640, y: 0 } }])
        knew = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').map((place) => place.knew)
      })
      // Not dg-1's, which the object still has when the server does not answer.
      expect(knew, 'an ordinary one does not say it').toEqual([server && arm === 'summary' ? [box(77)] : []])
    })

    /** The one row of the review for a diagram's places. */
    const placesRow = async () => {
      const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
      await vi.waitFor(() => expect(useEpochOverridesStore.getState().rows).toHaveLength(1), { timeout: 6_000 })
      const [row] = useEpochOverridesStore.getState().rows
      expect(row).toMatchObject({ reason: 'diagram-places', entityId: expect.stringMatching(/^dg-/) })
      return row.lateValue as { places: unknown[] }
    }
    for (const [what, more] of [['', {}], [', the tab closed again before the review had it', { passed: true }]] as const) {
      it(`[${arm}] 18g. hers stays${what}: mine is one row to review, and re-applying puts it back`, async () => {
        const f = await bootWith(async (docs) => {
          await leftPlace('dg-1', 10 * MIN, more)
          someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
        })
        expect((await placesRow()).places).toEqual([{ kind: 'object', id: 'o-b', space: '2d', at: expect.any(Number), ...box(640) }])
        const { pendingPlacementIntents } = await import('./placementIntents')
        await vi.waitFor(() => expect(pendingPlacementIntents.pendingCount(workspaceRefKey(ref)), 'then it leaves the journal').toBe(0), { timeout: 4_000 })
        await written()
        expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(900))
        const { reapplyChecked } = await import('./epochOverridesController')
        const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
        expect((await reapplyChecked())?.reapplied).toHaveLength(1)
        await written()
        expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(640))
        expect(plain(shown('dg-1').layouts['o-b'])).toEqual(box(640))
        expect(useEpochOverridesStore.getState().rows).toEqual([])
      }, 20_000)
    }

    for (const sent of [false, true]) it(`[${arm}] 18za. re-applied on two diagrams, one slow to come: what I move meanwhile stays, on both, ${sent ? 'sent already' : 'not written yet'}`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      // A closed diagram's document is read from the repo itself.
      let release = () => {}
      const until = new Promise<void>((resolve) => { release = resolve })
      const find = repo.find.bind(repo) as any
      vi.spyOn(repo, 'find').mockImplementation((async (url: string, ...rest: any[]) => {
        if (url === f.docs['dg-2'].url) await until
        return find(url, ...rest)
      }) as any)
      const row = (rowId: string, diagramId: string, ids: string[], at = 1) => ({
        rowId, diagramId, diagramName: diagramId, places: ids.map((id) => ({ kind: 'object' as const, id, space: '2d' as const, at, ...box(639 + at) })),
      })
      const two = [row('later', 'dg-2', ['o-a'], 3), row('two', 'dg-2', ['o-a', 'o-b'])]
      const done = ports.applyPlaces!([...(sent ? two.reverse() : two), row('one', 'dg-1', ['o-b'])])
      expect(plain(shown('dg-1').layouts['o-b']), 'the open one does not wait').toEqual(box(640))
      store().moveObject('o-b', { x: 700, y: 0 })
      // As a gesture is journaled: a summary store does not list a closed diagram's shapes.
      const { pendingPlacementIntents } = await import('./placementIntents')
      pendingPlacementIntents.record(workspaceRefKey(ref), 'dg-2', '2d', { objects: [{ id: 'o-b', ...box(710) }] }, () => undefined)
      expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').map(({ id }) => id), 'void-run guard: dg-2 is still awaited').toEqual(['o-b'])
      if (sent) {
        // Opened, moved and closed again while the re-apply waits.
        f.docs['dg-2'].change((d: any) => { d.layouts['o-b'] = box(710) })
        pendingPlacementIntents.markSentWhere(workspaceRefKey(ref), 'dg-2', pendingPlacementIntents.revisionNow, () => true, { workspace: 'default/V1', carriers: [] } as never)
        expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2'), 'void-run guard: none waits').toEqual([])
      }
      release()
      expect([...await done].sort()).toEqual(['later', 'one', 'two'])
      await vi.waitFor(() => expect([f.docs['dg-1'].doc().layouts['o-b'], f.docs['dg-2'].doc().layouts['o-a'], f.docs['dg-2'].doc().layouts['o-b']]
        .map((place) => place?.position.x), 'two rows for one shape: its later place').toEqual([700, 642, 710]), { timeout: 4_000 })
    }, 15_000)

    it(`[${arm}] 18zb. re-applied on two closed diagrams, one that cannot be read: the other is put back, and only it is said kept`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const find = repo.find.bind(repo) as any
      let refused = 0
      vi.spyOn(repo, 'find').mockImplementation(((url: string, ...rest: any[]) => {
        if (url !== f.docs['dg-3'].url) return find(url, ...rest)
        refused += 1
        return Promise.reject(new Error('unavailable'))
      }) as any)
      const row = (diagramId: string) => ({
        rowId: diagramId, diagramId, diagramName: diagramId, places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(640) }],
      })
      expect(await ports.applyPlaces!([row('dg-3'), row('dg-2')])).toEqual(['dg-2'])
      expect(refused, 'void-run guard: dg-3 was asked for').toBeGreaterThan(0)
      await vi.waitFor(() => expect(plain(f.docs['dg-2'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 4_000 })
    }, 15_000)

    it(`[${arm}] 18zn. a place re-applied on a closed diagram, the workspace left while its document comes: nothing is put in the next one`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const { pendingPlacementIntents } = await import('./placementIntents')
      const { stopBridge } = await import('./bridge')
      const find = repo.find.bind(repo) as any
      let answer = () => {}
      const until = new Promise<void>((resolve) => { answer = resolve })
      let held = 0
      vi.spyOn(repo, 'find').mockImplementation((async (url: any, options: any) => {
        if (url === f.docs['dg-2'].url) { held += 1; await until }
        return find(url, options)
      }) as any)
      const done = ports.applyPlaces!([{
        rowId: 'late', diagramId: 'dg-2', diagramName: 'dg-2', places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(640) }],
      }])
      await sleep(50)
      stopBridge()
      answer()
      expect(await done).toEqual([])
      expect(held, 'void-run guard: its document was awaited').toBeGreaterThan(0)
      expect(pendingPlacementIntents.serialize(workspaceRefKey(ref))).toEqual([])
      expect(plain(store().diagrams.find(({ id }) => id === 'dg-2')?.layouts?.['o-b'] ?? null)).not.toEqual(box(640))
    }, 15_000)

    it(`[${arm}] 18zZ. re-applied on a closed diagram, the version changed while the journal is written: not put in the document of the old one`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const { PLACEMENT_INTENT_JOURNAL_LAYOUT: layout, pendingPlacementIntents } = await import('./placementIntents')
      const { entityIntentTabId } = await import('./entityIntents')
      let letGo = () => {}
      const until = new Promise<void>((resolve) => { letGo = resolve })
      let held = 0
      beforeWrite = (key) => { if (key === layout.keyOfTab(entityIntentTabId) && (held += 1) === 1) return until }
      const done = ports.applyPlaces!([{
        rowId: 'late', diagramId: 'dg-3', diagramName: 'dg-3', places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(640) }],
      }])
      await vi.waitFor(() => expect(held, 'void-run guard: the journal is being written').toBe(1))
      const { stopBridge } = await import('./bridge')
      stopBridge()
      // The same workspace and diagrams, in other documents.
      const next = fixture(arm)
      const roots = vi.mocked(repoModule.getRootHandle).mock.calls.length
      const opening = open(arm, 1)
      await vi.waitFor(() => expect(vi.mocked(repoModule.getRootHandle).mock.calls.length, 'void-run guard: the next one has started').toBeGreaterThan(roots))
      await sleep(300)
      letGo()
      await opening
      await done
      await settled()
      await sleep(300)
      expect(plain(f.docs['dg-3'].doc().layouts['o-b'].position.x)).toBe(20)
      // An address known by the registry is written, one that is not waits.
      if (arm === 'summary') expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-3').map(({ position }) => position?.x)).toEqual([640])
      else await vi.waitFor(() => expect(plain(next.docs['dg-3'].doc().layouts['o-b'].position.x)).toBe(640), { timeout: 4_000 })
    }, 20_000)

    if (arm === 'ordinary') it(`[${arm}] 18yZ. re-applied on two closed diagrams, one gets another document while the other is awaited: put in the new one`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const find = repo.find.bind(repo) as any
      let answer = () => {}
      const until = new Promise<void>((resolve) => { answer = resolve })
      let held = 0
      vi.spyOn(repo, 'find').mockImplementation((async (url: any, options: any) => {
        if (url === f.docs['dg-2'].url) { held += 1; await until }
        return find(url, options)
      }) as any)
      const row = (diagramId: string) => ({ rowId: diagramId, diagramId, diagramName: diagramId, places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(640) }] })
      const { pendingPlacementIntents } = await import('./placementIntents')
      const done = ports.applyPlaces!([row('dg-2'), row('dg-3')])
      await vi.waitFor(() => expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-3'), 'void-run guard: dg-3 is read').toHaveLength(1))
      expect(held, 'void-run guard: dg-2 is awaited').toBeGreaterThan(0)
      const old = f.docs['dg-3']
      const again: any = repo.create<any>(plain(old.doc()))
      f.registry.change((d: any) => { d.diagrams['dg-3'].docUrl = again.url })
      await sleep(100)
      expect(plain(again.doc().layouts['o-b'].position.x), 'void-run guard: not written yet').toBe(20)
      answer()
      await done
      await vi.waitFor(() => expect(plain(again.doc().layouts['o-b'].position.x)).toBe(640), { timeout: 4_000 })
      expect(plain(old.doc().layouts['o-b'].position.x)).toBe(20)
    }, 15_000)

    it(`[${arm}] 18zc. the journal is slow to read: nothing is written before it, hers stays, mine is to review`, async () => {
      let answer = () => {}
      const until = new Promise<void>((resolve) => { answer = resolve })
      let held = 0
      let atThatTime: unknown
      let attachedAlready: boolean | undefined
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 10 * MIN)
        someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
        const { PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
        const base = layout.registryKey.replace(/:tabs$/, '')
        beforeRead = (key) => { if (!key.startsWith(base)) return undefined; held += 1; return until }
        setTimeout(() => {
          atThatTime = plain(docs.docs['dg-1'].doc().layouts['o-b'])
          void activeHandle().then((handle: unknown) => { attachedAlready = handle !== null; answer() })
        }, 2_500)
      })
      expect(held, 'void-run guard: the journal was held').toBeGreaterThan(0)
      expect([atThatTime, attachedAlready], 'while the journal is read').toEqual([box(900), false])
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', ...box(640) })])
      await written()
      expect(plain([f.docs['dg-1'].doc().layouts['o-b'], shown('dg-1').layouts['o-b']])).toEqual([box(900), box(900)])
    }, 20_000)

    it(`[${arm}] 18zd. taken off, put on again and moved in 3D by a tab closed since: it started from its place in 3D, not in 2D`, async () => {
      const f = await bootWith(async (docs) => {
        docs.docs['dg-1'].change((d: any) => { d.layouts3d = { 'o-a': box(1), 'o-b': box(2) } })
        await leftPlace('dg-1', 5 * MIN, { seen: undefined, space: '3d' })
        await leftMember('o-b', { leftAt: { layout: box(20), layout3d: box(2) } })
        someoneElse(docs.docs['dg-1'], Date.now() - 10 * MIN, (d) => { d.layouts3d['o-b'] = box(900) })
      }, 1)
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts3d['o-b']), 'from the same place, mine later').toEqual(box(640)), { timeout: 6_000 })
    }, 15_000)

    it(`[${arm}] 18zg. moved twice on the open diagram, the browser's disk still busy with the first: that place is remembered as mine`, async () => {
      const f = await boot(arm)
      const { pendingPlacementIntents } = await import('./placementIntents')
      let go = () => {}
      const busy = new Promise<void>((resolve) => { go = resolve })
      vi.spyOn(repo, 'flush').mockImplementation(() => busy)
      store().moveObject('o-b', { x: 300, y: 0 })
      await written()
      expect(plain(f.docs['dg-1'].doc().layouts['o-b']), 'void-run guard: written').toEqual(box(300))
      expect(pendingPlacementIntents.sentCount(workspaceRefKey(ref)), 'void-run guard: not on the disk yet').toBe(0)
      store().moveObject('o-b', { x: 640, y: 0 })
      const [record] = plain(pendingPlacementIntents.serialize(workspaceRefKey(ref)))
      go()
      expect(record).toMatchObject({ ...box(640), own: [box(300)] })
    })

    it(`[${arm}] 18zl. the same on a closed diagram`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const { pendingPlacementIntents } = await import('./placementIntents')
      let go = () => {}
      const busy = new Promise<void>((resolve) => { go = resolve })
      vi.spyOn(repo, 'flush').mockImplementation(() => busy)
      const put = (x: number) => ports.applyPlaces!([{
        rowId: String(x), diagramId: 'dg-2', diagramName: 'dg-2', places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(x) }],
      }])
      void put(300)
      await vi.waitFor(() => expect(plain(f.docs['dg-2'].doc().layouts['o-b']), 'void-run guard: written').toEqual(box(300)), { timeout: 4_000 })
      expect(pendingPlacementIntents.sentCount(workspaceRefKey(ref)), 'void-run guard: not on the disk yet').toBe(0)
      void put(640)
      const record = () => plain(pendingPlacementIntents.serialize(workspaceRefKey(ref)).find(({ diagramId }) => diagramId === 'dg-2'))
      await vi.waitFor(() => expect(record()).toMatchObject(box(640)))
      const { own } = record()
      go()
      expect(own ?? []).toContainEqual(box(300))
    }, 15_000)

    it(`[${arm}] 18zh. put on and moved by me, after she put it on and moved it: I never saw her first place, hers stays`, async () => {
      const f = await boot(arm)
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().addObjectToDiagram('o-c')
        // Where the shape is drawn for me when I put it on: not a place I saw there.
        const drawn = plain(shown('dg-2').layouts['o-c'].position.x)
        store().moveObject('o-c', { x: 640, y: 0 })
        for (const [then, to] of [[120_000, drawn], [60_000, 900]] as const) someoneElse(f.docs['dg-2'], Date.now() - then, (d) => {
          if (!d.objectIds.includes('o-c')) d.objectIds.push('o-c')
          d.layouts['o-c'] = box(to)
        })
      })
      await written()
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-c', position: { x: 640, y: 0 } })])
      expect(plain(handle.doc().layouts['o-c'])).toEqual(box(900))
    }, 15_000)

    it(`[${arm}] 18zi. taken off, put on again and moved by a tab closed since, she had moved it twice: I knew the place it left, not hers`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 5 * MIN, { seen: undefined })
        await leftMember('o-b', { leftAt: { layout: box(20) } })
        for (const to of [300, 900]) someoneElse(docs.docs['dg-1'], Date.now() - 10 * MIN, (d) => { d.layouts['o-b'] = box(to) })
      }, 1)
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', ...box(640) })])
      await written()
      expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(900))
    }, 15_000)

    // The server's render of an ordinary workspace gives the object's own place: nothing known there.
    if (arm === 'summary') it(`[${arm}] 18zk. taken off where the server had drawn it, put on again and moved, she had moved it twice: I knew that place, not hers`, async () => {
      const f = await bootApart()
      serverDraws()
      const handle = await beforeAttach(f, 'dg-2', () => {
        offAndOn()
        for (const to of [300, 900]) someoneElse(f.docs['dg-2'], Date.now() - 60_000, (d) => { d.layouts['o-b'] = box(to) })
      })
      expect((await placesRow()).places).toEqual([expect.objectContaining({ id: 'o-b', position: { x: 640, y: 0 } })])
      await written()
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(900))
    }, 15_000)

    it(`[${arm}] 18zj. carried, more places of mine than are kept: hers may start from one of those, the hour decides`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 5 * MIN, { seen: box(500), own: [box(510), box(520)], ownMore: true, carried: true })
        for (const to of [300, 900]) someoneElse(docs.docs['dg-1'], Date.now() - 10 * MIN, (d) => { d.layouts['o-b'] = box(to) })
      })
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 6_000 })
    }, 15_000)

    it(`[${arm}] 18zf. hers stays, and she moves it again before anything is written here: her last place is kept`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().moveObject('o-b', { x: 640, y: 0 })
      someoneElse(f.docs['dg-2'], Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
      await written()
      release()
      await vi.waitFor(async () => expect(await activeHandle()).not.toBeNull(), { timeout: 4_000, interval: 1 })
      const { pendingPlacementIntents } = await import('./placementIntents')
      expect(pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2'), 'void-run guard: mine has lost already').toEqual([])
      store().addObjectToDiagram('o-c')
      someoneElse(f.docs['dg-2'], Date.now() + 3_000, (d) => { d.layouts['o-b'] = box(950) })
      await vi.waitFor(() => expect(members(f.docs['dg-2']).objectIds, 'void-run guard: written').toContain('o-c'), { timeout: 4_000 })
      await written()
      expect(plain(f.docs['dg-2'].doc().layouts['o-b'])).toEqual(box(950))
    }, 15_000)

    it(`[${arm}] 18ze. put on in the version before, and moved: she had placed it twice here, before: mine is the later one`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 5 * MIN, { seen: undefined, carried: true, id: 'o-c' })
        await leftMember('o-c', { carried: true })
        for (const [then, to] of [[20, 300], [10, 900]] as const) someoneElse(docs.docs['dg-1'], Date.now() - then * MIN, (d) => {
          if (!d.objectIds.includes('o-c')) d.objectIds.push('o-c')
          d.layouts['o-c'] = box(to)
        })
      }, 1)
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts['o-c'])).toEqual(box(640)), { timeout: 6_000 })
    }, 15_000)

    // In an ordinary workspace the store lists every diagram: one less is a deletion.
    if (arm === 'summary') it(`[${arm}] 18i. re-applied on a diagram this store does not list: written all the same`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 10 * MIN)
        // Her clock is ahead: my new move is earlier than hers, and still mine.
        someoneElse(docs.docs['dg-1'], Date.now() + 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
      })
      await placesRow()
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      useModelStore.setState({ diagrams: store().diagrams.filter(({ id }) => id !== 'dg-1') })
      const { reapplyChecked } = await import('./epochOverridesController')
      expect((await reapplyChecked())?.reapplied).toHaveLength(1)
      await vi.waitFor(() => expect(plain(f.docs['dg-1'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 4_000 })
    }, 20_000)

    it(`[${arm}] 18m. an earlier place still waits: a shape moved on the open diagram since is Automerge's to settle, not the dates'`, async () => {
      const f = await boot(arm)
      const { pendingPlacementIntents } = await import('./placementIntents')
      // The document and the second move in one millisecond, which a fast
      // machine does by itself one time in eight: their order counts, not the hour.
      let clock = { mockRestore: () => {} }
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().moveObject('o-a', { x: 640, y: 0 })
        clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      })
      store().moveObject('o-b', { x: 640, y: 0 })
      clock.mockRestore()
      expect(plain(handle.doc().layouts['o-b'].position), 'void-run guard: not written yet').not.toEqual({ x: 640, y: 0 })
      const mine = pendingPlacementIntents.placesFor(workspaceRefKey(ref), 'dg-2').length
      someoneElse(handle, Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
      expect(mine, 'void-run guard: both wait').toBe(2)
      expect(plain(handle.doc().layouts['o-b'].position), 'void-run guard: hers is there').toEqual({ x: 900, y: 0 })
      await vi.waitFor(() => expect(plain(handle.doc().layouts['o-b'].position)).toEqual({ x: 640, y: 0 }), { timeout: 3_000 })
    })

    it(`[${arm}] 18n. the diagram deleted since: the row has nothing left to put back`, async () => {
      const f = await bootWith(async (docs) => {
        await leftPlace('dg-1', 10 * MIN)
        someoneElse(docs.docs['dg-1'], Date.now() - 5 * MIN, (d) => { d.layouts['o-b'] = box(900) })
      })
      await placesRow()
      store().setCurrentDiagram('dg-2')
      await attached('dg-2')
      f.registry.change((d: any) => { delete d.diagrams['dg-1'] })
      mocks.fetchDiagramMeta.mockResolvedValue(undefined)
      const { refreshOverrides } = await import('./epochOverridesController')
      const { useEpochOverridesStore } = await import('../../stores/epochOverridesStore')
      const statuses = () => [...useEpochOverridesStore.getState().statuses.values()].map(({ kind }) => kind)
      if (arm === 'summary') {
        // Known from this session's own open: the server's answer proves nothing new.
        await refreshOverrides({ force: true })
        expect(statuses()).toEqual(['ready'])
        return
      }
      await vi.waitFor(async () => {
        await refreshOverrides({ force: true })
        expect(statuses()).toEqual(['changed-since'])
      }, { timeout: 4_000, interval: 100 })
    }, 20_000)

    it(`[${arm}] 18o. re-applied on a diagram never opened here: written without opening it`, async () => {
      const f = await boot(arm)
      const { recordRepointOverrides, rowsFromFindings } = await import('./repointOverrides')
      const { workspaceKvStore } = await import('../modelQuery/kvStore')
      await recordRepointOverrides(workspaceKvStore(), rowsFromFindings([{
        kind: 'diagram', id: 'dg-3', revision: 1, fields: [],
        places: { diagramId: 'dg-3', diagramName: 'dg-3', places: [{ kind: 'object', id: 'o-b', space: '2d', at: 1, ...box(640) }] },
      }], workspaceRefKey(ref)))
      const { refreshOverrides, reapplyChecked } = await import('./epochOverridesController')
      await refreshOverrides({ force: true })
      await placesRow()
      expect((await reapplyChecked())?.reapplied).toHaveLength(1)
      await vi.waitFor(() => expect(plain(f.docs['dg-3'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 4_000 })
    }, 20_000)

    if (arm === 'summary') it(`[${arm}] 18zH. re-applied on a diagram never opened here, the server failing once its document is read: written all the same`, async () => {
      const install = vi.spyOn(await import('./epochOverridesController'), 'installEpochOverrides')
      const f = await boot(arm)
      const ports = install.mock.calls.at(-1)![0]
      const answer = mocks.fetchDiagramMeta.getMockImplementation()!
      let asked = 0
      mocks.fetchDiagramMeta.mockImplementation(async (id: string) => {
        if (id === 'dg-3' && (asked += 1) > 1) throw new Error('503')
        return answer(id)
      })
      const row = { rowId: 'one', diagramId: 'dg-3', diagramName: 'dg-3', places: [{ kind: 'object' as const, id: 'o-b', space: '2d' as const, at: 1, ...box(640) }] }
      expect(await ports.applyPlaces!([row])).toEqual(['one'])
      await vi.waitFor(() => expect(plain(f.docs['dg-3'].doc().layouts['o-b'])).toEqual(box(640)), { timeout: 4_000 })
      expect(asked, 'void-run guard: its address was unknown').toBe(1)
    }, 15_000)

    it(`[${arm}] 18p. the workspace left while the journal is written: no row in the next one`, async () => {
      const f = await boot(arm)
      const { PLACEMENT_INTENT_JOURNAL_LAYOUT: layout } = await import('./placementIntents')
      const { entityIntentTabId } = await import('./entityIntents')
      const recorded = vi.spyOn(await import('./repointOverrides'), 'recordRepointOverrides')
      let letGo = () => {}
      let held = 0
      const until = new Promise<void>((resolve) => { letGo = resolve })
      await beforeAttach(f, 'dg-2', () => {
        store().moveObject('o-b', { x: 640, y: 0 })
        someoneElse(f.docs['dg-2'], Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
        setTimeout(() => { beforeWrite = (key) => { if (key === layout.keyOfTab(entityIntentTabId)) { held += 1; return until } } }, 300)
      })
      expect(held, 'void-run guard: the journal is being written').toBeGreaterThan(0)
      const { stopBridge } = await import('./bridge')
      stopBridge()
      letGo()
      await sleep(100)
      expect(recorded).not.toHaveBeenCalled()
    })

    it(`[${arm}] 18k. a colleague's later move comes after this browser's copy of the document, before mine is written: hers stays, mine is offered`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(0)
      await painted('dg-2')
      store().moveObject('o-b', { x: 640, y: 0 })
      await written()
      release()
      await vi.waitFor(async () => expect(await activeHandle()).not.toBeNull(), { timeout: 4_000, interval: 1 })
      const handle = f.docs['dg-2']
      expect(plain(handle.doc().layouts['o-b']), 'void-run guard: mine is not written yet').not.toEqual(expect.objectContaining({ position: { x: 640, y: 0 } }))
      someoneElse(handle, Date.now() + 1_500, (d) => { d.layouts['o-b'] = box(900) })
      expect((await placesRow()).places).toHaveLength(1)
      await written()
      expect(plain(handle.doc().layouts['o-b'])).toEqual(box(900))
      expect(plain(shown('dg-2').layouts['o-b']), 'on the screen').toEqual(box(900))
    })

    it(`[${arm}] 18j. the review cannot be written: the object put on with a lost place is saved without waiting for it`, async () => {
      const f = await boot(arm)
      const overrides = await import('./repointOverrides')
      const refused = vi.spyOn(overrides, 'recordRepointOverrides').mockRejectedValue(new Error('database closed'))
      const handle = await beforeAttach(f, 'dg-2', () => {
        store().addObjectToDiagram('o-c')
        place('o-c', 640, 'dg-2')
        store().addObjectToDiagram('o-d')
        someoneElse(f.docs['dg-2'], Date.now() + 5_000, (d) => { d.objectIds.push('o-c'); d.layouts['o-c'] = box(900) })
      })
      await vi.waitFor(() => expect(members(handle).objectIds).toContain('o-d'), { timeout: 1_500 })
      await vi.waitFor(() => expect(refused).toHaveBeenCalled())
      // Past the pause after a refusal (2 s).
      await sleep(2_400)
      const { pendingPlacementIntents } = await import('./placementIntents')
      expect(pendingPlacementIntents.pendingCount(workspaceRefKey(ref)), 'still owed to the review').toBe(1)
      expect([...pendingPlacementIntents.passedPlaces(workspaceRefKey(ref)).keys()]).toEqual(['dg-2'])
      refused.mockRestore()
    })

    it(`[${arm}] 18h. put on by both, moved by me, hers placed later: mine is one row to review`, async () => {
      const f = await boot(arm)
      await beforeAttach(f, 'dg-2', () => {
        store().addObjectToDiagram('o-c')
        place('o-c', 640, 'dg-2')
        someoneElse(f.docs['dg-2'], Date.now() + 5_000, (d) => { d.objectIds.push('o-c'); d.layouts['o-c'] = box(900) })
      })
      const { places } = await placesRow()
      expect(places).toEqual([expect.objectContaining({ id: 'o-c', space: '2d', position: { x: 640, y: 0 } })])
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

    // A server-boot session may have left gestures, and this mode reads them too.
    // The pending mark keeps a member on the screen by its mark: gone before the write, it is lost.
    it(`[${arm}] 16d. boot-from-server off, an earlier session's object still in the journal: a connection to it keeps its mark until it is saved`, async () => {
      const f = await boot(arm)
      const handle = f.docs['dg-1']
      const { diagramMemberIntents } = await import('./diagramMemberIntents')
      const { LocalDocEdits } = await import('./localDocEdits')
      const key = workspaceRefKey(ref)
      const left = { diagramId: 'dg-1', diagramName: 'dg-1', present: true }
      const note = vi.spyOn(LocalDocEdits.prototype, 'note')
      const id = store().addConnection({ fromId: 'o-a', toId: 'o-c', label: 'new' } as any)
      expect(note.mock.calls.some(([, change]) => change?.kind === 'node'
        && (change.children.get('connectionIds') as any)?.present?.has(id)), 'void-run guard: it has a mark').toBe(true)
      /** For each time the mark was let go: was the connection in the document? */
      const saved: boolean[] = []
      const settle = LocalDocEdits.prototype.settle
      vi.spyOn(LocalDocEdits.prototype, 'settle').mockImplementation(function (this: any, diagramId, owed) {
        const list = owed?.kind === 'node' ? owed.children.get('connectionIds') : undefined
        if (diagramId === 'dg-1' && list?.kind === 'members' && list.present.has(id)) saved.push(members(handle).connectionIds.includes(id))
        return settle.call(this, diagramId, owed)
      })
      diagramMemberIntents.record(key, { ...left, list: 'objectIds', id: 'o-c', entityName: 'o-c' })
      diagramMemberIntents.record(key, { ...left, list: 'connectionIds', id, entityName: 'new', fromId: 'o-a', toId: 'o-c' })
      expect(await owed(), 'void-run guard: the journal owes both').toBe(2)
      expect(members(handle).objectIds, 'void-run guard: o-c is not on it').not.toContain('o-c')
      await vi.waitFor(() => expect(members(handle).connectionIds).toContain(id), { timeout: 3_000 })
      await written()
      expect(saved).not.toContain(false)
    })
  }
})
