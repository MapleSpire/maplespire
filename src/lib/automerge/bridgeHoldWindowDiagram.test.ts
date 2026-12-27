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
 * What a user does to a DIAGRAM just after the default version changed, while
 * their tab is still bound to the old one (up to about 6 s on the server side,
 * `REPOINT_RESIDUAL_DRAIN_DELAY_MS`). V1 receives it and confirms it; V2 was
 * copied before. The tab holds an entity edit confirmed in that window
 * (`holdReleasesIn`) and the follow carries it.
 *
 * - What is put on, or taken off, a diagram is held and carried too.
 * - (todo) The PLACE of a shape that was already there is not. The two
 *   lost cases are `it.fails`: when that is carried they turn red, and become `it`.
 *   Each reads what the scenario above it measured: its guards and witnesses
 *   fail THERE, never in the assertion that is allowed to fail.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import { repo } from './repo'
import { OVERLAY_WRITE_HEAD_VERSION } from './overlayWriteHead'
import type { DiagramDoc, ModelMeta, RegistryShard, RootDoc } from './types'
import { setActiveWorkspaceRef, workspaceRefKey, type WorkspaceRef } from './workspace'
import {
  __resetResolvedWorkspacesForTest,
  __resetWorkspaceBindingFramesForTest,
  holdWorkspaceOn,
  noteWorkspaceBinding,
  rememberResolvedWorkspace,
  resolvedWorkspaceFor,
} from './workspaceBinding'
import { createMemoryKvStore, __setWorkspaceKvBaseForTest } from '../modelQuery/kvStore'
import { __resetDurabilityNamespacesForTest } from './durabilityNamespace'
import { useModelStore } from '../../stores/modelStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useEpochOverridesStore } from '../../stores/epochOverridesStore'
import { apiFetch } from '../api/http'
import { pendingEntityIntents } from './entityIntents'
import { diagramMemberIntents } from './diagramMemberIntents'
import { pendingPlacementIntents } from './placementIntents'

vi.mock('../api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('../api/http')>(),
  apiFetch: vi.fn(async () => { throw new TypeError('Failed to fetch') }),
  // V2's durability witness: every shape and link asked for is in the model.
  workspaceApiFetch: vi.fn(async (input: string, init?: RequestInit) => {
    if (!input.includes('/api/model/durability-witness') || !witness.on) throw new TypeError('Failed to fetch')
    const asked = JSON.parse(String(init?.body ?? '{}')) as { objects: string[]; connections: string[] }
    return new Response(JSON.stringify({
      landscapeId: 'default', versionId: 'V2', absenceProvable: true, batches: {}, incident: {}, connections: {},
      objects: Object.fromEntries(asked.objects.filter((id) => id.startsWith('o-')).map((id) => [id, { id, type: 'system', name: id }])),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }),
}))
const witness = vi.hoisted(() => ({ on: false }))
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

const REF: WorkspaceRef = { landscapeId: 'default', versionId: 'current' }
const KEY = workspaceRefKey(REF)
const D = 'dg-shared'
const ELSEWHERE = 'dg-elsewhere'
const box = (x: number) => ({ position: { x, y: 40 }, size: { width: 200, height: 100 } })
const object = (id: string, x: number) => ({
  id, type: 'system', name: `Name of ${id}`, description: '', ...box(x), tagAssignments: {}, tagOrder: [],
})
const LINK = { id: 'k-ab', fromId: 'o-a', toId: 'o-b', label: 'a to b' }

/** What the fork copied: D draws a, b and the link between them. c and d are
 * in the model and on no diagram. */
function versionGraph(withDiagram = true) {
  const objectBase = repo.create<Record<string, unknown>>({
    objects: { 'o-a': object('o-a', 0), 'o-b': object('o-b', 300), 'o-c': object('o-c', 600), 'o-d': object('o-d', 900) },
  })
  const connectionBase = repo.create<Record<string, unknown>>({ connections: { [LINK.id]: { ...LINK } } })
  const objectHead = repo.create<Record<string, unknown>>({ objects: {}, writeHeadVersion: 1 })
  const connectionHead = repo.create<Record<string, unknown>>({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create<ModelMeta>({
    objectShardUrls: [objectBase.url],
    connectionShardUrls: [connectionBase.url],
    editsOverlayWriteHeadVersion: OVERLAY_WRITE_HEAD_VERSION,
    editsObjectShardUrl: objectHead.url,
    editsConnectionShardUrl: connectionHead.url,
    editsObjectShardUrls: [objectHead.url],
    editsConnectionShardUrls: [connectionHead.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
    deletedObjectIds: [], deletedConnectionIds: [],
  } as unknown as ModelMeta)
  const drawn = () => ({
    objectIds: ['o-a', 'o-b'], connectionIds: [LINK.id], groupIds: [],
    layouts: { 'o-a': box(0), 'o-b': box(300) },
  })
  const doc = repo.create<DiagramDoc>({ id: D, name: 'Shared', type: 'context', ...drawn(), comments: {}, flows: {} } as unknown as DiagramDoc)
  const other = repo.create<DiagramDoc>({
    id: ELSEWHERE, name: 'Elsewhere', type: 'context', objectIds: ['o-a'], connectionIds: [], groupIds: [],
    layouts: { 'o-a': box(0) }, comments: {}, flows: {},
  } as unknown as DiagramDoc)
  const shard = repo.create<RegistryShard>({
    diagrams: {
      ...(withDiagram ? { [D]: { id: D, name: 'Shared', type: 'context', docUrl: doc.url, ...drawn() } } : {}),
      [ELSEWHERE]: { id: ELSEWHERE, name: 'Elsewhere', type: 'context', docUrl: other.url, objectIds: ['o-a'], connectionIds: [], groupIds: [], layouts: { 'o-a': box(0) } },
    },
  } as unknown as RegistryShard)
  const root = repo.create<RootDoc>({ modelUrl: '', modelMetaUrl: meta.url, shardUrls: [shard.url] } as unknown as RootDoc)
  return { root, meta, shard, objectHead, connectionHead, doc, other }
}
type Graph = ReturnType<typeof versionGraph>

const read = (handle: { doc(): unknown }) => handle.doc() as any
const store = () => useModelStore.getState()
function serve(graph: Graph, versionId: string): void {
  vi.spyOn(repoModule, 'getRootHandle').mockImplementation(async () => {
    rememberResolvedWorkspace(REF, { landscapeId: 'default', versionId }, { from: 'root-fetch', rootUrl: graph.root.url })
    return graph.root as any
  })
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(graph.meta as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([graph.shard] as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockResolvedValue([] as any)
}

async function pause(...delays: number[]): Promise<void> {
  for (const ms of delays) await new Promise((resolve) => setTimeout(resolve, ms))
}
const settleWrites = () => pause(300, 0, 0, 100, 0, 0)

function resetStores() {
  useModelStore.setState({
    objects: [], connections: [], groups: [], domains: [], tags: [],
    diagrams: [], comments: [], flows: [], decisionRecords: [],
    currentDiagramId: null, selectedItems: [], workspaceReadOnly: false,
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
    pendingDeletedGroupIds: [], pendingDeletedDiagramIds: [],
    deletedDiagramIds: [],
  })
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false,
    projectedWorkspace: null, error: null, bootFallbackActive: false, workspaceRepointNotice: null,
  })
}

/** Marie's tab on V1, D open, its shapes and `o-c` / `o-d` in the store: what
 * a render and the drop of an off-window object put there. */
async function openOnV1(graph: Graph): Promise<void> {
  serve(graph, 'V1')
  const { startBridge, isBootFromServerActive, getActiveDiagramHandle, seedObjectForEdit, seedConnectionForEdit } = await import('./bridge')
  await startBridge(REF)
  expect(isBootFromServerActive(), 'void-run guard: boot-from-server').toBe(true)
  store().setCurrentDiagram(D)
  await vi.waitFor(() => expect(getActiveDiagramHandle()?.documentId).toBe(graph.doc.documentId), { timeout: 5_000 })
  for (const [id, x] of [['o-a', 0], ['o-b', 300], ['o-c', 600], ['o-d', 900]] as const) seedObjectForEdit(object(id, x) as any)
  seedConnectionForEdit({ ...LINK } as any)
  await settleWrites()
}

/** The default is V2 now and Marie's tab follows. */
async function follow(graph: Graph): Promise<void> {
  vi.spyOn(repoModule, 'askCurrentVersion').mockResolvedValue('V2' as any)
  serve(graph, 'V2')
  noteWorkspaceBinding({ landscapeId: 'default', versionId: 'V2' }, {})
  await vi.waitFor(() => expect(resolvedWorkspaceFor(REF)?.versionId, 'the tab is on V2').toBe('V2'), { timeout: 10_000 })
}

/** The server's answers: `default=1` rounds name V2 the default (the window is
 * open). `round` / `byName`: whether V1 confirms what it is asked, in the
 * tab's own rounds, and when the carry asks V1 by name. */
function serverSays(answer: { round: boolean; byName: boolean }): void {
  vi.mocked(apiFetch).mockImplementation(async (input, init) => {
    if (!String(input).includes('/api/automerge/durable-heads')) throw new TypeError('Failed to fetch')
    const ownRound = new URL(String(input), 'http://test').searchParams.get('default') === '1'
    const { documents } = JSON.parse(String(init?.body)) as { documents: Array<{ documentId: string }> }
    return new Response(JSON.stringify({
      documents: documents.map(({ documentId }) => ({ documentId, durable: ownRound ? answer.round : answer.byName })),
      ...(ownRound ? { defaultVersionId: 'V2' } : {}),
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
}

/** The carry and its replays are asynchronous: poll, then let late writes land. */
async function eventually(check: () => void): Promise<void> {
  await vi.waitFor(check, { timeout: 6_000 })
  await settleWrites()
  check()
}

describe('a diagram changed in the window after the default changed (boot-from-server)', () => {
  beforeEach(async () => {
    const { __resetBootCachedRootFallbackForTest } = await import('./bridge')
    __resetBootCachedRootFallbackForTest()
    localStorage.clear()
    localStorage.setItem('maplespire:bootFromServer', 'true')
    __setWorkspaceKvBaseForTest(createMemoryKvStore())
    setActiveWorkspaceRef(REF)
    for (const journal of [pendingEntityIntents, diagramMemberIntents]) journal.__forgetInMemoryForTest(KEY)
    reads.fetchDiagramRender.mockRejectedValue(new TypeError('Failed to fetch'))
    reads.fetchDiagramListPage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    reads.fetchDiagramMeta.mockResolvedValue(undefined)
    resetStores()
    useEpochOverridesStore.setState({ rows: [] } as any)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
    vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
    vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
  })

  afterEach(async () => {
    const { stopBridge } = await import('./bridge')
    stopBridge()
    repoModule.activeDocumentShare.beginSession('rc21: next test')
    repoModule.activeDocumentShare.endSession()
    holdWorkspaceOn(null)
    __resetWorkspaceBindingFramesForTest()
    __resetResolvedWorkspacesForTest()
    __setWorkspaceKvBaseForTest(null)
    __resetDurabilityNamespacesForTest()
    localStorage.clear()
    vi.restoreAllMocks()
    witness.on = false
    vi.mocked(apiFetch).mockImplementation(async () => { throw new TypeError('Failed to fetch') })
  })

  const MOVED = { x: 777, y: 333 }
  for (const [title, answer] of [
    ['V1 never confirms it (witness: the ordinary carry)', { round: false, byName: false }],
    ['V1 confirms it in the tab’s own round, during the window', { round: true, byName: true }],
    ['V1 confirms it only when the follow asks V1 by name', { round: false, byName: true }],
  ] as const) {
    describe(title, () => {
      /** Where V2 drew o-b, as the scenario found it. */
      let placed: unknown = 'the scenario did not run'

      it('what is put on and taken off the diagram is in V2', async () => {
        const v1 = versionGraph()
        const v2 = versionGraph()
        await openOnV1(v1)
        serverSays({ round: false, byName: false })
        // The window opens: the server has named V2, the tab is still on V1.
        store().updateObject('o-a', { description: 'opens the window' } as any)
        await vi.waitFor(() => expect(pendingEntityIntents.holdingFor(KEY), 'void-run guard: the hold is on').toBe('default/V1'), { timeout: 8_000 })

        serverSays(answer)
        const made = store().addObject({ type: 'system', name: 'Made in the window', description: '', ...box(450) } as any)
        store().moveObject('o-b', MOVED)
        store().addObjectToDiagram('o-c')
        store().removeConnectionFromDiagram(LINK.id)
        await vi.waitFor(() => expect(read(v1.doc).layouts['o-b'].position, 'positive control: V1 has the move').toEqual(MOVED), { timeout: 5_000 })
        await vi.waitFor(() => expect(read(v1.objectHead).objects[made]?.name).toBe('Made in the window'), { timeout: 5_000 })
        const wanted = { objects: ['o-a', 'o-b', made, 'o-c'], connections: [] }
        const members = (graph: Graph) => ({ objects: [...read(graph.doc).objectIds].map(String), connections: [...read(graph.doc).connectionIds].map(String) })
        await vi.waitFor(() => expect(members(v1), 'positive control: V1 has the members').toEqual(wanted), { timeout: 5_000 })
        if (answer.round) {
          await vi.waitFor(() => expect([pendingPlacementIntents.pendingCount(KEY), pendingPlacementIntents.sentCount(KEY)], 'V1 confirmed the move').toEqual([0, 0]), { timeout: 8_000 })
        } else {
          await vi.waitFor(() => expect(pendingPlacementIntents.sentCount(KEY), 'the move is written, not confirmed').toBeGreaterThan(0), { timeout: 5_000 })
        }

        witness.on = true
        await follow(v2)
        await vi.waitFor(() => expect(read(v2.objectHead).objects[made]?.name, 'witness: the object made at the same moment is in V2').toBe('Made in the window'), { timeout: 10_000 })
        await eventually(() => {
          expect({ ...members(v2), objects: members(v2).objects.sort() }, 'V2’s diagram').toEqual({ ...wanted, objects: [...wanted.objects].sort() })
          expect(read(v2.doc).layouts[made]?.position, 'the new shape, at its place').toEqual(box(450).position)
        })
        placed = JSON.parse(JSON.stringify(read(v2.doc).layouts['o-b'].position))
      }, 30_000)

      const lost = answer.byName
      ;(lost ? it.fails : it)(`${lost ? '(todo) ' : ''}the place of a shape already there is in V2`, () => {
        expect(placed).toEqual(MOVED)
      })
    })
  }
})
