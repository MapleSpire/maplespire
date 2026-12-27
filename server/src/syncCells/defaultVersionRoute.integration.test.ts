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
 * "MAKE DEFAULT" RUNS IN THE CELL THAT HOLDS THE VERSION BEING LEFT.
 *
 * The repoint drains the sockets of THE PROCESS THAT HANDLED IT
 * (`defaultVersionRepoint.ts`), and the sockets of a version live only in the
 * cell that owns it. Handled anywhere else, it succeeds and no open tab is
 * told: each keeps writing into a version that is no longer the default.
 *
 * Two cells over one live Postgres, the real router middleware, the real
 * `setDefaultVersion` and the real AI tool door. The witness is which cell
 * ANNOUNCED the repoint: that is the cell whose sockets get drained.
 *
 * The PUT handler here is `index.ts`'s without its two RBAC gates, because
 * importing `index.ts` boots a server. The shipped handler is driven by the
 * browser suite (`e2e/two-cells/default-version.spec.ts`).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { Repo } from '@automerge/automerge-repo'
import express from 'express'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchCheckedOutClients } from '../testing/checkedOutClients.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { SYNC_HTTP_ROUTED_HEADER } from './httpProxy.js'
import type { SyncCellOwnership } from './ownership.js'
import type { DefaultVersionRepoint } from './defaultVersionRepoint.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

/** `owner` holds every ordinary version but `far`; `relay` holds `far` and the drafts. */
type Cell = 'owner' | 'relay'

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server has no TCP port')
  return address.port
}

describe.skipIf(!TEST_DATABASE_URL)('the default version change is placed on the owner of the version being left (live Postgres, two cells)', () => {
  let db: IsolatedSchemaDb
  const cells = new AsyncLocalStorage<Cell>()
  const servers: Server[] = []
  const ports: Record<Cell, number> = { owner: 0, relay: 0 }
  const announced: Array<DefaultVersionRepoint & { cell: Cell | undefined }> = []
  let ownerReachable = true
  /** What the placement's access check answers. */
  let allowed = true
  /** Connections taken from the cell's pool, by the cell that took them. */
  const cellCheckouts: Array<Cell | undefined> = []
  let uninstall: (() => void) | null = null
  const allGivenBack: Array<() => Promise<void>> = []
  let sequence = 0

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'default_version_route')
    const syncCellPool = {
      connect: () => { cellCheckouts.push(cells.getStore()); return db.pool.connect() },
    }
    vi.doMock('../db.js', () => ({ pool: db.pool, syncCellPool }))
    vi.resetModules()
    allGivenBack.push(watchCheckedOutClients(db.pool))

    const authSchema = await import('../auth/schema.js')
    const rbacSchema = await import('../rbac/schema.js')
    await authSchema.ensureAuthSchema(db.pool)
    await rbacSchema.ensureRbacSchema(db.pool)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS landscapes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`)
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY,
        landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`)

    const { setDefaultVersion } = await import('../landscapes.js')
    const { registerAiHttpRoutes } = await import('../ai/adapters/httpRoutes.js')
    const { createWorkspaceHttpRouting } = await import('./workspaceHttpRoute.js')
    const { checkWorkspaceAccess } = await import('../rbac/workspaceGate.js')
    const { sendDependencyOutage } = await import('../runtime/dependencyOutageResponse.js')
    const { DraftCannotBeDefaultError } = await import('./defaultVersionWrite.js')
    const { installDefaultVersionRepointHandler } = await import('./defaultVersionRepoint.js')
    uninstall = installDefaultVersionRepointHandler((repoint) => {
      announced.push({ ...repoint, cell: cells.getStore() })
    })

    const ownership = (cell: Cell): SyncCellOwnership => {
      const holder = (versionId: string): Cell => (/^(draft|far)-/.test(versionId) ? 'relay' : 'owner')
      return {
        enabled: true,
        partitionFor: () => 1,
        ownsPartition: () => cell === 'owner',
        owns: (workspace) => holder(workspace.versionId) === cell,
        fencingToken: () => '7',
        resolveOwner: async (workspace) => {
          if (!ownerReachable) return null
          const target = holder(workspace.versionId)
          return { cellId: target, token: '7', partition: 1, advertiseUrl: `http://127.0.0.1:${ports[target]}` }
        },
        onOwnershipLost: () => () => undefined,
        snapshot: () => ({ cellId: cell, partitionIndex: 1 } as never),
        readSnapshot: () => ({ cellId: cell, partitionIndex: 1 } as never),
      }
    }

    // The write asks the same coordinator, per cell, as `index.ts` installs it.
    const { installBootstrapOwnership } = await import('../bootstrapScope.js')
    const uninstallAuthority = installBootstrapOwnership({
      required: () => true, current: () => ownership(cells.getStore() ?? 'owner'),
    })
    const uninstallRepoint = uninstall
    uninstall = () => { uninstallAuthority(); uninstallRepoint?.() }
    const { ensureSyncCellOwnershipSchema } = await import('./ownership.js')
    await ensureSyncCellOwnershipSchema(db.pool)

    const repo = new Repo({})
    for (const cell of ['owner', 'relay'] as const) {
      const app = express()
      app.use((_request, _response, next) => cells.run(cell, next))
      app.use(express.json())
      app.use(createWorkspaceHttpRouting({
        db: db.pool, ownership: () => ownership(cell), ownershipRequired: () => true,
        authorize: async (...args) => allowed && checkWorkspaceAccess(...args),
      }))
      app.put('/api/landscapes/:landscapeId/default-version', async (req, res) => {
        const versionId = typeof req.body?.versionId === 'string' ? req.body.versionId : ''
        try {
          const ok = await setDefaultVersion(req.params.landscapeId, versionId)
          if (!ok) { res.status(404).json({ error: 'Version not found in landscape' }); return }
          res.json({ success: true })
        } catch (error) {
          if (error instanceof DraftCannotBeDefaultError) { res.status(error.status).json({ error: error.message, code: error.code }); return }
          if (!sendDependencyOutage(res, error)) throw error
        }
      })
      registerAiHttpRoutes(app, { repo, rootUrl: 'automerge:unused-fallback-root' })
      const server = createServer(app)
      servers.push(server)
      ports[cell] = await listen(server)
    }
  }, 120_000)

  beforeEach(() => {
    announced.length = 0
    cellCheckouts.length = 0
    ownerReachable = true
    allowed = true
  })

  afterEach(async () => {
    const leaks = (await Promise.allSettled(allGivenBack.map((check) => check()))).filter((outcome) => outcome.status === 'rejected')
    expect(leaks).toEqual([])
  })

  afterAll(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    uninstall?.()
    await db?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  /**
   * A landscape on V1 with V2 ready to take over, a version `far` the other
   * cell holds, and an active draft. `active-draft` is the state the no-draft-default rule no longer
   * lets anyone reach, as a landscape made before it may still be.
   */
  async function landscape(options: { defaultVersion?: 'v1' | 'merged-draft' | 'active-draft' | null } = {}): Promise<{
    id: string; v1: string; v2: string; far: string; draft: string; merged: string
  }> {
    sequence += 1
    const ids = {
      id: `L${sequence}`, v1: `v1-${sequence}`, v2: `v2-${sequence}`, far: `far-${sequence}`,
      draft: `draft-${sequence}`, merged: `draft-merged-${sequence}`,
    }
    const { defaultVersion = 'v1' } = options
    const first = { v1: ids.v1, 'merged-draft': ids.merged, 'active-draft': ids.draft }[defaultVersion ?? ''] ?? null
    await db.pool.query('INSERT INTO landscapes (id, name, default_version_id) VALUES ($1, $1, $2)', [ids.id, first])
    for (const [id, kind, status] of [
      [ids.v1, 'version', 'active'], [ids.v2, 'version', 'active'], [ids.far, 'version', 'active'],
      [ids.draft, 'draft', 'active'], [ids.merged, 'draft', 'merged'],
    ]) {
      await db.pool.query(
        'INSERT INTO versions (id, landscape_id, label, root_url, kind, status, parent_version_id) VALUES ($1, $2, $1, $3, $4, $5, $6)',
        [id, ids.id, `automerge:${id}`, kind, status, kind === 'draft' ? ids.v1 : null],
      )
      if (status !== 'active') continue
      await db.pool.query(
        `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at)
         VALUES ($1, $2, $3, 7, now() + interval '1 minute')`,
        [ids.id, id, kind === 'draft' || id === ids.far ? 'relay' : 'owner'],
      )
    }
    return ids
  }

  async function currentDefault(id: string): Promise<string | null> {
    const { rows } = await db.pool.query<{ default_version_id: string | null }>(
      'SELECT default_version_id FROM landscapes WHERE id = $1', [id])
    return rows[0]!.default_version_id
  }

  async function send(cell: Cell, method: string, pathname: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`http://127.0.0.1:${ports[cell]}${pathname}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    return {
      status: response.status,
      route: response.headers.get('x-maplespire-sync-route'),
      body: (await response.json()) as Record<string, unknown>,
    }
  }
  const makeDefault = (cell: Cell, id: string, versionId: string) =>
    send(cell, 'PUT', `/api/landscapes/${id}/default-version`, { versionId })

  it('a PUT landing on the other cell runs on the owner, with its body, and the owner announces it', async () => {
    const { id, v1, v2 } = await landscape()
    const answer = await makeDefault('relay', id, v2)
    expect(answer).toEqual({ status: 200, route: 'proxied', body: { success: true } })
    expect(await currentDefault(id)).toBe(v2)
    expect(announced).toEqual([{ landscapeId: id, previousVersionId: v1, versionId: v2, confirmed: true, cell: 'owner' }])
  })

  it('the owner holds its row on the CELL’s pool, and a durable row gone to another refuses the change', async () => {
    // The whole wiring of `setDefaultVersion`: this cell still believes it owns
    // V1, only the database knows better.
    const { id, v1, v2 } = await landscape()
    await db.pool.query('UPDATE sync_workspace_ownership SET fencing_token = 8 WHERE version_id = $1', [v1])
    const refused = await makeDefault('relay', id, v2)
    expect(refused).toMatchObject({ status: 503, route: 'proxied', body: { retryable: true, wrote: 'nothing' } })
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
    expect(cellCheckouts).toEqual(['owner'])
  })

  it('a request already relayed once is never relayed again, nor run by a cell that is not the owner', async () => {
    const { id, v1, v2 } = await landscape()
    const answer = await send('relay', 'PUT', `/api/landscapes/${id}/default-version`, { versionId: v2 }, { [SYNC_HTTP_ROUTED_HEADER]: '1' })
    expect(answer).toMatchObject({ status: 503, body: { retryable: true } })
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
  })

  it('without access to the version being left, 403 on both cells and nothing moves', async () => {
    const { id, v1, v2, draft } = await landscape()
    allowed = false
    for (const cell of ['owner', 'relay'] as const) {
      expect((await makeDefault(cell, id, v2)).status, cell).toBe(403)
      const tool = await send(cell, 'POST', '/api/ai/tools/set_default_version', { landscapeId: id, versionId: draft, input: { versionId: v2 } })
      expect(tool.status, `${cell}, tool`).toBe(403)
    }
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
  })

  it('CONTROL — the same PUT sent to the owner runs where it landed', async () => {
    const { id, v1, v2 } = await landscape()
    const answer = await makeDefault('owner', id, v2)
    expect(answer).toMatchObject({ status: 200, route: 'owner' })
    expect(announced).toEqual([{ landscapeId: id, previousVersionId: v1, versionId: v2, confirmed: true, cell: 'owner' }])
  })

  it('and the other way round: a default held by the other cell is changed there', async () => {
    // The shipped nginx sends every REST request to one cell, so only one
    // direction occurs there. Here the landscape is on a version `relay` holds.
    // (Superseded 2026-12-18: this arm reached that state through a DRAFT,
    // which the no-draft-default rule refuses; `far` is an ordinary version on the same cell.)
    const { id, v2, far } = await landscape()
    expect((await makeDefault('owner', id, far)).status).toBe(200)
    announced.length = 0
    const answer = await makeDefault('owner', id, v2)
    expect(answer).toMatchObject({ status: 200, route: 'proxied' })
    expect(announced).toEqual([{ landscapeId: id, previousVersionId: far, versionId: v2, confirmed: true, cell: 'relay' }])
    expect(await currentDefault(id)).toBe(v2)
  })

  it('the key is the version being LEFT, not the one named in the body', async () => {
    // `far` belongs to `relay`. Placed on the body, this would stay there
    // and the tabs of V1, all on `owner`, would never be told.
    const { id, v1, far } = await landscape()
    const answer = await makeDefault('relay', id, far)
    expect(answer).toMatchObject({ status: 200, route: 'proxied' })
    expect(announced).toEqual([{ landscapeId: id, previousVersionId: v1, versionId: far, confirmed: true, cell: 'owner' }])
  })

  it('Owner decision: a draft never becomes the default, by the PUT or the tool, from either cell — 409, merge first, nothing moves', async () => {
    const { id, v1, draft } = await landscape()
    for (const cell of ['owner', 'relay'] as const) {
      const put = await makeDefault(cell, id, draft)
      expect(put.status, cell).toBe(409)
      expect(put.body, cell).toMatchObject({ code: 'draft-not-default', error: expect.stringMatching(/merge it into a version first/) })
      const tool = await send(cell, 'POST', '/api/ai/tools/set_default_version', { landscapeId: id, input: { versionId: draft } })
      expect(tool.status, `${cell}, tool`).toBe(409)
      expect(String(tool.body.error), `${cell}, tool`).toMatch(/merge it into a version first/)
    }
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
  })

  it('Owner decision: a merged draft is refused too, while an unknown id stays a 404', async () => {
    const { id, v1, merged } = await landscape()
    expect((await makeDefault('owner', id, merged)).status).toBe(409)
    expect((await makeDefault('owner', id, `${merged}-nope`)).status).toBe(404)
    expect(await currentDefault(id)).toBe(v1)
  })

  it('Owner decision: a landscape already on a draft is left as it is, and goes back to a real version from either cell', async () => {
    for (const cell of ['owner', 'relay'] as const) {
      const { id, draft, v2 } = await landscape({ defaultVersion: 'active-draft' })
      expect(await currentDefault(id)).toBe(draft)
      announced.length = 0
      const answer = await makeDefault(cell, id, v2)
      expect(answer.status, cell).toBe(200)
      expect(await currentDefault(id), cell).toBe(v2)
      // Placed on the draft being left, which `relay` holds.
      expect(announced, cell).toEqual([{ landscapeId: id, previousVersionId: draft, versionId: v2, confirmed: true, cell: 'relay' }])
    }
  })

  it('the owner’s refusal comes back as it is: an unknown version is 404 and nothing moves', async () => {
    const { id, v1 } = await landscape()
    const answer = await makeDefault('relay', id, 'nope')
    expect(answer).toEqual({ status: 404, route: 'proxied', body: { error: 'Version not found in landscape' } })
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
  })

  it('without a reachable owner it is refused 503, retryable, and nothing moves', async () => {
    const { id, v1, v2 } = await landscape()
    ownerReachable = false
    const answer = await makeDefault('relay', id, v2)
    expect(answer.status).toBe(503)
    expect(answer.body).toMatchObject({ retryable: true })
    expect(await currentDefault(id)).toBe(v1)
    expect(announced).toEqual([])
  })

  it('a default no cell can hold — merged draft, or none — is replaced by the cell that received the request', async () => {
    // This PUT is how an administrator repairs such a landscape. Nobody can have
    // a tab on it: no cell can own it, so there is nothing to drain either.
    for (const defaultVersion of ['merged-draft', null] as const) {
      const { id, v2 } = await landscape({ defaultVersion })
      const answer = await makeDefault('relay', id, v2)
      expect(answer, String(defaultVersion)).toEqual({ status: 200, route: null, body: { success: true } })
      expect(await currentDefault(id), String(defaultVersion)).toBe(v2)
    }
  })

  it('the AI tool is placed on the version being left too, never on the conversation’s workspace', async () => {
    // The conversation is on a draft `relay` owns: keyed on it, the tool would
    // run there.
    const { id, v1, v2, draft } = await landscape()
    const answer = await send('relay', 'POST', '/api/ai/tools/set_default_version', {
      landscapeId: id, versionId: draft, input: { versionId: v2 },
    })
    expect(answer).toMatchObject({ status: 200, route: 'proxied', body: { result: { defaultVersionId: v2 } } })
    expect(announced).toEqual([{ landscapeId: id, previousVersionId: v1, versionId: v2, confirmed: true, cell: 'owner' }])
  })

  it('the AI tool repairs a default no cell can hold, where it landed', async () => {
    const { id, v2, draft } = await landscape({ defaultVersion: 'merged-draft' })
    const answer = await send('relay', 'POST', '/api/ai/tools/set_default_version', {
      landscapeId: id, versionId: draft, input: { versionId: v2 },
    })
    expect(answer).toMatchObject({ status: 200, route: null, body: { result: { defaultVersionId: v2 } } })
    expect(await currentDefault(id)).toBe(v2)
  })
})
