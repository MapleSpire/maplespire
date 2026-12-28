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
 * Who can open the "Merge: …" version right after the merge, with the real
 * merge on a real PostgreSQL.
 *
 * The defect: `applyMerge` committed the version's row without its RBAC scope,
 * so every grant that should reach it (org admin, landscape grant) reached
 * nothing until the next boot's `ensureScopesForExistingWorkspaces`.
 *
 * The reference is twofold: the same people's access to a version created by
 * the normal path, and the scope row the boot backfill would have written.
 *
 * "Two cells" are two module graphs (`vi.resetModules`) over one database:
 * the access cache and the merge lock are module state, so each graph has its
 * own, as two processes do. The Automerge repo is shared, which two processes
 * do not do; nothing asserted here depends on it.
 *
 * `../db.js` is mocked to the isolated pool, behind a proxy that can fail a
 * statement or hold a transaction. Skips without TEST_DATABASE_URL.
 */

import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import pg from 'pg'
import { Repo } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { materializeFullModel } from './materialize.js'
import type { SessionClaims } from '../auth/tokens.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

type QueryFn = (...args: unknown[]) => Promise<unknown>
const sqlOf = (args: unknown[]): string => (typeof args[0] === 'string' ? args[0] : '')

const PEOPLE = [
  'orgAdmin', 'landscapeWriter', 'landscapeReader', 'draftOnlyWriter', 'parentOnlyWriter', 'ungrantedMember', 'otherOrgAdmin',
] as const
type Person = typeof PEOPLE[number]
type Access = 'write' | 'read' | 'none'

/** What landscape and org grants confer on a NEW version of the landscape:
 * written out, so it cannot follow the code under test. */
const EXPECTED: Record<Person, Access> = {
  orgAdmin: 'write',
  landscapeWriter: 'write',
  landscapeReader: 'read',
  draftOnlyWriter: 'none',
  parentOnlyWriter: 'none',
  ungrantedMember: 'none',
  otherOrgAdmin: 'none',
}

describe.skipIf(!TEST_DATABASE_URL)('the "Merge: …" version is reachable as soon as the merge answers (live Postgres)', () => {
  let db: IsolatedSchemaDb
  let pool: pg.Pool
  let repo: Repo
  let orgId: string
  let otherOrgId: string
  let defaultOrgId: string
  let sequence = 0
  const users = {} as Record<Person, string>

  /** Faults and probes on the pool the application sees. An `expect` that
   * throws in `beforePoolQuery` is swallowed by the registration's `catch`:
   * record there, assert in the test. */
  const hooks: {
    beforePoolQuery: ((sql: string) => Promise<void> | void) | null
    beforeClientQuery: ((sql: string) => Promise<void> | void) | null
  } = { beforePoolQuery: null, beforeClientQuery: null }
  /** Clients the application holds checked out right now, with how to destroy each. */
  const checkedOut = new Set<() => void>()

  async function loadCell() {
    vi.resetModules()
    const cell = {
      landscapes: await import('../landscapes.js'),
      docScope: await import('../rbac/docScope.js'),
      applyMerge: (await import('./applyMerge.js')).applyMerge,
      bootstrapScope: await import('../bootstrapScope.js'),
      wsAuth: await import('../auth/wsAuth.js'),
      overlaySegments: await import('../overlaySegments.js'),
      aiRoutes: await import('../ai/adapters/httpRoutes.js'),
    }
    // Registers the hook the publishers claim through, as every server boot does.
    new cell.docScope.WorkspaceDocIndex(repo, pool)
    return cell
  }
  type Cell = Awaited<ReturnType<typeof loadCell>>
  let cellA: Cell
  let cellB: Cell

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'merge_version_scope')
    pool = db.pool
    const intercepting = new Proxy(pool, {
      get(target, property, receiver) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            await hooks.beforePoolQuery?.(sqlOf(args))
            return (target.query as unknown as QueryFn).apply(target, args)
          }
        }
        if (property === 'connect') {
          return async () => {
            const client = await target.connect()
            const patched = client as unknown as { query: QueryFn; release: (...args: unknown[]) => void }
            const query = patched.query
            const release = patched.release
            patched.query = async (...args: unknown[]) => {
              await hooks.beforeClientQuery?.(sqlOf(args))
              return query.apply(client, args)
            }
            patched.release = (...args: unknown[]) => {
              patched.query = query
              patched.release = release
              checkedOut.delete(destroy)
              release.apply(client, args)
            }
            const destroy = () => patched.release(true)
            checkedOut.add(destroy)
            return client
          }
        }
        const value = Reflect.get(target, property, receiver) as unknown
        return typeof value === 'function' ? (value as QueryFn).bind(target) : value
      },
    })
    vi.doMock('../db.js', () => ({ pool: intercepting }))
    vi.resetModules()

    const authSchema = await import('../auth/schema.js')
    await authSchema.ensureAuthSchema(pool)
    await (await import('../rbac/schema.js')).ensureRbacSchema(pool)
    await pool.query(`CREATE TABLE IF NOT EXISTS landscapes (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await pool.query(`CREATE TABLE IF NOT EXISTS versions (
      id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
      label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
      kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
      base_manifest JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await (await import('../syncCells/ownership.js')).ensureSyncCellOwnershipSchema(pool)
    await (await import('../readModel/schema.js')).ensureReadModelSchema(pool)
    // The merge asks storage which documents are incomplete.
    await pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)

    defaultOrgId = await authSchema.ensureDefaultOrg(pool)
    orgId = 'org-merge-scope'
    otherOrgId = 'org-elsewhere'
    for (const id of [orgId, otherOrgId]) {
      await pool.query('INSERT INTO orgs (id, name, slug) VALUES ($1, $1, $1)', [id])
    }
    for (const person of PEOPLE) {
      users[person] = `user-${person}`
      await pool.query(`INSERT INTO users (id, issuer, subject, email, name) VALUES ($1, 'test', $1, $2, $1)`,
        [users[person], `${person}@example.com`])
      const admin = person === 'orgAdmin' || person === 'otherOrgAdmin'
      await pool.query('INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, $3)',
        [person === 'otherOrgAdmin' ? otherOrgId : orgId, users[person], admin ? 'admin' : 'member'])
    }
    repo = new Repo({})
    cellA = await loadCell()
    cellB = await loadCell()
    expect(cellA.docScope, 'the two cells share one module graph').not.toBe(cellB.docScope)
  }, 120_000)

  afterAll(async () => {
    await db?.teardown()
    vi.doUnmock('../db.js')
    vi.resetModules()
  })

  beforeEach(() => {
    cellA.docScope.invalidateAllowedWorkspaceKeysCache()
    cellB.docScope.invalidateAllowedWorkspaceKeysCache()
  })

  afterEach(() => {
    hooks.beforePoolQuery = null
    hooks.beforeClientQuery = null
    vi.restoreAllMocks()
    // Destroyed before it is reported: kept, it would starve the next tests and
    // `pool.end()` would never resolve.
    const leaked = [...checkedOut]
    for (const destroy of leaked) destroy()
    expect(leaked.length, 'a pooled client was not given back').toBe(0)
  })

  const claimsOf = (person: Person): SessionClaims => ({
    userId: users[person], orgId: person === 'otherOrgAdmin' ? otherOrgId : orgId, isPlatformAdmin: false, epoch: 1,
  })

  async function accessIn(cell: Cell, person: Person, landscapeId: string, versionId: string): Promise<Access> {
    const key = `${landscapeId}/${versionId}`
    const read = (await cell.docScope.allowedWorkspaceKeys(pool, claimsOf(person))).has(key)
    const write = (await cell.docScope.writableWorkspaceKeys(pool, claimsOf(person))).has(key)
    expect(write && !read, `${person} writes what they cannot read`).toBe(false)
    return write ? 'write' : read ? 'read' : 'none'
  }

  async function accessMatrix(cell: Cell, landscapeId: string, versionId: string): Promise<Record<Person, Access>> {
    const matrix = {} as Record<Person, Access>
    for (const person of PEOPLE) matrix[person] = await accessIn(cell, person, landscapeId, versionId)
    return matrix
  }

  async function scopeId(kind: 'landscape' | 'version', landscapeId: string, versionId: string | null): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id FROM scopes WHERE kind = $1 AND landscape_id = $2 AND version_id IS NOT DISTINCT FROM $3', [kind, landscapeId, versionId])
    expect(rows).toHaveLength(1)
    return rows[0]!.id
  }

  async function grant(person: Person, scope: string, canWrite: boolean): Promise<void> {
    sequence += 1
    const team = `team-${sequence}`
    await pool.query('INSERT INTO teams (id, org_id, name) VALUES ($1, $2, $1)', [team, orgId])
    await pool.query('INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)', [team, users[person]])
    await pool.query(
      `INSERT INTO team_scope_permissions (team_id, scope_id, resource_type, can_read, can_write) VALUES ($1, $2, '*', true, $3)`,
      [team, scope, canWrite])
  }

  /** A landscape, a draft of it, and each person's grant. */
  async function mergeHome(name: string) {
    const landscape = await cellA.landscapes.createLandscape(repo, name, orgId)
    const mainId = landscape.defaultVersionId!
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, `draft of ${name}`)
    expect(draft).not.toBeNull()
    await grant('landscapeWriter', await scopeId('landscape', landscape.id, null), true)
    await grant('landscapeReader', await scopeId('landscape', landscape.id, null), false)
    await grant('draftOnlyWriter', await scopeId('version', landscape.id, draft!.id), true)
    await grant('parentOnlyWriter', await scopeId('version', landscape.id, mainId), true)
    cellA.docScope.invalidateAllowedWorkspaceKeysCache()
    return { landscapeId: landscape.id, mainId, mainRootUrl: landscape.versions[0]!.rootUrl, draftId: draft!.id, draftRootUrl: draft!.rootUrl }
  }

  /** Every version scope of the landscape, with what decides access: owner,
   * parent, liveness, ancestor chain. `id` apart, two equal rows grant the same. */
  async function versionScopes(landscapeId: string) {
    const { rows } = await pool.query<{ id: string; version_id: string } & Record<string, unknown>>(
      `SELECT s.id, s.version_id, s.org_id, s.parent_id, s.domain_id, s.deleted_at,
              (SELECT json_agg(json_build_array(a.depth, CASE WHEN a.depth = 0 THEN 'self' ELSE a.ancestor_id END) ORDER BY a.depth)
                 FROM scope_ancestors a WHERE a.scope_id = s.id) AS ancestors
         FROM scopes s WHERE s.kind = 'version' AND s.landscape_id = $1 ORDER BY s.version_id`, [landscapeId])
    return rows
  }
  const scopesOf = async (landscapeId: string, versionId: string) =>
    (await versionScopes(landscapeId)).filter((row) => row.version_id === versionId)

  async function mergeVersions(landscapeId: string): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM versions WHERE landscape_id = $1 AND label LIKE 'Merge: %' ORDER BY id`, [landscapeId])
    return rows.map((row) => row.id)
  }

  const mergedId = (outcome: Awaited<ReturnType<Cell['applyMerge']>>): string => {
    expect(outcome).toEqual({ ok: true, versionId: expect.stringMatching(/.+/) })
    return (outcome as { versionId: string }).versionId
  }

  /** Put one object in a version's overlay. */
  async function writeObject(rootUrl: string, name: string): Promise<void> {
    const root = (await findReadyDocument<Record<string, unknown>>(repo, rootUrl)).doc()!
    const meta = await findReadyDocument<Record<string, unknown>>(repo, String(root.modelMetaUrl))
    await cellA.overlaySegments.writeOverlayEntities(repo as never, meta as never, 'objects', { o1: { id: 'o1', name, type: 'system' } })
    await repo.flush()
  }

  it('each person has, at once, exactly the access a normally created version gives them', async () => {
    const home = await mergeHome('matrix')
    // Every access cache is warm and holds an answer from BEFORE the version.
    await accessMatrix(cellA, home.landscapeId, home.mainId)

    const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    const afterMerge = await accessMatrix(cellA, home.landscapeId, mergeId)

    // Control: the same people on a version made by the normal path.
    const normal = await cellA.landscapes.createVersion(repo, home.landscapeId, 'normal path', home.mainId)
    expect(await accessMatrix(cellA, home.landscapeId, normal!.id), 'control: the normal path').toEqual(EXPECTED)

    expect(afterMerge).toEqual(EXPECTED)
  })

  it('the scope row is the one the boot backfill would write, and the backfill then changes nothing', async () => {
    const home = await mergeHome('backfill')
    const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    const registered = await scopesOf(home.landscapeId, mergeId)
    expect(registered).toHaveLength(1)
    expect(registered[0]).toMatchObject({
      org_id: orgId, parent_id: await scopeId('landscape', home.landscapeId, null), domain_id: null, deleted_at: null,
    })

    const all = await versionScopes(home.landscapeId)
    await cellA.docScope.ensureScopesForExistingWorkspaces(pool)
    expect(await versionScopes(home.landscapeId), 'the backfill found nothing to repair').toEqual(all)

    // And what it writes when the row is missing is the same row.
    await pool.query('DELETE FROM scopes WHERE id = $1', [registered[0]!.id])
    expect(await scopesOf(home.landscapeId, mergeId)).toEqual([])
    await cellA.docScope.ensureScopesForExistingWorkspaces(pool)
    const [backfilled] = await scopesOf(home.landscapeId, mergeId)
    expect({ ...backfilled, id: null }).toEqual({ ...registered[0], id: null })
    cellA.docScope.invalidateAllowedWorkspaceKeysCache()
    expect(await accessMatrix(cellA, home.landscapeId, mergeId)).toEqual(EXPECTED)
  })

  it('a landscape with no owning org registers under the Default Org, as the backfill does', async () => {
    const landscape = await cellA.landscapes.createLandscape(repo, 'pre-org landscape', null)
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'pre-org draft')
    const mergeId = mergedId(await cellA.applyMerge(repo, landscape.id, draft!.id))
    const registered = await scopesOf(landscape.id, mergeId)
    expect(registered.map((row) => row.org_id)).toEqual([defaultOrgId])
    await cellA.docScope.ensureScopesForExistingWorkspaces(pool)
    expect(await scopesOf(landscape.id, mergeId)).toEqual(registered)
  })

  it('the scope is written after the commit, with the transaction\'s client given back, and before the version is announced', async () => {
    const home = await mergeHome('ordering')
    const transaction: string[] = []
    const heldAtScopeWrite: number[] = []
    let versionVisibleAtScopeWrite: Promise<string[]> | null = null
    hooks.beforeClientQuery = (sql) => { transaction.push(sql) }
    hooks.beforePoolQuery = (sql) => {
      if (!/INSERT INTO scopes/.test(sql)) return
      heldAtScopeWrite.push(checkedOut.size)
      versionVisibleAtScopeWrite ??= mergeVersions(home.landscapeId)
    }
    // A reader woken by the announcement: an answer computed before the scope
    // exists would be cached for the whole TTL.
    let atAnnouncement: Promise<Access> | null = null
    const stopObserving = cellA.docScope.observeWorkspaceCreation(({ versionId }) => {
      atAnnouncement = accessIn(cellA, 'orgAdmin', home.landscapeId, versionId)
    })
    let mergeId: string
    try {
      mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    } finally {
      stopObserving()
    }

    expect(transaction, 'control: the merge transaction was observed').toContain('COMMIT')
    expect(transaction.filter((sql) => /\bscopes\b/.test(sql)), 'the home rule: no scope statement in the merge transaction').toEqual([])
    expect(heldAtScopeWrite).toEqual([0])
    expect(await versionVisibleAtScopeWrite).toEqual([mergeId])
    expect(await atAnnouncement).toBe('write')
  })

  it('on another cell, the cached refusal falls with the scope\'s notification, without waiting for the TTL', async () => {
    const savedAuth = process.env.AUTH
    process.env.AUTH = 'on'
    const deaf = await loadCell()
    const registry = new cellB.wsAuth.ConnectionRegistry()
    const heard: string[] = []
    const listener = cellB.wsAuth.startEpochRevocation(pool, registry, {
      // The wiring of `automergeServer.ts`, deaf to other orgs: NOTIFY crosses
      // schemas, so a test file running in parallel on this database is heard
      // here, and its notification would drop the cache in place of the merge's.
      onWorkspaceAccessChanged: (org) => {
        if (![orgId, 'probe', 'quiet'].includes(org)) return
        heard.push(org)
        cellB.docScope.invalidateAllowedWorkspaceKeysCache()
      },
    })
    try {
      const home = await mergeHome('two cells')
      await vi.waitFor(async () => {
        await pool.query(`SELECT pg_notify('workspace_access_changed', 'probe')`)
        expect(heard).toContain('probe')
      }, { timeout: 5_000, interval: 50 })
      // PostgreSQL delivers in commit order: once the last probe is heard,
      // nothing sent by the setup is still on its way.
      await pool.query(`SELECT pg_notify('workspace_access_changed', 'quiet')`)
      await vi.waitFor(() => { expect(heard.at(-1)).toBe('quiet') }, { timeout: 5_000, interval: 20 })
      await accessIn(cellB, 'orgAdmin', home.landscapeId, home.mainId)
      await accessIn(deaf, 'orgAdmin', home.landscapeId, home.mainId)
      expect(heard.at(-1), 'a late notification could have dropped the cache instead').toBe('quiet')

      const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
      await vi.waitFor(async () => {
        expect(await accessIn(cellB, 'orgAdmin', home.landscapeId, mergeId)).toBe('write')
      }, { timeout: 5_000, interval: 20 })
      expect(heard.slice(heard.indexOf('quiet') + 1)).toContain(orgId)
      expect(await accessMatrix(cellB, home.landscapeId, mergeId)).toEqual(EXPECTED)
      // Control: a cell that hears nothing still refuses, so the cache was
      // warm and the notification is what opened the other one.
      expect(await accessIn(deaf, 'orgAdmin', home.landscapeId, mergeId)).toBe('none')
    } finally {
      await listener.stop()
      if (savedAuth === undefined) delete process.env.AUTH
      else process.env.AUTH = savedAuth
    }
  })

  it.each([
    ['the scope insert', /INSERT INTO scopes/, false],
    ['the Default Org lookup', /FROM orgs WHERE slug/, true],
  ])('%s failing does not undo the merge: the merge answers, the failure is logged with its version, the backfill repairs it', async (_name, failing, preOrg) => {
    const home = await mergeHome('registration failure')
    if (preOrg) await pool.query('UPDATE landscapes SET org_id = NULL WHERE id = $1', [home.landscapeId])
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const announced: string[] = []
    const stopObserving = cellA.docScope.observeWorkspaceCreation(({ versionId }) => { announced.push(versionId) })
    let injected = 0
    hooks.beforePoolQuery = (sql) => {
      if (!failing.test(sql)) return
      injected += 1
      throw new Error('injected registration failure')
    }
    let mergeId: string
    try {
      mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    } finally {
      hooks.beforePoolQuery = null
      stopObserving()
    }

    expect(injected, 'the failure was never reached').toBe(1)
    expect(await mergeVersions(home.landscapeId)).toEqual([mergeId])
    const { rows } = await pool.query<{ status: string }>('SELECT status FROM versions WHERE id = $1', [home.draftId])
    expect(rows[0]!.status).toBe('merged')
    expect(announced, 'the version is still announced to the doc index').toEqual([mergeId])
    expect(await scopesOf(home.landscapeId, mergeId)).toEqual([])
    const events = logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('draft.merge.scope_registration_failed'))
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]!)).toEqual({
      event: 'draft.merge.scope_registration_failed',
      landscapeId: home.landscapeId,
      versionId: mergeId,
      pending: false,
      error: expect.stringContaining('injected registration failure'),
    })

    expect(eventsIn(warned, 'draft.merge.scope_registration_late'), 'a final failure is logged once').toEqual([])

    await cellA.docScope.ensureScopesForExistingWorkspaces(pool)
    expect(await scopesOf(home.landscapeId, mergeId)).toHaveLength(1)
  })

  it('the announcement names the version by its own root', async () => {
    const home = await mergeHome('announced root')
    const announced: Array<{ versionId: string; rootUrl: string }> = []
    const stop = cellA.docScope.observeWorkspaceCreation(({ versionId, rootUrl }) => { announced.push({ versionId, rootUrl }) })
    let mergeId: string
    try { mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId)) } finally { stop() }
    const { rows } = await pool.query<{ root_url: string }>('SELECT root_url FROM versions WHERE id = $1', [mergeId])
    expect(rows[0]!.root_url).not.toBe(home.draftRootUrl)
    expect(announced).toEqual([{ versionId: mergeId, rootUrl: rows[0]!.root_url }])
  })

  it('a landscape with an owning org registers without needing the Default Org', async () => {
    const home = await mergeHome('default org unavailable')
    hooks.beforePoolQuery = (sql) => { if (/FROM orgs WHERE slug/.test(sql)) throw new Error('injected Default Org failure') }
    const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    hooks.beforePoolQuery = null
    expect((await scopesOf(home.landscapeId, mergeId)).map((row) => row.org_id)).toEqual([orgId])
  })

  /** The JSON events a console spy received, by name. */
  const eventsIn = (spy: { mock: { calls: unknown[][] } }, event: string): Array<Record<string, unknown>> =>
    spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(`"event":"${event}"`))
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  /** Block every write to `scopes`, reads excepted. The lock falls by itself
   * after 30 s: a deadline that no longer ends the wait then fails the test
   * that measures it, instead of hanging it and starving the next ones. */
  async function blockScopeWrites() {
    const blocker = await pool.connect()
    let safety: NodeJS.Timeout | undefined
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE scopes IN SHARE ROW EXCLUSIVE MODE')
      safety = setTimeout(() => { blocker.query('ROLLBACK').catch(() => undefined) }, 30_000)
    } catch (error) {
      blocker.release(true)
      throw error
    }
    return {
      unblock: async () => { clearTimeout(safety); await blocker.query('COMMIT') },
      destroy: () => { clearTimeout(safety); blocker.release(true) },
    }
  }

  it('a registration blocked by a lock on `scopes` holds the answer 12 s, no longer; once it lands, the version opens without waiting for the TTL', async () => {
    const home = await mergeHome('blocked registration')
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const announced: string[] = []
    const stopObserving = cellA.docScope.observeWorkspaceCreation(({ versionId }) => { announced.push(versionId) })
    const scopes = await blockScopeWrites()
    try {
      // The clock starts at the registration's first query, so that the time
      // the merge itself takes does not count.
      let committed = false
      let startedAt = Number.NaN
      hooks.beforeClientQuery = (sql) => { if (sql === 'COMMIT') committed = true }
      hooks.beforePoolQuery = (sql) => {
        if (committed && Number.isNaN(startedAt) && /\bscopes\b/.test(sql)) startedAt = performance.now()
      }
      // The production bound, in literals: above the pool's 10 s checkout.
      const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
      const elapsed = performance.now() - startedAt
      expect(startedAt, 'control: the registration was reached after the commit').not.toBeNaN()
      expect(elapsed).toBeGreaterThan(11_000)
      expect(elapsed).toBeLessThan(15_000)
      expect(announced).toEqual([mergeId])
      expect(eventsIn(failed, 'draft.merge.scope_registration_failed')).toEqual([{
        event: 'draft.merge.scope_registration_failed', landscapeId: home.landscapeId, versionId: mergeId,
        pending: true, error: expect.stringContaining('12000 ms'),
      }])
      expect(eventsIn(warned, 'draft.merge.scope_registration_late')).toEqual([])

      // The merge lock is free: a retry answers while the scope is still blocked.
      const retry = await Promise.race([
        cellA.applyMerge(repo, home.landscapeId, home.draftId),
        new Promise((resolve) => setTimeout(resolve, 2_000, 'stuck')),
      ])
      expect(retry).toEqual({ ok: true, versionId: '' })

      // The refusal is cached, then the registration lands.
      expect(await accessIn(cellA, 'orgAdmin', home.landscapeId, mergeId)).toBe('none')
      await scopes.unblock()
      await vi.waitFor(() => {
        expect(eventsIn(warned, 'draft.merge.scope_registration_late')).toEqual([{
          event: 'draft.merge.scope_registration_late', landscapeId: home.landscapeId, versionId: mergeId, outcome: 'registered',
        }])
      }, { timeout: 5_000, interval: 20 })
      expect(await accessMatrix(cellA, home.landscapeId, mergeId)).toEqual(EXPECTED)
    } finally {
      stopObserving()
      scopes.destroy()
    }
  }, 60_000)

  it('a hanging Default Org lookup is bounded by the same deadline', async () => {
    const home = await mergeHome('default org hangs')
    await pool.query('UPDATE landscapes SET org_id = NULL WHERE id = $1', [home.landscapeId])
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let enter: () => void = () => undefined
    const entered = new Promise<void>((resolve) => { enter = resolve })
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { open = resolve })
    hooks.beforePoolQuery = (sql) => {
      if (!/FROM orgs WHERE slug/.test(sql)) return
      enter()
      return gate
    }
    const merging = cellA.applyMerge(repo, home.landscapeId, home.draftId, {}, { scopeRegistrationDeadlineMs: 200 })
    await entered
    const first = await Promise.race([merging, new Promise((resolve) => setTimeout(resolve, 5_000, 'stuck'))])
    open()
    const mergeId = mergedId(await merging)
    expect(first).not.toBe('stuck')
    await vi.waitFor(async () => { expect(await scopesOf(home.landscapeId, mergeId)).toHaveLength(1) }, { timeout: 5_000, interval: 20 })
  }, 20_000)

  it('a late registration leaves one scope and announces the version once', async () => {
    const home = await mergeHome('late once')
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const announced: string[] = []
    const stopObserving = cellA.docScope.observeWorkspaceCreation(({ versionId }) => { announced.push(versionId) })
    const scopes = await blockScopeWrites()
    try {
      const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId, {}, { scopeRegistrationDeadlineMs: 200 }))
      // Leaves a second registration, were there one, the time to queue too.
      await new Promise((resolve) => setTimeout(resolve, 200))
      await scopes.unblock()
      await vi.waitFor(() => { expect(eventsIn(warned, 'draft.merge.scope_registration_late')).toHaveLength(1) }, { timeout: 5_000, interval: 20 })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(await scopesOf(home.landscapeId, mergeId)).toHaveLength(1)
      expect(announced).toEqual([mergeId])
    } finally {
      stopObserving()
      scopes.destroy()
    }
  }, 40_000)

  it('an abandoned registration that fails late is logged, and rejects nowhere else', async () => {
    const home = await mergeHome('late failure')
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    let enter: (fail: (error: Error) => void) => void = () => undefined
    const entered = new Promise<(error: Error) => void>((resolve) => { enter = resolve })
    hooks.beforePoolQuery = (sql) => (/INSERT INTO scopes/.test(sql)
      ? new Promise<void>((_resolve, reject) => { enter(reject) })
      : undefined)
    try {
      const mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId, {}, { scopeRegistrationDeadlineMs: 200 }))
      expect(eventsIn(failed, 'draft.merge.scope_registration_failed')).toMatchObject([{ versionId: mergeId, pending: true }])
      // The deadline can expire before the insert is reached.
      const fail = await entered
      fail(new Error('injected late failure'))
      await vi.waitFor(() => {
        expect(eventsIn(warned, 'draft.merge.scope_registration_late')).toEqual([{
          event: 'draft.merge.scope_registration_late', landscapeId: home.landscapeId, versionId: mergeId,
          outcome: 'failed', error: expect.stringContaining('injected late failure'),
        }])
      }, { timeout: 5_000, interval: 20 })
      // Node reports an unhandled rejection after the microtasks drain.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('a registration that answers leaves no timer behind and logs nothing', async () => {
    const home = await mergeHome('timer')
    const failed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const set = vi.spyOn(globalThis, 'setTimeout')
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId, {}, { scopeRegistrationDeadlineMs: 54_321 }))
    const timers = set.mock.calls.flatMap(([, ms], index) => (ms === 54_321 ? [set.mock.results[index]!.value as unknown] : []))
    expect(timers, 'control: the deadline was armed').toHaveLength(1)
    expect(clear.mock.calls.map(([timer]) => timer as unknown)).toContain(timers[0])
    expect(eventsIn(failed, 'draft.merge.scope_registration_failed')).toEqual([])
    expect(eventsIn(warned, 'draft.merge.scope_registration_late')).toEqual([])
  })

  it('an observer that throws does not turn the durable merge into an error', async () => {
    const home = await mergeHome('throwing observer')
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const stopObserving = cellA.docScope.observeWorkspaceCreation(() => { throw new Error('injected observer failure') })
    let mergeId: string
    try {
      mergeId = mergedId(await cellA.applyMerge(repo, home.landscapeId, home.draftId))
    } finally {
      stopObserving()
    }
    expect(eventsIn(warned, 'draft.merge.announcement_failed')).toEqual([{
      event: 'draft.merge.announcement_failed', landscapeId: home.landscapeId, versionId: mergeId,
      error: expect.stringContaining('injected observer failure'),
    }])
    expect(await accessMatrix(cellA, home.landscapeId, mergeId)).toEqual(EXPECTED)
  })

  it('two cells merging the same draft: one version, one scope, and the loser leaves neither', async () => {
    const home = await mergeHome('double merge')
    const before = (await versionScopes(home.landscapeId)).map((row) => row.version_id)
    // Both transactions are open before either writes: both read the draft `active`.
    let arrived = 0
    let open: () => void = () => undefined
    const bothOpen = new Promise<void>((resolve) => { open = resolve })
    let rollbacks = 0
    hooks.beforeClientQuery = async (sql) => {
      if (sql === 'ROLLBACK') rollbacks += 1
      if (!/INSERT INTO versions/.test(sql)) return
      arrived += 1
      if (arrived === 2) open()
      await bothOpen
    }
    const outcomes = await Promise.all([cellA, cellB].map((cell) => cell.applyMerge(repo, home.landscapeId, home.draftId)))
    hooks.beforeClientQuery = null

    expect(arrived, 'control: both merges reached their transaction').toBe(2)
    expect(rollbacks).toBe(1)
    const ids = outcomes.map((outcome) => (outcome as { versionId: string }).versionId).sort()
    const [winner] = await mergeVersions(home.landscapeId)
    expect(ids).toEqual(['', winner])
    expect((await versionScopes(home.landscapeId)).map((row) => row.version_id).sort()).toEqual([...before, winner!].sort())
  })

  it('a merge rolled back at its commit leaves no scope', async () => {
    const home = await mergeHome('failed commit')
    const before = await versionScopes(home.landscapeId)
    hooks.beforeClientQuery = (sql) => { if (sql === 'COMMIT') throw new Error('injected commit failure') }
    await expect(cellA.applyMerge(repo, home.landscapeId, home.draftId)).rejects.toThrow('injected commit failure')
    hooks.beforeClientQuery = null
    expect(await mergeVersions(home.landscapeId)).toEqual([])
    expect(await versionScopes(home.landscapeId)).toEqual(before)
  })

  it('the parent\'s lease leaves once the merge is allowed to write: it writes nothing', async () => {
    const landscape = await cellA.landscapes.createLandscape(repo, 'lease lost', orgId)
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'drafted')
    await writeObject(draft!.rootUrl, 'draft edit')
    const live = async () => Object.keys((await materializeFullModel(repo, landscape.versions[0]!.rootUrl)).objects)
    let token = '1'
    const uninstall = cellA.bootstrapScope.installBootstrapOwnership({
      required: () => true,
      current: () => ({ enabled: true, owns: () => true, ownsPartition: () => true, fencingToken: () => token }),
    })
    try {
      // `workspace` is read after the last check that comes before the changes.
      await expect(cellA.applyMerge(repo, landscape.id, draft!.id, {}, { get workspace() { token = '2'; return undefined } }))
        .rejects.toMatchObject({ name: 'WriteAuthorityLostError' })
      expect(token).toBe('2')
      expect(await live()).toEqual([])
      mergedId(await cellA.applyMerge(repo, landscape.id, draft!.id))
      expect(await live()).toEqual(['o1'])
    } finally {
      uninstall()
    }
  })

  it.each(['the draft', 'the parent'] as const)('an older copy listed after the write head of %s does not lose what the draft changed', async (where) => {
    const landscape = await cellA.landscapes.createLandscape(repo, `older copy, ${where}`, orgId)
    const main = landscape.versions[0]!
    /** What a browser that loads the shards leaves when it adds one (`bridgeShardReadOrder.test.ts`). */
    const copiedAfterTheHead = async (rootUrl: string) => {
      const root = (await findReadyDocument<Record<string, unknown>>(repo, rootUrl)).doc()!
      const meta = await findReadyDocument<{ objectShardUrls: string[] }>(repo, String(root.modelMetaUrl))
      const late = repo.create({ objects: { o1: { id: 'o1', name: 'before', type: 'system' } } })
      meta.change((doc) => { doc.objectShardUrls.push(late.url) })
      await repo.flush()
    }
    if (where === 'the parent') await writeObject(main.rootUrl, 'before')
    await copiedAfterTheHead(main.rootUrl)
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'drafted')
    await writeObject(draft!.rootUrl, 'draft edit')
    const mergeId = mergedId(await cellA.applyMerge(repo, landscape.id, draft!.id))
    const name = async (rootUrl: string) => ((await materializeFullModel(repo, rootUrl)).objects.o1 as { name: string }).name
    expect(await name(main.rootUrl)).toBe('draft edit')
    const { rows } = await pool.query<{ root_url: string }>('SELECT root_url FROM versions WHERE id = $1', [mergeId])
    expect(await name(rows[0]!.root_url)).toBe('draft edit')
  })

  it('a merge refused for conflicts creates no version and no scope; resolved, it creates both', async () => {
    const landscape = await cellA.landscapes.createLandscape(repo, 'conflict', orgId)
    const main = landscape.versions[0]!
    await writeObject(main.rootUrl, 'before')
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'conflicting draft')
    await writeObject(main.rootUrl, 'live edit')
    await writeObject(draft!.rootUrl, 'draft edit')
    const before = await versionScopes(landscape.id)

    const refused = await cellA.applyMerge(repo, landscape.id, draft!.id)
    expect(refused).toMatchObject({ ok: false, conflicts: [expect.objectContaining({ id: 'o1' })] })
    expect(await mergeVersions(landscape.id)).toEqual([])
    expect(await versionScopes(landscape.id)).toEqual(before)

    const { conflicts } = refused as { conflicts: Array<{ collection: string; id: string }> }
    const resolutions = { [`${conflicts[0]!.collection}:o1:`]: 'draft' as const }
    const mergeId = mergedId(await cellA.applyMerge(repo, landscape.id, draft!.id, resolutions))
    expect(await scopesOf(landscape.id, mergeId)).toHaveLength(1)
    expect(await accessIn(cellA, 'orgAdmin', landscape.id, mergeId)).toBe('write')
  })

  it('refused, with nothing written, while a document of the live model or of the draft is incomplete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const landscape = await cellA.landscapes.createLandscape(repo, 'incomplete', orgId)
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'a draft')
    await writeObject(draft!.rootUrl, 'draft edit')
    for (const [version, said] of [[landscape.versions[0]!.id, 'the live model'], [draft!.id, 'this draft']] as const) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state)
         VALUES ('lost', $1, $2, 'shard', 'accepted') RETURNING id`, [landscape.id, version])
      expect(await cellA.applyMerge(repo, landscape.id, draft!.id)).toMatchObject({ ok: false, blocked: expect.stringContaining(said) })
      expect(await mergeVersions(landscape.id)).toEqual([])
      await pool.query('UPDATE read_model_incomplete_documents SET resolved_at = now() WHERE id = $1', [rows[0]!.id])
    }
    mergedId(await cellA.applyMerge(repo, landscape.id, draft!.id))
  })

  it('refused too when a document is first found incomplete WHILE the merge loads both sides', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const landscape = await cellA.landscapes.createLandscape(repo, 'incomplete later', orgId)
    const draft = await cellA.landscapes.createDraft(repo, landscape.id, 'a draft')
    await writeObject(draft!.rootUrl, 'draft edit')
    let asked = 0
    hooks.beforePoolQuery = async (sql) => {
      // The last question of the first check: its incidents were read already.
      if (!sql.includes('FROM automerge_document_workspace claim') || ++asked !== 2) return
      await pool.query(`INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state)
        VALUES ('lost', $1, $2, 'shard', 'blocking')`, [landscape.id, landscape.versions[0]!.id])
    }
    const outcome = await cellA.applyMerge(repo, landscape.id, draft!.id)
    expect(asked).toBeGreaterThanOrEqual(2)
    expect(outcome).toMatchObject({ ok: false, blocked: expect.stringContaining('the live model') })
    expect(await mergeVersions(landscape.id)).toEqual([])
  })

  it('through HTTP at AUTH=on: a landscape writer merges, and the next requests open the version or are refused', async () => {
    const savedAuth = process.env.AUTH
    process.env.AUTH = 'on'
    const app = express()
    app.use(express.json())
    // Stands in for the session cookie only; every gate behind it is the real one.
    app.use((req, _res, next) => {
      req.auth = claimsOf(req.header('x-test-person') as Person)
      next()
    })
    cellA.aiRoutes.registerAiHttpRoutes(app, { repo, rootUrl: 'automerge:unused-fallback-root' })
    const server = createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    const call = async (person: Person, tool: string, body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/ai/tools/${tool}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-person': person },
        body: JSON.stringify(body),
      })
      return { status: response.status, body: (await response.json()) as { result?: Record<string, unknown> } }
    }
    try {
      const home = await mergeHome('http')
      const open = async (versionId: string) => {
        const statuses = {} as Record<Person, number>
        for (const person of PEOPLE) {
          statuses[person] = (await call(person, 'list_diagrams', { landscapeId: home.landscapeId, versionId, input: {} })).status
        }
        return statuses
      }
      const main = await open(home.mainId)
      expect(main, 'control: the door tells people apart on the parent').toMatchObject({ orgAdmin: 200, parentOnlyWriter: 200, draftOnlyWriter: 403 })

      const merged = await call('landscapeWriter', 'merge_draft', { landscapeId: home.landscapeId, input: { draftId: home.draftId } })
      expect(merged.status, JSON.stringify(merged.body)).toBe(200)
      const mergeId = String(merged.body.result!.snapshotVersionId)
      expect(await mergeVersions(home.landscapeId)).toEqual([mergeId])
      expect(await open(mergeId)).toEqual({
        orgAdmin: 200, landscapeWriter: 200, landscapeReader: 200,
        draftOnlyWriter: 403, parentOnlyWriter: 403, ungrantedMember: 403, otherOrgAdmin: 403,
      })
    } finally {
      server.close()
      server.closeAllConnections()
      if (savedAuth === undefined) delete process.env.AUTH
      else process.env.AUTH = savedAuth
    }
  })
})
