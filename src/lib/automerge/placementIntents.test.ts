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
import { change, from } from '@automerge/automerge'
import type { Connection, Diagram, Group } from '../../types'
import { createMemoryKvStore } from '../modelQuery/kvStore'
import { entityIntentTabId } from './entityIntents'
import type { DiagramDoc } from './types'
import {
  forgetSeenPlaces,
  keepSeenPlacesOf,
  noteSeenPlaces,
  seenPlace,
  applyPlacementSnapshotToDiagramDoc,
  hydratePlacementIntents,
  isDiagramDocPlacementRecord,
  PendingPlacementIntents,
  pendingPlacementIntents,
  persistPlacementIntents,
  schedulePersistPlacementIntents,
  type SerializedPlacementIntent,
} from './placementIntents'
import { gatherRoutes, spreadRoutes } from './routeFields'

const workspace = 'landscape::version'

function diagram(x: number): Diagram {
  return {
    id: 'd1',
    name: 'Diagram',
    type: 'container',
    objectIds: ['o1'],
    connectionIds: ['c1'],
    groupIds: ['g1'],
    layouts: {
      o1: { position: { x, y: 10 }, size: { width: 160, height: 90 } },
      g1: { position: { x: 0, y: 0 }, size: { width: 400, height: 300 } },
    },
  }
}

describe('PendingPlacementIntents', () => {
  let intents: PendingPlacementIntents

  beforeEach(() => {
    intents = new PendingPlacementIntents()
  })

  afterEach(() => {
    pendingPlacementIntents.clearWorkspace(workspace)
    vi.useRealTimers()
  })

  it('a passed place is written nowhere, survives a restart, and leaves once offered; a new move of the shape stays', () => {
    const o1 = (x: number) => ({ id: 'o1', position: { x, y: 10 }, size: { width: 160, height: 90 } })
    intents.record(workspace, 'd1', '2d', { objects: [o1(500)] })
    intents.passPlaces(workspace, 'd1', intents.placesFor(workspace, 'd1'))
    expect(intents.pendingDiagramIds(workspace)).toEqual([])
    expect(intents.pendingCount(workspace), 'still owed to the review').toBe(1)
    const restarted = new PendingPlacementIntents()
    restarted.hydrate(workspace, JSON.parse(JSON.stringify(intents.serialize(workspace))) as SerializedPlacementIntent[])
    expect(restarted.pendingDiagramIds(workspace)).toEqual([])
    const [[diagramId, places]] = [...restarted.passedPlaces(workspace)]
    expect([diagramId, places.map(({ id, position }) => [id, position.x])]).toEqual(['d1', [['o1', 500]]])
    restarted.forgetPassed(workspace, diagramId, places)
    expect([...restarted.passedPlaces(workspace)]).toEqual([])
    intents.record(workspace, 'd1', '2d', { objects: [o1(700)] })
    expect([...intents.passedPlaces(workspace)], 'moved again: the earlier place has nothing to offer').toEqual([])
    expect(intents.placesFor(workspace, 'd1').map(({ position }) => position.x)).toEqual([700])
  })

  describe('the places the user knew', () => {
    const at = (x: number) => ({ position: { x, y: 10 }, size: { width: 1, height: 1 } })
    const move = (from: number, to: number) => intents.record(workspace, 'd1', '2d', { objects: [{ id: 'o1', ...at(to) }] }, () => at(from))
    const send = () => intents.markSentWhere(workspace, 'd1', intents.revisionNow, () => true, { workspace: 'old', carriers: [] } as never)
    const knew = () => intents.placesFor(workspace, 'd1', 'old').map((place) => place.knew.map(({ position }) => position.x))

    it('in one version: the one drawn before the first move not written yet', () => {
      move(1, 2)
      move(2, 3)
      expect(knew()).toEqual([[1]])
      send()
      move(3, 4)
      expect(knew(), 'the document has a history: mine are found in it').toEqual([[3]])
    })

    it('carried to a new version: any of those no server had confirmed', () => {
      move(1, 2)
      send()
      move(2, 3)
      send()
      intents.requeueSent(workspace, 'new')
      expect(knew()).toEqual([[2, 1, 2]])
      move(3, 4)
      expect(knew(), 'moved again before it is written').toEqual([[3, 1, 2, 3]])
    })

    it('a later move not written yet when the version changes: judged with the places sent to the old one', () => {
      move(1, 2)
      send()
      move(2, 3)
      const knewIn = (booted: string) => intents.placesFor(workspace, 'd1', booted).map((place) => place.knew.map(({ position }) => position.x))
      expect(knewIn('old'), 'the same version').toEqual([[2]])
      expect(knewIn('new'), 'before anything is put back').toEqual([[2, 1, 2]])
      expect(intents.placesFor(workspace, 'd1', null)[0]!.knew.map(({ position }) => position.x), 'the version is not known').toEqual([2, 1, 2])
      expect(intents.placesFor(workspace, 'd1')[0]!.position.x, 'and still mine').toBe(3)
    })

    it('a step of a long drag, written already: the document of a new version may have it', () => {
      move(1, 2)
      intents.noteWritten(workspace, 'd1', intents.revisionNow, 'old')
      move(2, 3)
      intents.noteWritten(workspace, 'd1', intents.revisionNow, 'old')
      move(3, 4)
      expect(knew()).toEqual([[1]])
      expect(intents.placesFor(workspace, 'd1', 'new')[0]!.knew.map(({ position }) => position.x)).toEqual([1, 2, 3])
    })

    it('a move undone is owed no more, sent or passed; a group keeps its automatic size', () => {
      move(1, 2); send()
      expect(intents.forgetPlace(workspace, 'd1', '2d', 'o1')).toBe(true)
      expect(intents.requeueSent(workspace, 'new')).toEqual([])
      move(1, 2)
      intents.passPlaces(workspace, 'd1', intents.placesFor(workspace, 'd1'))
      expect(intents.forgetPlace(workspace, 'd1', '2d', 'o1')).toBe(true)
      expect(intents.passedPlaces(workspace).size).toBe(0)
      intents.record(workspace, 'd1', '2d', { groups: [{ id: 'g', ...at(2), autoSize: false }] }, () => at(1))
      expect(intents.forgetPlace(workspace, 'd1', '2d', 'g')).toBe(true)
      expect(intents.snapshot(workspace, 'd1')!.groups).toEqual([expect.objectContaining({ id: 'g', autoSize: false, position: undefined })])
      expect(intents.forgetPlace(workspace, 'd1', '2d', 'none')).toBe(false)
      expect(intents.forgetPlace(workspace, 'd1', '2d', 'g', true), 'undone with the size').toBe(true)
      expect(intents.snapshot(workspace, 'd1')?.groups ?? []).toEqual([])
    })

    it('a group whose place was passed starts afresh', () => {
      intents.record(workspace, 'd1', '2d', { groups: [{ id: 'g', ...at(2), autoSize: false }] }, () => at(1))
      intents.passPlaces(workspace, 'd1', intents.placesFor(workspace, 'd1'))
      intents.record(workspace, 'd1', '2d', { groups: [{ id: 'g', ...at(5) }] }, () => at(9))
      expect(knew()).toEqual([[9]])
      const again = JSON.parse(JSON.stringify(intents.serialize(workspace).find((record) => record.kind === 'group' && !record.passed)))
      expect([again.position, again.seen, again.own], 'nor is what I knew before kept for the next version').toEqual([at(5).position, at(9), undefined])
    })

    it('a group whose place was passed still owes its automatic size', () => {
      intents.record(workspace, 'd1', '2d', { groups: [{ id: 'g', ...at(2), autoSize: false }] }, () => at(1))
      intents.passPlaces(workspace, 'd1', intents.placesFor(workspace, 'd1'))
      expect(intents.placesFor(workspace, 'd1'), 'void-run guard: passed').toEqual([])
      expect(intents.snapshot(workspace, 'd1')?.groups).toEqual([expect.objectContaining({ id: 'g', autoSize: false, position: undefined })])
    })

    it('keeps a bounded number of them, the last', () => {
      for (let x = 1; x <= 60; x += 1) { move(x, x + 1); send() }
      intents.requeueSent(workspace, 'new')
      const [places] = knew()
      expect(places!.length).toBeLessThanOrEqual(21)
      expect(places, 'the last ones').toEqual(expect.arrayContaining(Array.from({ length: 18 }, (_, index) => 60 - index)))
      expect(intents.placesFor(workspace, 'd1')[0]!.more, 'and says there were others').toBe(true)
    })

    it('each once: twenty moves are all kept', () => {
      for (let x = 1; x <= 20; x += 1) { move(x, x + 1); send() }
      intents.requeueSent(workspace, 'new')
      expect(knew()[0]).toEqual(expect.arrayContaining(Array.from({ length: 20 }, (_, index) => index + 1)))
      expect(intents.placesFor(workspace, 'd1')[0]!.more).toBeUndefined()
    })
  })

  it('a place seen is the one of its diagram and its space; the latest; forgotten one diagram, or all', () => {
    forgetSeenPlaces()
    const at = (x: number) => ({ position: { x, y: 2 }, size: { width: 3, height: 4 } })
    noteSeenPlaces('d1', '2d', [['o1', at(1)], ['o2', {}], ['o3', undefined], ['o4', at(4)]])
    noteSeenPlaces('d1', '3d', [['o1', at(9)]])
    const seen = (id: string) => ['o1', 'o2', 'o3', 'o4'].map((shape) => [seenPlace(id, '2d', shape)?.position.x, seenPlace(id, '3d', shape)?.position.x])
    const none = [undefined, undefined]
    expect(seen('d1')).toEqual([[1, 9], none, none, [4, undefined]])
    expect(seen('d2')).toEqual([none, none, none, none])
    noteSeenPlaces('d1', '2d', [['o1', at(5)]])
    noteSeenPlaces('d2', '2d', [['o1', at(7)]])
    expect(seen('d1'), 'the others stay').toEqual([[5, 9], none, none, [4, undefined]])
    forgetSeenPlaces('d1')
    expect([seen('d1')[0], seen('d2')[0]]).toEqual([none, [7, undefined]])
    forgetSeenPlaces()
    expect(seen('d2')[0]).toEqual(none)
  })

  it('places are of one document: another one, or none known, forgets them; a render names none', () => {
    forgetSeenPlaces()
    const at = (x: number) => ({ position: { x, y: 2 }, size: { width: 3, height: 4 } })
    const x = (shape: string) => seenPlace('d1', '2d', shape)?.position.x
    noteSeenPlaces('d1', '2d', [['o1', at(1)]], 'automerge:one')
    noteSeenPlaces('d1', '2d', [['o2', at(2)]])
    keepSeenPlacesOf('d1', 'automerge:one')
    expect([x('o1'), x('o2')]).toEqual([1, 2])
    noteSeenPlaces('d1', '2d', [['o2', at(3)]], 'automerge:two')
    expect([x('o1'), x('o2')], 'written in another document').toEqual([undefined, 3])
    keepSeenPlacesOf('d1', undefined)
    expect(x('o2')).toBeUndefined()
    noteSeenPlaces('d1', '2d', [['o1', at(4)]])
    keepSeenPlacesOf('d1', 'automerge:one')
    expect(x('o1'), 'drawn by the server only').toBe(4)
    forgetSeenPlaces()
  })

  it('the places of the last fifty diagrams are kept, the one noted again among them', () => {
    forgetSeenPlaces()
    const place = { position: { x: 1, y: 2 }, size: { width: 3, height: 4 } }
    const note = (n: number) => noteSeenPlaces(`d${n}`, '2d', [['o1', place]])
    for (let n = 0; n < 50; n += 1) note(n)
    note(0)
    for (let n = 50; n < 300; n += 1) {
      note(n)
      if (n === 50) expect([0, 1, 2].map((id) => seenPlace(`d${id}`, '2d', 'o1') !== undefined)).toEqual([true, false, true])
    }
    const kept = Array.from({ length: 300 }, (_, n) => n).filter((n) => seenPlace(`d${n}`, '2d', 'o1'))
    expect(kept).toEqual(Array.from({ length: 50 }, (_, n) => n + 250))
    forgetSeenPlaces()
  })

  it('a place passed by another journal waits here too, unless this one holds that place or a later one', () => {
    const at = (when: number, x: number) => [{ kind: 'object' as const, id: 'o1', space: '2d' as const, at: when, position: { x, y: 10 }, size: { width: 1, height: 1 } }]
    const offered = () => [...intents.passedPlaces(workspace).values()].flat().map(({ position }) => position.x)
    expect(intents.addPassed(workspace, 'd1', at(100, 1)), 'to be saved').toBe(true)
    expect(intents.addPassed(workspace, 'd1', at(50, 2)), 'nothing new').toBe(false)
    expect(offered(), 'the later one stays').toEqual([1])
    intents.addPassed(workspace, 'd1', at(200, 3))
    expect(offered()).toEqual([3])
    intents.record(workspace, 'd1', '2d', { objects: [{ id: 'o1', position: { x: 4, y: 10 }, size: { width: 1, height: 1 } }] })
    intents.addPassed(workspace, 'd1', at(Date.now() + 60_000, 4))
    expect(offered(), 'still to be written: not offered as well').toEqual([])
  })

  it('revisionNow is the ack ceiling for retirements planned now — a later record survives an earlier ceiling', () => {
    // Pins `revisionNow` as the ack ceiling: acknowledging up to
    // MAX_SAFE_INTEGER instead would swallow a drag recorded after the
    // retirement was planned (e.g. a same-id recreation being dragged).
    const first = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 20, y: 30 }, size: { width: 160, height: 90 } }],
    })
    expect(intents.revisionNow).toBe(first.revision)
    const ceiling = intents.revisionNow
    const later = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 80, y: 90 }, size: { width: 160, height: 90 } }],
    })
    expect(intents.revisionNow).toBe(later.revision)

    intents.acknowledge(workspace, 'd1', ceiling)

    // The re-record carries a higher revision than the plan-time ceiling and
    // MUST survive the retirement.
    expect(intents.hasPending(workspace, 'd1')).toBe(true)
    expect(intents.snapshot(workspace, 'd1')).toMatchObject({
      objects: [{ id: 'o1', position: { x: 80, y: 90 } }],
    })
  })

  it('keeps only the latest absolute placement per entity', () => {
    const first = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 20, y: 30 }, size: { width: 160, height: 90 } }],
    })
    const last = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 80, y: 90 }, size: { width: 160, height: 90 } }],
    })

    // Leading-edge contract: the FIRST record of a key reports it as
    // new (immediate persist); a re-record of the same key does not.
    expect(first.newKeys).toBe(true)
    expect(last.newKeys).toBe(false)
    expect(last.revision).toBeGreaterThan(first.revision)
    expect(intents.snapshot(workspace, 'd1')).toMatchObject({
      throughRevision: last.revision,
      objects: [{ id: 'o1', position: { x: 80, y: 90 } }],
    })
  })

  it('collapses ten thousand offline micro-moves to one final absolute placement', () => {
    for (let index = 0; index < 10_000; index += 1) {
      intents.record(workspace, 'd1', '2d', {
        objects: [{
          id: 'o1',
          position: { x: index, y: index * 2 },
          size: { width: 160, height: 90 },
        }],
      })
    }

    expect(intents.snapshot(workspace, 'd1')?.objects).toEqual([{
      id: 'o1',
      position: { x: 9_999, y: 19_998 },
      size: { width: 160, height: 90 },
      space: '2d',
    }])
  })

  it('rebases pending placements over a stale server projection', () => {
    intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 300, y: 200 }, size: { width: 160, height: 90 } }],
      groups: [{
        id: 'g1',
        position: { x: 20, y: 30 },
        size: { width: 420, height: 320 },
        autoSize: false,
      }],
      connections: [{ id: 'c1', data: { fromAnchor: 3 } }],
    })

    const staleGroups = [{
      id: 'g1', name: 'Group', color: '#888', objectIds: ['o1'], autoSize: true,
    }] as Group[]
    const staleConnections = [{
      id: 'c1', fromId: 'o1', toId: 'o2', type: 'solid', fromAnchor: 1,
    }] as Connection[]

    const rebased = intents.overlayProjection(workspace, 'd1', {
      diagrams: [diagram(10)],
      groups: staleGroups,
      connections: staleConnections,
    })

    expect(rebased.diagrams[0].layouts?.o1.position).toEqual({ x: 300, y: 200 })
    expect(rebased.diagrams[0].layouts?.g1).toEqual({
      position: { x: 20, y: 30 },
      size: { width: 420, height: 320 },
    })
    expect(rebased.groups[0].autoSize).toBe(false)
    expect(rebased.connections[0].fromAnchor).toBe(3)
  })

  it('acknowledgeWhere honours the predicate — the off-active drain must not erase model-doc records', () => {
    // The drain writes ONLY object/pure-geometry-group records into the
    // DiagramDoc; connection and autoSize-group records target the MODEL
    // documents that only the active-diagram flush writes. Forgetting them
    // here would erase the journal with the data written nowhere.
    const recorded = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 1, y: 2 }, size: { width: 160, height: 90 } }],
      groups: [
        { id: 'gGeom', position: { x: 5, y: 6 }, size: { width: 300, height: 200 } },
        { id: 'gAuto', position: { x: 7, y: 8 }, size: { width: 300, height: 200 }, autoSize: true },
      ],
      connections: [{ id: 'c1', data: { fromAnchor: 2 } }],
    })

    intents.acknowledgeWhere(
      workspace, 'd1', recorded.revision,
      (record) => record.kind === 'object'
        || (record.kind === 'group' && record.autoSize === undefined),
    )

    const snapshot = intents.snapshot(workspace, 'd1')!
    expect(snapshot.objects, 'object record acked').toEqual([])
    expect(snapshot.groups.map((g) => g.id), 'only the autoSize group survives').toEqual(['gAuto'])
    expect(snapshot.connections.map((c) => c.id), 'connection record survives').toEqual(['c1'])
    expect(intents.pendingCount(workspace)).toBe(2)
  })

  it('does not acknowledge a newer placement that arrived during a flush', () => {
    const flushing = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 20, y: 30 }, size: { width: 160, height: 90 } }],
    })
    const newer = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 90, y: 100 }, size: { width: 160, height: 90 } }],
    })

    intents.acknowledge(workspace, 'd1', flushing.revision)

    expect(intents.snapshot(workspace, 'd1')).toMatchObject({
      throughRevision: newer.revision,
      objects: [{ id: 'o1', position: { x: 90, y: 100 } }],
    })
  })

  it('adoption recency: on a key collision the WALL-CLOCK newer record wins, not the last-adopted tab', () => {
    // Revisions are per-tab counters and incomparable across tabs: without
    // the recordedAt tiebreak, registry order would decide which crashed
    // tab's geometry replays.
    const older = {
      workspaceKey: workspace, diagramId: 'd1', space: '2d' as const,
      revision: 90, recordedAt: 1_000, kind: 'object' as const, id: 'o1',
      position: { x: 1, y: 1 }, size: { width: 160, height: 90 },
    }
    const newer = {
      workspaceKey: workspace, diagramId: 'd1', space: '2d' as const,
      revision: 3, recordedAt: 2_000, kind: 'object' as const, id: 'o1',
      position: { x: 99, y: 99 }, size: { width: 160, height: 90 },
    }
    const journal = new PendingPlacementIntents()
    // Adopted newest-first, then the OLDER tab: the older must not clobber.
    journal.hydrate(workspace, [newer])
    journal.hydrate(workspace, [older])
    expect(journal.snapshot(workspace, 'd1')?.objects[0].position).toEqual({ x: 99, y: 99 })
    // And the reverse order converges to the same winner.
    const journal2 = new PendingPlacementIntents()
    journal2.hydrate(workspace, [older])
    journal2.hydrate(workspace, [newer])
    expect(journal2.snapshot(workspace, 'd1')?.objects[0].position).toEqual({ x: 99, y: 99 })
  })

  it('serializes and hydrates a crash-safe pending queue', () => {
    intents.record(workspace, 'd1', '3d', {
      objects: [{ id: 'o1', position: { x: 700, y: 500 }, size: { width: 160, height: 90 } }],
    })

    const restored = new PendingPlacementIntents()
    restored.hydrate(workspace, intents.serialize(workspace))

    expect(restored.snapshot(workspace, 'd1')).toMatchObject({
      objects: [{ id: 'o1', position: { x: 700, y: 500 } }],
    })
  })

  it('applies the bounded snapshot to a real Automerge DiagramDoc', () => {
    intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 320, y: 240 }, size: { width: 160, height: 90 } }],
    })
    intents.record(workspace, 'd1', '3d', {
      groups: [{ id: 'g1', position: { x: 50, y: 60 }, size: { width: 500, height: 400 } }],
    })
    const snapshot = intents.snapshot(workspace, 'd1')!
    const initial: DiagramDoc = {
      name: 'Diagram',
      type: 'container',
      objectIds: ['o1'],
      connectionIds: [],
      groupIds: ['g1'],
      layouts: {},
      comments: {},
      flows: {},
      checkpoints: [],
    }

    const updated = change(from(initial), (doc) => {
      applyPlacementSnapshotToDiagramDoc(doc, snapshot)
    })

    expect(updated.layouts?.o1.position).toEqual({ x: 320, y: 240 })
    expect(updated.layouts3d?.g1).toEqual({
      position: { x: 50, y: 60 },
      size: { width: 500, height: 400 },
    })
  })

  // A lower's routing is the diagram's, keyed by endpoint pair, carried by the
  // DiagramDoc alone (src/lib/diagrams/lowerRouting.ts). These pin the record
  // kind end to end: journal → snapshot → the targeted DiagramDoc write.
  it('writes lower routes into a real Automerge DiagramDoc, absolute per space', () => {
    const initial: DiagramDoc = {
      name: 'Diagram',
      type: 'context',
      objectIds: ['S', 'P'],
      connectionIds: [],
      groupIds: [],
      layouts: {},
      // An earlier write: a stale 2D waypoint the new route does not hold, and a
      // 3D twin a 2D record must not touch.
      lowerRouting: { 'S→P': { waypoints: [{ x: 1, y: 1 }], fromAnchor: 9, fromAnchor3d: 3 } },
      comments: {},
      flows: {},
      checkpoints: [],
    }
    intents.record(workspace, 'd1', '2d', {
      lowerRoutes: [
        { pair: 'S→P', routing: { fromAnchor: 4, toAnchor: 10, lockedToAnchors: true } },
        { pair: 'P→S', routing: { waypoints: [{ x: 330, y: -40 }] } },
      ],
    })
    const snapshot = intents.snapshot(workspace, 'd1')!
    expect(snapshot.connections).toEqual([])

    const updated = change(from(initial), (doc) => {
      applyPlacementSnapshotToDiagramDoc(doc, snapshot)
    })

    expect(updated.lowerRouting?.['S→P']).toEqual({ fromAnchor: 4, toAnchor: 10, lockedToAnchors: true, fromAnchor3d: 3 })
    expect(updated.lowerRouting?.['P→S']).toEqual({ waypoints: [{ x: 330, y: -40 }] })
  })

  describe('the other space of a route its first edit created', () => {
    const doc = (routes?: DiagramDoc['lowerRouting']) => from<DiagramDoc>(spreadRoutes({
      name: 'D', type: 'container', objectIds: [], connectionIds: ['c'], groupIds: [], layouts: {},
      ...(routes ? { lowerRouting: routes } : {}), comments: {}, flows: {}, checkpoints: [],
    } as unknown as DiagramDoc))
    const written = (start: ReturnType<typeof doc>) => {
      const snapshot = intents.snapshot(workspace, 'd1')!
      const next = change(start, (draft) => applyPlacementSnapshotToDiagramDoc(draft, snapshot))
      return JSON.parse(JSON.stringify(gatherRoutes(next).lowerRouting!.c))
    }
    const flat = { waypoints: [{ x: 1, y: 1 }] }
    const board = { waypoints3d: [{ x: 9, y: 9 }] }

    it('is written with it on a document that has no route', () => {
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      expect(written(doc())).toEqual({ ...flat, ...board })
    })

    it('never goes over what a colleague put there, nor into her field', () => {
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      expect(written(doc({ c: { fromAnchor: 4 } }))).toEqual({ fromAnchor: 4, ...board })
      // Hers is not here yet: the copy is in the field of this edit, and hers wins.
      const mine = change(doc(), (draft) => applyPlacementSnapshotToDiagramDoc(draft, intents.snapshot(workspace, 'd1')!))
      expect(Object.keys(mine).filter((key) => key.startsWith('route'))).toEqual(['route3d:c'])
      expect(gatherRoutes({ ...mine, 'route:c': { fromAnchor: 4 } }).lowerRouting).toMatchObject({ c: { fromAnchor: 4, ...board } })
    })

    it('stays with the record through a second edit, a reload and a projection', () => {
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: { fromAnchor3d: 2 } }] })
      const reloaded = new PendingPlacementIntents()
      reloaded.hydrate(workspace, JSON.parse(JSON.stringify(intents.serialize(workspace))))
      intents = reloaded
      expect(written(doc())).toEqual({ ...flat, fromAnchor3d: 2 })
      const overlaid = intents.overlayProjection(workspace, 'd1', { diagrams: [diagram(0)], groups: [], connections: [] })
      expect(overlaid.diagrams[0].lowerRouting).toEqual({ c: { ...flat, fromAnchor3d: 2 } })
    })

    it('stays with it after the first write, until a server holds that write', () => {
      const { revision } = intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      intents.markSentWhere(workspace, 'd1', revision, () => true, { workspace, carriers: [] })
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: { fromAnchor3d: 2 } }] })
      expect(written(doc())).toEqual({ ...flat, fromAnchor3d: 2 })
    })

    it('gives way to an edit of that space, in either order, even one that cleared it', () => {
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      const { revision } = intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: {} }] })
      expect(written(doc())).toEqual(board)
      // The 2D edit is durable first; the 3D one, replayed alone, must not undo it.
      intents.acknowledgeWhere(workspace, 'd1', revision, (record) => record.space === '2d')
      expect(written(doc())).toEqual(board)

      intents.clearWorkspace(workspace)
      intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: {} }] })
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board }] })
      expect(written(doc())).toEqual(board)
    })

    // Correctness lens, 2026-12-24: bend a line on a board already arranged,
    // Ctrl+Z, bend it in 2D. The copy frozen by that last edit was dropped for
    // the older 3D record, and the board drawn from the document moved.
    it.each(['pending', 'sent', 'sent, then a repoint'])('says what the other space is now, over that space\'s older record (%s), through a drag', async (stage) => {
      let held = doc()
      const { revision } = intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: {}, other: { fromAnchor: 1 } }] })
      if (stage !== 'pending') {
        // SENT is written: the document has it, unless a repoint opened another one.
        if (stage === 'sent') held = change(held, (draft) => applyPlacementSnapshotToDiagramDoc(draft, intents.snapshot(workspace, 'd1')!))
        intents.markSentWhere(workspace, 'd1', revision, () => true, { workspace: 'elsewhere', carriers: [] })
      }
      // Two edits are never of the same millisecond, by which records are ordered.
      await new Promise((done) => setTimeout(done, 3))
      // Each step of the drag is recorded; only the first plans the copy.
      intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: { waypoints: [{ x: 5, y: 5 }] }, other: board }] })
      intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: flat }] })
      if (stage === 'sent, then a repoint') expect(intents.requeueSent(workspace, 'here')).toEqual(['d1'])
      expect(written(held)).toEqual({ ...flat, ...board })
      const overlaid = intents.overlayProjection(workspace, 'd1', { diagrams: [diagram(0)], groups: [], connections: [] })
      expect(overlaid.diagrams[0].lowerRouting).toEqual({ c: { ...flat, ...board } })
    })

    // Correctness lens, 2026-12-24: two tabs crashed, the newer edit is adopted first.
    it.each(['newer first', 'older first'])('says what the other space is now, whatever the order the journals of two tabs are adopted in (%s)', (order) => {
      const at = (recordedAt: number, space: '2d' | '3d', rest: object) =>
        [{ workspaceKey: workspace, diagramId: 'd1', space, revision: 1, recordedAt, kind: 'lowerRoute', id: 'c', ...rest }] as SerializedPlacementIntent[]
      const tabs = [at(20, '2d', { routing: flat, other: board }), at(10, '3d', { routing: {} })]
      for (const tab of order === 'newer first' ? tabs : tabs.reverse()) intents.hydrate(workspace, tab)
      expect(written(doc())).toEqual({ ...flat, ...board })
      const overlaid = intents.overlayProjection(workspace, 'd1', { diagrams: [diagram(0)], groups: [], connections: [] })
      expect(overlaid.diagrams[0].lowerRouting).toEqual({ c: { ...flat, ...board } })
    })

    it('does not bring back the 2D route a colleague has cleared', () => {
      intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board, other: flat }] })
      expect(written(doc({ c: {} }))).toEqual(board)
    })

    // QA lens, 2026-12-24: over a SENT record of that space, the copy became an edit.
    it('never goes over a colleague\'s, once my own edit of that space is written', () => {
      const { revision } = intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: board }] })
      intents.markSentWhere(workspace, 'd1', revision, () => true, { workspace, carriers: [] })
      intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: flat, other: board }] })
      const hers = change(doc(), (draft) => { (draft as unknown as Record<string, unknown>)['route3d:c'] = { fromAnchor3d: 7 } })
      expect(written(hers)).toEqual({ ...flat, fromAnchor3d: 7 })
    })

    it.each(['pending', 'sent'])('is forgotten with the whole 3D half when the board is aligned with 2D (%s)', (stage) => {
      intents.record(workspace, 'd1', '2d', { lowerRoutes: [{ pair: 'c', routing: flat, other: board }] })
      intents.record(workspace, 'd2', '2d', { lowerRoutes: [{ pair: 'c', routing: flat, other: board }] })
      const { revision } = intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'e', routing: board, other: flat }] })
      if (stage === 'sent') intents.markSentWhere(workspace, 'd1', revision, () => true, { workspace: 'elsewhere', carriers: [] })
      intents.forgetRoutes3d(workspace, 'd1')
      // A repoint puts what was sent back: it must not bring the board back.
      if (stage === 'sent') intents.requeueSent(workspace, 'here')
      const next = change(doc(), (draft) => applyPlacementSnapshotToDiagramDoc(draft, intents.snapshot(workspace, 'd1')!))
      expect(JSON.parse(JSON.stringify(gatherRoutes(next).lowerRouting))).toEqual({ c: flat, e: flat })
      expect(intents.snapshot(workspace, 'd2')!.lowerRoutes[0].other).toEqual(board)
    })
  })

  it.each(['pending', 'sent'])('a route the store dropped is owed no more, in both spaces, on that diagram alone (%s)', (stage) => {
    const route = { lowerRoutes: [{ pair: 'c', routing: { fromAnchor: 1 } }, { pair: 'e', routing: { fromAnchor: 2 } }] }
    intents.record(workspace, 'd1', '3d', { lowerRoutes: [{ pair: 'c', routing: { fromAnchor3d: 3 } }] })
    intents.record(workspace, 'd2', '2d', route)
    const { revision } = intents.record(workspace, 'd1', '2d', route)
    if (stage === 'sent') {
      for (const id of ['d1', 'd2']) intents.markSentWhere(workspace, id, revision, () => true, { workspace: 'elsewhere', carriers: [] })
    }
    const owed = (id: string) => intents.serialize(workspace).filter((r) => r.diagramId === id).map((r) => `${r.id} ${r.space}`)

    expect(intents.forgetRoutes(workspace, 'd1', ['c'])).toBe(true)
    expect(intents.forgetRoutes(workspace, 'd1', ['c'])).toBe(false)
    // A repoint puts what was sent back: not the forgotten ones.
    if (stage === 'sent') intents.requeueSent(workspace, 'here')
    expect([owed('d1'), owed('d2')]).toEqual([['e 2d'], ['c 2d', 'e 2d']])
  })

  it('overlays pending lower routes on a projected diagram, which rebuilds it from a stale doc', () => {
    intents.record(workspace, 'd1', '3d', {
      lowerRoutes: [{ pair: 'S→P', routing: { fromAnchor3d: 1, waypoints3d: [] } }],
    })
    const stale: Diagram = { ...diagram(0), lowerRouting: { 'S→P': { fromAnchor: 4, fromAnchor3d: 7, toAnchor3d: 2 } } }

    const rebased = intents.overlayProjection(workspace, 'd1', { diagrams: [stale], groups: [], connections: [] })

    expect(rebased.diagrams[0].lowerRouting?.['S→P']).toEqual({ fromAnchor: 4, fromAnchor3d: 1, waypoints3d: [] })
  })

  it('serializes and hydrates lower routes', () => {
    intents.record(workspace, 'd1', '2d', {
      lowerRoutes: [{ pair: 'S→P', routing: { waypoints: [{ x: 5, y: 6 }], shape: 'straight' } }],
    })
    const restored = new PendingPlacementIntents()
    restored.hydrate(workspace, JSON.parse(JSON.stringify(intents.serialize(workspace))))
    expect(restored.snapshot(workspace, 'd1')?.lowerRoutes).toEqual([
      { pair: 'S→P', routing: { waypoints: [{ x: 5, y: 6 }], shape: 'straight' }, space: '2d' },
    ])
  })

  it('the off-active drain\'s predicate retires DiagramDoc records (lower routes included) and spares model-doc ones', () => {
    const recorded = intents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 1, y: 2 }, size: { width: 160, height: 90 } }],
      groups: [
        { id: 'gGeom', position: { x: 5, y: 6 }, size: { width: 300, height: 200 } },
        { id: 'gAuto', position: { x: 7, y: 8 }, size: { width: 300, height: 200 }, autoSize: true },
      ],
      connections: [{ id: 'c1', data: { fromAnchor: 2 } }],
      lowerRoutes: [{ pair: 'S→P', routing: { fromAnchor: 4 } }],
    })

    intents.acknowledgeWhere(workspace, 'd1', recorded.revision, isDiagramDocPlacementRecord)

    const snapshot = intents.snapshot(workspace, 'd1')!
    expect(snapshot.objects).toEqual([])
    expect(snapshot.lowerRoutes).toEqual([])
    expect(snapshot.groups.map((g) => g.id)).toEqual(['gAuto'])
    expect(snapshot.connections.map((c) => c.id)).toEqual(['c1'])
  })

  it('persists, restores and clears the singleton crash-recovery journal', async () => {
    const store = createMemoryKvStore()
    pendingPlacementIntents.clearWorkspace(workspace)
    pendingPlacementIntents.record(workspace, 'd1', '2d', {
      objects: [{ id: 'o1', position: { x: 444, y: 555 }, size: { width: 160, height: 90 } }],
    })
    await persistPlacementIntents(store, workspace)

    pendingPlacementIntents.clearWorkspace(workspace)
    await hydratePlacementIntents(store, workspace)
    const restored = pendingPlacementIntents.snapshot(workspace, 'd1')!
    expect(restored.objects[0].position).toEqual({ x: 444, y: 555 })

    pendingPlacementIntents.acknowledge(workspace, 'd1', restored.throughRevision)
    await persistPlacementIntents(store, workspace)
    pendingPlacementIntents.clearWorkspace(workspace)
    await hydratePlacementIntents(store, workspace)
    expect(pendingPlacementIntents.hasPending(workspace)).toBe(false)
  })

  it('persists the latest intent at maxWait during continuous pointer updates', async () => {
    vi.useFakeTimers()
    const store = createMemoryKvStore()
    const setSpy = vi.spyOn(store, 'set')

    for (let index = 0; index < 20; index += 1) {
      pendingPlacementIntents.record(workspace, 'd1', '3d', {
        objects: [{
          id: 'o1',
          position: { x: index, y: index },
          size: { width: 160, height: 90 },
        }],
      })
      schedulePersistPlacementIntents(store, workspace, 50)
      await vi.advanceTimersByTimeAsync(25)
    }

    expect(setSpy).toHaveBeenCalledTimes(1)
    // v2 (phase B): per-TAB key — the shared v1 key let a clean sibling tab
    // overwrite or delete the journal of the tab that still needed it.
    expect(await store.get(`pending-placement-intents:v2:tab:${entityIntentTabId}`)).toBeDefined()
  })

  it('v2 storage: a clean sibling tab persisting cannot erase THIS tab\'s journal (the v1 defect)', async () => {
    const store = createMemoryKvStore()
    const ws = `${workspace}:sibling`
    // Simulate the crashed/busy tab's on-disk journal under a FOREIGN tab key.
    const foreign = [{
      workspaceKey: ws, diagramId: 'd1', space: '2d' as const, revision: 7,
      kind: 'object' as const, id: 'o1',
      position: { x: 11, y: 22 }, size: { width: 160, height: 90 },
    }]
    await store.set('pending-placement-intents:v2:tab:busy-tab', foreign)
    await store.set('pending-placement-intents:v2:tabs', ['busy-tab'])
    // THIS tab has nothing pending and persists — under v1 this DELETED the
    // shared key, erasing the busy tab's pending placements from disk.
    await persistPlacementIntents(store, ws)
    expect(await store.get('pending-placement-intents:v2:tab:busy-tab')).toEqual(foreign)
    expect(await store.get<string[]>('pending-placement-intents:v2:tabs')).toContain('busy-tab')
  })

  it('adopts the LEGACY v1 single-key journal at hydration and empties it conditionally', async () => {
    const store = createMemoryKvStore()
    const ws = `${workspace}:v1-adopt`
    pendingPlacementIntents.clearWorkspace(ws)
    await store.set('pending-placement-intents:v1', [{
      workspaceKey: ws, diagramId: 'd9', space: '2d' as const, revision: 3,
      kind: 'object' as const, id: 'oL',
      position: { x: 640, y: 480 }, size: { width: 160, height: 90 },
    }])
    await hydratePlacementIntents(store, ws)
    expect(pendingPlacementIntents.snapshot(ws, 'd9')?.objects[0].position).toEqual({ x: 640, y: 480 })
    // Re-homed under our v2 tab key; the v1 key emptied (conditional update).
    expect(await store.get(`pending-placement-intents:v2:tab:${entityIntentTabId}`)).toHaveLength(1)
    expect(await store.get('pending-placement-intents:v1')).toEqual([])
    pendingPlacementIntents.clearWorkspace(ws)
    await persistPlacementIntents(store, ws)
  })
})

// SENT: the DiagramDoc was flushed locally, the server has not said so. A
// repoint must be able to put a drag back — measured 2026-10-31 (architect
// lens): offline geometry of an EXISTING diagram otherwise reached nobody.
describe('PendingPlacementIntents — the SENT stage', () => {
  const V1 = 'default/V1'
  const V2 = 'default/V2'
  const doc = { documentId: 'diagram-doc', heads: ['h1'] }
  const drag = (x: number) => ({ objects: [{ id: 'o1', position: { x, y: 0 }, size: { width: 10, height: 10 } }] })

  it('markSentWhere takes records out of everything a boot drains, counts or projects, and keeps them on disk', () => {
    const intents = new PendingPlacementIntents()
    intents.record(workspace, 'd1', '2d', drag(5))
    intents.markSentWhere(workspace, 'd1', intents.revisionNow, () => true, { workspace: V1, carriers: [doc] })
    expect(intents.hasPending(workspace)).toBe(false)
    expect(intents.pendingCount(workspace)).toBe(0)
    expect(intents.snapshot(workspace, 'd1')).toBeUndefined()
    expect(intents.sentCount(workspace)).toBe(1)
    const reloaded = new PendingPlacementIntents()
    reloaded.hydrate(workspace, intents.serialize(workspace))
    expect(reloaded.hasPending(workspace)).toBe(false)
    expect(reloaded.sentCount(workspace)).toBe(1)
  })

  it('a new drag supersedes the SENT copy; an outright acknowledge (diagram gone) removes it', () => {
    const intents = new PendingPlacementIntents()
    intents.record(workspace, 'd1', '2d', drag(5))
    intents.markSentWhere(workspace, 'd1', intents.revisionNow, () => true, { workspace: V1, carriers: [doc] })
    intents.record(workspace, 'd1', '2d', drag(9))
    expect(intents.sentCount(workspace)).toBe(0)
    expect(intents.snapshot(workspace, 'd1')?.objects[0].position.x).toBe(9)
    intents.markSentWhere(workspace, 'd1', intents.revisionNow, () => true, { workspace: V1, carriers: [doc] })
    intents.acknowledge(workspace, 'd1', intents.revisionNow)
    expect(intents.sentCount(workspace)).toBe(0)
    expect(intents.requeueSent(workspace, V2)).toEqual([])
  })

  it('requeueSent puts another workspace\'s records back for the same diagram id; release needs a proof made before the ask', () => {
    const intents = new PendingPlacementIntents()
    intents.record(workspace, 'd1', '2d', drag(5))
    intents.markSentWhere(workspace, 'd1', intents.revisionNow, () => true, { workspace: V1, carriers: [doc] })
    intents.record(workspace, 'd2', '2d', drag(7))
    intents.markSentWhere(workspace, 'd2', intents.revisionNow, () => true, { workspace: V2, carriers: [doc] })
    expect(intents.requeueSent(workspace, V2)).toEqual(['d1'])
    expect(intents.snapshot(workspace, 'd1')?.objects[0].position.x).toBe(5)
    // d2 is V2's own: released only by an answer whose ask came after its mark.
    expect(intents.releaseSent(workspace, V2, () => true, 0)).toBe(0)
    expect(intents.releaseSent(workspace, V2, () => true, intents.sentSequenceNow)).toBe(1)
  })
})
