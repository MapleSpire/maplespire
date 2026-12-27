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
 * The client of the import routes: each server answer maps to the
 * decision the modal takes, and following a job survives a failed read.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { followServerImport, startServerImport, type ServerImportJob } from './serverImport'

const REF = { landscapeId: 'ls 1', versionId: 'v/2' }
const job = (state: ServerImportJob['state']) => ({ id: 'j', state, phase: 'layout' }) as ServerImportJob

const respond = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('server import client', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it.each([
    [202, { job: job('pending') }, { kind: 'started', job: job('pending') }],
    [200, { job: job('applied') }, { kind: 'started', job: job('applied') }],
    [409, { error: 'import-active', job: job('pending') }, { kind: 'active', job: job('pending') }],
    [409, { error: 'draft-unsupported' }, { kind: 'draft-unsupported' }],
    [409, { error: 'version-not-active', status: 'preparing' }, { kind: 'version-not-active', status: 'preparing' }],
    [503, { error: 'import-queue-off' }, { kind: 'queue-off' }],
    [503, { error: 'retryable', retryable: true }, { kind: 'error', status: 503, message: 'retryable' }],
    [403, { error: 'Forbidden' }, { kind: 'error', status: 403, message: 'Forbidden' }],
  ])('HTTP %i %j → %j', async (status, body, expected) => {
    const fetchMock = vi.fn(async () => respond(status, body))
    vi.stubGlobal('fetch', fetchMock)
    expect(await startServerImport(REF, 'src', 'req00000001')).toEqual(expected)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    // The origin is the configured sync API (VITE_SYNC_API_URL, set in a dev
    // checkout's .env.local, empty in CI): only the path is this module's.
    expect(new URL(url, 'http://origin.invalid').pathname).toBe('/api/landscapes/ls%201/versions/v%2F2/imports')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body))).toEqual({ format: 'structurizr-dsl', source: 'src', clientRequestId: 'req00000001' })
  })

  it('a network failure throws (the modal says "offline")', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    await expect(startServerImport(REF, 'src', 'req00000001')).rejects.toThrow('Failed to fetch')
  })

  it('follows until the job ends, across a failed read', async () => {
    const answers = [
      () => respond(200, { job: job('pending') }),
      () => { throw new TypeError('Failed to fetch') },
      () => respond(200, { job: job('applied') }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()!()))
    const seen: string[] = []
    const last = await followServerImport(REF, 'j', (j) => seen.push(j.state), { intervalMs: 1 })
    expect(seen).toEqual(['pending', 'applied'])
    expect(last?.state).toBe('applied')
  })

  it('stops on abort', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(200, { job: job('pending') })))
    const controller = new AbortController()
    const following = followServerImport(REF, 'j', () => controller.abort(), { intervalMs: 10_000, signal: controller.signal })
    await expect(following).resolves.toBeNull()
  })
})
