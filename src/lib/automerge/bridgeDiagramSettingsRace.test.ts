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
 * A diagram setting (theme, decor, name, scope…) the user just chose must not
 * go back to its old value when the store is projected again from the documents
 * before the debounced write put the choice in them. The projection used to
 * replace the store's value, and the write then persisted the OLD one: the
 * choice was lost with no message (seen 2026-12-26, in a
 * browser, on both projection paths).
 *
 * Every arm runs on REAL Automerge documents on the module repo; only the
 * network-facing resolvers are replaced. `marie` is a colleague: her changes
 * go straight to the documents.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useUIStore } from '../../stores/uiStore'

const kv = new Map<string, unknown>()
vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async (key: string) => kv.get(key),
    set: async (key: string, value: unknown) => { kv.set(key, value) },
    del: async (key: string) => { kv.delete(key) },
    update: async (key: string, fn: (value: unknown) => unknown) => { kv.set(key, fn(kv.get(key))) },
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

/** `monolith` and `classic`: boot-from-server off (one model document, model
 * shards). `ordinary` and `summary`: on, by registry contract. */
type Arm = 'monolith' | 'classic' | 'ordinary' | 'summary'
const ARMS: Arm[] = ['monolith', 'classic', 'ordinary', 'summary']
const fromServer = (arm: Arm) => arm === 'ordinary' || arm === 'summary'

const box = (x: number) => ({ position: { x, y: 0 }, size: { width: 100, height: 50 } })

/** What the documents hold when the session starts. */
const SAVED = {
  name: 'Saved name',
  type: 'container',
  description: 'saved description',
  domainId: 'dom-saved',
  skinId: 'studio',
  sceneDecor: { packId: 'canadiana', density: 'sparse' },
  connectionHighlightStyle: 'glow',
  connectionAnimationsEnabled: true,
  defaultConnectionShape: 'curved',
  readonly: false,
  objectScopes: { 'o-a': 'internal' },
}

const plain = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

function documents() {
  const diagramDoc = (name: string) => repo.create<any>({
    ...plain(SAVED), name,
    objectIds: ['o-a', 'o-b'], connectionIds: [], groupIds: [],
    layouts: { 'o-a': box(10), 'o-b': box(20) },
    comments: {}, flows: {}, checkpoints: [],
  })
  const docs = { 'dg-1': diagramDoc(SAVED.name), 'dg-2': diagramDoc('Second'), 'dg-3': diagramDoc('Third') } as Record<string, any>
  const metaOf = (id: string, name: string) => ({
    id, name, type: 'container', docUrl: docs[id].url,
    objectIds: ['o-a', 'o-b'], connectionIds: [], groupIds: [], objectScopes: { 'o-a': 'internal' },
  })
  return { docs, metas: { 'dg-1': metaOf('dg-1', SAVED.name), 'dg-2': metaOf('dg-2', 'Second'), 'dg-3': metaOf('dg-3', 'Third') } as Record<string, any> }
}

const objectOf = (id: string) => ({
  id, type: 'system', name: id, position: { x: 0, y: 0 }, size: { width: 100, height: 50 },
  tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
})

interface Fixture {
  docs: Record<string, any>
  registry: any
  /** Holds `findDiagramHandle(id)` until released; `openOnly`: the summary
   * registry's late write still gets the document. */
  holdDocument(id: string, openOnly?: boolean): () => void
}

function fixture(arm: Arm): Fixture {
  const { docs, metas } = documents()
  const registry = repo.create<any>({ diagrams: arm === 'summary' ? {} : metas })
  const objects = { 'o-a': objectOf('o-a'), 'o-b': objectOf('o-b') }
  let root: any
  if (arm === 'monolith') {
    const model = repo.create<any>({ objects, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {} })
    root = repo.create<any>({ modelUrl: model.url, shardUrls: [registry.url] })
    vi.spyOn(repoModule, 'getModelHandle').mockResolvedValue(model)
  } else {
    const objectBase = repo.create<any>({ objects })
    const connectionBase = repo.create<any>({ connections: {} })
    const objectHead = repo.create<any>({ objects: {}, writeHeadVersion: 1 })
    const connectionHead = repo.create<any>({ connections: {}, writeHeadVersion: 1 })
    const meta = repo.create<any>({
      objectShardUrls: [objectBase.url], connectionShardUrls: [connectionBase.url],
      editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
      editsObjectShardUrl: objectHead.url, editsConnectionShardUrl: connectionHead.url,
      editsObjectShardUrls: [objectHead.url], editsConnectionShardUrls: [connectionHead.url],
      groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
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
  const gates = new Map<string, { until: Promise<void>; openOnly: boolean }>()
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string, role?: string) => {
    const gate = gates.get(url)
    if (gate && !(gate.openOnly && role === 'owed-diagram-edit')) await gate.until
    const handle = Object.values(docs).find((doc) => doc.url === url)
    if (!handle) throw new Error(`unexpected diagram url ${url}`)
    return handle
  })
  if (arm === 'summary') {
    mocks.fetchDiagramListPage.mockResolvedValue({ items: Object.values(metas), nextCursor: null, total: 3 })
    mocks.fetchDiagramMeta.mockImplementation(async (id: string) => (metas[id]
      ? { meta: metas[id], diagram: { ...plain(SAVED), ...metas[id], docUrl: undefined, layouts: {} }, comments: [], flows: [] }
      : undefined))
  }
  return {
    docs,
    registry,
    holdDocument(id, openOnly = false) {
      let release = () => {}
      gates.set(docs[id].url, { until: new Promise<void>((resolve) => { release = resolve }), openOnly })
      return () => release()
    },
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Past the 150 ms write debounce. */
const written = () => sleep(450)
const shown = (id = 'dg-1') => useModelStore.getState().diagrams.find((d) => d.id === id) as any
const store = () => useModelStore.getState()
const edit = (data: Record<string, unknown>, id = 'dg-1') => store().updateDiagram(id, data as any)

let landscapeCounter = 0

async function start(arm: Arm, f: Fixture): Promise<void> {
  const ref = arm === 'summary' ? DEFAULT_WORKSPACE_REF : { landscapeId: `settings-race-${++landscapeCounter}`, versionId: 'current' }
  ;(await import('./workspace')).primeActiveWorkspaceRef(ref)
  if (fromServer(arm)) localStorage.setItem('maplespire:bootFromServer', 'true')
  const { startBridge } = await import('./bridge')
  store().setCurrentDiagram('dg-1')
  void f
  await startBridge(ref)
}

async function boot(arm: Arm): Promise<Fixture> {
  const f = fixture(arm)
  await start(arm, f)
  const { getActiveDiagramHandle, isBootFromServerActive, isRegistrySummaryOnlyActive } = await import('./bridge')
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.url).toBe(f.docs['dg-1'].url), { timeout: 3_000 })
  await written()
  // Against a void run: the arm is the one named, the saved values are shown.
  expect(isBootFromServerActive()).toBe(fromServer(arm))
  expect(isRegistrySummaryOnlyActive()).toBe(arm === 'summary')
  expect(shown().skinId).toBe('studio')
  expect(plain(shown().sceneDecor)).toEqual(SAVED.sceneDecor)
  return f
}

/** The projection that lands inside the write delay: the server's (the one a
 * diagram open runs), or the documents' (a colleague's change arriving). */
async function projectNow(arm: Arm, f: Fixture): Promise<void> {
  if (fromServer(arm)) {
    await (window as any).__projectActive('dg-1')
    return
  }
  // `projectAll` runs on the document's own change event.
  f.docs['dg-1'].change((d: any) => { d.layouts['o-a'].position.x += 1 })
  f.registry.change((r: any) => { r.touched = (r.touched ?? 0) + 1 })
  await sleep(0)
}

/** Every setting a user can change, with its new value and its reader. */
const EDITS: Array<{ field: string; run: () => void; want: unknown }> = [
  { field: 'skinId', run: () => edit({ skinId: 'c4' }), want: 'c4' },
  { field: 'skinId cleared', run: () => edit({ skinId: undefined }), want: undefined },
  { field: 'sceneDecor', run: () => store().setDiagramSceneDecor('dg-1', { packId: 'canadiana', density: 'rich' } as any), want: { packId: 'canadiana', density: 'rich' } },
  { field: 'sceneDecor cleared', run: () => store().setDiagramSceneDecor('dg-1', null), want: undefined },
  { field: 'connectionHighlightStyle', run: () => edit({ connectionHighlightStyle: 'dash' }), want: 'dash' },
  { field: 'connectionAnimationsEnabled', run: () => edit({ connectionAnimationsEnabled: false }), want: false },
  { field: 'detailsOnHover', run: () => edit({ detailsOnHover: true }), want: true },
  { field: 'defaultConnectionShape', run: () => edit({ defaultConnectionShape: 'straight' }), want: 'straight' },
  { field: 'readonly', run: () => edit({ readonly: true }), want: true },
  { field: 'name', run: () => edit({ name: 'New name' }), want: 'New name' },
  { field: 'description', run: () => edit({ description: 'new description' }), want: 'new description' },
  { field: 'domainId', run: () => edit({ domainId: 'dom-new' }), want: 'dom-new' },
  { field: 'domainId cleared', run: () => edit({ domainId: undefined }), want: undefined },
  { field: 'objectScopes', run: () => store().setObjectScopeOnDiagram(['o-a', 'o-b'], 'external'), want: { 'o-a': 'external', 'o-b': 'external' } },
  { field: 'objectScopes cleared', run: () => store().setObjectScopeOnDiagram(['o-a'], null), want: {} },
]
const keyOf = (field: string) => field.split(' ')[0]

describe('a diagram setting chosen just before a projection', () => {
  beforeEach(async () => {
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
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    vi.restoreAllMocks()
    localStorage.clear()
    kv.clear()
  })

  for (const arm of ARMS) {
    for (const { field, run, want } of EDITS) {
      it(`[${arm}] ${field}: still shown after the projection, then saved`, async () => {
        const f = await boot(arm)
        const key = keyOf(field)
        run()
        await projectNow(arm, f)
        expect(plain(shown()[key])).toEqual(want)
        await written()
        expect(plain(shown()[key])).toEqual(want)
        expect(plain(f.docs['dg-1'].doc()[key])).toEqual(want)
        // The meta carries its own copy of these.
        if (arm !== 'summary' && (key === 'name' || key === 'objectScopes')) {
          expect(plain(f.registry.doc().diagrams['dg-1'][key])).toEqual(want)
        }
      })
    }

    it(`[${arm}] a colleague's change to another setting still arrives, with mine kept`, async () => {
      const f = await boot(arm)
      edit({ skinId: 'c4' })
      f.docs['dg-1'].change((d: any) => {
        d.defaultConnectionShape = 'straight'
        d.sceneDecor.density = 'rich'
        d.objectScopes['o-b'] = 'external'
      })
      await projectNow(arm, f)
      expect(shown()).toMatchObject({
        skinId: 'c4', defaultConnectionShape: 'straight',
        sceneDecor: { packId: 'canadiana', density: 'rich' }, objectScopes: { 'o-a': 'internal', 'o-b': 'external' },
      })
      await written()
      expect(plain(f.docs['dg-1'].doc())).toMatchObject({
        skinId: 'c4', defaultConnectionShape: 'straight',
        sceneDecor: { packId: 'canadiana', density: 'rich' }, objectScopes: { 'o-a': 'internal', 'o-b': 'external' },
      })
    })

    it(`[${arm}] once mine is saved, a colleague's later change to the SAME setting arrives and stays`, async () => {
      const f = await boot(arm)
      edit({ skinId: 'c4' })
      store().setDiagramSceneDecor('dg-1', { packId: 'canadiana', density: 'rich' } as any)
      edit({ name: 'Mine' })
      await written()
      expect(f.docs['dg-1'].doc().skinId).toBe('c4')
      // Two passes of different kinds: the targeted view write, then the full one.
      edit({ skinId: 'blueprint' })
      await written()
      expect(f.docs['dg-1'].doc().skinId).toBe('blueprint')
      f.docs['dg-1'].change((d: any) => {
        d.skinId = 'hers'
        d.sceneDecor = { packId: 'canadiana', density: 'sparse' }
      })
      await projectNow(arm, f)
      expect(shown().skinId).toBe('hers')
      expect(plain(shown().sceneDecor)).toEqual({ packId: 'canadiana', density: 'sparse' })
      // And an unrelated edit of mine does not write my old value back.
      edit({ description: 'unrelated' })
      await written()
      expect(f.docs['dg-1'].doc().skinId).toBe('hers')
      expect(f.docs['dg-1'].doc().sceneDecor.density).toBe('sparse')
    })

    it(`[${arm}] chosen while the diagram's document is still loading: kept and saved when it arrives`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(50)
      edit({ skinId: 'c4' }, 'dg-2')
      store().setDiagramSceneDecor('dg-2', { packId: 'canadiana', density: 'rich' } as any)
      // Longer than the write delay: the write pass finds no document to write.
      await written()
      expect(shown('dg-2').skinId).toBe('c4')
      release()
      const { getActiveDiagramHandle } = await import('./bridge')
      await vi.waitFor(() => expect(getActiveDiagramHandle()?.url).toBe(f.docs['dg-2'].url))
      await written()
      expect(shown('dg-2').skinId).toBe('c4')
      expect(plain(shown('dg-2').sceneDecor)).toEqual({ packId: 'canadiana', density: 'rich' })
      expect(f.docs['dg-2'].doc().skinId).toBe('c4')
      expect(plain(f.docs['dg-2'].doc().sceneDecor)).toEqual({ packId: 'canadiana', density: 'rich' })
      // The rest of the document is what it was, and the other diagram too.
      expect(plain(f.docs['dg-2'].doc())).toMatchObject({ name: 'Second', description: SAVED.description, domainId: SAVED.domainId, objectIds: ['o-a', 'o-b'] })
      expect(f.docs['dg-1'].doc().skinId).toBe('studio')
    })
  }

  // The settings panel is locked until the document is there
  // (RightSidebar.test.tsx), so such a record comes from code, not from a
  // user. It must not outlive the visit: laid over the next open from a stub
  // that has no theme, it deleted the saved one (found 2026-12-26).
  for (const arm of ARMS) {
    it(`[${arm}] a diagram left before its document arrived, then opened again: its saved settings are intact`, async () => {
      const f = await boot(arm)
      const releaseSecond = f.holdDocument('dg-2')
      f.holdDocument('dg-3')
      store().setCurrentDiagram('dg-2')
      await sleep(50)
      store().setDiagramSceneDecor('dg-2', { packId: 'canadiana', density: 'rich' } as any)
      if (arm !== 'summary') edit({ skinId: 'c4' }, 'dg-2')
      await written()
      store().setCurrentDiagram('dg-3')
      await written()
      if (!fromServer(arm)) f.registry.change((r: any) => { r.touched = 1 })
      store().setCurrentDiagram('dg-2')
      await sleep(50)
      releaseSecond()
      const { getActiveDiagramHandle } = await import('./bridge')
      await vi.waitFor(() => expect(getActiveDiagramHandle()?.url).toBe(f.docs['dg-2'].url))
      await written()
      expect(f.docs['dg-2'].doc().skinId).toBe('studio')
      expect(plain(f.docs['dg-2'].doc().sceneDecor)).toEqual(SAVED.sceneDecor)
      expect(shown('dg-2').skinId).toBe('studio')
      expect(plain(shown('dg-2').sceneDecor)).toEqual(SAVED.sceneDecor)
    })
  }

  it('[summary] a choice saved while the diagram was opening does not come back over a colleague\'s later one', async () => {
    const f = await boot('summary')
    const release = f.holdDocument('dg-2', true)
    store().setCurrentDiagram('dg-2')
    await sleep(50)
    edit({ skinId: 'c4' }, 'dg-2')
    await vi.waitFor(() => expect(f.docs['dg-2'].doc().skinId).toBe('c4'), { timeout: 3_000 })
    await written()
    f.docs['dg-2'].change((d: any) => { d.skinId = 'hers' })
    const { getActiveDiagramHandle } = await import('./bridge')
    expect(getActiveDiagramHandle()).toBeNull()
    release()
    await vi.waitFor(() => expect(getActiveDiagramHandle()?.url).toBe(f.docs['dg-2'].url))
    await written()
    expect(f.docs['dg-2'].doc().skinId).toBe('hers')
    expect(shown('dg-2').skinId).toBe('hers')
  })

  // No server acknowledges anything here, so the count never falls to 0: the
  // exact difference is what tells. (A summary registry also writes its inbox.)
  for (const arm of ['monolith', 'classic', 'ordinary'] as Arm[]) {
    it(`[${arm}] a choice no document holds is counted as not saved`, async () => {
      const f = await boot(arm)
      const { __pendingDurabilityCountForTest: count } = await import('./bridge')
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await written()
      const before = count()
      edit({ skinId: 'c4' }, 'dg-2')
      await written()
      expect(count()).toBe(before + 1)
      release()
      await written()
      expect(f.docs['dg-2'].doc().skinId).toBe('c4')
      // The document itself now waits for the server; the choice no more.
      expect(count()).toBe(before + 1)
      expect(shown('dg-2').skinId).toBe('c4')
    })
  }

  for (const arm of ['monolith', 'classic', 'ordinary'] as Arm[]) {
    it(`[${arm}] a rename while the document loads is not counted once the registry has it`, async () => {
      const f = await boot(arm)
      const { __pendingDurabilityCountForTest: count } = await import('./bridge')
      f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      // The registry is already waiting for the server, whatever comes next.
      edit({ name: 'Third, renamed' }, 'dg-3')
      await written()
      const before = count()
      edit({ name: 'Renamed while loading' }, 'dg-2')
      await written()
      expect(f.registry.doc().diagrams['dg-2'].name).toBe('Renamed while loading')
      expect(count()).toBe(before)
    })

    it(`[${arm}] a rename of a CLOSED diagram is kept through a projection`, async () => {
      const f = await boot(arm)
      edit({ name: 'Renamed closed' }, 'dg-2')
      await projectNow(arm, f)
      expect(shown('dg-2').name).toBe('Renamed closed')
      await written()
      expect(f.registry.doc().diagrams['dg-2'].name).toBe('Renamed closed')
    })

    it(`[${arm}] an earlier rename of a closed diagram does not hide a colleague's later one when it opens`, async () => {
      const f = await boot(arm)
      edit({ name: 'Mine, earlier' }, 'dg-2')
      await written()
      expect(f.registry.doc().diagrams['dg-2'].name).toBe('Mine, earlier')
      f.registry.change((r: any) => { r.diagrams['dg-2'].name = 'Hers, later' })
      store().setCurrentDiagram('dg-2')
      const { getActiveDiagramHandle } = await import('./bridge')
      await vi.waitFor(() => expect(getActiveDiagramHandle()?.url).toBe(f.docs['dg-2'].url))
      await written()
      expect(shown('dg-2').name).toBe('Hers, later')
      expect(f.registry.doc().diagrams['dg-2'].name).toBe('Hers, later')
    })
  }

  for (const arm of ARMS) {
    it(`[${arm}] chosen during the boot, as soon as the store lists the diagram: kept and saved`, async () => {
      const f = fixture(arm)
      const release = f.holdDocument('dg-1')
      const chosen = new Promise<void>((resolve) => {
        const stop = useModelStore.subscribe((state) => {
          if (!state.diagrams.some((d) => d.id === 'dg-1')) return
          stop()
          setTimeout(() => {
            store().setDiagramSceneDecor('dg-1', { packId: 'canadiana', density: 'rich' } as any)
            edit({ skinId: 'c4' })
            resolve()
          }, 0)
        })
      })
      const booted = start(arm, f)
      await chosen
      const { getActiveDiagramHandle } = await import('./bridge')
      // Against a void run: the choice was made before the document came.
      expect(getActiveDiagramHandle()).toBeNull()
      release()
      await booted
      await written()
      expect(shown().skinId).toBe('c4')
      expect(plain(shown().sceneDecor)).toEqual({ packId: 'canadiana', density: 'rich' })
      expect(f.docs['dg-1'].doc().skinId).toBe('c4')
      expect(plain(f.docs['dg-1'].doc().sceneDecor)).toEqual({ packId: 'canadiana', density: 'rich' })
      expect(f.docs['dg-1'].doc().description).toBe(SAVED.description)
    })
  }

  // Each of these turned red on a fault that the tests above let through.
  const active = async () => (await import('./bridge')).getActiveDiagramHandle()
  const attached = async (f: Fixture, id: string) =>
    vi.waitFor(async () => expect((await active())?.url).toBe(f.docs[id].url), { timeout: 3_000 })
  const both = (f: Fixture, id: string, key: string) => ({ shown: plain(shown(id)?.[key]), doc: plain(f.docs[id].doc()[key]) })

  for (const arm of ARMS) {
    it(`[${arm}] my earlier skin of a closed diagram does not come over a colleague's later one at its open`, async () => {
      const f = await boot(arm)
      edit({ connectionHighlightStyle: 'dash', objectScopes: { 'o-a': 'external' } }, 'dg-2')
      await written()
      f.docs['dg-2'].change((d: any) => { d.connectionHighlightStyle = 'pulse' }, { time: Math.floor(Date.now() / 1000) + 5 } as any)
      store().setCurrentDiagram('dg-2')
      await attached(f, 'dg-2')
      await written()
      expect(both(f, 'dg-2', 'connectionHighlightStyle')).toEqual({ shown: 'pulse', doc: 'pulse' })
    })

    it(`[${arm}] name and description chosen during the boot, before the document came: kept and saved`, async () => {
      const f = fixture(arm)
      const release = f.holdDocument('dg-1')
      const chosen = new Promise<void>((resolve) => {
        const stop = useModelStore.subscribe((state) => {
          if (!state.diagrams.some((d) => d.id === 'dg-1')) return
          stop()
          setTimeout(() => { edit({ name: 'Boot name', description: 'boot description' }); if (arm !== 'summary') edit({ name: 'Boot second' }, 'dg-2'); resolve() }, 0)
        })
      })
      const booted = start(arm, f)
      await chosen
      expect(await active()).toBeNull()
      release()
      await booted
      await projectNow(arm, f)
      expect(shown()).toMatchObject({ name: 'Boot name', description: 'boot description' })
      if (arm !== 'summary') expect(shown('dg-2').name).toBe('Boot second')
      await written()
      expect(f.docs['dg-1'].doc()).toMatchObject({ name: 'Boot name', description: 'boot description', skinId: 'studio' })
      if (arm !== 'summary') {
        expect(f.registry.doc().diagrams['dg-1'].name).toBe('Boot name')
        expect(f.registry.doc().diagrams['dg-2'].name).toBe('Boot second')
      }
    })
  }

  for (const arm of ['monolith', 'classic', 'ordinary'] as Arm[]) {
    it(`[${arm}] parent CLEARED on a closed and on the open diagram, through a projection`, async () => {
      const f = await boot(arm)
      f.registry.change((r: any) => { r.diagrams['dg-1'].parentObjectId = 'o-a'; r.diagrams['dg-2'].parentObjectId = 'o-a' })
      for (const id of ['dg-1', 'dg-2']) f.docs[id].change((d: any) => { d.parentObjectId = 'o-a' })
      await projectNow(arm, f)
      expect([shown('dg-1').parentObjectId, shown('dg-2').parentObjectId]).toEqual(['o-a', 'o-a'])
      edit({ parentObjectId: undefined }, 'dg-2')
      edit({ parentObjectId: undefined, type: 'component' }, 'dg-1')
      await projectNow(arm, f)
      expect([shown('dg-1').parentObjectId, shown('dg-2').parentObjectId, shown('dg-1').type]).toEqual([undefined, undefined, 'component'])
      await written()
      const metas = f.registry.doc().diagrams
      expect([metas['dg-1'].parentObjectId, metas['dg-2'].parentObjectId, metas['dg-1'].type]).toEqual([undefined, undefined, 'component'])
    })

    it(`[${arm}] both rename the open diagram; hers after mine is written arrives`, async () => {
      const f = await boot(arm)
      edit({ name: 'Mine' })
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers during' })
      await projectNow(arm, f)
      expect(shown().name).toBe('Mine')
      await written()
      expect(f.registry.doc().diagrams['dg-1'].name).toBe('Mine')
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers after' })
      await projectNow(arm, f)
      expect(shown().name).toBe('Hers after')
      edit({ description: 'unrelated' })
      await written()
      expect(shown().name).toBe('Hers after')
      expect(f.registry.doc().diagrams['dg-1'].name).toBe('Hers after')
    })

    it(`[${arm}] rename while the document loads, saved in the registry, then hers: hers is shown and stays`, async () => {
      const f = await boot(arm)
      const release = f.holdDocument('dg-2')
      store().setCurrentDiagram('dg-2')
      await sleep(50)
      edit({ name: 'Mine loading' }, 'dg-2')
      await written()
      expect(f.registry.doc().diagrams['dg-2'].name).toBe('Mine loading')
      f.registry.change((r: any) => { r.diagrams['dg-2'].name = 'Hers later' })
      if (fromServer(arm)) await (window as any).__projectActive('dg-2')
      else await sleep(0)
      expect(shown('dg-2').name).toBe('Hers later')
      release()
      await attached(f, 'dg-2')
      await written()
      expect([shown('dg-2').name, f.registry.doc().diagrams['dg-2'].name, f.docs['dg-2'].doc().name]).toEqual(['Hers later', 'Hers later', 'Hers later'])
    })
  }

  // A rename then the previous name typed again. The journal kept the
  // name given up, and its replay wrote it back over the one put back.
  /** Past the write and the replay the journal schedules after it. */
  const replayed = async () => { await written(); await written(); await sleep(800) }
  const namesOf = (arm: Arm, f: Fixture, id: string) => ({
    shown: shown(id).name, ...(id === 'dg-1' ? { document: f.docs[id].doc().name } : {}),
    ...(arm === 'summary' ? {} : { registry: f.registry.doc().diagrams[id].name }),
  })
  const everywhere = (arm: Arm, id: string, name: string) => ({
    shown: name, ...(id === 'dg-1' ? { document: name } : {}), ...(arm === 'summary' ? {} : { registry: name }),
  })
  /** The tab closes, `onDisk` is the name its documents were left with (the
   * stop's own flush is undone), and a new session opens. */
  async function reopen(f: Fixture, onDisk: string, disk: () => void = () => {}): Promise<void> {
    const { startBridge, stopBridge, __resetBootCachedRootFallbackForTest } = await import('./bridge')
    stopBridge()
    __resetBootCachedRootFallbackForTest()
    useModelStore.setState({ diagrams: [], objects: [], currentDiagramId: null })
    f.registry.change((r: any) => { r.diagrams['dg-1'].name = onDisk })
    f.docs['dg-1'].change((d: any) => { d.name = onDisk })
    disk()
    store().setCurrentDiagram('dg-1')
    await startBridge({ landscapeId: `settings-race-${landscapeCounter}`, versionId: 'current' })
    await replayed()
  }

  for (const arm of ARMS) {
    it(`[${arm}] renamed, then the saved name put back inside the write delay: it stays`, async () => {
      const f = await boot(arm)
      edit({ name: 'Given up' })
      await sleep(40)
      edit({ name: SAVED.name })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
    })
  }

  for (const arm of ['monolith', 'classic', 'ordinary'] as Arm[]) {
    it(`[${arm}] the same on a closed diagram`, async () => {
      const f = await boot(arm)
      edit({ name: 'Given up' }, 'dg-2')
      await sleep(40)
      edit({ name: 'Second' }, 'dg-2')
      await replayed()
      expect(namesOf(arm, f, 'dg-2')).toEqual(everywhere(arm, 'dg-2', 'Second'))
    })

    it(`[${arm}] the same, put back as the very record the store held before`, async () => {
      const f = await boot(arm)
      const before = store().diagrams
      edit({ name: 'Given up' })
      await sleep(40)
      useModelStore.setState({ diagrams: before })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
    })

    it(`[${arm}] the same, with a projection between the two names`, async () => {
      const f = await boot(arm)
      edit({ name: 'Given up' })
      await projectNow(arm, f)
      expect(shown().name).toBe('Given up')
      edit({ name: SAVED.name })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
    })

    it(`[${arm}] two names given up, another setting chosen meanwhile: that one is saved`, async () => {
      const f = await boot(arm)
      edit({ name: 'First' })
      await sleep(20)
      edit({ name: 'Second try', skinId: 'c4' })
      await sleep(20)
      edit({ name: SAVED.name })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
      expect(f.docs['dg-1'].doc().skinId).toBe('c4')
    })

    it(`[${arm}] type and parent put back inside the write delay`, async () => {
      const f = await boot(arm)
      edit({ type: 'component', parentObjectId: 'o-a' })
      await sleep(40)
      edit({ type: 'container', parentObjectId: undefined })
      await replayed()
      const meta = f.registry.doc().diagrams['dg-1']
      expect([shown().type, shown().parentObjectId, meta.type, meta.parentObjectId]).toEqual(['container', undefined, 'container', undefined])
    })

    it(`[${arm}] a colleague renames between my two names: the last one typed stays`, async () => {
      const f = await boot(arm)
      edit({ name: 'Given up' })
      await sleep(20)
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers' })
      await sleep(20)
      edit({ name: SAVED.name })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
    })

    // Guards: green before too.
    it(`[${arm}] put back once the first name is written, then reopened: it stays`, async () => {
      const f = await boot(arm)
      edit({ name: 'Given up' })
      await written()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', 'Given up'))
      edit({ name: SAVED.name })
      await replayed()
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
      await reopen(f, SAVED.name)
      expect(namesOf(arm, f, 'dg-1')).toEqual(everywhere(arm, 'dg-1', SAVED.name))
    })

    it(`[${arm}] my name written, hers later, then I change the type: hers stays`, async () => {
      const f = await boot(arm)
      edit({ name: 'Mine' })
      await written()
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers' })
      await projectNow(arm, f)
      await sleep(50)
      expect(shown().name).toBe('Hers')
      edit({ type: 'component' })
      await replayed()
      expect([shown().name, f.registry.doc().diagrams['dg-1'].name]).toEqual(['Hers', 'Hers'])
    })
  }

  // The tab lost before its last write: only the journal knows the last name.
  // Ordinary only: with boot-from-server off, no rename is journaled.
  for (const [what, delay, onDisk] of [
    ['nothing written', 20, SAVED.name], ['the first name written', 450, 'Given up'],
  ] as const) {
    it(`[ordinary] the saved name put back, the tab lost with ${what}: the last name is there at the reopening`, async () => {
      const f = await boot('ordinary')
      edit({ name: 'Given up' })
      await sleep(delay)
      edit({ name: SAVED.name })
      await sleep(40)
      await reopen(f, onDisk)
      expect(namesOf('ordinary', f, 'dg-1')).toEqual(everywhere('ordinary', 'dg-1', SAVED.name))
    })
  }

  it('[ordinary] the control: one rename, the tab lost before its write, comes back at the reopening', async () => {
    const f = await boot('ordinary')
    edit({ name: 'New name' })
    await sleep(40)
    await reopen(f, SAVED.name)
    expect(namesOf('ordinary', f, 'dg-1')).toEqual(everywhere('ordinary', 'dg-1', 'New name'))
  })

  // A value received is never one typed here, whatever changes next.
  const journalOf = async () => {
    const { pendingEntityIntents } = await import('./entityIntents')
    const key = `settings-race-${landscapeCounter}/current`
    return { waiting: pendingEntityIntents.pending(key).filter((i) => i.kind === 'diagram') }
  }
  const NEXT_CHANGES: Array<[string, () => void]> = [
    ['the theme', () => edit({ skinId: 'c4' })],
    ['the type', () => edit({ type: 'component' })],
    ['a place', () => store().applyDiagramLayout('dg-1', { 'o-a': box(77) } as any, [])],
  ]
  for (const [what, change] of NEXT_CHANGES) {
    for (const hers of ['Hers', SAVED.name]) {
      it(`[ordinary] my name written, a colleague's « ${hers} » received, then ${what} changes: hers stays`, async () => {
        const f = await boot('ordinary')
        edit({ name: 'Mine' })
        await written()
        f.registry.change((r: any) => { r.diagrams['dg-1'].name = hers })
        await projectNow('ordinary', f)
        expect(shown().name).toBe(hers)
        change()
        await replayed()
        expect([shown().name, f.registry.doc().diagrams['dg-1'].name]).toEqual([hers, hers])
      })
    }

    it(`[ordinary] a name put back, a colleague's received, then ${what} changes: hers stays`, async () => {
      const f = await boot('ordinary')
      edit({ name: 'Given up' })
      await sleep(40)
      edit({ name: SAVED.name })
      await written()
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers' })
      await projectNow('ordinary', f)
      expect(shown().name).toBe('Hers')
      change()
      await replayed()
      expect([shown().name, f.registry.doc().diagrams['dg-1'].name]).toEqual(['Hers', 'Hers'])
    })
  }

  it('[ordinary] a colleague puts the old name in the registry between my rename and my next change: my name stays', async () => {
    const f = await boot('ordinary')
    f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Other' })
    await projectNow('ordinary', f)
    edit({ name: 'Mine' })
    f.registry.change((r: any) => { r.diagrams['dg-1'].name = SAVED.name })
    await projectNow('ordinary', f)
    edit({ type: 'component' })
    await replayed()
    expect([shown().name, f.registry.doc().diagrams['dg-1'].name]).toEqual(['Mine', 'Mine'])
  })

  // A rename is not an undo step of the canvas (`UNDOABLE_ACTIONS`): an undo
  // must leave it alone, and records put back whole follow the last one shown.
  it('[ordinary] a rename, then a canvas step undone and redone inside the write delay: the name stays', async () => {
    const f = await boot('ordinary')
    const { undoHistory } = await import('../history/undoHistory')
    // Steps are recorded on the canvas only.
    useUIStore.setState({ currentView: 'diagram' } as any)
    undoHistory.clear()
    store().applyDiagramLayout('dg-1', { 'o-a': box(77) } as any, [])
    undoHistory.seal()
    edit({ name: 'New name' })
    expect(undoHistory.undo()).toBe(true)
    await sleep(20)
    expect(undoHistory.redo()).toBe(true)
    await replayed()
    expect(namesOf('ordinary', f, 'dg-1')).toEqual(everywhere('ordinary', 'dg-1', 'New name'))
    undoHistory.clear()
  })

  for (const last of ['before', 'after'] as const) {
    it(`[ordinary] the records from before and after a rename put back in turn, ending on the one ${last}: it stays`, async () => {
      const f = await boot('ordinary')
      const before = store().diagrams
      edit({ name: 'New name' })
      const after = store().diagrams
      for (let turn = 0; turn < 3; turn++) {
        await sleep(20)
        useModelStore.setState({ diagrams: last === 'before' ? after : before })
        await sleep(20)
        useModelStore.setState({ diagrams: last === 'before' ? before : after })
      }
      await replayed()
      expect(namesOf('ordinary', f, 'dg-1')).toEqual(everywhere('ordinary', 'dg-1', last === 'before' ? SAVED.name : 'New name'))
      expect((await journalOf()).waiting).toEqual([])
    })
  }

  // Hers is in the registry and not on this screen yet: a change of another
  // field says nothing about a name this screen has seen saved.
  for (const [what, names] of [['renamed', ['Mine']], ['put back', ['Given up', SAVED.name]]] as const) {
    it(`[ordinary] a name ${what}, written and projected, then hers arrives with my change of type: hers stays`, async () => {
      const f = await boot('ordinary')
      for (const name of names) {
        edit({ name })
        await sleep(40)
      }
      await written()
      await projectNow('ordinary', f)
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers' })
      edit({ type: 'component' })
      await replayed()
      const meta = f.registry.doc().diagrams['dg-1']
      expect([meta.name, meta.type]).toEqual(['Hers', 'component'])
    })
  }

  for (const [what, pause] of [['at once', 20], ['once the first is written', 450]] as const) {
    it(`[ordinary] a name put back ${what} and written, then hers arrives with my change of type, nothing projected: hers stays`, async () => {
      const f = await boot('ordinary')
      edit({ name: 'Given up' })
      await sleep(pause)
      edit({ name: SAVED.name })
      await replayed()
      f.registry.change((r: any) => { r.diagrams['dg-1'].name = 'Hers' })
      edit({ type: 'component' })
      await replayed()
      const meta = f.registry.doc().diagrams['dg-1']
      expect([meta.name, meta.type]).toEqual(['Hers', 'component'])
      expect((await journalOf()).waiting).toEqual([])
    })
  }

  it('[ordinary] a diagram with a parent renamed, the tab lost before the write: the name comes back and the parent stays', async () => {
    const f = await boot('ordinary')
    const parentOnDisk = () => {
      f.registry.change((r: any) => { r.diagrams['dg-1'].parentObjectId = 'o-a' })
      f.docs['dg-1'].change((d: any) => { d.parentObjectId = 'o-a' })
    }
    parentOnDisk()
    await projectNow('ordinary', f)
    edit({ name: 'New name' })
    await sleep(40)
    await reopen(f, SAVED.name, parentOnDisk)
    const meta = f.registry.doc().diagrams['dg-1']
    expect([shown().name, shown().parentObjectId, meta.name, meta.parentObjectId]).toEqual(['New name', 'o-a', 'New name', 'o-a'])
  })

  it('[ordinary] a parent taken off, the tab lost before the write: it is off at the reopening, and nothing is left to save', async () => {
    const f = await boot('ordinary')
    const parentOnDisk = () => {
      f.registry.change((r: any) => { r.diagrams['dg-1'].parentObjectId = 'o-a' })
      f.docs['dg-1'].change((d: any) => { d.parentObjectId = 'o-a' })
    }
    parentOnDisk()
    await projectNow('ordinary', f)
    expect(shown().parentObjectId, 'void-run guard').toBe('o-a')
    edit({ parentObjectId: undefined })
    await sleep(40)
    await reopen(f, SAVED.name, parentOnDisk)
    expect([shown().parentObjectId, f.registry.doc().diagrams['dg-1'].parentObjectId]).toEqual([undefined, undefined])
    expect((await journalOf()).waiting).toEqual([])
  })

  // Nothing waits for ever: every record of the journal left the browser.
  for (const last of [SAVED.name, 'Given up']) {
    for (const pause of [0, 20, 170]) {
      it(`[ordinary] the two names in turn, ${pause} ms apart, ending on « ${last} »: it stays and nothing is left to save`, async () => {
        const f = await boot('ordinary')
        const other = last === SAVED.name ? 'Given up' : SAVED.name
        for (let turn = 0; turn < 5; turn++) {
          edit({ name: other })
          await sleep(pause)
          edit({ name: last })
          await sleep(pause)
        }
        await replayed()
        expect(namesOf('ordinary', f, 'dg-1')).toEqual(everywhere('ordinary', 'dg-1', last))
        expect((await journalOf()).waiting).toEqual([])
      })
    }
  }

  it('[ordinary] a diagram just created, renamed and put back: created once, under the last name', async () => {
    const f = await boot('ordinary')
    const id = store().addDiagram({ name: 'Fresh', type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    edit({ name: 'Given up' }, id)
    edit({ name: 'Fresh' }, id)
    const [record] = (await journalOf()).waiting.filter((i) => i.id === id)
    expect(record?.op === 'upsert' && record.baseline, 'still a creation').toBeUndefined()
    await replayed()
    expect([shown(id).name, f.registry.doc().diagrams[id].name]).toEqual(['Fresh', 'Fresh'])
    edit({ name: 'Given up' }, id)
    await sleep(20)
    edit({ name: 'Fresh' }, id)
    await replayed()
    expect([shown(id).name, f.registry.doc().diagrams[id].name]).toEqual(['Fresh', 'Fresh'])
    expect((await journalOf()).waiting).toEqual([])
  })

  it('[summary] a diagram created here, renamed and put back: the last name stays', async () => {
    await boot('summary')
    const id = store().addDiagram({ name: 'Fresh', type: 'container', objectIds: [], connectionIds: [], groupIds: [], layouts: {} } as any)
    await replayed()
    edit({ name: 'Given up' }, id)
    await sleep(20)
    edit({ name: 'Fresh' }, id)
    await replayed()
    expect(shown(id).name).toBe('Fresh')
  })
})
