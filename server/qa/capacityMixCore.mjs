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
 * the capacity harness (2) — the MIXED-OPERATION diagram fleet, its pure half.
 *
 * The diagram bench used to write ONE thing (`layouts[id].position`) on ONE
 * DiagramDoc. the capacity bench §(1) asks for a mix of the operations a user actually does,
 * over SEVERAL diagrams of one version. This module owns everything about that
 * mix that does not need a socket: the ten operation types, the schedule, the
 * plan the run is judged against, the per-type marker, the document mutations
 * themselves (applied to plain Automerge documents in the tests), and the
 * verdicts the fleet reads.
 *
 * THE TEN TYPES. the capacity bench §(1) lists, separated by semicolons: "déplacement, ajout
 * et retrait de forme ; renommage et description d'objet (tête d'overlay
 * suivie) ; création et suppression de connexion ; création, renommage et
 * suppression de diagramme ; commentaire et réponse ; création de flow et
 * édition d'étape" — fourteen verbs. the capacity harness's exit says "les 10 types de the capacity bench".
 * The reading used here, published in every report as `OP_TYPE_READING`:
 * the verbs whose write lands on a DIFFERENT field or document are separate
 * types, and the verbs that are steps of ONE object's life (a diagram created,
 * renamed, deleted; a comment and its reply; a flow and its step) are one type
 * that cycles through its steps — a reply cannot exist before its comment, nor
 * a step edit before its flow. That gives exactly ten, each with a marker and
 * a histogram, and each composite type publishes how many of each step it did.
 *
 * THE MARKER. Every operation is ONE marked change on ONE document. The kind is
 * `o:<type>`, so a receiver attributes the latency to the type without reading
 * the document, and the old load kind `e` cannot be mistaken for one.
 *
 * THE OVERLAY HEAD IS FOLLOWED, not fixed: object and connection operations go
 * to `ModelMeta.editsObjectShardUrl` / `editsConnectionShardUrl` as it reads AT
 * THE MOMENT OF THE WRITE (the worker re-reads the live ModelMeta handle before
 * each overlay op) — the browser's `planOverlayWriteHeads` contract, and the
 * reason `verify-sync-cell-load-soak.mjs` grew `SYNC_LOAD_FOLLOW_WRITE_HEAD`.
 * Every head a run wrote into is published (`writeHeadLedger`).
 */

export const OP_MARKER_KIND_PREFIX = 'o:'

/** Which document each type writes. */
export const OP_TYPES = Object.freeze([
  { type: 'shape.move', target: 'diagram', steps: ['move'] },
  { type: 'shape.add', target: 'diagram', steps: ['add'] },
  { type: 'shape.remove', target: 'diagram', steps: ['remove'] },
  { type: 'object.rename', target: 'objectHead', steps: ['rename'] },
  { type: 'object.describe', target: 'objectHead', steps: ['describe'] },
  { type: 'connection.create', target: 'connectionHead', steps: ['create'] },
  { type: 'connection.delete', target: 'connectionHead', steps: ['delete'] },
  { type: 'diagram.lifecycle', target: 'registry', steps: ['create', 'rename', 'delete'] },
  { type: 'comment.thread', target: 'diagram', steps: ['comment', 'reply'] },
  { type: 'flow.edit', target: 'diagram', steps: ['createFlow', 'editStep'] },
])

export const OP_TYPE_NAMES = Object.freeze(OP_TYPES.map((entry) => entry.type))

export const OP_TYPE_READING = 'The capacity plan names fourteen verbs; this harness counts ten types: a verb writing a different field or document is its own type, and the successive steps of one object\'s life (diagram create/rename/delete, comment/reply, flow/step edit) are one type cycling through them'

export const MIN_OFFERED_RATIO = 0.9

export function opMarkerKind(type) {
  if (!OP_TYPE_NAMES.includes(type)) throw new Error(`unknown operation type ${type}`)
  return `${OP_MARKER_KIND_PREFIX}${type}`
}

/** The type a marker kind names, or null when it is not an operation marker. */
export function opTypeOfKind(kind) {
  if (typeof kind !== 'string' || !kind.startsWith(OP_MARKER_KIND_PREFIX)) return null
  const type = kind.slice(OP_MARKER_KIND_PREFIX.length)
  return OP_TYPE_NAMES.includes(type) ? type : null
}

/**
 * `DIAGRAM_PEER_OPS`: `all` (every type, weight 1), or `type:weight,...`.
 * Unknown names, non-positive or non-integer weights THROW: a typo'd mix that
 * silently ran a smaller one would be judged against a plan nobody asked for.
 * Returns the mix in OP_TYPES order, zero-weight types omitted.
 */
export function parseOpMix(raw) {
  const value = String(raw ?? '').trim()
  if (value === '' ) throw new Error('DIAGRAM_PEER_OPS is empty: name the mix (all, or type:weight,...)')
  if (value === 'all') return OP_TYPE_NAMES.map((type) => ({ type, weight: 1 }))
  const weights = new Map()
  for (const part of value.split(',')) {
    const [name, rawWeight = '1'] = part.split(':').map((s) => s.trim())
    if (!OP_TYPE_NAMES.includes(name)) throw new Error(`DIAGRAM_PEER_OPS names an unknown type ${JSON.stringify(name)} (known: ${OP_TYPE_NAMES.join(', ')})`)
    const weight = Number(rawWeight)
    if (!Number.isInteger(weight) || weight < 1) throw new Error(`DIAGRAM_PEER_OPS weight of ${name} must be a positive integer, got ${JSON.stringify(rawWeight)}`)
    if (weights.has(name)) throw new Error(`DIAGRAM_PEER_OPS names ${name} twice`)
    weights.set(name, weight)
  }
  return OP_TYPE_NAMES.filter((type) => weights.has(type)).map((type) => ({ type, weight: weights.get(type) }))
}

/**
 * One cycle of the schedule: smooth weighted round-robin over the mix, so a
 * type of weight 3 is spread across the cycle rather than emitted three times
 * in a row. EVERY peer follows the same cycle — that is what guarantees an
 * `add` before its `remove` and a `create` before its `delete`; the peers are
 * still de-synchronised in TIME by the runner's per-peer phase offset.
 */
export function opCycle(mix) {
  const entries = (mix ?? []).map((entry) => ({ ...entry, current: 0 }))
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0)
  const cycle = []
  for (let i = 0; i < total; i += 1) {
    let best = null
    for (const entry of entries) {
      entry.current += entry.weight
      if (!best || entry.current > best.current) best = entry
    }
    best.current -= total
    cycle.push(best.type)
  }
  return cycle
}

/** The type of a peer's n-th emit (0-based). */
export function opForEmit(cycle, n) {
  if (!cycle || cycle.length === 0) throw new Error('empty operation cycle')
  return cycle[n % cycle.length]
}

/** The PLAN a run is judged against: per type, how many emits the schedule
 *  places inside the window, from the same per-peer emit counts the runner
 *  owes (`emitsOwed` of each peer's phase-shifted window). */
export function plannedOpCounts(cycle, owedPerPeer) {
  const planned = Object.fromEntries([...new Set(cycle)].map((type) => [type, 0]))
  for (const owed of owedPerPeer ?? []) {
    for (let n = 0; n < owed; n += 1) planned[opForEmit(cycle, n)] += 1
  }
  return planned
}

/**
 * VOID if any type of the mix was OFFERED below `minRatio` (0.9) of its plan,
 * or planned zero times (a window too short to schedule a declared type has
 * not tested it). Offered = the operation's marked change was actually made;
 * a step that could not run (nothing of the peer's own to remove) is NOT
 * offered, and that is exactly what this gate exists to see.
 */
export function evaluateOpMixOffered({ planned, offered, minRatio = MIN_OFFERED_RATIO } = {}) {
  const types = Object.keys(planned ?? {})
  const rows = types.map((type) => {
    const plan = Number(planned[type] ?? 0)
    const done = Number(offered?.[type] ?? 0)
    const ratio = plan > 0 ? Number((done / plan).toFixed(4)) : null
    return { type, planned: plan, offered: done, ratio, ok: plan > 0 && done / plan >= minRatio }
  })
  const voids = []
  if (types.length === 0) voids.push('VOID: the operation mix planned no type at all')
  for (const row of rows) {
    if (row.planned === 0) voids.push(`VOID: ${row.type} was in the mix but the window planned it zero times`)
    else if (!row.ok) voids.push(`VOID: ${row.type} offered ${row.offered} of ${row.planned} planned (${(row.ratio * 100).toFixed(1)}%), below ${(minRatio * 100).toFixed(0)}%`)
  }
  return { ok: voids.length === 0, minRatio, rows, voids }
}

/**
 * `DIAGRAM_PEER_DIAGRAMS`: a positive integer (that many diagrams named
 * `<prefix>-0 .. <prefix>-(n-1)`, the names `DIAGRAM_PEER_SEED_COUNT` mints)
 * or a comma list of registry ids. Anything else throws.
 */
export function parseDiagramSet(raw, { prefix = 't1-bench' } = {}) {
  const value = String(raw ?? '').trim()
  if (value === '') throw new Error('DIAGRAM_PEER_DIAGRAMS is empty')
  if (/^\d+$/.test(value)) {
    const count = Number(value)
    if (count < 1) throw new Error('DIAGRAM_PEER_DIAGRAMS must name at least one diagram')
    return { mode: 'count', ids: Array.from({ length: count }, (_, i) => seededDiagramName(prefix, i)) }
  }
  const ids = value.split(',').map((s) => s.trim()).filter(Boolean)
  if (ids.length === 0) throw new Error('DIAGRAM_PEER_DIAGRAMS lists no id')
  if (new Set(ids).size !== ids.length) throw new Error('DIAGRAM_PEER_DIAGRAMS lists an id twice')
  return { mode: 'list', ids }
}

export function seededDiagramName(prefix, index) {
  return `${prefix}-${index}`
}

/** Peer -> diagram, round-robin on the GLOBAL index, so every diagram has
 *  floor(N/D) or ceil(N/D) editors and the assignment is identical in every
 *  worker without a message between them. */
export function diagramForPeer(globalIndex, diagramIds) {
  if (!diagramIds || diagramIds.length === 0) throw new Error('no diagram to assign')
  return diagramIds[globalIndex % diagramIds.length]
}

/**
 * OBSERVERS: the last `observers` global indices hold their documents and
 * receive every change but never emit, so "latency seen by another client"
 * exists even at one editor. They are holders, so the
 * expected-sample count already includes them; they owe no emit, so the plan
 * excludes them. At least one peer must emit.
 */
export function parseObservers(raw, totalPeers) {
  const value = raw === undefined || raw === null || raw === '' ? 0 : Number(raw)
  if (!Number.isInteger(value) || value < 0) throw new Error(`DIAGRAM_PEER_OBSERVERS must be a non-negative integer, got ${JSON.stringify(raw)}`)
  if (value >= totalPeers) throw new Error(`DIAGRAM_PEER_OBSERVERS=${value} leaves no emitting peer of ${totalPeers}`)
  return value
}

export function isObserverPeer(globalIndex, { totalPeers, observers }) {
  return observers > 0 && globalIndex >= totalPeers - observers
}

/**
 * the capacity bench S8 "contention partagée et disjointe": the objects a peer writes
 * (shape moves, object renames/descriptions, connection endpoints). SHARED:
 * every holder of a diagram gets the same first `sharedWidth` objects, so the
 * same object is written by everyone. DISJOINT: the holders of a diagram split
 * its objects, rank r taking its own slice of at least two (a connection needs
 * two ends); the slices are disjoint while the diagram has two objects per
 * holder, and `overlap` says when it has fewer.
 */
export function peerObjectPool(objectIds, { globalIndex, totalPeers, diagramIds, observers = 0, contention = "shared", sharedWidth = 10 }) {
  const ids = Array.isArray(objectIds) ? objectIds : []
  if (ids.length === 0) return { pool: [], overlap: false }
  if (contention === "shared") return { pool: ids.slice(0, Math.max(1, Math.min(sharedWidth, ids.length))), overlap: true }
  if (contention !== "disjoint") throw new Error(`DIAGRAM_PEER_CONTENTION must be shared or disjoint, got ${JSON.stringify(contention)}`)
  // Only EMITTERS split the objects; observers write nothing.
  const holders = Math.max(1, diagramHolders(totalPeers, diagramIds, observers)[diagramForPeer(globalIndex, diagramIds)] - observers)
  const rank = Math.floor(globalIndex / diagramIds.length)
  const per = Math.min(ids.length, Math.max(2, Math.floor(ids.length / holders)))
  const start = (rank * per) % ids.length
  const pool = Array.from({ length: per }, (_, i) => ids[(start + i) % ids.length])
  return { pool, overlap: per * holders > ids.length }
}

/**
 * Holders of each diagram across the WHOLE fleet. Emitters (the first
 * `totalPeers - observers` indices) hold their round-robin diagram; every
 * OBSERVER holds every diagram of the set, so a diagram edited by a single
 * emitter still has a receiver and its operation types are measured — without
 * them a set larger than the fleet (S9 d50) leaves the diagram types with no
 * sample at all.
 */
export function diagramHolders(totalPeers, diagramIds, observers = 0) {
  const holders = Object.fromEntries(diagramIds.map((id) => [id, observers]))
  for (let peer = 0; peer < totalPeers - observers; peer += 1) holders[diagramForPeer(peer, diagramIds)] += 1
  return holders
}

/** The diagrams a peer holds: its own, or all of them for an observer. */
export function diagramsHeldBy(globalIndex, { totalPeers, diagramIds, observers = 0 }) {
  return isObserverPeer(globalIndex, { totalPeers, observers }) ? [...diagramIds] : [diagramForPeer(globalIndex, diagramIds)]
}

/**
 * The samples the fleet should have observed: each marked change is seen by
 * every OTHER holder of its document. Diagram documents are held by their
 * assigned peers; the two overlay heads and the registry shard by every peer.
 * `emitted` is `{ [type]: { [documentKey]: count } }`, documentKey being the
 * diagram id for diagram-target types and the target name otherwise.
 */
export function expectedOpSamples(emitted, { totalPeers, diagramIds, observers = 0 }) {
  const holders = diagramHolders(totalPeers, diagramIds, observers)
  const expected = {}
  for (const [type, byDocument] of Object.entries(emitted ?? {})) {
    const target = OP_TYPES.find((entry) => entry.type === type)?.target
    let sum = 0
    for (const [documentKey, count] of Object.entries(byDocument ?? {})) {
      const receivers = target === 'diagram' ? (holders[documentKey] ?? 0) - 1 : totalPeers - 1
      sum += count * Math.max(0, receivers)
    }
    expected[type] = sum
  }
  return expected
}

/** Per-type sample loss, the per-type form of the bench's 2 % rule. */
export function evaluateOpSampleLoss({ expected, observed, maxRatio = 0.02 } = {}) {
  const rows = Object.keys(expected ?? {}).map((type) => {
    const want = Number(expected[type] ?? 0)
    const got = Number(observed?.[type] ?? 0)
    const ratio = want > 0 ? Number((1 - got / want).toFixed(4)) : null
    return { type, expected: want, observed: got, missing: Math.max(0, want - got), ratio, ok: want === 0 ? got === 0 : ratio <= maxRatio }
  })
  const voids = rows.filter((row) => !row.ok).map((row) => row.expected === 0
    ? `VOID: ${row.type} expected no sample (a single holder) yet observed ${row.observed}`
    : `VOID: ${row.type} sample loss ${(row.ratio * 100).toFixed(1)}% (${row.observed}/${row.expected}) exceeds ${(maxRatio * 100).toFixed(0)}%`)
  return { ok: voids.length === 0, maxRatio, rows, voids }
}

/**
 * Cross-process convergence, PER DOCUMENT: every worker that holds a document
 * publishes the head set its peers agreed on after the barrier, and all those
 * sets must be equal. A missing set is VOID (unobserved); two sets for one
 * document is a FAILURE (the system diverged).
 */
export function evaluateMultiDocConvergence(reports) {
  const byDocument = new Map()
  const unobserved = []
  for (const [index, report] of (reports ?? []).entries()) {
    const worker = report?.workerIndex ?? index
    const documents = report?.convergence?.documents
    if (!Array.isArray(documents) || documents.length === 0) { unobserved.push(`worker ${worker}: no per-document head set`); continue }
    for (const entry of documents) {
      if (!Array.isArray(entry?.headSet) || entry.headSet.length === 0 || !entry.stable) {
        unobserved.push(`worker ${worker}: ${entry?.documentKey ?? '?'} not stable`)
        continue
      }
      const key = entry.documentId
      if (!byDocument.has(key)) byDocument.set(key, [])
      byDocument.get(key).push({ worker, documentKey: entry.documentKey, heads: [...entry.headSet].sort().join(',') })
    }
  }
  const diverged = []
  for (const [documentId, entries] of byDocument) {
    const distinct = new Set(entries.map((e) => e.heads))
    if (distinct.size > 1) diverged.push({ documentId, documentKey: entries[0].documentKey, headSets: distinct.size, workers: entries.map((e) => e.worker) })
  }
  if (unobserved.length > 0 || (reports ?? []).length === 0) {
    return { ok: false, verdict: 'unobserved', documents: byDocument.size, diverged, reason: `VOID: convergence was not observed — ${unobserved.slice(0, 5).join('; ') || 'no worker report'}` }
  }
  if (diverged.length > 0) {
    return { ok: false, verdict: 'diverged', documents: byDocument.size, diverged, reason: `the fleet did NOT converge: ${diverged.length} document(s) with several head sets (${diverged.map((d) => d.documentKey).join(', ')})` }
  }
  return { ok: true, verdict: 'converged', documents: byDocument.size, diverged: [], reason: null }
}

// ── The mutations. Each returns { applied, step } and touches ONE document. ──
//
// `state` is the peer's own memory of what it created (so a remove removes
// something of ITS OWN and never races another peer for the same id), and
// `ctx` carries ids: { peerTag, n, now, objectPool, diagramId, actorLabel }.

function bump(state, key) {
  state.counters[key] = (state.counters[key] ?? 0) + 1
  return state.counters[key]
}

export function createPeerOpState() {
  return {
    counters: {},
    addedShapes: [],
    createdConnections: [],
    lifecycle: null,
    comments: [],
    flows: [],
    steps: {},
  }
}

/** The step a composite type takes next for this peer. */
export function nextStep(type, state) {
  switch (type) {
    case 'diagram.lifecycle': {
      const current = state.lifecycle
      if (!current) return 'create'
      return current.renamed ? 'delete' : 'rename'
    }
    case 'comment.thread': return state.comments.length > 0 && state.comments.at(-1).replies === 0 ? 'reply' : 'comment'
    case 'flow.edit': return state.flows.length > 0 && state.flows.at(-1).edited === 0 ? 'editStep' : 'createFlow'
    default: return OP_TYPES.find((entry) => entry.type === type)?.steps[0] ?? null
  }
}

/** Apply a DIAGRAM-document operation. `doc` is the change callback's proxy. */
export function applyDiagramOp(type, doc, ctx, state) {
  switch (type) {
    case 'shape.move': {
      const pool = ctx.objectPool ?? []
      if (pool.length === 0) return { applied: false, step: 'move' }
      const objectId = pool[ctx.n % pool.length]
      if (!doc.layouts) doc.layouts = {}
      const layout = doc.layouts[objectId]
      if (layout?.position) {
        layout.position.x += 1
        layout.position.y += 1
      } else {
        doc.layouts[objectId] = { position: { x: 0, y: 0 }, size: { width: 180, height: 100 } }
      }
      return { applied: true, step: 'move' }
    }
    case 'shape.add': {
      const id = `cap-${ctx.peerTag}-s${bump(state, 'shape')}`
      if (!Array.isArray(doc.objectIds)) doc.objectIds = []
      if (!doc.layouts) doc.layouts = {}
      doc.objectIds.push(id)
      doc.layouts[id] = { position: { x: 40 * (ctx.n % 50), y: 40 * Math.floor(ctx.n / 50) }, size: { width: 180, height: 100 } }
      state.addedShapes.push(id)
      return { applied: true, step: 'add', id }
    }
    case 'shape.remove': {
      const id = state.addedShapes[0]
      if (!id) return { applied: false, step: 'remove' }
      const index = Array.isArray(doc.objectIds) ? doc.objectIds.indexOf(id) : -1
      if (index < 0) return { applied: false, step: 'remove' }
      doc.objectIds.splice(index, 1)
      if (doc.layouts?.[id]) delete doc.layouts[id]
      state.addedShapes.shift()
      return { applied: true, step: 'remove', id }
    }
    case 'comment.thread': {
      const step = nextStep(type, state)
      if (!doc.comments) doc.comments = {}
      if (step === 'comment') {
        const id = `cap-${ctx.peerTag}-c${bump(state, 'comment')}`
        doc.comments[id] = {
          id, diagramId: ctx.diagramId, type: 'question', text: `capacity comment ${ctx.n}`,
          position: { x: 10, y: 10 }, author: ctx.actorLabel, createdAt: ctx.now, resolved: false, pinned: false, replies: [],
        }
        state.comments.push({ id, replies: 0 })
        return { applied: true, step, id }
      }
      const thread = state.comments.at(-1)
      const comment = doc.comments[thread.id]
      if (!comment || !Array.isArray(comment.replies)) return { applied: false, step }
      comment.replies.push({ id: `${thread.id}-r${thread.replies + 1}`, text: `capacity reply ${ctx.n}`, author: ctx.actorLabel, createdAt: ctx.now })
      thread.replies += 1
      return { applied: true, step, id: thread.id }
    }
    case 'flow.edit': {
      const step = nextStep(type, state)
      if (!doc.flows) doc.flows = {}
      if (step === 'createFlow') {
        const id = `cap-${ctx.peerTag}-f${bump(state, 'flow')}`
        doc.flows[id] = {
          id, name: `capacity flow ${ctx.n}`, diagramId: ctx.diagramId,
          steps: [{ id: `${id}-s0`, order: 0, type: 'introduction', title: 'start' }],
        }
        state.flows.push({ id, edited: 0 })
        return { applied: true, step, id }
      }
      const flow = state.flows.at(-1)
      const target = doc.flows[flow.id]
      if (!target || !Array.isArray(target.steps) || target.steps.length === 0) return { applied: false, step }
      target.steps[0].title = `edited ${ctx.n}`
      flow.edited += 1
      return { applied: true, step, id: flow.id }
    }
    default:
      throw new Error(`${type} is not a diagram-document operation`)
  }
}

/** Apply an OVERLAY-head operation, appending the batch id the way the
 *  client does (`appendOverlayBatchId` is passed in, so this module stays free
 *  of the load-users dependency and the tests can see the call). */
export function applyOverlayOp(type, head, ctx, state, appendOverlayBatchId) {
  switch (type) {
    case 'object.rename':
    case 'object.describe': {
      if (!head.objects) return { applied: false, step: type.split('.')[1] }
      const pool = ctx.objectPool ?? []
      if (pool.length === 0) return { applied: false, step: type.split('.')[1] }
      const objectId = pool[ctx.n % pool.length]
      const existing = head.objects[objectId]
      if (!existing) {
        head.objects[objectId] = { id: objectId, type: 'component', name: objectId, description: '' }
      }
      if (type === 'object.rename') head.objects[objectId].name = `${objectId} r${ctx.n}`
      else head.objects[objectId].description = `capacity description ${ctx.n}`
      if (!appendOverlayBatchId(head, ctx.batchId)) return { applied: false, step: type.split('.')[1] }
      return { applied: true, step: type.split('.')[1], id: objectId }
    }
    case 'connection.create': {
      if (!head.connections) return { applied: false, step: 'create' }
      const pool = ctx.objectPool ?? []
      if (pool.length < 2) return { applied: false, step: 'create' }
      const id = `cap-${ctx.peerTag}-k${bump(state, 'connection')}`
      head.connections[id] = {
        id, fromId: pool[ctx.n % pool.length], toId: pool[(ctx.n + 1) % pool.length], type: 'solid', label: `capacity ${ctx.n}`,
      }
      if (!appendOverlayBatchId(head, ctx.batchId)) return { applied: false, step: 'create' }
      state.createdConnections.push(id)
      return { applied: true, step: 'create', id }
    }
    case 'connection.delete': {
      const id = state.createdConnections[0]
      if (!id || !head.connections?.[id]) return { applied: false, step: 'delete' }
      delete head.connections[id]
      if (!appendOverlayBatchId(head, ctx.batchId)) return { applied: false, step: 'delete' }
      state.createdConnections.shift()
      return { applied: true, step: 'delete', id }
    }
    default:
      throw new Error(`${type} is not an overlay-head operation`)
  }
}

/** Apply the registry step of `diagram.lifecycle`. A `create` needs the URL of
 *  a DiagramDoc the worker created just before (`ctx.newDiagramDocUrl`). */
export function applyRegistryOp(shard, ctx, state) {
  const step = nextStep('diagram.lifecycle', state)
  if (!shard.diagrams) return { applied: false, step }
  if (step === 'create') {
    if (!ctx.newDiagramDocUrl) return { applied: false, step }
    const id = `cap-${ctx.peerTag}-d${bump(state, 'diagram')}`
    shard.diagrams[id] = {
      id, name: `capacity diagram ${ctx.n}`, type: 'context', docUrl: ctx.newDiagramDocUrl,
      objectIds: [], connectionIds: [], groupIds: [],
    }
    state.lifecycle = { id, renamed: false }
    return { applied: true, step, id }
  }
  const current = state.lifecycle
  if (!current || !shard.diagrams[current.id]) return { applied: false, step }
  if (step === 'rename') {
    shard.diagrams[current.id].name = `capacity diagram renamed ${ctx.n}`
    current.renamed = true
    return { applied: true, step, id: current.id }
  }
  delete shard.diagrams[current.id]
  state.lifecycle = null
  return { applied: true, step, id: current.id }
}

/** Pool per-type histograms from every worker report (`opHistograms`). */
export function poolOpHistograms(reports, mergeLatencyHistograms) {
  const byType = {}
  for (const report of reports ?? []) {
    for (const [type, histogram] of Object.entries(report?.opHistograms ?? {})) {
      if (!byType[type]) byType[type] = []
      byType[type].push(histogram)
    }
  }
  return Object.fromEntries(Object.entries(byType).map(([type, list]) => [type, mergeLatencyHistograms(list)]))
}

/** Sum `{ [type]: { [key]: n } }` maps across workers. */
export function sumNested(maps) {
  const total = {}
  for (const map of maps ?? []) {
    for (const [type, inner] of Object.entries(map ?? {})) {
      if (!total[type]) total[type] = {}
      for (const [key, count] of Object.entries(inner ?? {})) total[type][key] = (total[type][key] ?? 0) + Number(count ?? 0)
    }
  }
  return total
}

/** Sum `{ [type]: n }` maps across workers. */
export function sumFlat(maps) {
  const total = {}
  for (const map of maps ?? []) {
    for (const [key, count] of Object.entries(map ?? {})) total[key] = (total[key] ?? 0) + Number(count ?? 0)
  }
  return total
}

/**
 * Was every diagram of the set FRESH when its peers attached? The multi-
 * document form of `evaluateSeedFreshness`: one witness per peer
 * (`{ diagramId, changes }`), every diagram of the set must have at least one,
 * and with a gate (`expectedChanges`) no diagram may carry more changes than
 * its own seed. Unset gate: the witness is published, nothing is refused.
 */
export function evaluateMixSeedFreshness(witnesses, { diagramIds, expectedChanges = null } = {}) {
  const byDiagram = new Map()
  for (const witness of witnesses ?? []) {
    if (typeof witness?.diagramId !== 'string' || !Number.isFinite(Number(witness?.changes))) continue
    const current = byDiagram.get(witness.diagramId)
    byDiagram.set(witness.diagramId, current === undefined ? Number(witness.changes) : Math.min(current, Number(witness.changes)))
  }
  const unobserved = (diagramIds ?? []).filter((id) => !byDiagram.has(id))
  if (unobserved.length > 0 || byDiagram.size === 0) {
    return { ok: false, verdict: 'unobserved', changesAtAttach: Object.fromEntries(byDiagram), reason: `VOID: no freshness witness for ${unobserved.length || 'any'} diagram(s) of the set` }
  }
  const grown = expectedChanges === null ? [] : [...byDiagram].filter(([, changes]) => changes > expectedChanges)
  if (grown.length > 0) {
    return { ok: false, verdict: 'grown', changesAtAttach: Object.fromEntries(byDiagram), reason: `VOID: ${grown.length} diagram(s) already carried more than ${expectedChanges} change(s) at attach (first: ${grown[0][0]} with ${grown[0][1]})` }
  }
  return { ok: true, verdict: expectedChanges === null ? 'ungated' : 'fresh', changesAtAttach: Object.fromEntries(byDiagram), reason: null }
}

/**
 * The fleet's verdict on a mixed run, from the worker reports alone: the
 * offered gate on the FLEET's totals (a worker can be short on a type another
 * worker carried), per-type sample loss against the holders, per-document
 * convergence, per-type pooled latency and the pooled latency over every type.
 */
export function evaluateMixFleet(reports, { totalPeers, diagramIds, observers = 0, expectedChanges = null, mergeLatencyHistograms, summarizeHistogram }) {
  const voids = []
  const failures = []
  const planned = sumFlat((reports ?? []).map((r) => r?.opPlanned))
  const offered = sumFlat((reports ?? []).map((r) => r?.opOffered))
  const offeredVerdict = evaluateOpMixOffered({ planned, offered })
  voids.push(...offeredVerdict.voids)
  const emitted = sumNested((reports ?? []).map((r) => r?.opEmittedByDocument))
  const expected = expectedOpSamples(emitted, { totalPeers, diagramIds, observers })
  // A type the run planned and offered but that NO peer could receive has no
  // latency to publish: 0 expected and 0 observed is "nothing measured", not
  // "no loss" (a diagram edited by its only holder, no observer).
  const unreceivable = Object.keys(planned).filter((type) => Number(planned[type]) > 0 && Number(expected[type] ?? 0) === 0)
  if (unreceivable.length > 0) voids.push(`VOID: ${unreceivable.join(', ')} planned but no peer could receive them (no second holder, no observer)`)
  const observed = sumFlat((reports ?? []).map((r) => r?.opReceived))
  const loss = evaluateOpSampleLoss({ expected, observed })
  voids.push(...loss.voids)
  const convergence = evaluateMultiDocConvergence(reports)
  if (!convergence.ok) {
    if (convergence.verdict === 'diverged') failures.push(convergence.reason)
    else voids.push(convergence.reason)
  }
  // A set larger than the fleet (50 diagrams, 10 editors) leaves
  // diagrams nobody holds: they are resident in the workspace, not edited, and
  // have no attach to witness. Freshness is owed for the HELD ones only.
  const holders = diagramHolders(totalPeers, diagramIds, observers)
  const held = diagramIds.filter((id) => holders[id] - observers > 0)
  const freshness = {
    ...evaluateMixSeedFreshness(
      (reports ?? []).flatMap((r) => (r?.seedFreshness ?? []).map((w) => ({ diagramId: w.diagramId, changes: w.changes }))),
      { diagramIds: held, expectedChanges },
    ),
    held: held.length,
    unheld: diagramIds.length - held.length,
  }
  if (!freshness.ok) voids.push(freshness.reason)
  const histograms = poolOpHistograms(reports, mergeLatencyHistograms)
  const opLatencyMs = Object.fromEntries(Object.entries(histograms).map(([type, h]) => [type, summarizeHistogram(h)]))
  const missingTypes = Object.keys(planned).filter((type) => !(opLatencyMs[type]?.count > 0) && (expected[type] ?? 0) > 0)
  if (missingTypes.length > 0) voids.push(`VOID: no latency sample for ${missingTypes.join(', ')}, though other peers should have seen them`)
  const pooled = Object.keys(histograms).length > 0 ? summarizeHistogram(mergeLatencyHistograms(Object.values(histograms))) : null
  if (!(pooled?.count > 0)) voids.push('VOID: the mix produced no latency sample at all')
  return { voids, failures, planned, offered, offeredVerdict, emitted, expected, observed, loss, convergence, freshness, opLatencyMs, opHistograms: histograms, pooled }
}
