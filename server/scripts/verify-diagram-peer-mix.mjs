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

// the capacity harness (2) — one WORKER of the mixed-operation diagram fleet.
//
// Started by `verify-diagram-peer-fleet.mjs` when `DIAGRAM_PEER_DIAGRAMS` or
// `DIAGRAM_PEER_OPS` is set; it can also run alone (one process, its own
// barrier). Each peer holds FOUR documents — its diagram (peers are spread
// round-robin over the set), the object and the connection overlay WRITE
// HEADS, and the registry shard new diagrams go to — and every emit is the
// next operation of the mix, applied as ONE marked change to ONE of them
// (`qa/capacityMixCore.mjs` owns the types, the schedule and the mutations).
//
//   DIAGRAM_PEER_DIAGRAMS=10 DIAGRAM_PEER_SEED_NAME=cap DIAGRAM_PEER_OPS=all \
//   DIAGRAM_PEERS=10 DIAGRAM_PEER_RATE=1 DIAGRAM_PEER_DURATION_MS=30000 \
//   node scripts/verify-diagram-peer-mix.mjs
//
// What it publishes for the fleet to judge: one latency HISTOGRAM per type
// (receive time minus emit time, read from change metadata, as the single
// diagram runner does), what each type OFFERED against what the schedule
// PLANNED, how many marked changes went to each document (the fleet derives the
// expected sample count from it), the overlay heads it wrote into, and one
// stable head set per document after the global barrier.
//
// Only an ORDINARY workspace: a summary workspace has no writable registry
// shard (its baseline registry is server-owned), so the lifecycle type cannot
// run there. Refused up front rather than run with a type that offers nothing.
//
// Exit codes: 0 passed, 1 failed, 2 void (see diagramPeersCore.mjs).

import { writeFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { getActorId, getChangesMetaSince, getHeads, stats } from '@automerge/automerge'
import { Repo, isValidAutomergeUrl } from '@automerge/automerge-repo'

import { readMetaUrl } from '../src/modelMetaUrls.ts'
import { AuthenticatedWebSocketClientAdapter } from '../qa/authenticatedWebSocketAdapter.mjs'
import { appendOverlayBatchId, resolveLoadHandle } from '../qa/loadUsersCore.mjs'
import { emptyDiagramDoc } from '../qa/lib.mjs'
import {
  collectChangeMetaSamples,
  collectDiagramMetas,
  createLatencyHistogram,
  emitsOwed,
  encodeEmitMarker,
  evaluateSchedule,
  exitCodeForOutcome,
  mergeLatencyHistograms,
  recordLatency,
  summarizeHistogram,
} from '../qa/diagramPeersCore.mjs'
import {
  applyDiagramOp,
  applyOverlayOp,
  applyRegistryOp,
  createPeerOpState,
  diagramForPeer,
  evaluateMixFleet,
  evaluateOpMixOffered,
  diagramsHeldBy,
  isObserverPeer,
  nextStep,
  OP_TYPE_READING,
  OP_TYPES,
  opCycle,
  opForEmit,
  opMarkerKind,
  opTypeOfKind,
  parseDiagramSet,
  parseObservers,
  peerObjectPool,
  parseOpMix,
  plannedOpCounts,
} from '../qa/capacityMixCore.mjs'
import { envNumber } from '../src/envNumber.ts'

const API = (process.env.DIAGRAM_PEER_API ?? 'http://localhost:3021').replace(/\/$/, '')
const PEERS = envNumber('DIAGRAM_PEERS', { fallback: 10, minimum: 1, maximum: 1_000, integer: true })
const LOGIN_EMAIL = process.env.DIAGRAM_PEER_LOGIN_EMAIL ?? 'capacity-bench@maplespire.local'
const REPORT_PATH = process.env.DIAGRAM_PEER_REPORT || undefined
const RATE = envNumber('DIAGRAM_PEER_RATE', { fallback: 0, minimum: 0.001, maximum: 100 })
const DURATION_MS = envNumber('DIAGRAM_PEER_DURATION_MS', { fallback: 0, minimum: 1, maximum: 86_400_000 })
const SEED_PREFIX = process.env.DIAGRAM_PEER_SEED_NAME ?? 't1-bench'
const DIAGRAM_SET = parseDiagramSet(process.env.DIAGRAM_PEER_DIAGRAMS ?? '1', { prefix: SEED_PREFIX })
const MIX = parseOpMix(process.env.DIAGRAM_PEER_OPS ?? 'all')
const CYCLE = opCycle(MIX)
const INDEX_BASE = envNumber('DIAGRAM_PEER_INDEX_BASE', { fallback: 0, minimum: 0, maximum: 100_000, integer: true })
const START_AT = envNumber('DIAGRAM_PEER_START_AT', { fallback: 0, minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const TOTAL_PEERS = envNumber('DIAGRAM_PEER_TOTAL', { fallback: PEERS, minimum: 1, maximum: 100_000, integer: true })
// Alone (no fleet), this process IS the fleet and judges the totals itself;
// in a fleet only the coordinator sees every worker, so the worker publishes
// and the coordinator judges (`evaluateMixFleet`).
const STANDALONE = process.env.DIAGRAM_PEER_TOTAL === undefined
// Non-emitting holders: the last OBSERVERS global indices of the fleet.
const OBSERVERS = parseObservers(process.env.DIAGRAM_PEER_OBSERVERS, TOTAL_PEERS)
const observes = (peer) => isObserverPeer(peer.index, { totalPeers: TOTAL_PEERS, observers: OBSERVERS })
const CONVERGE_AT = envNumber('DIAGRAM_PEER_CONVERGE_AT', { fallback: 0, minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const CONVERGE_TIMEOUT_MS = envNumber('DIAGRAM_PEER_CONVERGE_TIMEOUT_MS', { fallback: 60_000, minimum: 1_000, maximum: 3_600_000 })
const HEAD_STABLE_POLLS = envNumber('DIAGRAM_PEER_HEAD_STABLE_POLLS', { fallback: 3, minimum: 1, maximum: 100, integer: true })
// the capacity bench S8: which objects the holders of a diagram write (shared or disjoint).
const CONTENTION = process.env.DIAGRAM_PEER_CONTENTION ?? 'shared'
const SHARED_WIDTH = envNumber('DIAGRAM_PEER_SHARED_WIDTH', { fallback: 10, minimum: 1, maximum: 10_000, integer: true })
// the capacity bench §(2): a warm-up at the run's own rate before the measured window.
// Its emits carry a different campaign id, so no receiver samples them, and
// they enter neither the plan nor the offered counts.
const LOAD_WARMUP_MS = envNumber('DIAGRAM_PEER_LOAD_WARMUP_MS', { fallback: 0, minimum: 0, maximum: 3_600_000 })
const RUN_ID = process.env.DIAGRAM_PEER_RUN_ID || `mix-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const POLL_MS = 100

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const nowMs = () => performance.timeOrigin + performance.now()

const openRepos = []
const trackRepo = (repo) => { openRepos.push(repo); return repo }

async function login() {
  const response = await fetch(`${API}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: LOGIN_EMAIL }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`dev login returned HTTP ${response.status}`)
  const cookie = (response.headers.get('set-cookie') || '').match(/maplespire_session=[^;]+/)?.[0]
  if (!cookie) throw new Error('dev login did not return the HttpOnly session cookie')
  return cookie
}

async function getJson(path, cookie) {
  const response = await fetch(`${API}${path}`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`)
  return response.json()
}

async function selectWorkspace(cookie) {
  const landscapeId = process.env.DIAGRAM_PEER_LANDSCAPE_ID
  const versionId = process.env.DIAGRAM_PEER_VERSION_ID
  if (landscapeId && versionId) return { landscapeId, versionId }
  const body = await getJson('/api/landscapes', cookie)
  const landscapes = Array.isArray(body) ? body : (body?.landscapes ?? [])
  const usable = landscapes.find((l) => l?.id && l?.defaultVersionId)
  if (!usable) throw new Error('no landscape with a default version is visible to this account')
  return { landscapeId: usable.id, versionId: usable.defaultVersionId }
}

function makeRepo(workspace, cookie) {
  const wsUrl = `${API.replace(/^http/, 'ws')}/automerge?${new URLSearchParams(workspace).toString()}`
  return trackRepo(new Repo({ network: [new AuthenticatedWebSocketClientAdapter(wsUrl, cookie, 500)] }))
}

/** The write head the browser writes into: the scalar-aware read
 *  (`readMetaUrl`) of a valid URL. A missing head is a workspace the bench
 *  cannot write — thrown, never replaced by a guess. */
function writeHeadOf(meta, field) {
  const url = readMetaUrl(meta, field)
  return typeof url === 'string' && isValidAutomergeUrl(url) ? url : null
}

async function main() {
  const startedAt = Date.now()
  const cookie = await login()
  const workspace = await selectWorkspace(cookie)
  const rootBody = await getJson(`/api/automerge/root?${new URLSearchParams(workspace).toString()}`, cookie)
  if (!rootBody?.url) throw new Error('/api/automerge/root returned no url')

  // ── what the run is about, read once by a resolver peer ──
  const resolver = makeRepo(workspace, cookie)
  const root = (await resolveLoadHandle(resolver, rootBody.url)).handle.doc()
  if (root?.registrySummaryOnly === true) {
    throw new Error('mixed operations need an ORDINARY workspace: a summary registry has no writable shard for diagram.lifecycle')
  }
  const shardUrls = Array.isArray(root?.shardUrls) ? root.shardUrls : []
  if (shardUrls.length === 0) throw new Error('workspace root carries no registry shards')
  if (!root?.modelMetaUrl) throw new Error('workspace root names no ModelMeta, so there is no overlay write head to follow')
  const shards = []
  for (const url of shardUrls) shards.push((await resolveLoadHandle(resolver, url, { tries: 5 })).handle.doc())
  const metas = collectDiagramMetas(shards)
  const byId = new Map(metas.map((meta) => [meta.id, meta]))
  const missing = DIAGRAM_SET.ids.filter((id) => !byId.has(id))
  if (missing.length > 0) throw new Error(`${missing.length} diagram(s) of the set are not in the registry (first: ${missing[0]})`)
  const registryTargetUrl = shardUrls.at(-1)

  console.log(`[mix] ${PEERS} peer(s) [${INDEX_BASE}..${INDEX_BASE + PEERS - 1}] of ${TOTAL_PEERS} over ${DIAGRAM_SET.ids.length} diagram(s), ` +
    `mix ${MIX.map((m) => `${m.type}:${m.weight}`).join(',')}`)

  // ── the peers, each with its four documents ──
  const peers = []
  for (let local = 0; local < PEERS; local += 1) {
    const index = INDEX_BASE + local
    const diagramId = diagramForPeer(index, DIAGRAM_SET.ids)
    const meta = byId.get(diagramId)
    const repo = makeRepo(workspace, cookie)
    try {
      const diagram = (await resolveLoadHandle(repo, meta.docUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      const registry = (await resolveLoadHandle(repo, registryTargetUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      const modelMeta = (await resolveLoadHandle(repo, root.modelMetaUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      const objectUrl = writeHeadOf(modelMeta.doc(), 'editsObjectShardUrl')
      const connectionUrl = writeHeadOf(modelMeta.doc(), 'editsConnectionShardUrl')
      if (!objectUrl || !connectionUrl) throw new Error('ModelMeta names no object/connection write head')
      const objectHead = (await resolveLoadHandle(repo, objectUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      const connectionHead = (await resolveLoadHandle(repo, connectionUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      const attach = stats(diagram.doc())
      const attachWitnesses = [{ diagramId, changes: attach.numChanges, ops: attach.numOps }]
      const extraDiagrams = new Map()
      for (const otherId of diagramsHeldBy(index, { totalPeers: TOTAL_PEERS, diagramIds: DIAGRAM_SET.ids, observers: OBSERVERS })) {
        if (otherId === diagramId) continue
        const handle = (await resolveLoadHandle(repo, byId.get(otherId).docUrl, { tries: 20, attemptTimeoutMs: 15_000 })).handle
        const other = stats(handle.doc())
        extraDiagrams.set(otherId, handle)
        attachWitnesses.push({ diagramId: otherId, changes: other.numChanges, ops: other.numOps })
      }
      peers.push({
        index,
        tag: `${RUN_ID.slice(-6)}${index}`,
        repo,
        diagramId,
        ...(() => {
          const { pool, overlap } = peerObjectPool(meta.objectIds, { globalIndex: index, totalPeers: TOTAL_PEERS, diagramIds: DIAGRAM_SET.ids, observers: OBSERVERS, contention: CONTENTION, sharedWidth: SHARED_WIDTH })
          return { objectPool: pool, poolOverlap: overlap }
        })(),
        docs: { diagram, registry, modelMeta, objectHead, connectionHead },
        heads: { objectHead: objectUrl, connectionHead: connectionUrl },
        journalAtAttach: { changes: attach.numChanges, ops: attach.numOps },
        attachWitnesses,
        extraDiagrams,
        warmEmitted: 0,
        watch: new Map(),
        histograms: {},
        received: {},
        emitted: 0,
        offered: {},
        emittedByDocument: {},
        steps: {},
        notOffered: {},
        lateness: [],
        state: createPeerOpState(),
      })
    } catch (error) {
      console.error(`[mix] peer ${index} failed to attach: ${error.message}`)
      break
    }
  }
  if (peers.length === 0) throw new Error('no peer could attach')
  // The heads the run STARTED on, so a rotation during the window is visible
  // as a difference from these in `writeHeadLedger`.
  const initialHeads = { ...peers[0].heads }

  // ── the instrument: every held document is drained on change ──
  const drain = (peer, key) => {
    const watched = peer.watch.get(key)
    if (!watched) return
    const doc = watched.handle.doc()
    if (!doc) return
    const metasSince = getChangesMetaSince(doc, watched.watermark)
    watched.watermark = getHeads(doc)
    const { samples, seen } = collectChangeMetaSamples(metasSince, watched.seen, watched.selves, nowMs(), RUN_ID)
    watched.seen = seen
    for (const sample of samples) {
      const type = opTypeOfKind(sample.kind)
      if (!type) continue
      if (!peer.histograms[type]) peer.histograms[type] = createLatencyHistogram()
      recordLatency(peer.histograms[type], sample.latencyMs)
      peer.received[type] = (peer.received[type] ?? 0) + 1
    }
  }
  // `fromStart`: a head FOLLOWED mid-run is read from its first change, so the
  // changes others wrote into it before this peer followed are still sampled
  // (the campaign filter drops everything else).
  const watch = (peer, key, handle, { fromStart = false } = {}) => {
    if (peer.watch.has(key) && peer.watch.get(key).handle === handle) return
    const doc = handle.doc()
    peer.watch.set(key, { handle, watermark: fromStart ? [] : getHeads(doc), seen: {}, selves: new Set([getActorId(doc)]) })
    handle.on('change', () => drain(peer, key))
  }
  for (const peer of peers) {
    watch(peer, 'diagram', peer.docs.diagram)
    for (const [otherId, handle] of peer.extraDiagrams) watch(peer, `diagram:${otherId}`, handle)
    watch(peer, 'registry', peer.docs.registry)
    watch(peer, `objectHead:${peer.heads.objectHead}`, peer.docs.objectHead)
    watch(peer, `connectionHead:${peer.heads.connectionHead}`, peer.docs.connectionHead)
  }

  /** Follow the write head: re-read the LIVE ModelMeta before each overlay op. */
  const ledger = []
  const follow = async (peer, target, reason) => {
    const field = target === 'objectHead' ? 'editsObjectShardUrl' : 'editsConnectionShardUrl'
    const url = writeHeadOf(peer.docs.modelMeta.doc(), field)
    if (!url) throw new Error(`ModelMeta lost its ${field}`)
    if (url !== peer.heads[target]) {
      const handle = (await resolveLoadHandle(peer.repo, url, { tries: 20, attemptTimeoutMs: 15_000 })).handle
      peer.docs[target] = handle
      peer.heads[target] = url
      watch(peer, `${target}:${url}`, handle, { fromStart: true })
      ledger.push({ peer: peer.index, target, url, at: new Date().toISOString(), reason })
    }
    return peer.docs[target]
  }

  const loop = monitorEventLoopDelay({ resolution: 10 })
  loop.enable()

  if (!(RATE > 0) || !(DURATION_MS > 0)) throw new Error('DIAGRAM_PEER_RATE and DIAGRAM_PEER_DURATION_MS must be positive')
  if (START_AT > Date.now()) await sleep(START_AT - Date.now())
  const warmStart = START_AT > 0 ? START_AT : Date.now()
  const loadStart = warmStart + LOAD_WARMUP_MS
  const WARM_RUN_ID = `${RUN_ID}-warmup`
  const tickMs = 1000 / RATE
  const phaseOf = (globalIndex) => (globalIndex % TOTAL_PEERS) * (tickMs / TOTAL_PEERS)

  const emitOne = async (peer, { warm = false } = {}) => {
    const n = warm ? peer.warmEmitted : peer.emitted
    const type = opForEmit(CYCLE, n)
    const target = OP_TYPES.find((entry) => entry.type === type).target
    const ctx = {
      peerTag: peer.tag, n, now: new Date().toISOString(), objectPool: peer.objectPool,
      diagramId: peer.diagramId, actorLabel: `bench-${peer.index}`, batchId: `${warm ? WARM_RUN_ID : RUN_ID}:${peer.index}:${n}`,
    }
    const message = encodeEmitMarker({ runId: warm ? WARM_RUN_ID : RUN_ID, emittedAt: nowMs(), kind: opMarkerKind(type) })
    let result = { applied: false, step: nextStep(type, peer.state) }
    let documentKey
    if (target === 'diagram') {
      documentKey = peer.diagramId
      peer.docs.diagram.change((doc) => { result = applyDiagramOp(type, doc, ctx, peer.state) }, { message })
    } else if (target === 'registry') {
      documentKey = 'registry'
      if (nextStep(type, peer.state) === 'create') {
        // The DiagramDoc a user's "new diagram" creates, before its registry
        // entry; unmarked, so it is not a sample of its own.
        ctx.newDiagramDocUrl = peer.repo.create(emptyDiagramDoc(`capacity ${peer.tag} ${warm ? 'w' : ''}${n}`)).url
      }
      peer.docs.registry.change((doc) => { result = applyRegistryOp(doc, ctx, peer.state) }, { message })
    } else {
      documentKey = target
      const head = await follow(peer, target, `before ${type}`)
      head.change((doc) => { result = applyOverlayOp(type, doc, ctx, peer.state, appendOverlayBatchId) }, { message })
    }
    if (warm) {
      peer.warmEmitted += 1
      return
    }
    peer.emitted += 1
    if (result.applied) {
      peer.offered[type] = (peer.offered[type] ?? 0) + 1
      if (!peer.emittedByDocument[type]) peer.emittedByDocument[type] = {}
      peer.emittedByDocument[type][documentKey] = (peer.emittedByDocument[type][documentKey] ?? 0) + 1
      if (!peer.steps[type]) peer.steps[type] = {}
      peer.steps[type][result.step] = (peer.steps[type][result.step] ?? 0) + 1
    } else {
      peer.notOffered[type] = (peer.notOffered[type] ?? 0) + 1
    }
  }

  // The warm-up: the same schedule, before the measured window, uncounted.
  while (Date.now() < loadStart) {
    for (const peer of peers) {
      if (observes(peer)) continue
      const elapsed = Date.now() - warmStart - phaseOf(peer.index)
      while (peer.warmEmitted < emitsOwed(Math.min(elapsed, LOAD_WARMUP_MS - phaseOf(peer.index) - 1), RATE)) await emitOne(peer, { warm: true })
    }
    await sleep(10)
  }
  while (Date.now() - loadStart < DURATION_MS) {
    for (const peer of peers) {
      if (observes(peer)) continue
      const elapsed = Date.now() - loadStart - phaseOf(peer.index)
      while (peer.emitted < emitsOwed(elapsed, RATE)) {
        const scheduledAt = loadStart + phaseOf(peer.index) + Math.ceil((peer.emitted + 1) * tickMs)
        peer.lateness.push(Math.max(0, Date.now() - scheduledAt))
        await emitOne(peer)
      }
    }
    await sleep(10)
  }
  // The window is [0, DURATION_MS): an emit scheduled AT its end is not in it,
  // and one scheduled inside its last 10 ms poll may not have been reached.
  // The plan and the emits are the same set: everything strictly before the end.
  const owedAtClose = (peer) => (observes(peer) ? 0 : emitsOwed(DURATION_MS - phaseOf(peer.index) - 1, RATE))
  for (const peer of peers) {
    while (peer.emitted < owedAtClose(peer)) {
      const scheduledAt = loadStart + phaseOf(peer.index) + Math.ceil((peer.emitted + 1) * tickMs)
      peer.lateness.push(Math.max(0, Date.now() - scheduledAt))
      await emitOne(peer)
    }
  }
  const owedPerPeer = peers.map(owedAtClose)
  const planned = plannedOpCounts(CYCLE, owedPerPeer)
  const offered = {}
  for (const peer of peers) for (const [type, count] of Object.entries(peer.offered)) offered[type] = (offered[type] ?? 0) + count
  const offeredVerdict = evaluateOpMixOffered({ planned, offered })
  const schedule = evaluateSchedule(peers.flatMap((peer) => peer.lateness))

  // Every peer follows the CURRENT heads once more, so a head rotated during
  // the window is held by everybody before convergence is judged.
  for (const peer of peers) {
    await follow(peer, 'objectHead', 'end of window')
    await follow(peer, 'connectionHead', 'end of window')
  }

  // ── convergence, per document, after the GLOBAL barrier ──
  if (CONVERGE_AT > Date.now()) await sleep(CONVERGE_AT - Date.now())
  const groups = new Map()
  for (const peer of peers) {
    for (const [key, watched] of peer.watch) {
      const documentKey = key === 'diagram' ? peer.diagramId : (key.startsWith('diagram:') ? key.slice('diagram:'.length) : key.split(':')[0])
      const documentId = watched.handle.documentId
      if (!groups.has(documentId)) groups.set(documentId, { documentKey, handles: [] })
      groups.get(documentId).handles.push({ peer, key, handle: watched.handle })
    }
  }
  const convergenceStart = Date.now()
  const documents = []
  for (const [documentId, group] of groups) {
    let stable = 0
    let last = null
    let headSet = null
    while (Date.now() - convergenceStart < CONVERGE_TIMEOUT_MS) {
      for (const entry of group.handles) drain(entry.peer, entry.key)
      const keys = new Set(group.handles.map((entry) => [...(entry.handle.heads() ?? [])].sort().join(',')))
      if (keys.size === 1) {
        const key = [...keys][0]
        stable = key === last ? stable + 1 : 1
        last = key
        if (stable >= HEAD_STABLE_POLLS) { headSet = key.split(',').filter(Boolean); break }
      } else {
        stable = 0
        last = null
      }
      await sleep(POLL_MS)
    }
    documents.push({ documentId, documentKey: group.documentKey, holders: group.handles.length, headSet, stable: headSet !== null })
  }
  for (const peer of peers) for (const key of peer.watch.keys()) drain(peer, key)
  loop.disable()

  const opHistograms = {}
  for (const type of new Set(peers.flatMap((peer) => Object.keys(peer.histograms)))) {
    opHistograms[type] = mergeLatencyHistograms(peers.map((peer) => peer.histograms[type]).filter(Boolean))
  }
  const sum = (field) => {
    const total = {}
    for (const peer of peers) for (const [type, count] of Object.entries(peer[field])) total[type] = (total[type] ?? 0) + count
    return total
  }
  const nested = (field) => {
    const total = {}
    for (const peer of peers) {
      for (const [type, inner] of Object.entries(peer[field])) {
        if (!total[type]) total[type] = {}
        for (const [key, count] of Object.entries(inner)) total[type][key] = (total[type][key] ?? 0) + count
      }
    }
    return total
  }

  const voids = []
  const failures = []
  if (peers.length !== PEERS) voids.push(`VOID: only ${peers.length}/${PEERS} peers attached`)
  if (!schedule.withinTolerance) voids.push(`VOID: ${schedule.reason}`)
  const unstable = documents.filter((entry) => !entry.stable)
  if (unstable.length > 0) failures.push(`${unstable.length} document(s) did not reach one stable head set inside this worker (${unstable.map((d) => d.documentKey).join(', ')})`)

  const report = {
    instrument: 'verify-diagram-peer-mix',
    startedAt: new Date(startedAt).toISOString(),
    api: API,
    workspace,
    runId: RUN_ID,
    opTypeReading: OP_TYPE_READING,
    mix: MIX,
    cycle: CYCLE,
    diagramSet: DIAGRAM_SET,
    requestedPeers: PEERS,
    connectedPeers: peers.length,
    peerIndexBase: INDEX_BASE,
    totalPeers: TOTAL_PEERS,
    load: { ratePerSecondPerPeer: RATE, durationMs: DURATION_MS, warmupMs: LOAD_WARMUP_MS, warmupEmits: peers.reduce((sum, peer) => sum + peer.warmEmitted, 0), measuredWindowStartedAt: new Date(loadStart).toISOString(), emitLatenessMs: schedule },
    seedFreshness: peers.flatMap((peer) => peer.attachWitnesses.map((witness) => ({ peer: peer.index, ...witness }))),
    observers: { count: OBSERVERS, indices: peers.filter(observes).map((peer) => peer.index) },
    opPlanned: planned,
    opOffered: offered,
    opOfferedVerdict: offeredVerdict,
    opNotOffered: sum('notOffered'),
    opSteps: nested('steps'),
    opEmittedByDocument: nested('emittedByDocument'),
    opReceived: sum('received'),
    opHistograms,
    opLatencyMs: Object.fromEntries(Object.entries(opHistograms).map(([type, histogram]) => [type, summarizeHistogram(histogram)])),
    writeHeadLedger: {
      followWriteHead: true,
      initial: initialHeads,
      switches: ledger,
      distinctObjectHeads: [...new Set(peers.map((peer) => peer.heads.objectHead))],
      distinctConnectionHeads: [...new Set(peers.map((peer) => peer.heads.connectionHead))],
    },
    harnessEventLoopMs: {
      p50: Number((loop.percentile(50) / 1e6).toFixed(3)),
      p99: Number((loop.percentile(99) / 1e6).toFixed(3)),
      max: Number((loop.max / 1e6).toFixed(3)),
    },
    serverEventLoop: { mode: process.env.DIAGRAM_PEER_SERVER_LOOP ?? 'delegated', captured: false, delegated: true },
    convergence: { documents, barrierAt: CONVERGE_AT > 0 ? new Date(CONVERGE_AT).toISOString() : null, elapsedMs: Date.now() - convergenceStart },
    outcome: voids.length > 0 ? 'void' : (failures.length > 0 ? 'failed' : 'passed'),
    voids,
    failures,
    durationMs: Date.now() - startedAt,
  }
  if (STANDALONE) {
    const fleet = evaluateMixFleet([report], {
      totalPeers: TOTAL_PEERS,
      observers: OBSERVERS,
      diagramIds: DIAGRAM_SET.ids,
      expectedChanges: process.env.DIAGRAM_PEER_EXPECTED_JOURNAL !== undefined
        ? envNumber('DIAGRAM_PEER_EXPECTED_JOURNAL', { fallback: 0, minimum: 0, maximum: 10_000_000, integer: true })
        : null,
      mergeLatencyHistograms,
      summarizeHistogram,
    })
    voids.push(...fleet.voids)
    failures.push(...fleet.failures)
    report.standaloneVerdict = { expectedSamples: fleet.expected, sampleLoss: fleet.loss, convergence: fleet.convergence, freshness: fleet.freshness }
    report.outcome = voids.length > 0 ? 'void' : (failures.length > 0 ? 'failed' : 'passed')
  }
  if (REPORT_PATH) writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8')
  console.log(`[mix] offered ${Object.values(offered).reduce((a, b) => a + b, 0)} op(s), received ${Object.values(report.opReceived).reduce((a, b) => a + b, 0)} sample(s), ` +
    `${documents.length} document(s), outcome ${report.outcome}`)
  for (const reason of voids) console.error(`[mix] VOID ${reason}`)
  for (const failure of failures) console.error(`[mix] FAIL ${failure}`)
  return exitCodeForOutcome(report.outcome)
}

main()
  .catch((error) => {
    console.error(`[mix] VOID harness error: ${error?.stack ?? error}`)
    if (REPORT_PATH) {
      writeFileSync(REPORT_PATH, JSON.stringify({ instrument: 'verify-diagram-peer-mix', outcome: 'void', voids: [`VOID: harness error: ${error?.message ?? error}`], failures: [] }, null, 2), 'utf8')
    }
    return exitCodeForOutcome('void')
  })
  .then(async (code) => {
    await Promise.allSettled(openRepos.map((repo) => repo.shutdown?.()))
    process.exit(code ?? 1)
  })
