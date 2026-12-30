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

import { describe, it, expect } from 'vitest'
import * as Automerge from '@automerge/automerge'
import type { DocHandle } from '@automerge/automerge-repo'
import { placeStamp } from './diagramMemberHistory'
import { listHistory, restoreDocToHeads, restoreTo } from './history'
import type { DiagramDoc } from './types'

/**
 * `restoreDocToHeads` is the primitive behind LANDSCAPE-wide version restore: view
 * a doc at captured heads and write that past state back as a NEW change. Tested
 * here with in-memory Automerge docs + a minimal fake handle (the same approach
 * automerge.test.ts uses), so no Repo/network is needed.
 */

interface Model {
  objects: Record<string, { id: string; name: string }>
}

/** A minimal DocHandle over an in-memory Automerge doc (doc() + change()). */
function fakeHandle<T extends object>(initial: T) {
  let doc = Automerge.from(initial as T & Record<string, unknown>)
  return {
    doc: () => doc,
    change: (fn: (d: T) => void) => {
      doc = Automerge.change(doc, fn as (d: typeof doc) => void)
    },
  } as unknown as DocHandle<T>
}

describe('listHistory', () => {
  it('the date of a late move is not shown as a name; an older version reads words first', () => {
    const message = placeStamp([{ id: 'a', layer: 'layouts', at: 1 }])
    let doc = Automerge.from({ objectIds: ['a'] } as Record<string, unknown>)
    doc = Automerge.change(doc, { message }, (d) => { d.name = 'x' })
    doc = Automerge.change(doc, { message: 'Restored' }, (d) => { d.name = 'y' })
    const handle = { doc: () => doc } as unknown as DocHandle<DiagramDoc>
    expect(listHistory(handle).slice(0, 2).map((entry) => entry.message)).toEqual(['Restored', undefined])
    expect(message).toMatch(/^Shapes moved earlier, saved now /)
  })
})

describe('restoreDocToHeads', () => {
  it('rolls a doc back to captured heads (content matches the past)', () => {
    const handle = fakeHandle<Model>({ objects: { a: { id: 'a', name: 'A' } } })
    const past = Automerge.getHeads(handle.doc()!)

    handle.change((d) => {
      d.objects.a.name = 'A-edited'
      d.objects.c = { id: 'c', name: 'C' }
    })
    expect(handle.doc()!.objects.a.name).toBe('A-edited')
    expect(handle.doc()!.objects.c).toBeDefined()

    const ok = restoreDocToHeads(handle, past)
    expect(ok).toBe(true)
    // Content is back to the captured state…
    expect(handle.doc()!.objects.a.name).toBe('A')
    expect(handle.doc()!.objects.c).toBeUndefined()
    // …but written as a NEW change (so the restore is itself undoable).
    expect(Automerge.getHeads(handle.doc()!)).not.toEqual(past)
  })

  it('is idempotent — restoring to current heads is a no-op in content', () => {
    const handle = fakeHandle<Model>({ objects: { a: { id: 'a', name: 'A' } } })
    const now = Automerge.getHeads(handle.doc()!)
    const ok = restoreDocToHeads(handle, now)
    expect(ok).toBe(true)
    expect(handle.doc()!.objects.a.name).toBe('A')
  })

  it('returns false and leaves the doc untouched on unknown heads', () => {
    const handle = fakeHandle<Model>({ objects: { a: { id: 'a', name: 'A' } } })
    handle.change((d) => {
      d.objects.a.name = 'A2'
    })
    const before = Automerge.getHeads(handle.doc()!)
    const ok = restoreDocToHeads(handle, ['0000000000000000000000000000000000000000000000000000000000000000'])
    expect(ok).toBe(false)
    expect(handle.doc()!.objects.a.name).toBe('A2')
    expect(Automerge.getHeads(handle.doc()!)).toEqual(before)
  })
})

describe('restoreTo', () => {
  // The DiagramDoc's name is not what the canvas shows: the registry meta wins
  // (resolveDiagramProjection). The history panel can only carry the restored
  // name there if restoreTo hands it back — e2e/sync.spec.ts "History & revert"
  // is the end-to-end regression for that defect.
  it('returns the restored state, name included, and keeps the checkpoint list', () => {
    const handle = fakeHandle<DiagramDoc>({
      name: 'BASE',
      type: 'system-context',
      checkpoints: [],
    } as unknown as DiagramDoc)
    const base = Automerge.getHeads(handle.doc()!)
    handle.change((d) => {
      d.name = 'CHANGED'
      d.checkpoints!.push({ id: 'cp', label: 'cp', heads: base, createdAt: 'now' })
    })

    const past = restoreTo(handle, base)

    expect(past?.name).toBe('BASE')
    expect(handle.doc()!.name).toBe('BASE')
    expect(handle.doc()!.checkpoints?.map((c) => c.id)).toEqual(['cp'])
  })

  it('returns undefined and writes nothing on unknown heads', () => {
    const handle = fakeHandle<DiagramDoc>({ name: 'X', type: 'system-context' } as unknown as DiagramDoc)
    const before = Automerge.getHeads(handle.doc()!)
    expect(restoreTo(handle, ['0000000000000000000000000000000000000000000000000000000000000000'])).toBeUndefined()
    expect(Automerge.getHeads(handle.doc()!)).toEqual(before)
  })
})

// Re-review 2026-10-29, F1: a restore point older than a diagram's first scope
// override has no `objectScopes`; reconcile would DELETE the map, taking a
// peer's concurrent override with it. Both restore paths empty it instead.
describe('restore keeps the per-diagram scope map (emptied, never deleted)', () => {
  const legacyDiagram = (): DiagramDoc => ({
    name: 'D', type: 'context', objectIds: ['X', 'Y'], connectionIds: [], groupIds: [],
    layouts: {}, comments: {}, flows: {}, checkpoints: [],
  } as unknown as DiagramDoc)

  for (const [label, restore] of [
    ['restoreTo', (h: DocHandle<DiagramDoc>, heads: string[]) => { restoreTo(h, heads) }],
    ['restoreDocToHeads', (h: DocHandle<DiagramDoc>, heads: string[]) => { restoreDocToHeads(h, heads) }],
  ] as const) {
    it(`${label}: to a point before the first override, a peer's concurrent override survives`, () => {
      const handle = fakeHandle<DiagramDoc>(legacyDiagram())
      const before = Automerge.getHeads(handle.doc()!)
      handle.change((d) => {
        if (!d.objectScopes) d.objectScopes = {}
        d.objectScopes.X = 'external'
      })
      // A peer, concurrently, overrides Y in the same map.
      const peer = Automerge.change(Automerge.clone(handle.doc()!), (d) => {
        d.objectScopes!.Y = 'internal'
      })
      restore(handle, before)
      expect(handle.doc()!.objectScopes).toEqual({})
      const converged = Automerge.merge(Automerge.clone(handle.doc()!), peer)
      expect(converged.objectScopes).toEqual({ Y: 'internal' })
    })

    it(`${label}: gives each line the route it had, and leaves the one a peer routes meanwhile`, () => {
      const handle = fakeHandle<DiagramDoc>(legacyDiagram())
      const doc = () => handle.doc() as unknown as Record<string, unknown>
      const set = (values: Record<string, unknown>) => handle.change((d) => { Object.assign(d, values) })
      set({ 'route:c1': { fromAnchor: 1 }, 'route:c2': { fromAnchor: 2 } })
      const then = Automerge.getHeads(handle.doc()!)
      set({ 'route:c1': { fromAnchor: 9 }, 'route:c3': { fromAnchor: 3 } })
      handle.change((d) => { delete (d as unknown as Record<string, unknown>)['route:c2'] })
      const peer = Automerge.change(Automerge.clone(handle.doc()!), (d) => { Object.assign(d, { 'route:c4': { fromAnchor: 4 } }) })
      restore(handle, then)
      expect(doc()).toMatchObject({ 'route:c1': { fromAnchor: 1 }, 'route:c2': { fromAnchor: 2 } })
      expect(doc()).not.toHaveProperty(['route:c3'])
      expect(Automerge.merge(Automerge.clone(handle.doc()!), peer)).toHaveProperty(['route:c4'], { fromAnchor: 4 })
    })

    // Two RESTORES to two points at once can mix one route (a known limit): both
    // edit the stored value in place. An edit replaces the value, so it does not.
    it(`${label}: on the line a peer routes meanwhile, one of the two routes, whole`, () => {
      const handle = fakeHandle<DiagramDoc>(legacyDiagram())
      const set = (route: object) => handle.change((d) => { Object.assign(d, { 'route:c': route }) })
      const past = { fromAnchor: 1, waypoints: [{ x: 1, y: 1 }] }
      const hers = { toAnchor: 5, waypoints: [{ x: 5, y: 5 }, { x: 6, y: 6 }] }
      set(past)
      const then = Automerge.getHeads(handle.doc()!)
      set({ fromAnchor: 9, toAnchor: 9, waypoints: [] })
      const peer = Automerge.change(Automerge.clone(handle.doc()!), (d) => { Object.assign(d, { 'route:c': hers }) })
      restore(handle, then)
      expect(handle.doc()).toHaveProperty(['route:c'], past)
      const merged = Automerge.merge(Automerge.clone(handle.doc()!), peer) as unknown as Record<string, unknown>
      expect([past, hers]).toContainEqual(merged['route:c'])
    })
  }
})

/**
 * ordinary writes keep fields this build does not know, but a RESTORE
 * reconciles EXACT — its target is the materialized past document, complete
 * with every field that existed then, so a field it lacks did not exist at
 * those heads and restoring means removing it.
 */
describe('restore removes a field added after the restore point, known or not', () => {
  it('restoreTo: an unregistered root field and an unregistered comment field are gone', () => {
    const handle = fakeHandle<DiagramDoc>({
      name: 'a', type: 'context', objectIds: [], connectionIds: [], groupIds: [],
      layouts: {}, comments: { k1: { id: 'k1', text: 't' } }, flows: {}, checkpoints: [],
    } as unknown as DiagramDoc)
    const h0 = Automerge.getHeads(handle.doc()!)
    type Loose = Record<string, unknown> & { comments: Record<string, Record<string, unknown>> }
    handle.change((d) => {
      const loose = d as unknown as Loose
      loose.futureField = 1
      loose.comments.k1.futureField = 2
    })
    restoreTo(handle, h0)
    const doc = handle.doc() as unknown as Loose
    expect(doc.name).toBe('a')
    expect('futureField' in doc).toBe(false)
    expect('futureField' in doc.comments.k1).toBe(false)
  })

  it('restoreDocToHeads: an unregistered field is gone', () => {
    const handle = fakeHandle<Record<string, unknown>>({ name: 'a' })
    const h0 = Automerge.getHeads(handle.doc()!)
    handle.change((d) => { d.futureField = 1 })
    expect(restoreDocToHeads(handle, h0)).toBe(true)
    expect(handle.doc()).toEqual({ name: 'a' })
  })
})
