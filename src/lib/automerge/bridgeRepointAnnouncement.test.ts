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
 * The announcement of a change of default, through the REAL startBridge.
 *
 * The harness is bridgeBootFallbackRepoint.test.ts's: repo seams spied,
 * `switchWorkspace` mocked so a follow is observable, everything else real.
 * What is asserted is the policy of `onRepointAnnounced`: who moves at once,
 * who is left to the drain, and that the socket is dropped synchronously, before
 * anything else can be sent into the version left.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { pinAliasRoute, routedWorkspaceRef } from './networkRoute'
import { DocumentTemporarilyUnavailableError } from './documentResolution'
import { setActiveWorkspaceRef, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  noteWorkspaceBinding,
  rememberResolvedWorkspace,
} from './workspaceBinding'
import {
  __resetRepointAnnouncementsForTest,
  noteRepointAnnouncement,
  type RepointAnnouncement,
} from './repointAnnouncement'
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

vi.mock('./switchWorkspace', () => ({ reloadWorkspace: vi.fn(async (afterStop?: () => void) => { afterStop?.() }) }))

const reads = vi.hoisted(() => ({
  fetchDiagramListPage: vi.fn(),
  fetchDiagramMeta: vi.fn(),
  fetchDiagramRender: vi.fn(),
}))
vi.mock('../modelQuery/diagrams', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagrams')>(),
  fetchDiagramListPage: reads.fetchDiagramListPage,
}))
vi.mock('../modelQuery/diagramMeta', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramMeta')>(),
  fetchDiagramMeta: reads.fetchDiagramMeta,
}))
vi.mock('../modelQuery/diagramRender', async (importOriginal) => ({
  ...await importOriginal<typeof import('../modelQuery/diagramRender')>(),
  fetchDiagramRender: reads.fetchDiagramRender,
}))

const ALIAS: WorkspaceRef = { landscapeId: 'L1', versionId: 'current' }
const V1 = { landscapeId: 'L1', versionId: 'V1' }
const SOCKET = { name: 'the open socket' }

const announced = (previousVersionId = 'V1', versionId = 'V2'): RepointAnnouncement => ({
  landscapeId: 'L1', previousVersionId, versionId, settlesAt: Date.now() + 6_000,
})

function fakeHandle<T>(documentId: string, doc: T) {
  return {
    documentId,
    url: `automerge:${documentId}`,
    doc: () => doc,
    on: vi.fn(),
    off: vi.fn(),
    whenReady: vi.fn(async () => undefined),
  } as any
}

function v1Graph() {
  const rootHandle = fakeHandle('v1-root', { modelUrl: 'automerge:v1-model', shardUrls: ['automerge:v1-shard'] })
  const modelHandle = fakeHandle('v1-model', {
    objects: {
      o1: {
        id: 'o1', type: 'system', name: 'Local system',
        position: { x: 0, y: 0 }, size: { width: 200, height: 100 },
        tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
      },
    },
    connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
  })
  const shardHandle = fakeHandle('v1-shard', {
    diagrams: {
      d1: { id: 'd1', name: 'Local diagram', type: 'context', docUrl: '', objectIds: ['o1'], connectionIds: [], groupIds: [] },
    },
  })
  return { rootHandle, modelHandle, shardHandle }
}

/** A boot on `ref` whose root is V1's, and whose socket agrees with it. */
function bootOnV1(ref: WorkspaceRef, during?: () => void) {
  const { rootHandle } = v1Graph()
  vi.spyOn(repoModule, 'getRootHandle').mockImplementationOnce(async () => {
    rememberResolvedWorkspace(ref, V1, { from: 'root-fetch', rootUrl: 'automerge:v1-root' })
    noteWorkspaceBinding(V1, SOCKET)
    during?.()
    return rootHandle
  })
}

describe('the announcement of a change of default', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    useModelStore.setState({
      objects: [], connections: [], groups: [], diagrams: [],
      comments: [], flows: [], currentDiagramId: null,
    })
    useAutomergeStatus.setState({
      status: 'connecting', ready: false, visualReady: false, editReady: false,
      projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null, heldVersion: null,
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { modelHandle, shardHandle } = v1Graph()
    vi.spyOn(repoModule, 'getModelHandle').mockResolvedValue(modelHandle)
    vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([shardHandle])
    vi.spyOn(repoModule, 'preferCachedRootForNextResolve').mockReturnValue(undefined)
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2')
    vi.spyOn(repoModule, 'forgetWorkspaceHandles').mockReturnValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue('automerge:v1-root')
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue('automerge:v1-root')
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    holdWorkspaceOn(null)
    pinAliasRoute(null)
    __resetResolvedWorkspacesForTest()
    __resetWorkspaceBindingFramesForTest()
    __resetRepointAnnouncementsForTest()
    const { reloadWorkspace } = await import('./switchWorkspace')
    vi.mocked(reloadWorkspace).mockReset()
    vi.restoreAllMocks()
  })

  it('a tab on the alias drops its socket AT ONCE, withholding first, then follows', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    const order: string[] = []
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => { order.push('detach') })
    const withhold = vi.spyOn(repoModule.activeDocumentShare, 'withhold').mockImplementation(() => { order.push('withhold') })
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)
    expect(detach).not.toHaveBeenCalled()
    // The boot withholds on its own account; only what the announcement does counts.
    order.length = 0
    withhold.mockClear()

    noteRepointAnnouncement(announced(), SOCKET)

    // Synchronous: nothing else may be sent on the socket bound to the version left.
    expect(order).toEqual(['withhold', 'detach'])
    expect(withhold).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(reloadWorkspace).toHaveBeenCalledTimes(1))
    // The reload's socket asks for the version the server named, not the alias
    // a late router could still resolve to V1 (networkRoute.ts).
    expect(routedWorkspaceRef(ALIAS)).toEqual({ landscapeId: ALIAS.landscapeId, versionId: 'V2' })
  })

  it('an announcement already being acted on is not acted on twice, and a held tab is left to its hold', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const withhold = vi.spyOn(repoModule.activeDocumentShare, 'withhold').mockImplementation(() => undefined)
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)
    withhold.mockClear()

    // Held on the version it was editing (the boot fallback's hold): that hold
    // decides where its socket goes, not the announcement.
    holdWorkspaceOn({ landscapeId: ALIAS.landscapeId, versionId: 'V1' })
    noteRepointAnnouncement(announced(), SOCKET)
    expect(detach).not.toHaveBeenCalled()
    holdWorkspaceOn(null)

    // The same frame twice (a second cell, a replay): one detach, one withhold.
    noteRepointAnnouncement(announced(), SOCKET)
    noteRepointAnnouncement(announced(), SOCKET)
    expect(detach).toHaveBeenCalledTimes(1)
    expect(withhold).toHaveBeenCalledTimes(1)
  })

  it('a tab opened on the version left BY NAME stays there', async () => {
    const concrete: WorkspaceRef = { landscapeId: 'L1', versionId: 'V1' }
    setActiveWorkspaceRef(concrete)
    bootOnV1(concrete)
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(concrete)

    noteRepointAnnouncement(announced(), SOCKET)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(detach).not.toHaveBeenCalled()
    expect(reloadWorkspace).not.toHaveBeenCalled()
    expect(repoModule.askCurrentVersion).not.toHaveBeenCalled()
  })

  it('an announcement about another version than the tab\'s documents does nothing', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)

    noteRepointAnnouncement(announced('V0', 'V2'), SOCKET)
    noteRepointAnnouncement({ ...announced(), landscapeId: 'L2' }, SOCKET)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(detach).not.toHaveBeenCalled()
    expect(reloadWorkspace).not.toHaveBeenCalled()
  })

  it('a boot-fallback session is left to the drain and its binding rule', async () => {
    setActiveWorkspaceRef(ALIAS)
    const { rootHandle } = v1Graph()
    vi.spyOn(repoModule, 'getRootHandle')
      .mockImplementationOnce(async () => {
        rememberResolvedWorkspace(ALIAS, V1, { from: 'root-fetch', rootUrl: 'automerge:v1-root' })
        throw new DocumentTemporarilyUnavailableError('automerge:v1-root', 3)
      })
      .mockImplementationOnce(async () => {
        rememberResolvedWorkspace(ALIAS, V1, { from: 'root-cache', rootUrl: 'automerge:v0-root' })
        return rootHandle
      })
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue('automerge:v0-root')
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)
    expect(useAutomergeStatus.getState().bootFallbackActive).toBe(true)

    noteRepointAnnouncement(announced(), SOCKET)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(detach).not.toHaveBeenCalled()
    expect(reloadWorkspace).not.toHaveBeenCalled()
  })

  it('an announcement that arrived DURING the boot is acted on once the session is up', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS, () => noteRepointAnnouncement(announced(), SOCKET))
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)

    expect(detach).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(reloadWorkspace).toHaveBeenCalledTimes(1))
  })

  it('while the server still names the version left, the tab neither follows nor reconnects', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V1')
    vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)
    const route = vi.mocked(repoModule.routeWorkspaceNetwork)
    route.mockClear()

    noteRepointAnnouncement(announced(), SOCKET)
    await new Promise((resolve) => setTimeout(resolve, 700))

    expect(vi.mocked(repoModule.askCurrentVersion).mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(reloadWorkspace).not.toHaveBeenCalled()
    expect(route).not.toHaveBeenCalled()
    // No banner for a move in progress.
    expect(useAutomergeStatus.getState().workspaceRepointNotice).toBeNull()
  })

  // Mutants found alive on 2026-12-20: the
  // pin set with `until: Infinity`, and the handler never uninstalled
  // when the session stops.
  it('the pin the follow sets ends with the announced window', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { reloadWorkspace } = await import('./switchWorkspace')
    const { startBridge } = await import('./bridge')
    await startBridge(ALIAS)
    const frame = announced()
    noteRepointAnnouncement(frame, SOCKET)
    await vi.waitFor(() => expect(reloadWorkspace).toHaveBeenCalledTimes(1))
    expect(routedWorkspaceRef(ALIAS, frame.settlesAt - 1)).toEqual({ landscapeId: 'L1', versionId: 'V2' })
    expect(routedWorkspaceRef(ALIAS, frame.settlesAt)).toEqual(ALIAS)
  })

  it('a stopped bridge does not act on an announcement', async () => {
    setActiveWorkspaceRef(ALIAS)
    bootOnV1(ALIAS)
    const detach = vi.spyOn(repoModule, 'detachWorkspaceNetwork').mockImplementation(() => undefined)
    const { startBridge, stopBridge } = await import('./bridge')
    await startBridge(ALIAS)
    stopBridge()
    detach.mockClear()
    noteRepointAnnouncement(announced(), SOCKET)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(detach).not.toHaveBeenCalled()
  })
})
