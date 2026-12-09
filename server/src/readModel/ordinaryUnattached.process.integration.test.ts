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
 * the unattached-head fix — a diagram created in an ORDINARY workspace by a
 * full-model client ALONE, after a server restart, reaches `ro_diagrams`.
 *
 * Testing the diagram-definition fixes found the row missing: a full-model client syncs over
 * the socket and never calls `/api/model/*`, and without sync cells the only
 * thing that made an ordinary workspace's projector resident was such a read
 * (`ensureWorkspace`) — or being the default workspace, which boot attaches.
 * A non-default workspace written by full-model clients only was therefore
 * never projected after a restart, for as long as nobody read it.
 *
 * Out of process on purpose, like `serverShutdown.process.integration.test.ts`:
 * the wiring under test is `startAutomergeSync`'s, inside `src/index.ts`,
 * which no test can load. The client is a headless Automerge peer on a socket
 * routed to the workspace — what a browser in full-model mode holds — and the
 * test never calls `/api/model/*` for the workspace it judges.
 *
 * Two workspaces, both created before the restart and both written after it:
 *  - A is never read: its row must appear by the sync path alone (the defect);
 *  - B is read once (`/api/model/cache/estimate`, the path that has always
 *    attached): the CONTROL that the write reached the server and that the
 *    oracle can see a projected diagram, so A's red is "not projected", not
 *    "not written" or "the query is wrong".
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { getHeads } from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { BrowserWebSocketClientAdapter } from '@automerge/automerge-repo-network-websocket'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const CONNECTION = process.env.TEST_DATABASE_URL
const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
/** Longer than the residency throttle (5 s) plus a cold build of an
 * almost-empty workspace (tens of ms), with room for a loaded CI host. */
const PROJECTION_BUDGET_MS = 20_000

interface Workspace { landscapeId: string; versionId: string }
interface ServerProcess { child: ChildProcess; port: number; output: () => string }

async function freePort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const query = (w: Workspace) => new URLSearchParams({ landscapeId: w.landscapeId, versionId: w.versionId }).toString()

async function bootServer(databaseUrl: string): Promise<ServerProcess> {
  const port = await freePort()
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_ADDRESS: '127.0.0.1',
      DATABASE_URL: databaseUrl,
      AUTH: 'off',
      READ_MODEL: 'on',
      NODE_ENV: 'development',
      REDIS_URL: '',
      // No sync cells: the configuration the defect lived in.
      SYNC_CELL_OWNERSHIP: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let out = ''
  child.stdout!.on('data', (chunk) => { out += String(chunk) })
  child.stderr!.on('data', (chunk) => { out += String(chunk) })
  const readyBy = Date.now() + 120_000
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/api/ready`).then((r) => r.ok).catch(() => false)
    if (ok) break
    if (Date.now() > readyBy || child.exitCode !== null) throw new Error(`server never ready:\n${out.slice(-4000)}`)
    await sleep(250)
  }
  return { child, port, output: () => out }
}

async function stopServer(server: ServerProcess): Promise<void> {
  if (server.child.exitCode !== null) return
  const exited = once(server.child, 'exit')
  server.child.kill('SIGTERM')
  const timer = setTimeout(() => server.child.kill('SIGKILL'), 30_000)
  await exited
  clearTimeout(timer)
}

async function createLandscape(port: number, name: string): Promise<Workspace> {
  const response = await fetch(`http://127.0.0.1:${port}/api/landscapes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  expect(response.status).toBe(200)
  const { landscape } = await response.json() as { landscape: { id: string; defaultVersionId: string } }
  return { landscapeId: landscape.id, versionId: landscape.defaultVersionId }
}

async function findWithRetry<T>(repo: Repo, url: AutomergeUrl): Promise<DocHandle<T>> {
  let lastError: unknown
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      return await repo.find<T>(url)
    } catch (error) {
      lastError = error
      repo.removeFromCache?.(url.replace(/^automerge:/, '') as never)
      await sleep(200)
    }
  }
  throw lastError
}

async function durable(port: number, workspace: Workspace, handle: DocHandle<unknown>): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${port}/api/automerge/durable-heads?${query(workspace)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ documents: [{ documentId: handle.documentId, heads: getHeads(handle.doc() as never) }] }),
  })
  if (!response.ok) return false
  const body = await response.json() as { documents?: { documentId: string; durable: boolean }[] }
  return body.documents?.find((d) => d.documentId === handle.documentId)?.durable === true
}

/** What a full-model browser does to create a diagram: a DiagramDoc, then its
 * meta in the registry shard. The socket is ROUTED to the workspace, as every
 * browser socket is (`workspaceWebSocketUrl`). The repo stays open until the
 * server says both documents are durable — the creator is their only holder
 * until then. */
async function createDiagramAsFullModelClient(port: number, workspace: Workspace, diagramId: string): Promise<Repo> {
  const repo = new Repo({
    network: [new BrowserWebSocketClientAdapter(`ws://127.0.0.1:${port}/automerge?${query(workspace)}`)],
    sharePolicy: async () => true,
  })
  const rootResponse = await fetch(`http://127.0.0.1:${port}/api/automerge/root?${query(workspace)}`)
  expect(rootResponse.status).toBe(200)
  const { url: rootUrl } = await rootResponse.json() as { url: AutomergeUrl }
  const root = await findWithRetry<{ shardUrls: AutomergeUrl[] }>(repo, rootUrl)
  const shardUrl = root.doc()!.shardUrls.at(-1)!
  const shard = await findWithRetry<{ diagrams: Record<string, unknown> }>(repo, shardUrl)
  const diagram = repo.create({
    name: diagramId, type: 'context', description: '', objectIds: [], connectionIds: [], groupIds: [],
    layouts: {}, comments: {}, flows: {}, checkpoints: [],
  })
  shard.change((d) => {
    d.diagrams[diagramId] = {
      id: diagramId, name: diagramId, type: 'context', docUrl: diagram.url,
      objectIds: [], connectionIds: [], groupIds: [],
    }
  })
  const by = Date.now() + 30_000
  while (!(await durable(port, workspace, shard as DocHandle<unknown>)) || !(await durable(port, workspace, diagram as DocHandle<unknown>))) {
    if (Date.now() > by) throw new Error(`the server never held ${diagramId}'s documents durably`)
    await sleep(250)
  }
  return repo
}

describe.skipIf(!CONNECTION)('T-ORD-UNATTACHED — a full-model client alone, after a restart (real server process)', () => {
  const database = `ord_unattached_${process.pid}_${Date.now()}`
  let admin: pg.Client
  let db: pg.Client | null = null
  let server: ServerProcess | null = null
  const repos: Repo[] = []
  let unread: Workspace
  let readControl: Workspace

  const diagramRow = async (workspace: Workspace, id: string) => (await db!.query(
    'SELECT 1 FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
    [workspace.landscapeId, workspace.versionId, id],
  )).rowCount === 1

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: CONNECTION })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`)
    const url = new URL(CONNECTION!)
    url.pathname = `/${database}`

    // Boot 1: the workspaces exist, as they would before any restart.
    server = await bootServer(url.toString())
    unread = await createLandscape(server.port, 'never read')
    readControl = await createLandscape(server.port, 'read control')
    await stopServer(server)

    // Boot 2: only the default workspace is attached at boot.
    server = await bootServer(url.toString())
    db = new pg.Client({ connectionString: url.toString() })
    await db.connect()
    repos.push(await createDiagramAsFullModelClient(server.port, unread, 'dg-unread'))
    repos.push(await createDiagramAsFullModelClient(server.port, readControl, 'dg-control'))
  }, 240_000)

  afterAll(async () => {
    for (const repo of repos) await repo.shutdown().catch(() => undefined)
    await db?.end().catch(() => undefined)
    if (server) await stopServer(server).catch(() => undefined)
    await admin?.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined)
    await admin?.end()
  }, 60_000)

  it('control: the same write, in a workspace that is READ, is projected', async () => {
    const by = Date.now() + PROJECTION_BUDGET_MS * 2
    let projected = false
    while (!projected && Date.now() < by) {
      // The read path's attach (503 while warming, then 200).
      await fetch(`http://127.0.0.1:${server!.port}/api/model/cache/estimate?${query(readControl)}`).catch(() => undefined)
      projected = await diagramRow(readControl, 'dg-control')
      if (!projected) await sleep(250)
    }
    expect(projected, server!.output().slice(-4000)).toBe(true)
  }, 60_000)

  it('a diagram written by the full-model client alone reaches ro_diagrams with no read', async () => {
    const startedAt = Date.now()
    let projected = false
    while (!projected && Date.now() - startedAt < PROJECTION_BUDGET_MS) {
      projected = await diagramRow(unread, 'dg-unread')
      if (!projected) await sleep(250)
    }
    const fleet = await fetch(`http://127.0.0.1:${server!.port}/api/platform/read-model/projector-fleet`)
      .then((r) => r.json() as Promise<{ liveResidency?: { activity: number; ensured: number } }>)
    console.log(JSON.stringify({
      event: 't-ord-unattached.measure', projected, waitedMs: Date.now() - startedAt, liveResidency: fleet.liveResidency,
    }))
    expect(projected, 'the unread workspace was never projected').toBe(true)
    // Through the sync path, not through anything else that happens to attach:
    // BOTH workspaces' frames ensured (the control's read comes after its
    // frames, so one ensure would be the control's alone).
    expect(fleet.liveResidency?.ensured ?? 0).toBeGreaterThanOrEqual(2)
  }, 60_000)
})
