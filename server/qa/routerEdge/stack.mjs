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
 * The shipped stack (compose.maplespire.yml) under load, through its real
 * nginx, while it is updated, rolled back, and while one router, then one cell, is
 * stopped, killed or frozen.
 *
 *   node qa/routerEdge/stack.mjs <state directory> <step>...            (from server/)
 *
 * Steps: signup | <name>=<action>[+<action>...] | verify. A `name` runs the load
 * for its actions plus 5 s before and SETTLE seconds after; a name in `burst-` writes
 * twenty times more through the AI tools. A name in `ai-` does too, and its
 * /mcp calls carry an `operationId` and are sent again until they succeed, as the
 * tools' help says. `latency:<n>` times n calls of each AI tool, one at a time. Actions:
 *   up:<old|new>:<service>       recreate one service from that release, wait for it
 *   upall:<old|new>              `docker compose up -d`, as an operator types it
 *   stop: kill:<service>         `docker stop`, `docker kill`
 *   pause:<router>               `docker pause` for 30 s; refused for anything else, and
 *                                for a router that holds an advisory lock in PostgreSQL
 *   freeze:<cell>                its loop blocked 30 s; its transactions and advisory
 *                                locks are read before and after, and one left over fails
 *   move:                        the workspace to the other of two slots (`up`, aiWrites.sh)
 *   clearfreeze: lockfreeze:<cell>   the same freeze, the cell's PostgreSQL sessions
 *                                ended 0.3 s after it, so that the other cell always takes
 *                                over; `lockfreeze` also holds the workspace's projection
 *                                lock from before the freeze to its end
 *   pulse:<seconds>              the AI tools write for that long, then stop; a run that
 *                                has one is silent outside its pulses
 *   start:<service>  wait:<seconds>  rm:<service>
 * `owner` as a service is the cell that holds the partition.
 *
 * Four doors, each with NUMBERED writes that a second execution would double:
 *   global  POST /api/me/ai-tokens                 any cell
 *   space   POST /api/ai/tools/create_model_object the owner
 *   mcp     the same tool through POST /mcp        any cell, then the owner
 *   sync    a comment in a DiagramDoc, over the WebSocket, as a browser does
 * No other request is sent twice by this client. `verify` kills both cells (a stop
 * would let them save what they had announced and not stored), starts them, then
 * counts in PostgreSQL and in a cold Automerge client: an acknowledged write is
 * there once; one that failed is there once or not at all. (`sync` can only miss: a
 * comment has one key, and the writer sends again what the server lacks.) A step
 * whose action failed makes its run and `verify` exit 1.
 *
 * The environment names the project, both checkouts and the port; the project must
 * be this bench's own. A cell is never paused, it holds locks in PostgreSQL: its
 * freeze blocks its own loop, through its inspector, and ends by itself.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Repo } from '@automerge/automerge-repo'
import { AuthenticatedWebSocketClientAdapter } from '../authenticatedWebSocketAdapter.mjs'

const run = promisify(execFile)
const [directory, ...steps] = process.argv.slice(2)
const env = (name) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value }
const PROJECT = env('EDGE_PROJECT')
if (!/^rc(38|32)/.test(PROJECT)) throw new Error('EDGE_PROJECT must be a project of this bench (rc38…, rc32…)')
const PORT = Number(env('MAPLESPIRE_WEB_PORT'))
/** Each release: the shipped file of its checkout, the bench identity, its images. */
const FILES = { old: env('EDGE_OLD_FILES').split(','), new: env('EDGE_NEW_FILES').split(',') }
/** Seconds of load after the last action, and how long a pause or a freeze lasts. */
const SETTLE = 12
const FREEZE_MS = 30_000
const stateFile = join(directory, 'state.json')
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { next: Date.now(), writes: [], results: [] }
// Numbered from the clock (far fewer than one write a millisecond): two sign-ups in one
// database that both started at 1 found each other's writes, and hid losses.
const save = () => { writeFileSync(stateFile, JSON.stringify(state)); chmodSync(stateFile, 0o600) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const container = (service) => `${PROJECT}-${service}-1`
const docker = async (...args) => (await run('docker', args, { maxBuffer: 64 << 20 })).stdout.trim()
const sql = (text) => docker('exec', container('postgres'), 'psql', '-U', 'maplespire', '-d', 'maplespire', '-Atc', text)

// ---------------------------------------------------------------- client

/** One request, one connection, never repeated. status 0: no answer. */
function call(method, path, { body, headers = {}, cookie = true, timeout = 90_000 } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const started = Date.now()
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolve({ ...value, ms: Date.now() - started }) } }
    const request = http.request({ host: '127.0.0.1', port: PORT, method, path, agent: false, timeout, headers: {
      Host: `localhost:${PORT}`, ...(cookie && state.cookie ? { Cookie: state.cookie } : {}),
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers,
    } }, (response) => {
      let text = ''
      response.setEncoding('utf8').on('data', (chunk) => { text += chunk })
        .on('end', () => finish({ status: response.statusCode, text, headers: response.headers }))
        .on('error', () => finish({ status: -1, text }))
        .on('close', () => finish({ status: -1, text }))
    })
    request.on('timeout', () => request.destroy()).on('error', (error) => finish({ status: 0, text: error.code ?? '' })).end(payload)
  })
}
async function must(method, path, options) {
  const answer = await call(method, path, options)
  if (answer.status < 200 || answer.status > 399) throw new Error(`${method} ${path} -> ${answer.status} ${answer.text.slice(0, 200)}`)
  return answer
}
const tool = (name, input) => call('POST', `/api/ai/tools/${name}`, { body: { input, landscapeId: state.landscapeId, versionId: state.versionId } })
const mcp = (name, input) => call('POST', '/mcp', { cookie: false,
  headers: { authorization: `Bearer ${state.token}`, accept: 'application/json, text/event-stream' },
  body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } } })

const place = () => `landscapeId=${encodeURIComponent(state.landscapeId)}&versionId=${encodeURIComponent(state.versionId)}`
/** The first read of a workspace builds its read model: 503 until it is there. */
async function project() {
  for (let tries = 0; ; tries += 1) {
    const { status } = await call('GET', `/api/model/page-objects?${place()}&limit=1`)
    if (status === 200) return
    if (tries > 60) throw new Error(`no read model (${status})`)
    await sleep(500)
  }
}

async function signup() {
  const email = `bench-${randomBytes(4).toString('hex')}@edge.example.com`
  const password = randomBytes(18).toString('hex')
  const legalVersion = /LEGAL_VERSION = '([^']+)'/.exec(readFileSync(new URL('../../src/auth/legal.ts', import.meta.url), 'utf8'))[1]
  await must('POST', '/api/auth/register', { body: { email, password, legalVersion } })
  // Either cell may have written the mail.
  let link
  for (const cell of ['api', 'api-b']) {
    const mail = await docker('exec', container(cell), 'sh', '-c', `cat $(grep -l '${email}' /tmp/maplespire-outbox/*.json 2>/dev/null) /dev/null`)
    link ??= /(\/api\/auth\/verify-email\?token=[^\s"<>\\&]+)/.exec(mail)?.[1]
  }
  if (!link) throw new Error('no confirmation mail')
  await must('GET', link)
  const login = await must('POST', '/api/auth/password-login', { body: { email, password, legalVersion } })
  state.cookie = /maplespire_session=[^;]+/.exec(String(login.headers['set-cookie']))[0]
  const { landscapes } = JSON.parse((await must('GET', '/api/landscapes')).text)
  state.landscapeId = landscapes[0].id
  const root = JSON.parse((await must('GET', `/api/automerge/root?landscapeId=${encodeURIComponent(state.landscapeId)}&versionId=current`)).text)
  state.versionId = root.versionId
  state.token = JSON.parse((await must('POST', '/api/me/ai-tokens', { body: { name: 'bench' } })).text).token
  const diagram = await tool('create_diagram', { name: 'edge', type: 'context' })
  if (diagram.status !== 200) throw new Error(`create_diagram ${diagram.status} ${diagram.text.slice(0, 300)}`)
  for (let tries = 0; !state.diagramUrl; tries += 1) {
    if (tries > 60) throw new Error('the diagram never reached the read model')
    await project()
    state.diagramUrl = await sql(`SELECT data->>'docUrl' FROM ro_diagrams WHERE version_id = '${state.versionId}' AND data->>'name' = 'edge'`)
    if (!state.diagramUrl) await sleep(500)
  }
  save()
}

function peer() {
  const query = new URLSearchParams({ landscapeId: state.landscapeId, versionId: state.versionId })
  const adapter = new AuthenticatedWebSocketClientAdapter(`ws://127.0.0.1:${PORT}/automerge?${query}`, state.cookie)
  adapter.onError = () => {}
  const wanted = state.diagramUrl.replace('automerge:', '')
  const only = async (_peer, id) => id === wanted
  return { adapter, repo: new Repo({ network: [adapter], shareConfig: { announce: only, access: only } }) }
}

// ---------------------------------------------------------------- load

async function underLoad(name, act, pulsed) {
  writeUntil = pulsed ? 0 : Infinity
  const from = Date.now()
  const samples = []
  const pending = new Set()
  const accepted = (kind, answer) => answer.status === 200 && (kind !== 'mcp' || /"result"/.test(answer.text) && !/"isError":\s*true/.test(answer.text))
  const record = (kind, promise, write) => {
    const at = Date.now() - from
    const done = promise.then((answer) => {
      const ok = accepted(kind, answer)
      samples.push({ kind: answer.repeated ? `${kind} repeated` : kind, at, ms: answer.ms, ok, status: answer.status, text: ok ? undefined : answer.text.slice(0, 160) })
      if (write) state.writes.push({ ...write, ok, answered: from + at + answer.ms })
    })
    pending.add(done)
    void done.finally(() => pending.delete(done))
  }
  const every = (ms, act) => setInterval(act, ms)
  const named = name.startsWith('ai-')
  const tools = named || name.startsWith('burst-') ? 25 : 500
  const create = (n) => ({ type: 'system', name: `m-${n}`, landscapeId: state.landscapeId, versionId: state.versionId, ...(named ? { operationId: `${name}-${from}-${n}` } : {}) })
  /** Each refusal of a named write: [n, try, sent at, ms, status, words]. */
  const refusals = []
  /** Sent again until it succeeds, for a minute; each answer is a sample. */
  const insist = async (n) => {
    const started = Date.now()
    for (let tries = 1; ; tries += 1) {
      const sent = Date.now()
      const answer = await mcp('create_model_object', create(n))
      if (accepted('mcp', answer) || Date.now() - started > 60_000) return { ...answer, repeated: tries > 1, ms: Date.now() - started }
      refusals.push([n, tries, sent - from, answer.ms, answer.status, (/"(?:text|error)":\s*"([^"]{0,60})/.exec(answer.text ?? '')?.[1] ?? '')])
      samples.push({ kind: 'mcp refused', at: sent - from, ms: answer.ms, ok: false, status: answer.status, text: answer.text.slice(0, 160) })
      await sleep(1_000)
    }
  }
  const timers = [
    every(50, () => record('read global', call('GET', '/api/landscapes'))),
    every(50, () => record('read space', call('GET', `/api/model/page-objects?${place()}&limit=1`))),
    every(250, () => { const n = state.next++; record('write global', call('POST', '/api/me/ai-tokens', { body: { name: `g-${n}` } }), { door: 'global', n }) }),
    // nginx gives a DELETE one try, a POST two: only this kind shows the difference.
    every(250, () => { const n = state.next++; record('delete', call('POST', '/api/me/ai-tokens', { body: { name: `d-${n}` } }).then((made) => made.status === 200 || made.status === 201
      ? call('DELETE', `/api/me/ai-tokens/${encodeURIComponent(JSON.parse(made.text).info.id)}`)
      : { status: 200, text: '', ms: 0 })) }),
    every(tools, () => { if (!writing()) return; const n = state.next++; record('write space', tool('create_model_object', { type: 'system', name: `s-${n}` }), { door: 'space', n }) }),
    every(tools, () => { if (!writing()) return; const n = state.next++; record('mcp', named ? insist(n) : mcp('create_model_object', create(n)), { door: 'mcp', n }) }),
  ]

  // Ten tabs: a sync peer each, one of which types; and the event stream they keep.
  const peers = Array.from({ length: 10 }, peer)
  const writer = await peers[0].repo.find(state.diagramUrl)
  const typing = every(500, () => {
    const n = state.next++
    writer.change((document) => { document.comments ??= {}; document.comments[`c-${n}`] = { id: `c-${n}`, text: `c-${n}` } })
    state.writes.push({ door: 'sync', n, ok: true, at: Date.now() })
  })
  const streams = []
  let stopping = false
  const openStream = (slot) => {
    if (stopping) return
    const opened = { at: Date.now() - from, status: 0 }
    const request = http.get({ host: '127.0.0.1', port: PORT, agent: false, path: `/api/model/cache/events?${place()}`, headers: { Host: `localhost:${PORT}`, Cookie: state.cookie } }, (response) => {
      opened.status = response.statusCode
      response.resume().on('error', () => {}).on('close', () => { if (stopping) return; opened.closed = Date.now() - from; setTimeout(() => openStream(slot), 2_000) })
    })
    slot.request = request
    streams.push(opened)
    request.on('error', () => { if (!opened.status) { opened.closed = Date.now() - from; setTimeout(() => openStream(slot), 2_000) } })
  }
  const slots = Array.from({ length: 5 }, () => ({}))
  slots.forEach(openStream)

  await sleep(5_000)
  const marks = []
  const mark = (label) => { marks.push({ label, at: Date.now() - from }); console.error(`${name} +${((Date.now() - from) / 1000).toFixed(1)}s ${label}`) }
  let failure
  try { await act(mark) } catch (error) { failure = String(error.message).slice(0, 600); mark(`FAILED ${failure}`) }
  await sleep(SETTLE * 1_000)
  timers.forEach(clearInterval)
  clearInterval(typing)
  stopping = true
  await Promise.all(pending)
  // Refused for a minute, or blocked for good? Once more, in calm, one at a time.
  // The write stays refused for the verdict; accepted here, `verify` looks for it.
  const onceMore = { sent: 0, accepted: 0, refused: [] }
  for (const { n } of state.writes.filter(({ door, ok, answered }) => named && door === 'mcp' && !ok && answered >= from)) {
    const answer = await mcp('create_model_object', create(n))
    onceMore.sent += 1
    if (accepted('mcp', answer)) { onceMore.accepted += 1; state.writes.push({ door: 'mcp', n, ok: true, answered: Date.now() }) }
    else onceMore.refused.push([n, answer.status, (answer.text ?? '').slice(0, 160)])
  }
  slots.forEach(({ request }) => request?.destroy())
  // The writer keeps its document until the server has all of it.
  await sleep(3_000)
  // Without a socket at the end, what was typed since the last one is still here.
  const { remotePeerId, connectionTimeline, closeTimeline } = peers[0].adapter
  const joined = connectionTimeline.at(-1)?.at ?? 0
  const cut = remotePeerId ? Infinity : closeTimeline.find(({ at }) => at >= joined)?.at ?? 0
  for (const write of state.writes) if (write.at) { write.ok = write.at < cut; delete write.at }
  for (const { adapter } of peers) adapter.disconnect()

  const kinds = {}
  for (const kind of [...new Set(samples.map((sample) => sample.kind))]) {
    const all = samples.filter((sample) => sample.kind === kind)
    const bad = all.filter(({ ok }) => !ok).sort((x, y) => x.at - y.at)
    const latencies = all.map(({ ms }) => ms).sort((x, y) => x - y)
    const statuses = {}
    for (const { status, text } of bad) { const key = `${status} ${/"(?:error|outcome)":\s*"([^"]+)"/.exec(text ?? '')?.[1] ?? ''}`.trim(); statuses[key] = (statuses[key] ?? 0) + 1 }
    // What the refusals say, and until when: most /mcp ones are a 200.
    const said = {}
    for (const { text, at } of bad) { const key = (/"text":\s*"([^"]{0,90})/.exec(text ?? '')?.[1] ?? /"error":\s*"([^"]{0,90})/.exec(text ?? '')?.[1] ?? '').trim(); said[key] = { times: (said[key]?.times ?? 0) + 1, last: at } }
    kinds[kind] = { requests: all.length, failed: bad.length, statuses, said, ...(bad.length ? { firstFailure: bad[0].at, lastFailure: bad.at(-1).at, example: bad[0].text } : {}),
      p50: latencies[latencies.length >> 1], p95: latencies[Math.floor(latencies.length * 0.95)], p99: latencies[Math.floor(latencies.length * 0.99)], max: latencies.at(-1), over2s: all.filter(({ ms }) => ms > 2_000).length }
  }
  // A tab without its socket: from each close to the next peer message.
  const gaps = peers.flatMap(({ adapter }) => adapter.closeTimeline.filter(({ at }) => at - from > 3_000)
    .map((close) => (adapter.connectionTimeline.find(({ at }) => at > close.at)?.at ?? NaN) - close.at))
  const failures = samples.filter(({ ok }) => !ok).slice(0, 200).map(({ kind, at, ms, status }) => [kind, at, ms, status])
  const result = { name, startedAt: new Date(from).toISOString(), marks, failure, kinds, failures, onceMore, refusals,
    sockets: { closes: gaps.length, reconnected: gaps.filter(Number.isFinite).length, longestGapMs: Math.max(0, ...gaps.filter(Number.isFinite)) },
    streams: { opened: streams.length, refused: streams.filter(({ status }) => status !== 200).length, cut: streams.filter(({ status, closed }) => status === 200 && closed).length } }
  state.results.push(result)
  save()
  console.log(JSON.stringify(result))
  // A failure that was never caused proves nothing: neither this step nor `verify`.
  if (failure) process.exitCode = 1
}

/** One call at a time and nothing else: what an answer costs the caller. The read is the witness. */
async function latency(times) {
  const tag = randomBytes(3).toString('hex')
  const made = async (input) => { const answer = await tool('create_model_object', input); return /"id":\s*"([^"]+)"/.exec(answer.text)?.[1] }
  const [one, two] = [await made({ type: 'system', name: `l-${tag}-one` }), await made({ type: 'system', name: `l-${tag}-two` })]
  if (!one || !two) throw new Error('latency: no object to work on')
  const calls = {
    list_diagrams: () => ({}),
    create_model_object: (i) => ({ type: 'system', name: `l-${tag}-${i}` }),
    update_model_object: (i) => ({ id: one, description: `${tag} ${i}` }),
    create_connection: (i) => ({ fromId: one, toId: two, label: `l-${tag}-${i}` }),
    create_architecture: (i) => ({ systems: [{ name: `l-${tag}-a${i}`, description: 'a' }, { name: `l-${tag}-b${i}`, description: 'b' }], connections: [{ from: `l-${tag}-a${i}`, to: `l-${tag}-b${i}`, label: 'uses' }] }),
  }
  const taken = Object.fromEntries(Object.keys(calls).map((name) => [name, []]))
  // In turn, so that a slow minute of the machine falls on every tool. The first
  // five of each are not counted: the process and the document warm up.
  for (let i = -5; i < times; i += 1) for (const [name, input] of Object.entries(calls)) {
    const answer = await tool(name, input(i))
    if (answer.status !== 200) throw new Error(`latency: ${name} ${answer.status} ${answer.text.slice(0, 200)}`)
    if (i >= 0) taken[name].push(answer.ms)
  }
  const tools = Object.fromEntries(Object.entries(taken).map(([name, all]) => {
    all.sort((a, b) => a - b)
    const at = (share) => all[Math.min(all.length - 1, Math.floor(all.length * share))]
    return [name, { calls: all.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: all.at(-1) }]
  }))
  const result = { name: 'latency', startedAt: new Date().toISOString(), tools }
  state.results.push(result)
  save()
  console.log(JSON.stringify(result))
}

// ---------------------------------------------------------------- actions

async function owner() {
  const keys = (await docker('exec', container('redis'), 'redis-cli', '--raw', 'KEYS', 'maplespire:sync-cell:partition:*:0:owner')).split('\n').filter(Boolean)
  const holder = keys[0] ? (await docker('exec', container('redis'), 'redis-cli', '--raw', 'GET', keys[0])).split('|')[0] : ''
  return { 'maplespire-home': 'api', 'maplespire-home-b': 'api-b' }[holder] ?? (() => { throw new Error(`no owner (${holder})`) })()
}

/** Until when the AI tools write: always, but for a run that has a `pulse`. */
let writeUntil = Infinity
const writing = () => Date.now() < writeUntil
/** The workspace is about to leave its cell, or its cell to die: `verify` counts up to here. */
const broken = (kind, service, died) => { state.deaths = [...(state.deaths ?? []), { kind, service, died }] }

/** The cell PostgreSQL knows for the workspace; with two slots Redis has two owners. */
const holder = () => sql(`SELECT cell_id FROM sync_workspace_ownership WHERE version_id = '${state.versionId}' AND released_at IS NULL`)
/** Puts the workspace in the slot it is not in, and waits for the other cell to hold it. */
async function move(mark) {
  const left = await holder()
  // The generation and the hash are the build's own.
  const [generation, hashed] = (await docker('exec', container('api'), 'node', '--input-type=module', '-e', `
    import { syncCellPartitionConfig, workspacePartition } from './dist/syncCells/assignment.js'
    const { topologyGeneration, partitionCount } = syncCellPartitionConfig(process.env)
    if (partitionCount !== 2 || process.env.SYNC_CELL_PLACEMENT_MODE !== 'placed') throw new Error('two placed slots are needed (up, in aiWrites.sh)')
    console.log(topologyGeneration + '|' + workspacePartition({ landscapeId: process.argv[1], versionId: process.argv[2] }, 2))`, state.landscapeId, state.versionId)).split('|')
  const now = await sql(`SELECT partition FROM workspace_placement WHERE version_id = '${state.versionId}' AND topology_generation = '${generation}'`)
  const started = Date.now()
  await sql(`INSERT INTO workspace_placement (landscape_id, version_id, partition, topology_generation)
    VALUES ('${state.landscapeId}', '${state.versionId}', ${1 - Number(now === '' ? hashed : now)}, '${generation}')
    ON CONFLICT (topology_generation, landscape_id, version_id) DO UPDATE SET partition = EXCLUDED.partition`)
  for (let to = left; ; to = await holder()) {
    if (to && to !== left) { broken('move', left, Date.now()); mark(`  ${left} -> ${to} in ${Date.now() - started} ms`); return }
    if (Date.now() - started > 60_000) throw new Error(`the workspace stayed on ${left}`)
    await sleep(20)
  }
}

/** Blocks the loop of the container's node for `ms`, from inside, and returns. */
const FREEZE = `
const { readdirSync, readFileSync } = require('node:fs')
const pid = readdirSync('/proc').filter((name) => /^\\d+$/.test(name)).map(Number).sort((a, b) => a - b).find((id) => { try { return /^node\\0dist\\//.test(readFileSync('/proc/' + id + '/cmdline', 'latin1')) } catch { return false } })
process.kill(pid, 'SIGUSR1')
setTimeout(async () => {
  const [{ webSocketDebuggerUrl }] = await (await fetch('http://127.0.0.1:9229/json/list')).json()
  const socket = new WebSocket(webSocketDebuggerUrl)
  socket.onopen = () => { socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'setTimeout(() => { const until = Date.now() + ' + process.argv[1] + '; while (Date.now() < until); }, 50)' } })) }
  socket.onmessage = ({ data }) => { const { error, result } = JSON.parse(data); process.exit(error || result.exceptionDetails ? 1 : 0) }
  socket.onerror = () => process.exit(1)
}, 500)`
/** Whether the container's server answers anything within 3 s. */
const answers = (service) => docker('exec', container(service), 'node', '-e', `fetch('http://127.0.0.1:3001/api/ready', { signal: AbortSignal.timeout(3000) }).then(() => process.exit(0), () => process.exit(1))`).then(() => true, () => false)

/** What the sessions of a container hold in PostgreSQL. */
async function held(service) {
  const address = await docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container(service))
  const [sessions, transactions, oldTransactions, advisory] = (await sql(`SELECT count(*), count(xact_start), count(*) FILTER (WHERE xact_start < now() - interval '5 seconds'),
    (SELECT count(*) FROM pg_locks l JOIN pg_stat_activity b ON b.pid = l.pid WHERE l.locktype = 'advisory' AND b.client_addr = '${address}')
    FROM pg_stat_activity WHERE client_addr = '${address}'`)).split('|').map(Number)
  if (!sessions) throw new Error(`no PostgreSQL session of ${service}`)
  return { sessions, transactions, oldTransactions, advisory }
}

/**
 * A freeze whose locks are CHOSEN. The PostgreSQL sessions of the frozen cell are ended
 * just after its loop stops, so no lock it held by chance survives. With `hold`, a session
 * of this bench holds the projection mutex of the loaded workspace instead: it is taken
 * before the freeze and kept until its end. That session ends BY ITSELF on the server
 * (pg_sleep then the end of psql), whatever happens to this script.
 */
async function chosenFreeze(service, hold, mark) {
  const address = await docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container(service))
  const key = `read-model-projection:${state.landscapeId}:${state.versionId}`
  if (/'/.test(key)) throw new Error('unexpected key')
  const LOCKS = `SELECT count(*) FILTER (WHERE l.granted AND a.application_name = 'edge-holder'), count(*) FILTER (WHERE NOT l.granted AND a.application_name <> 'edge-holder'),
    count(*) FILTER (WHERE l.granted AND a.application_name <> 'edge-holder')
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('${key}', 0)`
  const look = async () => { const [mine, waiting, others] = (await sql(LOCKS)).split('|').map(Number); return { at: Date.now(), mine, waiting, others } }
  let holder
  if (hold) {
    holder = docker('exec', '-e', 'PGAPPNAME=edge-holder', container('postgres'), 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'maplespire', '-d', 'maplespire', '-Atc',
      `SET statement_timeout = '40s'; SELECT pg_advisory_lock(hashtextextended('${key}', 0)); SELECT pg_sleep(32)`).then(() => 'ended', (error) => 'FAILED ' + String(error.message).slice(0, 200))
    for (let tries = 0; (await look()).mine !== 1; tries += 1) { if (tries > 80) throw new Error('the lock was never granted'); await sleep(50) }
    mark('  lock held')
  }
  const written = state.writes.filter(({ door, ok }) => ok && (door === 'space' || door === 'mcp')).length
  await docker('exec', container(service), 'node', '-e', FREEZE, String(FREEZE_MS))
  const frozenAt = Date.now()
  broken('freeze', service, frozenAt)
  mark(`  frozen, ${written} AI writes acknowledged before`)
  await sleep(300)
  const ended = await sql(`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE client_addr = '${address}'`)
  mark(`  ${ended} sessions of the frozen cell ended`)
  const samples = []
  let midway
  while (Date.now() - frozenAt < FREEZE_MS - 1_500) {
    samples.push(await look())
    midway ??= Date.now() - frozenAt > FREEZE_MS / 3 ? Promise.all([answers(service), owner().catch((error) => error.message)]) : undefined
    await sleep(1_000)
  }
  const [answered, next] = await midway
  if (answered) throw new Error(`${service} was not frozen`)
  const seen = { samples: samples.length, heldByUs: samples.filter(({ mine }) => mine === 1).length, heldByOthers: samples.filter(({ others }) => others > 0).length,
    withWaiters: samples.filter(({ waiting }) => waiting > 0).length, mostWaiting: Math.max(...samples.map(({ waiting }) => waiting)) }
  mark(`  locks ${JSON.stringify(seen)}`)
  if (hold) { mark(`  holder ${await holder}`); if ((await look()).mine) throw new Error('the lock was not given back') }
  await sleep(Math.max(0, frozenAt + FREEZE_MS + 8_000 - Date.now()))
  // Same length for every pass: whether it answers by then is a result, not an error.
  mark(`  awake 8 s after the freeze: ${await answers(service)}`)
  mark(`  after: owner halfway ${next}, now ${await owner().catch((error) => error.message)}`)
  if (hold && (seen.heldByUs !== seen.samples || seen.withWaiters === 0)) throw new Error('VOID: the lock was not held, or nobody waited for it')
}

async function act(action, mark) {
  const [verb, ...rest] = action.split(':')
  let service = rest.at(-1)
  if (service === 'owner') { service = await owner(); state.lastOwner = service }
  if (service === 'lastOwner') service = state.lastOwner
  if (verb === 'wait') { await sleep(Number(service) * 1_000); return }
  if (verb === 'pulse') { writeUntil = Date.now() + Number(service) * 1_000; return }
  mark(`${verb} ${rest.slice(0, -1).concat(service).join(' ')}`)
  if (verb === 'upall') {
    await run('docker', ['compose', '-p', PROJECT, ...FILES[service].flatMap((file) => ['-f', file]), 'up', '-d', '--no-build', '--wait', '--wait-timeout', '240',
      ...['postgres', 'redis', 'render-cache', 'api', 'api-b', 'sync-ws-router', ...(service === 'new' ? ['sync-ws-router-b'] : []), 'web']], { maxBuffer: 64 << 20 })
  } else if (verb === 'up') {
    await run('docker', ['compose', '-p', PROJECT, ...FILES[rest[0]].flatMap((file) => ['-f', file]), 'up', '-d', '--no-build', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '180', service], { maxBuffer: 64 << 20 })
  } else if (verb === 'stop') await docker('stop', '-t', '45', container(service))
  else if (verb === 'kill') {
    await docker('kill', container(service))
    const died = Date.parse(await docker('inspect', '-f', '{{.State.FinishedAt}}', container(service)))
    mark(`  dead at ${new Date(died).toISOString()}`)
    broken('kill', service, died)
  }
  else if (verb === 'move') await move(mark)
  else if (verb === 'rm') { await docker('stop', '-t', '45', container(service)); await docker('rm', container(service)) }
  else if (verb === 'pause') {
    if (!/^sync-ws-router(-b)?$/.test(service)) throw new Error(`${service} is not a router`)
    const address = await docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container(service))
    const locks = `FROM pg_stat_activity a LEFT JOIN pg_locks l ON l.pid = a.pid AND l.locktype = 'advisory' WHERE a.client_addr = '${address}'`
    const [sessions, held] = (await sql(`SELECT count(DISTINCT a.pid), count(l.pid) ${locks}`)).split('|').map(Number)
    mark(`  ${sessions} PostgreSQL sessions, ${held} advisory locks`)
    if (!sessions || held) throw new Error('not paused')
    await docker('pause', container(service))
    try { await sleep(FREEZE_MS) } finally { await docker('unpause', container(service)) }
  } else if (verb === 'clearfreeze' || verb === 'lockfreeze') {
    if (!/^api(-b)?$/.test(service)) throw new Error(`${service} is not a cell`)
    await chosenFreeze(service, verb === 'lockfreeze', mark)
  } else if (verb === 'freeze') {
    if (!/^api(-b)?$/.test(service)) throw new Error(`${service} is not a cell`)
    const before = await held(service)
    const holder = await owner()
    if (!await answers(service)) throw new Error(`${service} does not answer before the freeze`)
    mark(`  project ${PROJECT}, container ${container(service)}, before ${JSON.stringify(before)}`)
    // The end is in the injected code: it needs neither this process nor the inspector.
    await docker('exec', container(service), 'node', '-e', FREEZE, String(FREEZE_MS))
    broken('freeze', service, Date.now())
    await sleep(FREEZE_MS / 2)
    const [answered, next] = [await answers(service), await owner().catch((error) => error.message)]
    mark(`  halfway: answers ${answered}, owner ${next}, ${JSON.stringify(await held(service))}`)
    await sleep(FREEZE_MS / 2 + 6_000)
    if (answered) throw new Error(`${service} was not frozen`)
    if (holder === service && (next === service || !/^api(-b)?$/.test(next))) throw new Error('nobody took the workspace over')
    if (!await answers(service)) throw new Error(`${service} did not wake`)
    const after = await held(service)
    mark(`  after: owner ${await owner()}, ${JSON.stringify(after)}`)
    if (after.oldTransactions || after.advisory > before.advisory) throw new Error('a transaction or a lock was left over')
  }
  else if (verb === 'start') {
    await docker('start', container(service))
    for (let tries = 0; await docker('inspect', '-f', '{{.State.Health.Status}}', container(service)) !== 'healthy'; tries += 1) {
      if (tries > 180) throw new Error(`${service} never became healthy`)
      await sleep(1_000)
    }
  } else throw new Error(`unknown action ${action}`)
  mark(`  done`)
}

async function verify() {
  const failed = state.results.filter(({ failure }) => failure).map(({ name }) => name)
  // The witness: two tokens of one name, which the count must find twice.
  for (let copy = 0; copy < 2; copy += 1) await must('POST', '/api/me/ai-tokens', { body: { name: `g-${state.next}` } })
  const witness = state.next++
  // The routers' own counters, before anything restarts.
  const metrics = {}
  for (const service of ['sync-ws-router', 'sync-ws-router-b', 'api', 'api-b']) {
    const port = service.startsWith('api') ? 3001 : 9464
    metrics[service] = (await docker('exec', container(service), 'node', '-e', `fetch('http://127.0.0.1:${port}/metrics',{headers:{authorization:'Bearer '+process.env.METRICS_TOKEN}}).then(r=>r.text()).then(t=>console.log(t))`).catch(() => ''))
      .split('\n').filter((line) => /^maplespire_sync_(cell_http_relays_total|router_http_requests_total|router_admissions_total|router_http_second_tries_total|router_cell_waiting_requests)/.test(line) && !/ 0$/.test(line))
  }
  await docker('kill', container('api'), container('api-b'))
  for (const cell of ['api', 'api-b']) await act(`start:${cell}`, () => {})
  await sleep(5_000)
  await project()
  await sleep(5_000)
  const names = async (table, column) => (await sql(`SELECT ${column} FROM ${table}`)).split('\n')
  const count = (values) => { const counts = new Map(); for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1); return counts }
  const tokens = count(await names('ai_api_tokens', 'name'))
  const objects = count(await names('ro_objects', 'name'))
  const cold = peer()
  const handle = await cold.repo.find(state.diagramUrl)
  await sleep(2_000)
  const comments = count(Object.keys(handle.doc().comments ?? {}))
  cold.adapter.disconnect()
  const found = { global: (n) => tokens.get(`g-${n}`) ?? 0, space: (n) => objects.get(`s-${n}`) ?? 0, mcp: (n) => objects.get(`m-${n}`) ?? 0, sync: (n) => comments.get(`c-${n}`) ?? 0 }
  const verdict = {}
  for (const door of Object.keys(found)) {
    const all = state.writes.filter((write) => write.door === door)
    const acknowledged = all.filter(({ ok }) => ok)
    const failed = all.filter(({ ok }) => !ok)
    verdict[door] = { acknowledged: acknowledged.length, missing: acknowledged.filter(({ n }) => found[door](n) === 0).map(({ n }) => n),
      twice: all.filter(({ n }) => found[door](n) > 1).map(({ n }) => n), failed: failed.length, failedButExecuted: failed.filter(({ n }) => found[door](n) === 1).length }
  }
  const control = { absent: found.global(state.next), seenTwice: found.global(witness) }
  state.results.push({ name: 'verify', verdict, metrics, control, failed })
  save()
  console.log(JSON.stringify({ verdict, metrics, control, failed }, null, 1))
  // The AI tools answer before the write is stored: for each stretch that ends with
  // the death of a cell, how many answers, how many are missing and how old they were.
  const breaks = state.deaths ?? []
  const deaths = [...breaks.map(({ died }) => died), Infinity]
  const aroundTheKills = Object.fromEntries(['space', 'mcp', 'global'].map((door) => [door, deaths.map((died, index) => {
    const answered = state.writes.filter((write) => write.door === door && write.ok && write.answered > (deaths[index - 1] ?? 0) && write.answered <= died)
    const ages = answered.filter(({ n }) => verdict[door].missing.includes(n)).map((write) => Math.round(died - write.answered)).sort((a, b) => a - b)
    return { until: died === Infinity ? 'the end' : new Date(died).toISOString(), kind: breaks[index]?.kind, acknowledged: answered.length, missing: ages.length,
      ...(died === Infinity ? {} : { answeredInTheLast100ms: answered.filter((write) => died - write.answered < 100).length, answeredInTheLast5s: answered.filter((write) => died - write.answered < 5_000).length, missingAnsweredMsBefore: ages.length ? [ages[0], ages.at(-1)] : null }) }
  })]))
  console.log(JSON.stringify({ aroundTheKills }))
  state.results.at(-1).aroundTheKills = aroundTheKills
  save()
  const bad = Object.values(verdict).some(({ missing, twice, acknowledged }) => missing.length || twice.length || acknowledged === 0)
  if (bad || failed.length || control.absent !== 0 || control.seenTwice !== 2) process.exitCode = 1
}

for (const step of steps) {
  const split = step.indexOf('=')
  if (step === 'signup') await signup()
  else if (step === 'verify') await verify()
  else if (step.startsWith('latency:')) await latency(Number(step.slice(8)))
  else if (split > 0) await underLoad(step.slice(0, split), async (mark) => { for (const action of step.slice(split + 1).split('+')) await act(action, mark) }, step.includes('pulse:'))
  else throw new Error(`unknown step ${step}`)
}
process.exit()
