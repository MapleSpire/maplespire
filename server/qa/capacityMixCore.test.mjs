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

// the capacity harness (2): the mixed-operation fleet's pure half. The mutations run on REAL
// Automerge documents, because a mutation that Automerge refuses (re-assigning
// an existing object, a list method a proxy does not have) is a run that
// offers nothing — and nothing in a plain-object fake would say so.

import test from 'node:test'
import assert from 'node:assert/strict'
import * as A from '@automerge/automerge'

import {
  applyDiagramOp,
  applyOverlayOp,
  applyRegistryOp,
  createPeerOpState,
  diagramForPeer,
  diagramHolders,
  diagramsHeldBy,
  evaluateMixFleet,
  evaluateMixSeedFreshness,
  evaluateMultiDocConvergence,
  evaluateOpMixOffered,
  evaluateOpSampleLoss,
  expectedOpSamples,
  isObserverPeer,
  MIN_OFFERED_RATIO,
  nextStep,
  OP_TYPE_NAMES,
  OP_TYPES,
  opCycle,
  opForEmit,
  opMarkerKind,
  opTypeOfKind,
  parseDiagramSet,
  parseObservers,
  parseOpMix,
  peerObjectPool,
  plannedOpCounts,
  poolOpHistograms,
  sumFlat,
  sumNested,
} from './capacityMixCore.mjs'
import { appendOverlayBatchId } from './loadUsersCore.mjs'
import { buildGoalDiagramDoc } from './diagramSeed.mjs'
import { createLatencyHistogram, decodeEmitMarker, encodeEmitMarker, mergeLatencyHistograms, recordLatency, summarizeHistogram } from './diagramPeersCore.mjs'

test('there are exactly ten types, each with one target document', () => {
  assert.equal(OP_TYPES.length, 10)
  assert.equal(new Set(OP_TYPE_NAMES).size, 10)
  for (const entry of OP_TYPES) assert.ok(['diagram', 'objectHead', 'connectionHead', 'registry'].includes(entry.target))
  assert.equal(MIN_OFFERED_RATIO, 0.9)
})

test('the marker kind round-trips through the bench marker and never collides with the load kind', () => {
  for (const type of OP_TYPE_NAMES) {
    const decoded = decodeEmitMarker(encodeEmitMarker({ runId: 'r', emittedAt: 5, kind: opMarkerKind(type) }), 'r')
    assert.equal(opTypeOfKind(decoded.kind), type)
  }
  assert.equal(opTypeOfKind('e'), null)
  assert.equal(opTypeOfKind('c'), null)
  assert.equal(opTypeOfKind('o:shape.teleport'), null)
  assert.throws(() => opMarkerKind('shape.teleport'))
})

test('the mix parser refuses what it cannot run exactly', () => {
  assert.equal(parseOpMix('all').length, 10)
  assert.deepEqual(parseOpMix('shape.move:3,object.rename'), [{ type: 'shape.move', weight: 3 }, { type: 'object.rename', weight: 1 }])
  assert.throws(() => parseOpMix(''))
  assert.throws(() => parseOpMix(undefined))
  assert.throws(() => parseOpMix('shape.teleport'))
  assert.throws(() => parseOpMix('shape.move:0'))
  assert.throws(() => parseOpMix('shape.move:1.5'))
  assert.throws(() => parseOpMix('shape.move,shape.move'))
})

test('the cycle spreads weights and keeps every creation before its removal', () => {
  const cycle = opCycle(parseOpMix('shape.move:3,shape.add,shape.remove'))
  assert.equal(cycle.length, 5)
  assert.equal(cycle.filter((t) => t === 'shape.move').length, 3)
  assert.ok(cycle.indexOf('shape.add') < cycle.indexOf('shape.remove'))
  assert.notDeepEqual(cycle.slice(0, 3), ['shape.move', 'shape.move', 'shape.move'], 'a weight is spread, not bunched')
  const all = opCycle(parseOpMix('all'))
  assert.deepEqual(all, OP_TYPE_NAMES, 'equal weights run the types in their declared order')
  assert.equal(opForEmit(all, 13), all[3])
  assert.throws(() => opForEmit([], 0))
})

test('the plan counts the schedule, and the offered gate voids below 90 % and on a zero plan', () => {
  const cycle = opCycle(parseOpMix('all'))
  const planned = plannedOpCounts(cycle, [12, 12, 11])
  assert.equal(planned['shape.move'], 6)
  assert.equal(planned['flow.edit'], 3)
  assert.equal(Object.values(planned).reduce((a, b) => a + b, 0), 35)

  const ok = evaluateOpMixOffered({ planned: { a: 10, b: 10 }, offered: { a: 10, b: 9 } })
  assert.equal(ok.ok, true, '9/10 is exactly 90 %')
  const short = evaluateOpMixOffered({ planned: { a: 10, b: 10 }, offered: { a: 10, b: 8 } })
  assert.equal(short.ok, false)
  assert.match(short.voids[0], /b offered 8 of 10/)
  const zero = evaluateOpMixOffered({ planned: { a: 10, b: 0 }, offered: { a: 10, b: 0 } })
  assert.equal(zero.ok, false)
  assert.match(zero.voids[0], /planned it zero times/)
  assert.equal(evaluateOpMixOffered({ planned: {}, offered: {} }).ok, false)
  assert.equal(evaluateOpMixOffered({ planned: { a: 10 }, offered: { a: 9 } }, ).ok, true)
  assert.equal(evaluateOpMixOffered({ planned: { a: 10 }, offered: { a: 9 }, minRatio: 0.95 }).ok, false)
})

test('the diagram set is a count or a list, and the assignment is the same in every worker', () => {
  assert.deepEqual(parseDiagramSet('3', { prefix: 'cap' }).ids, ['cap-0', 'cap-1', 'cap-2'])
  assert.deepEqual(parseDiagramSet('a, b').ids, ['a', 'b'])
  assert.throws(() => parseDiagramSet('0'))
  assert.throws(() => parseDiagramSet(''))
  assert.throws(() => parseDiagramSet('a,a'))
  const ids = ['d0', 'd1', 'd2']
  assert.equal(diagramForPeer(4, ids), 'd1')
  assert.deepEqual(diagramHolders(10, ids), { d0: 4, d1: 3, d2: 3 })
})

test('expected samples: a diagram op is seen by its other holders, an overlay op by every other peer', () => {
  const expected = expectedOpSamples(
    { 'shape.move': { d0: 5, d1: 2 }, 'object.rename': { objectHead: 4 }, 'diagram.lifecycle': { registry: 1 } },
    { totalPeers: 10, diagramIds: ['d0', 'd1', 'd2'] },
  )
  assert.equal(expected['shape.move'], 5 * 3 + 2 * 2)
  assert.equal(expected['object.rename'], 4 * 9)
  assert.equal(expected['diagram.lifecycle'], 9)
  const loss = evaluateOpSampleLoss({ expected: { a: 100, b: 100, c: 0 }, observed: { a: 98, b: 97, c: 0 } })
  assert.equal(loss.ok, false)
  assert.deepEqual(loss.rows.map((r) => r.ok), [true, false, true])
  assert.equal(evaluateOpSampleLoss({ expected: { c: 0 }, observed: { c: 1 } }).ok, false)
})

test('per-document convergence: equal sets pass, two sets fail, a missing set is void', () => {
  const worker = (index, documents) => ({ workerIndex: index, convergence: { documents } })
  const doc = (id, heads, stable = true) => ({ documentId: id, documentKey: id, headSet: heads, stable })
  assert.equal(evaluateMultiDocConvergence([worker(0, [doc('x', ['h1'])]), worker(1, [doc('x', ['h1']), doc('y', ['h2'])])]).verdict, 'converged')
  const diverged = evaluateMultiDocConvergence([worker(0, [doc('x', ['h1'])]), worker(1, [doc('x', ['h9'])])])
  assert.equal(diverged.verdict, 'diverged')
  assert.equal(evaluateMultiDocConvergence([worker(0, [doc('x', ['h1'], false)])]).verdict, 'unobserved')
  assert.equal(evaluateMultiDocConvergence([worker(0, [])]).verdict, 'unobserved')
  assert.equal(evaluateMultiDocConvergence([]).verdict, 'unobserved')
})

const ctxFor = (n, extra = {}) => ({ peerTag: 'p7', n, now: '2026-12-08T00:00:00.000Z', objectPool: ['t1-obj-0', 't1-obj-1', 't1-obj-2'], diagramId: 'd0', actorLabel: 'bench', batchId: `b-${n}`, ...extra })

test('every diagram operation is a valid Automerge change, and the composite types cycle through their steps', () => {
  let doc = A.from(buildGoalDiagramDoc({ shapes: 3, connections: 0 }))
  const state = createPeerOpState()
  const run = (type, n) => {
    let result
    doc = A.change(doc, (d) => { result = applyDiagramOp(type, d, ctxFor(n), state) })
    return result
  }
  assert.equal(run('shape.move', 0).applied, true)
  assert.equal(doc.layouts['t1-obj-0'].position.x, 1)
  assert.equal(run('shape.remove', 1).applied, false, 'nothing of its own to remove yet: NOT offered')
  const added = run('shape.add', 2)
  assert.equal(added.applied, true)
  assert.ok(doc.objectIds.includes(added.id))
  assert.equal(run('shape.remove', 3).applied, true)
  assert.ok(!doc.objectIds.includes(added.id))
  assert.equal(doc.layouts[added.id], undefined)

  assert.equal(run('comment.thread', 4).step, 'comment')
  assert.equal(run('comment.thread', 5).step, 'reply')
  assert.equal(run('comment.thread', 6).step, 'comment')
  const comments = Object.values(doc.comments)
  assert.equal(comments.length, 2)
  assert.equal(comments.reduce((sum, c) => sum + c.replies.length, 0), 1)

  assert.equal(run('flow.edit', 7).step, 'createFlow')
  assert.equal(run('flow.edit', 8).step, 'editStep')
  assert.equal(Object.values(doc.flows)[0].steps[0].title, 'edited 8')
  assert.throws(() => A.change(doc, (d) => applyDiagramOp('object.rename', d, ctxFor(9), state)))
})

test('overlay operations write the head and its batch id; a delete removes only the peer\'s own connection', () => {
  let head = A.from({ objects: {}, writeBatchIds: [] })
  const state = createPeerOpState()
  head = A.change(head, (h) => { assert.equal(applyOverlayOp('object.rename', h, ctxFor(0), state, appendOverlayBatchId).applied, true) })
  head = A.change(head, (h) => { assert.equal(applyOverlayOp('object.describe', h, ctxFor(3), state, appendOverlayBatchId).applied, true) })
  assert.equal(head.objects['t1-obj-0'].name, 't1-obj-0 r0')
  assert.equal(head.objects['t1-obj-0'].description, 'capacity description 3')
  assert.deepEqual([...head.writeBatchIds], ['b-0', 'b-3'])

  let connections = A.from({ connections: {} })
  connections = A.change(connections, (h) => { assert.equal(applyOverlayOp('connection.delete', h, ctxFor(0), state, appendOverlayBatchId).applied, false) })
  connections = A.change(connections, (h) => { assert.equal(applyOverlayOp('connection.create', h, ctxFor(1), state, appendOverlayBatchId).applied, true) })
  assert.equal(Object.keys(connections.connections).length, 1)
  assert.deepEqual([...connections.writeBatchIds], ['b-1'], 'a head born without the list gets one, as the client does')
  connections = A.change(connections, (h) => { assert.equal(applyOverlayOp('connection.delete', h, ctxFor(2), state, appendOverlayBatchId).applied, true) })
  assert.equal(Object.keys(connections.connections).length, 0)

  // A monolithic model document is not a head: nothing is offered.
  let monolith = A.from({ model: { objects: {} } })
  monolith = A.change(monolith, (h) => { assert.equal(applyOverlayOp('object.rename', h, ctxFor(0), state, appendOverlayBatchId).applied, false) })
})

test('the diagram lifecycle creates, renames, deletes — and cannot create without a document', () => {
  let shard = A.from({ diagrams: {} })
  const state = createPeerOpState()
  shard = A.change(shard, (s) => { assert.equal(applyRegistryOp(s, ctxFor(0), state).applied, false) })
  assert.equal(nextStep('diagram.lifecycle', state), 'create')
  shard = A.change(shard, (s) => { assert.equal(applyRegistryOp(s, ctxFor(1, { newDiagramDocUrl: 'automerge:abc' }), state).step, 'create') })
  const [id] = Object.keys(shard.diagrams)
  assert.equal(shard.diagrams[id].docUrl, 'automerge:abc')
  shard = A.change(shard, (s) => { assert.equal(applyRegistryOp(s, ctxFor(2), state).step, 'rename') })
  assert.match(shard.diagrams[id].name, /renamed/)
  shard = A.change(shard, (s) => { assert.equal(applyRegistryOp(s, ctxFor(3), state).step, 'delete') })
  assert.equal(shard.diagrams[id], undefined)
  assert.equal(nextStep('diagram.lifecycle', state), 'create')
})

test('mix freshness: every diagram witnessed, and none grown past the gate', () => {
  const ids = ['d0', 'd1']
  assert.equal(evaluateMixSeedFreshness([{ diagramId: 'd0', changes: 1 }, { diagramId: 'd1', changes: 1 }], { diagramIds: ids, expectedChanges: 1 }).verdict, 'fresh')
  assert.equal(evaluateMixSeedFreshness([{ diagramId: 'd0', changes: 1 }], { diagramIds: ids }).verdict, 'unobserved')
  const grown = evaluateMixSeedFreshness([{ diagramId: 'd0', changes: 1 }, { diagramId: 'd1', changes: 40 }], { diagramIds: ids, expectedChanges: 1 })
  assert.equal(grown.verdict, 'grown')
  assert.equal(evaluateMixSeedFreshness([{ diagramId: 'd0', changes: 9 }, { diagramId: 'd1', changes: 9 }], { diagramIds: ids }).verdict, 'ungated')
})

test('the fleet verdict on a mixed run: green control, then each way it voids or fails', () => {
  const h = (n) => { const x = createLatencyHistogram(); for (let i = 0; i < n; i += 1) recordLatency(x, 10); return x }
  // Two peers, one per worker, one diagram each; every op seen by the other
  // peer for overlay/registry types, by nobody for diagram types (one holder).
  const worker = (index, overrides = {}) => ({
    workerIndex: index,
    opPlanned: { 'object.rename': 5, 'shape.move': 5 },
    opOffered: { 'object.rename': 5, 'shape.move': 5 },
    opEmittedByDocument: { 'object.rename': { objectHead: 5 }, 'shape.move': { [`d${index}`]: 5 } },
    opReceived: { 'object.rename': 5 },
    opHistograms: { 'object.rename': h(5) },
    seedFreshness: [{ diagramId: `d${index}`, changes: 1 }],
    convergence: { documents: [{ documentId: 'head', documentKey: 'objectHead', headSet: ['h'], stable: true }] },
    ...overrides,
  })
  // Without an observer the diagram type has NO receiver: 0 expected, 0
  // observed is nothing measured, and the run is VOID (it used to pass).
  const alone = evaluateMixFleet([worker(0), worker(1)], { totalPeers: 2, diagramIds: ['d0', 'd1'], expectedChanges: 1, mergeLatencyHistograms, summarizeHistogram })
  assert.equal(alone.expected['shape.move'], 0)
  assert.ok(alone.voids.some((v) => /shape.move planned but no peer could receive/.test(v)))
  // The green control: a third peer observes every diagram and both heads.
  const observer = {
    workerIndex: 2, opPlanned: {}, opOffered: {}, opEmittedByDocument: {},
    opReceived: { 'object.rename': 10, 'shape.move': 10 },
    opHistograms: { 'object.rename': h(10), 'shape.move': h(10) },
    seedFreshness: [{ diagramId: 'd0', changes: 1 }, { diagramId: 'd1', changes: 1 }],
    convergence: { documents: [{ documentId: 'head', documentKey: 'objectHead', headSet: ['h'], stable: true }] },
  }
  const options = { totalPeers: 3, observers: 1, diagramIds: ['d0', 'd1'], expectedChanges: 1, mergeLatencyHistograms, summarizeHistogram }
  const green = evaluateMixFleet([worker(0), worker(1), observer], options)
  assert.deepEqual(green.voids, [])
  assert.deepEqual(green.failures, [])
  assert.equal(green.expected['object.rename'], 20)
  assert.equal(green.expected['shape.move'], 10)
  assert.equal(green.pooled.count, 30)
  // a type expected but with an empty histogram VOIDs (QA Mu7)
  const silent = evaluateMixFleet([worker(0), worker(1), { ...observer, opHistograms: { 'object.rename': h(10) } }], options)
  assert.ok(silent.voids.some((v) => /no latency sample for shape.move/.test(v)))

  const short = evaluateMixFleet([worker(0, { opOffered: { 'object.rename': 5, 'shape.move': 3 } }), worker(1), observer], options)
  assert.ok(short.voids.some((v) => /shape.move offered 8 of 10/.test(v)))
  const lossy = evaluateMixFleet([worker(0, { opReceived: { 'object.rename': 3 }, opHistograms: { 'object.rename': h(3) } }), worker(1), observer], options)
  assert.ok(lossy.voids.some((v) => /object.rename sample loss/.test(v)))
  const diverged = evaluateMixFleet([worker(0), worker(1, { convergence: { documents: [{ documentId: 'head', documentKey: 'objectHead', headSet: ['other'], stable: true }] } }), observer], options)
  assert.equal(diverged.failures.length, 1)
  const stale = evaluateMixFleet([worker(0, { seedFreshness: [{ diagramId: 'd0', changes: 7 }] }), worker(1), { ...observer, seedFreshness: [{ diagramId: 'd0', changes: 7 }, { diagramId: 'd1', changes: 1 }] }], options)
  assert.ok(stale.voids.some((v) => /already carried/.test(v)))
})

test('pooling and summing across workers', () => {
  const h = (values) => values.reduce((acc, v) => recordLatency(acc, v), createLatencyHistogram())
  const pooled = poolOpHistograms([{ opHistograms: { a: h([1, 2]) } }, { opHistograms: { a: h([3]), b: h([4]) } }, {}], mergeLatencyHistograms)
  assert.equal(pooled.a.count, 3)
  assert.equal(pooled.b.count, 1)
  assert.deepEqual(sumFlat([{ a: 1 }, { a: 2, b: 1 }]), { a: 3, b: 1 })
  assert.deepEqual(sumNested([{ a: { x: 1 } }, { a: { x: 2, y: 1 } }]), { a: { x: 3, y: 1 } })
})

test("observers: the last indices hold but never emit, and at least one peer must emit", () => {
  assert.equal(parseObservers(undefined, 5), 0)
  assert.equal(parseObservers("1", 5), 1)
  assert.throws(() => parseObservers("5", 5), /leaves no emitting peer/)
  assert.throws(() => parseObservers("-1", 5), /non-negative integer/)
  assert.throws(() => parseObservers("1.5", 5), /non-negative integer/)
  const flags = [0, 1, 2, 3, 4].map((index) => isObserverPeer(index, { totalPeers: 5, observers: 2 }))
  assert.deepEqual(flags, [false, false, false, true, true])
  assert.deepEqual([0, 1].map((index) => isObserverPeer(index, { totalPeers: 2, observers: 0 })), [false, false])
  // One editor and one observer on one diagram: the editor change is expected
  // once, at the observer, so latency "seen by another client" exists.
  assert.deepEqual(expectedOpSamples({ "shape.move": { d: 4 } }, { totalPeers: 2, diagramIds: ["d"] }), { "shape.move": 4 })
})

test("a diagram set larger than the fleet: freshness is owed for the held diagrams only", () => {
  const ids = ["a", "b", "c", "d"]
  assert.deepEqual(diagramHolders(2, ids), { a: 1, b: 1, c: 0, d: 0 })
  const report = (workerIndex, diagramId) => ({
    workerIndex, opPlanned: {}, opOffered: {}, opEmittedByDocument: {}, opReceived: {},
    seedFreshness: [{ peer: workerIndex, diagramId, changes: 1, ops: 1 }],
    convergence: { documents: [{ documentKey: diagramId, documentId: diagramId, headSet: ["h"], stable: true }] },
  })
  const verdict = evaluateMixFleet([report(0, "a"), report(1, "b")], {
    totalPeers: 2, diagramIds: ids, expectedChanges: 1, mergeLatencyHistograms, summarizeHistogram,
  })
  assert.equal(verdict.freshness.ok, true)
  assert.equal(verdict.freshness.held, 2)
  assert.equal(verdict.freshness.unheld, 2)
  // and a held diagram with no witness still voids
  const missing = evaluateMixFleet([report(0, "a")], {
    totalPeers: 2, diagramIds: ids, expectedChanges: 1, mergeLatencyHistograms, summarizeHistogram,
  })
  assert.equal(missing.freshness.ok, false)
})

test("observers hold every diagram; disjoint pools split among the EMITTERS only", () => {
  const ids = ["d0", "d1"]
  assert.deepEqual(diagramHolders(5, ids, 1), { d0: 3, d1: 3 })
  assert.deepEqual(diagramsHeldBy(4, { totalPeers: 5, diagramIds: ids, observers: 1 }), ids)
  assert.deepEqual(diagramsHeldBy(1, { totalPeers: 5, diagramIds: ids, observers: 1 }), ["d1"])
  const objects = Array.from({ length: 10 }, (_, i) => "o" + i)
  const shared = [0, 2].map((g) => peerObjectPool(objects, { globalIndex: g, totalPeers: 5, diagramIds: ids, observers: 1, contention: "shared", sharedWidth: 3 }).pool)
  assert.deepEqual(shared[0], shared[1])
  // d0 has emitters 0 and 2: disjoint halves of 5
  const a = peerObjectPool(objects, { globalIndex: 0, totalPeers: 5, diagramIds: ids, observers: 1, contention: "disjoint" })
  const b = peerObjectPool(objects, { globalIndex: 2, totalPeers: 5, diagramIds: ids, observers: 1, contention: "disjoint" })
  assert.equal(a.pool.length, 5)
  assert.equal(a.pool.filter((id) => b.pool.includes(id)).length, 0)
  assert.equal(a.overlap, false)
  // never fewer than two objects: a connection needs two ends
  const tight = peerObjectPool(["x", "y", "z"], { globalIndex: 0, totalPeers: 3, diagramIds: ["d"], contention: "disjoint" })
  assert.equal(tight.pool.length, 2)
  assert.equal(tight.overlap, true)
  assert.throws(() => peerObjectPool(objects, { globalIndex: 0, totalPeers: 2, diagramIds: ids, contention: "bogus" }), /shared or disjoint/)
})

test("freshness reads the EARLIEST attach of a diagram (QA Mu16)", () => {
  const verdict = evaluateMixSeedFreshness([{ diagramId: "d", changes: 1 }, { diagramId: "d", changes: 9 }], { diagramIds: ["d"], expectedChanges: 1 })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.changesAtAttach.d, 1)
})
