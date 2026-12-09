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

import { describe, expect, it, vi } from 'vitest'
import { Repo } from '@automerge/automerge-repo'
import { gatherStaticPlaneFleetFacts, staticPlaneFleetMetricSamples } from './staticPlaneMetrics.js'
import { StaticDeltaProjector, staticOverlayChainMetricSamples } from './staticDeltaProjector.js'

const valueOf = (samples: ReturnType<typeof staticPlaneFleetMetricSamples>, name: string) =>
  samples.find((sample) => sample.name === name)?.values

describe('the static-plane checks and alerts static plane metrics', () => {
  it('publishes the four fleet facts under the names the alert rules read', () => {
    const samples = staticPlaneFleetMetricSamples({
      registryHeadDiagramsMax: 412, registryHeadsOverCeiling: 2, pendingDocuments: 7, oldestPendingSeconds: 1234.5,
    })
    expect(valueOf(samples, 'maplespire_read_model_static_registry_head_diagrams_max')).toEqual([{ value: 412 }])
    expect(valueOf(samples, 'maplespire_read_model_static_registry_heads_over_ceiling')).toEqual([{ value: 2 }])
    expect(valueOf(samples, 'maplespire_read_model_static_queue_pending_documents')).toEqual([{ value: 7 }])
    expect(valueOf(samples, 'maplespire_read_model_static_queue_oldest_pending_seconds')).toEqual([{ value: 1234.5 }])
    for (const sample of samples) expect(sample.type).toBe('gauge')
  })

  it('a table the database predates answers NaN, never 0; any other error is thrown', async () => {
    const missing = { query: async () => { throw Object.assign(new Error('no such table'), { code: '42P01' }) } }
    const facts = await gatherStaticPlaneFleetFacts(missing as never, 200)
    for (const value of Object.values(facts)) expect(value).toBeNaN()
    const broken = { query: async () => { throw Object.assign(new Error('connection lost'), { code: '08006' }) } }
    await expect(gatherStaticPlaneFleetFacts(broken as never, 200)).rejects.toThrow('connection lost')
  })

  it('the static chain gauge is the LONGEST chain per collection across the live projectors; the foreign heads a counter', () => {
    const samples = staticOverlayChainMetricSamples([
      { object: 12, connection: 300 },
      { object: 40, connection: 3 },
    ], 5)
    const chain = samples.find((sample) => sample.name === 'maplespire_read_model_static_overlay_chain_max')
    expect(chain?.type).toBe('gauge')
    expect(chain?.values).toEqual([
      { labels: { collection: 'object' }, value: 40 },
      { labels: { collection: 'connection' }, value: 300 },
    ])
    const foreign = samples.find((sample) => sample.name === 'maplespire_read_model_static_write_head_foreign_total')
    expect(foreign).toMatchObject({ type: 'counter', values: [{ value: 5 }] })
    // No projector: 0, the healthy answer to "how long is the longest chain".
    expect(staticOverlayChainMetricSamples([], 0)[0]!.values.map((entry) => entry.value)).toEqual([0, 0])
  })

  describe('the wires — what feeds the two per-cell signals', () => {
    const descriptor = (landscapeId: string, documentId: string, kind: string) => ({
      landscapeId, versionId: 'V', documentId, kind, entityId: null, orgId: 'org',
    })
    const projectorWith = (owns: boolean) => {
      const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
      const projector = new StaticDeltaProjector(
        new Repo({}), { query, connect: async () => ({ query, release: () => undefined }) } as never, 60_000, 10, () => owns,
      )
      const internal = projector as unknown as {
        descriptors: Map<string, ReturnType<typeof descriptor>>
        overlayState: Map<string, { objectDocumentIds: string[]; connectionDocumentIds: string[] }>
        projectRoot(rootDescriptor: ReturnType<typeof descriptor>, root: { registryWriteUrl?: string }): Promise<void>
      }
      return { projector, internal, query }
    }
    const workspaceKey = (landscapeId: string) => `${landscapeId}${String.fromCharCode(0)}V`

    it('a root pass whose write head is registered to ANOTHER workspace counts once, and writes nothing', async () => {
      const { internal, query } = projectorWith(true)
      internal.descriptors.set('head-1', descriptor('L-other', 'head-1', 'registry-shard'))
      const counter = () => staticOverlayChainMetricSamples([], undefined)[1]!.values[0]!.value
      const before = counter()
      await internal.projectRoot(descriptor('L-mine', 'root-1', 'root'), { registryWriteUrl: 'automerge:head-1' })
      expect(counter()).toBe(before + 1)
      expect(query).not.toHaveBeenCalled()
      // The SAME workspace's head is already registered: not foreign.
      internal.descriptors.set('head-2', descriptor('L-mine', 'head-2', 'registry-shard'))
      await internal.projectRoot(descriptor('L-mine', 'root-1', 'root'), { registryWriteUrl: 'automerge:head-2' })
      expect(counter()).toBe(before + 1)
    })

    it('the chain snapshot is the longest list among OWNED ModelMetas, per collection', () => {
      const owned = projectorWith(true)
      owned.internal.descriptors.set('meta-a', descriptor('L-a', 'meta-a', 'model-meta'))
      owned.internal.descriptors.set('meta-b', descriptor('L-b', 'meta-b', 'model-meta'))
      owned.internal.descriptors.set('seg', descriptor('L-c', 'seg', 'object-overlay'))
      owned.internal.overlayState.set(workspaceKey('L-a'), { objectDocumentIds: ['1', '2', '3'], connectionDocumentIds: ['1'] })
      owned.internal.overlayState.set(workspaceKey('L-b'), { objectDocumentIds: ['1'], connectionDocumentIds: ['1', '2'] })
      // A state with no ModelMeta descriptor is not counted.
      owned.internal.overlayState.set(workspaceKey('L-c'), { objectDocumentIds: Array.from({ length: 9 }, String), connectionDocumentIds: [] })
      expect(owned.projector.overlayChainSnapshot()).toEqual({ object: 3, connection: 2 })

      const foreign = projectorWith(false)
      foreign.internal.descriptors.set('meta-a', descriptor('L-a', 'meta-a', 'model-meta'))
      foreign.internal.overlayState.set(workspaceKey('L-a'), { objectDocumentIds: ['1', '2', '3'], connectionDocumentIds: ['1'] })
      expect(foreign.projector.overlayChainSnapshot()).toEqual({ object: 0, connection: 0 })
      // THE WIRE (QA lens Q38): the gauge with NO argument reads the live
      // projectors — a constructed projector is one — so the production call
      // in `/metrics` is not a gauge that always reads 0.
      expect(staticOverlayChainMetricSamples()[0]!.values).toEqual([
        { labels: { collection: 'object' }, value: 3 },
        { labels: { collection: 'connection' }, value: 2 },
      ])
    })
  })
})
