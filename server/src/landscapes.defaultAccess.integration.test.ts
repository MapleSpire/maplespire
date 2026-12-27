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
 * Who may leave a default version, on live Postgres with AUTH on: the real
 * creation, merge, placement and access checks.
 *
 * A version can lack its row in the rights until the next boot: a merge's
 * snapshot (« Merge: … »), or a registration that failed at creation. Made the
 * default, it locked the organisation's administrators out: the change away from
 * it is placed on it, and asks for access to it.
 */

import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { Repo } from '@automerge/automerge-repo'
import express from 'express'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SyncCellOwnership } from './syncCells/ownership.js'
import { watchCheckedOutClients } from './testing/checkedOutClients.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './testing/isolatedSchema.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe.skipIf(!TEST_DATABASE_URL)('the rights on a version that becomes the default (live Postgres, AUTH on)', () => {
  const authBefore = process.env.AUTH
  let db: IsolatedSchemaDb
  let allGivenBack: () => Promise<void>
  let server: Server
  let base = ''
  let orgId = ''
  /** Run once, just before the next COMMIT on a checked-out client. */
  let beforeCommit: (() => Promise<void>) | null = null
  const repo = new Repo({})
  let landscapes: typeof import('./landscapes.js')
  let merge: typeof import('./draft/applyMerge.js')
  let docScope: typeof import('./rbac/docScope.js')
  let rbac: typeof import('./rbac/schema.js')
  let bootstrap: typeof import('./bootstrapScope.js')

  const claims = (userId: string) => ({
    userId, orgId: userId === 'stranger' ? 'org-other' : orgId, epoch: 1, uepoch: 1, isPlatformAdmin: false,
  }) as Parameters<typeof docScope.allowedWorkspaceKeys>[1]

  beforeAll(async () => {
    process.env.AUTH = 'on'
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'default_access')
    allGivenBack = watchCheckedOutClients(db.pool)
    const pool = new Proxy(db.pool, {
      get(target, property) {
        if (property === 'connect') {
          return async () => {
            const client = await target.connect()
            return new Proxy(client, {
              get(real, name) {
                if (name === 'query') {
                  return async (...args: [string, unknown[]?]) => {
                    if (args[0] === 'COMMIT' && beforeCommit) {
                      const run = beforeCommit
                      beforeCommit = null
                      await run()
                    }
                    return real.query(...args)
                  }
                }
                const value = Reflect.get(real, name) as unknown
                return typeof value === 'function' ? (value.bind(real) as unknown) : value
              },
            })
          }
        }
        const value = Reflect.get(target, property) as unknown
        return typeof value === 'function' ? (value.bind(target) as unknown) : value
      },
    }) as pg.Pool
    vi.doMock('./db.js', () => ({ pool, syncCellPool: pool }))
    vi.resetModules()

    const auth = await import('./auth/schema.js')
    rbac = await import('./rbac/schema.js')
    await auth.ensureAuthSchema(db.pool)
    await rbac.ensureRbacSchema(db.pool)
    await db.pool.query(`
      CREATE TABLE landscapes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      CREATE TABLE versions (
        id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
        label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await (await import('./syncCells/ownership.js')).ensureSyncCellOwnershipSchema(db.pool)
    await (await import('./readModel/schema.js')).ensureReadModelSchema(db.pool)
    // The incomplete documents are asked of storage.
    await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    landscapes = await import('./landscapes.js')
    merge = await import('./draft/applyMerge.js')
    docScope = await import('./rbac/docScope.js')
    bootstrap = await import('./bootstrapScope.js')
    const gate = await import('./rbac/workspaceGate.js')
    const { createWorkspaceHttpRouting } = await import('./syncCells/workspaceHttpRoute.js')
    const { sendDependencyOutage } = await import('./runtime/dependencyOutageResponse.js')
    new docScope.WorkspaceDocIndex(repo, db.pool)

    // NOT the default organisation: its members must gain nothing here.
    orgId = 'org-home'
    await db.pool.query(`INSERT INTO orgs (id, name, slug) VALUES ('org-home', 'Home', 'org-home'), ('org-other', 'Other', 'org-other')`)
    await db.pool.query(`INSERT INTO users (id, issuer, subject, email)
      SELECT u, 'test', u, u || '@example.com' FROM unnest(ARRAY['admin', 'member', 'viewer', 'writer', 'drafter', 'stranger']) u`)
    await db.pool.query(`INSERT INTO org_members (org_id, user_id, role)
      SELECT $1, u, CASE u WHEN 'admin' THEN 'admin' ELSE 'member' END FROM unnest(ARRAY['admin', 'member', 'viewer', 'writer', 'drafter']) u`, [orgId])
    await db.pool.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ('org-other', 'stranger', 'admin')`)
    for (const team of ['viewer', 'writer', 'drafter']) {
      await db.pool.query('INSERT INTO teams (id, org_id, name) VALUES ($1, $2, $1)', [team, orgId])
      await db.pool.query('INSERT INTO team_members (team_id, user_id) VALUES ($1, $1)', [team])
    }

    // One cell that owns everything: the placement still checks the access.
    const ownership = {
      enabled: true, partitionFor: () => 0, ownsPartition: () => true, owns: () => true, fencingToken: () => '7',
      resolveOwner: async () => null, onOwnershipLost: () => () => undefined,
      snapshot: () => ({ cellId: 'cell', partitionIndex: 0 }), readSnapshot: () => ({ cellId: 'cell', partitionIndex: 0 }),
    } as unknown as SyncCellOwnership
    const app = express()
    app.use((request, _response, next) => { request.auth = claims(String(request.headers['x-user'])); next() })
    app.use(express.json())
    app.use(createWorkspaceHttpRouting({ db: pool, ownership: () => ownership, ownershipRequired: () => true }))
    // As in `index.ts`.
    app.put('/api/landscapes/:landscapeId/default-version', async (request, response) => {
      const { landscapeId } = request.params
      if (!(await gate.requireLandscapeInOrg(pool, request, response, landscapeId))) return
      if (!(await gate.requireLandscapeWrite(pool, request, response, landscapeId))) return
      try {
        const ok = await landscapes.setDefaultVersion(landscapeId, request.body.versionId)
        response.status(ok ? 200 : 404).json({ success: ok })
      } catch (error) {
        if (!sendDependencyOutage(response, error)) throw error
      }
    })
    server = createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }, 120_000)

  beforeEach(() => { beforeCommit = null })
  afterEach(async () => { await allGivenBack() })

  afterAll(async () => {
    if (authBefore === undefined) delete process.env.AUTH
    else process.env.AUTH = authBefore
    await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve() })
    await db?.teardown()
    vi.doUnmock('./db.js')
    vi.resetModules()
  })

  async function makeDefault(user: string, landscapeId: string, versionId: string) {
    const response = await fetch(`${base}/api/landscapes/${landscapeId}/default-version`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-user': user }, body: JSON.stringify({ versionId }),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  /** V1 by default, V2, and the snapshot of a merged draft. */
  async function landscape() {
    const { id, versions } = await landscapes.createLandscape(repo, 'home', orgId)
    const v2 = (await landscapes.createVersion(repo, id, 'V2'))!.id
    const draft = (await landscapes.createDraft(repo, id, 'draft'))!.id
    const outcome = await merge.applyMerge(repo, id, draft) as { ok: boolean; versionId: string }
    expect(outcome.ok).toBe(true)
    return { id, v1: versions[0]!.id, v2, draft, snapshot: outcome.versionId }
  }

  const currentDefault = async (id: string) =>
    (await db.pool.query<{ d: string }>('SELECT default_version_id AS d FROM landscapes WHERE id = $1', [id])).rows[0]!.d
  const rights = async (versionId: string) =>
    (await db.pool.query<{ org_id: string; live: boolean }>(
      `SELECT org_id, deleted_at IS NULL AS live FROM scopes WHERE kind = 'version' AND version_id = $1`, [versionId])).rows
  const forget = (versionId: string) => db.pool.query('DELETE FROM scopes WHERE version_id = $1', [versionId])

  it('an organisation administrator makes a merge’s snapshot the default, then leaves it', async () => {
    const { id, v1, snapshot } = await landscape()
    // The state itself, whatever the merge registers.
    await forget(snapshot)
    expect(await makeDefault('admin', id, snapshot)).toEqual({ status: 200, body: { success: true } })
    // At once: no restart, no wait for a cache to expire.
    expect(await makeDefault('admin', id, v1)).toEqual({ status: 200, body: { success: true } })
    expect(await currentDefault(id)).toBe(v1)
  }, 30_000)

  it('whatever the reason its row is missing, a version made the default can be left', async () => {
    const { id, v1, v2 } = await landscape()
    await forget(v2)
    expect((await makeDefault('admin', id, v2)).status).toBe(200)
    expect(await rights(v2)).toEqual([{ org_id: orgId, live: true }])
    expect((await makeDefault('admin', id, v1)).status).toBe(200)
    // Once is enough.
    expect((await makeDefault('admin', id, v2)).status).toBe(200)
    expect(await rights(v2)).toHaveLength(1)
  }, 30_000)

  it('someone read their rights during the change: the new version is in them at once', async () => {
    const { id, v2 } = await landscape()
    await forget(v2)
    docScope.invalidateAllowedWorkspaceKeysCache()
    const sees = async () => (await docScope.allowedWorkspaceKeys(db.pool, claims('admin'))).has(`${id}/${v2}`)
    let during: boolean | undefined
    let referenced = false
    beforeCommit = async () => {
      during = await sees()
      // What a write that refers to the version needs: it must not wait for the change.
      await db.pool.query('SELECT 1 FROM versions WHERE id = $1 FOR KEY SHARE NOWAIT', [v2])
      referenced = true
    }
    expect(await landscapes.setDefaultVersion(id, v2)).toBe(true)
    expect(during, 'VACUITY: the old answer was not the one kept').toBe(false)
    expect(referenced).toBe(true)
    expect(await sees()).toBe(true)
  }, 30_000)

  it('gives each person on that version exactly what they have on the version beside it', async () => {
    const { id, v1, draft, snapshot } = await landscape()
    const grant = (team: string, scope: string, write: boolean) => db.pool.query(
      `INSERT INTO team_scope_permissions (team_id, scope_id, resource_type, can_read, can_write) VALUES ($1, $2, '*', true, $3)`,
      [team, scope, write])
    const whole = await rbac.upsertLandscapeScope(db.pool, orgId, id)
    await grant('viewer', whole, false)
    await grant('writer', whole, true)
    await grant('drafter', await rbac.upsertVersionScope(db.pool, orgId, id, draft), true)
    const access = async () => {
      docScope.invalidateAllowedWorkspaceKeysCache()
      const table: Record<string, Record<string, string>> = {}
      for (const person of ['admin', 'member', 'viewer', 'writer', 'drafter', 'stranger']) {
        const [read, write] = [await docScope.allowedWorkspaceKeys(db.pool, claims(person)), await docScope.writableWorkspaceKeys(db.pool, claims(person))]
        const on = (versionId: string) => `${read.has(`${id}/${versionId}`) ? 'r' : '-'}${write.has(`${id}/${versionId}`) ? 'w' : '-'}`
        table[person] = { v1: on(v1), draft: on(draft), snapshot: on(snapshot) }
      }
      return table
    }
    const before = await access()
    for (const person of ['member', 'viewer', 'drafter', 'stranger']) {
      expect((await makeDefault(person, id, snapshot)).status, person).toBe(403)
    }
    expect(await access(), 'a refused person changes nobody’s rights').toEqual(before)
    expect((await makeDefault('writer', id, snapshot)).status).toBe(200)

    const after = await access()
    expect(after).toEqual({
      admin: { v1: 'rw', draft: 'rw', snapshot: 'rw' },
      member: { v1: '--', draft: '--', snapshot: '--' },
      viewer: { v1: 'r-', draft: 'r-', snapshot: 'r-' },
      writer: { v1: 'rw', draft: 'rw', snapshot: 'rw' },
      drafter: { v1: '--', draft: 'rw', snapshot: '--' },
      stranger: { v1: '--', draft: '--', snapshot: '--' },
    })
    for (const [person, on] of Object.entries(before)) {
      expect({ v1: after[person]!.v1, draft: after[person]!.draft }, `${person}, elsewhere`).toEqual({ v1: on.v1, draft: on.draft })
    }
  }, 30_000)

  it('registers nothing for a version that cannot be the default of this landscape', async () => {
    const { id, v1, v2 } = await landscape()
    const foreign = (await landscape()).v2
    await forget(foreign)
    await forget(v2)
    expect(await landscapes.setDefaultVersion(id, foreign), 'of another landscape').toBe(false)
    expect(await landscapes.setDefaultVersion(id, 'nope'), 'unknown').toBe(false)
    for (const status of ['preparing', 'copy-failed']) {
      await db.pool.query('UPDATE versions SET status = $2 WHERE id = $1', [v2, status])
      expect(await landscapes.setDefaultVersion(id, v2), status).toBe(false)
    }
    for (const versionId of [foreign, 'nope', v2]) expect(await rights(versionId), versionId).toEqual([])
    expect(await currentDefault(id)).toBe(v1)
  }, 30_000)

  it('does not bring back the rights on a deleted version', async () => {
    const { id, v2 } = await landscape()
    expect(await landscapes.deleteVersion(id, v2)).toEqual({ ok: true })
    expect(await rights(v2), 'VACUITY: no row marked deleted').toEqual([{ org_id: orgId, live: false }])
    expect(await landscapes.setDefaultVersion(id, v2)).toBe(false)
    expect(await rights(v2)).toEqual([{ org_id: orgId, live: false }])
  }, 30_000)

  it('a deletion already under way is waited for, and leaves no row behind', async () => {
    const { id, v1, v2 } = await landscape()
    await forget(v2)
    const deletion = await db.pool.connect()
    let change: Promise<boolean> | undefined
    let settled = false
    try {
      await deletion.query('BEGIN')
      await deletion.query('DELETE FROM versions WHERE id = $1', [v2])
      change = landscapes.setDefaultVersion(id, v2).finally(() => { settled = true })
      await sleep(300)
      expect(settled, 'did not wait for the deletion').toBe(false)
      await deletion.query('COMMIT')
    } finally { deletion.release() }
    expect(await change).toBe(false)
    expect(await rights(v2)).toEqual([])
    expect(await currentDefault(id)).toBe(v1)
  }, 30_000)

  // NOT a protection: the default then names a version that is gone, as before.
  it('a deletion that arrives during the change waits for it, then marks the new row deleted', async () => {
    const { id, v2 } = await landscape()
    await forget(v2)
    let deletion: Promise<unknown> = Promise.resolve()
    let settled = false
    beforeCommit = async () => {
      deletion = landscapes.deleteVersion(id, v2).finally(() => { settled = true })
      await sleep(300)
      expect(settled, 'the version went away under the change').toBe(false)
    }
    expect(await landscapes.setDefaultVersion(id, v2)).toBe(true)
    expect(await deletion).toEqual({ ok: true })
    expect(await rights(v2)).toEqual([{ org_id: orgId, live: false }])
  }, 30_000)

  it('a deadlock with a script that deletes the version, then the landscape, is a retryable refusal', async () => {
    const { id, v1, v2 } = await landscape()
    const script = await db.pool.connect()
    try {
      await script.query('BEGIN')
      await script.query('DELETE FROM versions WHERE id = $1', [v2])
      // The change waits first, so PostgreSQL makes it the victim.
      const change = makeDefault('admin', id, v2)
      await sleep(300)
      await script.query('SELECT 1 FROM landscapes WHERE id = $1 FOR UPDATE', [id])
      expect(await change).toMatchObject({ status: 503, body: { retryable: true, wrote: 'nothing' } })
    } finally {
      await script.query('ROLLBACK')
      script.release()
    }
    expect(await currentDefault(id)).toBe(v1)
  }, 30_000)

  it('choosing again the version that is already the default repairs its rights', async () => {
    const { id, v1 } = await landscape()
    await forget(v1)
    expect(await landscapes.setDefaultVersion(id, v1)).toBe(true)
    expect(await rights(v1)).toEqual([{ org_id: orgId, live: true }])
  })

  it('eight changes at once towards the same version register it once', async () => {
    const { id, v2 } = await landscape()
    await forget(v2)
    await expect(Promise.all(Array.from({ length: 4 }, () => [
      landscapes.setDefaultVersion(id, v2), landscapes.setDefaultVersion(id, v2),
    ]).flat())).resolves.toEqual(Array(8).fill(true))
    expect(await rights(v2)).toEqual([{ org_id: orgId, live: true }])
  }, 30_000)

  it('so does a change crossed by a creation, a merge or a boot, in either order', async () => {
    for (const [name, register] of [
      ['creation or merge', (id: string, versionId: string) => rbac.upsertVersionScope(db.pool, orgId, id, versionId)],
      ['boot', () => docScope.ensureScopesForExistingWorkspaces(db.pool)],
    ] as const) {
      const { id, v2 } = await landscape()
      await forget(v2)
      let other: Promise<unknown> = Promise.resolve()
      let settled = false
      beforeCommit = async () => {
        other = register(id, v2).finally(() => { settled = true })
        await sleep(300)
        expect(settled, `${name}: did not meet the change`).toBe(false)
      }
      expect(await landscapes.setDefaultVersion(id, v2), name).toBe(true)
      await other
      expect(await rights(v2), name).toEqual([{ org_id: orgId, live: true }])

      await forget(v2)
      await Promise.all([register(id, v2), landscapes.setDefaultVersion(id, v2), register(id, v2)])
      expect(await rights(v2), `${name}, together`).toEqual([{ org_id: orgId, live: true }])
    }
  }, 30_000)

  it('waits at most 2 s for a registration that does not end, then refuses and writes nothing', async () => {
    const { id, v1, v2 } = await landscape()
    await forget(v2)
    const holder = await db.pool.connect()
    try {
      await holder.query('BEGIN')
      await rbac.upsertVersionScope(holder, orgId, id, v2)
      const started = performance.now()
      expect(await makeDefault('admin', id, v2)).toMatchObject({ status: 503, body: { retryable: true, wrote: 'nothing' } })
      const waited = performance.now() - started
      expect(waited, 'VACUITY: it did not wait').toBeGreaterThan(1_500)
      expect(waited).toBeLessThan(4_000)
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    expect(await currentDefault(id)).toBe(v1)
    expect(await rights(v2)).toEqual([])
    expect((await makeDefault('admin', id, v2)).status, 'the retry').toBe(200)
  }, 30_000)

  it('rights that cannot be registered refuse the change, retryable, with nothing written', async () => {
    const { id, v1, snapshot } = await landscape()
    await forget(snapshot)
    await db.pool.query(`ALTER TABLE scopes ADD CONSTRAINT refused CHECK (version_id <> '${snapshot}') NOT VALID`)
    try {
      expect(await makeDefault('admin', id, snapshot)).toMatchObject({
        status: 503, body: { code: 'default-version-busy', retryable: true, wrote: 'nothing' },
      })
    } finally { await db.pool.query('ALTER TABLE scopes DROP CONSTRAINT refused') }
    expect(await currentDefault(id)).toBe(v1)
    expect(await rights(snapshot)).toEqual([])
    expect((await makeDefault('admin', id, snapshot)).status, 'the retry').toBe(200)
  }, 30_000)

  it('a change refused after the registration leaves no row either', async () => {
    const { id, v1, snapshot } = await landscape()
    await forget(snapshot)
    const uninstall = bootstrap.installBootstrapOwnership({ required: () => true, current: () => null })
    try {
      await expect(landscapes.setDefaultVersion(id, snapshot)).rejects.toThrow()
    } finally { uninstall() }
    expect(await rights(snapshot)).toEqual([])
    expect(await currentDefault(id)).toBe(v1)
  }, 30_000)
})
