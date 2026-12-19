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
 * `canonicalWorkspaceKey` and `workspaceAccessEnforced`, without a database.
 *
 * The first used to answer null — "no such workspace" — when its read FAILED,
 * so every caller 404ed a workspace that existed, and the routes that skip the
 * access check for an unknown key skipped it. `landscapes.repoint.integration
 * .test.ts` pins the same throw against a real failed read.
 */
import type { Pool } from 'pg'
import type { Request } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ASKED_DEFAULT_DEADLINE_MS, askedDefaultVersion, canonicalWorkspaceKey, workspaceAccessEnforced } from './workspaceGate.js'
import { WorkspaceRegistryUnavailableError } from './workspaceRegistryErrors.js'

function poolAnswering(query: (...args: unknown[]) => Promise<unknown>): Pool {
  return { query: vi.fn(query) } as unknown as Pool
}

describe('canonicalWorkspaceKey', () => {
  it('resolves `current` to the landscape\'s default version', async () => {
    const pool = poolAnswering(async () => ({ rows: [{ default_version_id: 'v1' }] }))
    await expect(canonicalWorkspaceKey(pool, { landscapeId: 'L', versionId: 'current' }))
      .resolves.toEqual({ landscapeId: 'L', versionId: 'v1' })
  })

  it('answers null for a landscape that is not there, or has no default', async () => {
    await expect(canonicalWorkspaceKey(poolAnswering(async () => ({ rows: [] })), { landscapeId: 'L', versionId: 'current' }))
      .resolves.toBeNull()
    await expect(canonicalWorkspaceKey(
      poolAnswering(async () => ({ rows: [{ default_version_id: null }] })),
      { landscapeId: 'L', versionId: 'current' },
    )).resolves.toBeNull()
  })

  it('THROWS a typed refusal when the read fails — a failure is not a miss', async () => {
    const failure = new Error('connect ECONNREFUSED 10.0.0.7:5432')
    const pending = canonicalWorkspaceKey(poolAnswering(async () => { throw failure }), { landscapeId: 'L', versionId: 'current' })
    await expect(pending).rejects.toBeInstanceOf(WorkspaceRegistryUnavailableError)
    await expect(pending).rejects.toMatchObject({ code: 'workspace-registry-unavailable', cause: failure })
    // The message reaches clients; the database error does not.
    await expect(pending).rejects.not.toThrow(/ECONNREFUSED|5432/)
  })

  it('passes a concrete version through without a read', async () => {
    const pool = poolAnswering(async () => { throw new Error('must not be asked') })
    await expect(canonicalWorkspaceKey(pool, { landscapeId: 'L', versionId: 'v7' }))
      .resolves.toEqual({ landscapeId: 'L', versionId: 'v7' })
  })
})

describe('workspaceAccessEnforced — whether the access check can refuse', () => {
  const previous = process.env.AUTH
  afterEach(() => {
    if (previous === undefined) delete process.env.AUTH
    else process.env.AUTH = previous
  })
  const withSession = { auth: { userId: 'u', orgId: 'o', isPlatformAdmin: false } } as unknown as Request
  const anonymous = {} as Request

  it('only at stage on, and only with a session', () => {
    process.env.AUTH = 'on'
    expect(workspaceAccessEnforced(withSession)).toBe(true)
    expect(workspaceAccessEnforced(anonymous)).toBe(false)
    process.env.AUTH = 'dual'
    expect(workspaceAccessEnforced(withSession)).toBe(false)
    process.env.AUTH = 'off'
    expect(workspaceAccessEnforced(withSession)).toBe(false)
    delete process.env.AUTH
    expect(workspaceAccessEnforced(withSession)).toBe(false)
  })
})

// the default-version carry work (G1): a tab that follows the default asks the durable-heads route for it.
describe('askedDefaultVersion', () => {
  it('answers the landscape\'s default to an ask with default=1', async () => {
    const pool = poolAnswering(async () => ({ rows: [{ default_version_id: 'V2' }] }))
    await expect(askedDefaultVersion(pool, { default: '1', versionId: 'V1' }, 'L')).resolves.toBe('V2')
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('default_version_id'), ['L'])
  })

  it('does not read anything for an ask without default=1', async () => {
    const pool = poolAnswering(async () => ({ rows: [{ default_version_id: 'V2' }] }))
    await expect(askedDefaultVersion(pool, { versionId: 'V1' }, 'L')).resolves.toBeUndefined()
    await expect(askedDefaultVersion(pool, { default: 'true' }, 'L')).resolves.toBeUndefined()
    expect(pool.query).not.toHaveBeenCalled()
  })

  it('leaves it out, without throwing, on a database error or a landscape with no default', async () => {
    await expect(askedDefaultVersion(poolAnswering(async () => { throw new Error('down') }), { default: '1' }, 'L')).resolves.toBeUndefined()
    await expect(askedDefaultVersion(poolAnswering(async () => ({ rows: [{ default_version_id: null }] })), { default: '1' }, 'L')).resolves.toBeUndefined()
  })

  it('the durable-heads route answers it (source pin)', async () => {
    // The weak form (nothing in CI mounts index.ts): the call and the field.
    const source = await readFile(path.resolve(import.meta.dirname, '..', 'index.ts'), 'utf8')
    const route = source.split("app.post('/api/automerge/durable-heads'")[1]?.split('app.post(')[0] ?? ''
    expect(route).toMatch(/const defaultVersionId = await askedDefaultVersion\(defaultVersionPool, req\.query, canonical\.landscapeId\)/)
    expect(route).toMatch(/res\.json\(\{ documents: acknowledged, [^\n]*\{ defaultVersionId \}/)
  })
})

// Freeze-3 lenses (architect A3, correctness N-4, coordinator check 2): bounded, never in a latch, logged.
describe('askedDefaultVersion: bounded, never in a latch ask, never silent', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('a silent database: the field is omitted at the deadline, and said', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const pool = poolAnswering(() => new Promise(() => undefined))
    const started = Date.now()
    await expect(askedDefaultVersion(pool, { default: '1' }, 'L', 50)).resolves.toBeUndefined()
    expect(Date.now() - started, 'waited past its deadline').toBeLessThan(1_000)
    expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toContain('"reason":"deadline"')
  })

  it('the production deadline is well under the 6 s window it protects', () => {
    expect(ASKED_DEFAULT_DEADLINE_MS).toBeLessThanOrEqual(1_000)
  })

  it('a latch ask never reads it', async () => {
    const pool = poolAnswering(async () => ({ rows: [{ default_version_id: 'V2' }] }))
    await expect(askedDefaultVersion(pool, { default: '1', latch: '1' }, 'L')).resolves.toBeUndefined()
    expect(pool.query).not.toHaveBeenCalled()
  })

  it('a database error is said, not swallowed (correctness N-4)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(askedDefaultVersion(poolAnswering(async () => { throw new Error('down') }), { default: '1' }, 'L')).resolves.toBeUndefined()
    expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toContain('"reason":"error"')
  })
})
