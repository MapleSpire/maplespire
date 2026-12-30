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
 * `watchOthersEdits` keeps the background Auto-layout from writing over a
 * colleague whose change has arrived but is not shown yet. Driven through the real
 * bridge on real Automerge handles (the bridgeLowerRouting.test.ts pattern): our own
 * edits reach the document by the scheduled flush, a colleague's by a merge.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as A from '@automerge/automerge'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { DEFAULT_WORKSPACE_REF } from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async () => undefined,
    set: async () => undefined,
    del: async () => undefined,
    update: async () => undefined,
  }),
}))

const size = { width: 200, height: 100 }
const objectEntity = (id: string) => ({
  id, type: 'system', name: id, position: { x: 0, y: 0 }, size,
  tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
})

function workspace() {
  const repo = repoModule.repo
  const diagramDoc = (name: string) => repo.create<any>({
    name, type: 'context', objectIds: ['S', 'P'], connectionIds: [], groupIds: [],
    layouts: { S: { position: { x: 0, y: 0 }, size }, P: { position: { x: 400, y: 0 }, size } },
    comments: {}, flows: {}, checkpoints: [],
  })
  const d1 = diagramDoc('One')
  const d2 = diagramDoc('Two')
  const entry = (id: string, url: string) => ({ id, name: id, type: 'context', docUrl: url, objectIds: ['S', 'P'], connectionIds: [], groupIds: [] })
  const shard = repo.create<any>({ diagrams: { d1: entry('d1', d1.url), d2: entry('d2', d2.url) } })
  const objectShard = repo.create<any>({ objects: { S: objectEntity('S'), P: objectEntity('P') } })
  const modelMeta = repo.create<any>({
    objectShardUrls: [objectShard.url], connectionShardUrls: [],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
  })
  const root = repo.create<any>({ shardUrls: [shard.url], modelMetaUrl: modelMeta.url })
  return { root, shard, objectShard, modelMeta, d1, d2 }
}

type Workspace = ReturnType<typeof workspace>

function spyResolvers(ws: Workspace): void {
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(ws.root as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([ws.shard] as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(ws.modelMeta as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) => urls.map(() => ws.objectShard) as any)
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string) => (url === ws.d1.url ? ws.d1 : ws.d2) as any)
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
}

/** A change made in another browser, received here. */
function colleague(handle: Workspace['d1'], change: (doc: any) => void): void {
  handle.update((doc) => A.merge(doc, A.change(A.clone(doc as any) as any, change) as any) as any)
}

const move = (x: number) => useModelStore.getState().applyDiagramLayout('d1', { S: { position: { x, y: 0 }, size } }, [])

describe('watchOthersEdits', () => {
  let ws: Workspace
  let bridge: typeof import('./bridge')

  beforeEach(async () => {
    bridge = await import('./bridge')
    bridge.__resetBootCachedRootFallbackForTest()
    useModelStore.setState({ objects: [], connections: [], groups: [], diagrams: [], comments: [], flows: [], currentDiagramId: null })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false,
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    ws = workspace()
    spyResolvers(ws)
    await bridge.startBridge(DEFAULT_WORKSPACE_REF)
    expect(bridge.getActiveDiagramHandle()).toBe(ws.d1)
  })

  afterEach(() => {
    bridge.stopBridge()
    vi.restoreAllMocks()
  })

  it('does not count our own edits, once they reach the document', async () => {
    const edited = bridge.watchOthersEdits()
    const heads = A.getHeads(ws.d1.doc() as any)
    move(250)
    await vi.waitFor(() => expect((ws.d1.doc() as any).layouts.S.position.x).toBe(250), { timeout: 3_000 })
    expect(A.getHeads(ws.d1.doc() as any)).not.toEqual(heads)
    expect(edited()).toBe(false)
  })

  it('counts a colleague’s, even one our own pending placement hides', () => {
    move(250)
    const edited = bridge.watchOthersEdits()
    expect(edited()).toBe(false)
    colleague(ws.d1, (doc) => { doc.layouts.S.position.x = 90 })
    expect(useModelStore.getState().diagrams.find((d) => d.id === 'd1')?.layouts?.S?.position.x).toBe(250)
    expect(edited()).toBe(true)
    // Asked from now on, it is behind us.
    expect(bridge.watchOthersEdits()()).toBe(false)
  })

  it.each<[string, (doc: any) => void]>([
    ['a shape added', (doc) => { doc.objectIds.push('Q') }],
    ['a line added', (doc) => { doc.connectionIds.push('c9') }],
    ['a group added', (doc) => { doc.groupIds.push('g9') }],
    ['a shape resized', (doc) => { doc.layouts.S.size.width = 500 }],
    ['a shape moved on the 3D board', (doc) => { doc.layouts3d = { S: { position: { x: 1, y: 1 }, size } } }],
    ['a derived line rerouted', (doc) => { doc.lowerRouting = { 'S→P': { waypoints: [] } } }],
    ['a line of the model rerouted', (doc) => { doc['route:c1'] = { waypoints: [] } }],
    ['the same on the 3D board', (doc) => { doc['route3d:c1'] = { waypoints3d: [] } }],
    ['another type of diagram', (doc) => { doc.type = 'container' }],
    ['protocols instead of full labels', (doc) => { doc.detailsOnHover = true }],
  ])('counts what a layout reads: %s', (_name, change) => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d1, change)
    expect(edited()).toBe(true)
  })

  it('ignores 2D label changes on the 3D board and still catches geometry edits', () => {
    const edited = bridge.watchOthersEdits('3d')
    colleague(ws.d1, (doc) => { doc.detailsOnHover = true })
    expect(edited()).toBe(false)
    colleague(ws.d1, (doc) => { doc.defaultConnectionShape = 'straight' })
    expect(edited()).toBe(true)
  })

  it('does not count what no layout reads: a colleague’s new name, skin or 3D scenery', () => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d1, (doc) => { doc.name = 'Renamed'; doc.skinId = 'dark'; doc.sceneDecor = { props: [] } })
    expect(edited()).toBe(false)
    colleague(ws.d1, (doc) => { doc.defaultConnectionShape = 'straight' })
    expect(edited()).toBe(true)
  })

  it('does not count a colleague’s comment nor flow, even among our own edits', async () => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d1, (doc) => { doc.comments.k1 = { id: 'k1', diagramId: 'd1', text: 'why?', author: 'Marie' } })
    move(250)
    await vi.waitFor(() => expect((ws.d1.doc() as any).layouts.S.position.x).toBe(250), { timeout: 3_000 })
    colleague(ws.d1, (doc) => { doc.comments.k1.text = 'why not?'; doc.flows.f1 = { id: 'f1', name: 'Order', steps: [] } })
    expect((ws.d1.doc() as any).comments.k1.text).toBe('why not?')
    expect(edited()).toBe(false)
  })

  it('counts a change that comments and moves at once', () => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d1, (doc) => { doc.comments.k1 = { id: 'k1', diagramId: 'd1', text: 'moved', author: 'Marie' }; doc.layouts.P.position.x = 90 })
    expect(edited()).toBe(true)
  })

  it('counts it among ours', async () => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d1, (doc) => { doc.layouts.P.position.x = 90 })
    move(250)
    await vi.waitFor(() => expect((ws.d1.doc() as any).layouts.S.position.x).toBe(250), { timeout: 3_000 })
    expect(edited()).toBe(true)
  })

  it('does not look at another diagram, but says so when another one is open', async () => {
    const edited = bridge.watchOthersEdits()
    colleague(ws.d2, (doc) => { doc.layouts.S.position.x = 90 })
    expect(edited()).toBe(false)
    useModelStore.getState().setCurrentDiagram('d2')
    await vi.waitFor(() => expect(bridge.getActiveDiagramHandle()).toBe(ws.d2), { timeout: 3_000 })
    expect(edited()).toBe(true)
  })

  it('a layout written now is not written again over what a colleague does next', async () => {
    move(250)
    bridge.writeEditsNow()
    expect((ws.d1.doc() as any).layouts.S.position.x).toBe(250)
    colleague(ws.d1, (doc) => { doc.layouts.S.position.x = 90 })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect((ws.d1.doc() as any).layouts.S.position.x).toBe(90)
  })

  it('without a document, says nothing changed until there is one', async () => {
    bridge.stopBridge()
    const edited = bridge.watchOthersEdits()
    expect(edited()).toBe(false)
    await bridge.startBridge(DEFAULT_WORKSPACE_REF)
    expect(edited()).toBe(true)
  })
})
