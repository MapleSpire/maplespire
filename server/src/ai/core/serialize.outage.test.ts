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

import { describe, expect, it } from 'vitest'
import { normalizeToolError } from './serialize.js'
import { WriteAuthorityLostError, WriteAuthorityUnavailableError } from '../../syncCells/writeAuthority.js'
import { StaleSyncCellWriteError } from '../../automergeStorageErrors.js'
import { PartialWriteError, UnconfirmedWriteError } from '../../durableWrites.js'
import { AiToolError } from './toolContext.js'

/**
 * THE AI TOOL DOOR ANSWERS A DEPENDENCY OUTAGE LIKE THE OTHER DOORS.
 *
 * When `create_version|create_draft|merge_draft` reach the bootstrap family
 * with no router and no `placeMergeWrite` in front, the scope's refusal and
 * the storage fence's are what answer on a lease-less cell — and they must
 * not surface as a 500 "AI request failed", which blames the wrong subsystem.
 */
describe('normalizeToolError — a dependency outage keeps its status, headers and body', () => {
  const workspace = { landscapeId: 'L', versionId: 'V' }

  it('KILLS the missing consult: a scope refused at open is 503 with the shared body', () => {
    const normalized = normalizeToolError(new WriteAuthorityUnavailableError('not-owner', workspace))
    expect(normalized.status).toBe(503)
    expect(normalized.headers).toEqual({ 'Retry-After': '1' })
    expect(normalized.body).toMatchObject({ code: 'sync-cell-not-owner', reason: 'not-owner', retryable: true, wrote: 'nothing' })
    expect(normalized.error).toMatch(/does not own L\/V/)
  })

  it('a lost authority and a fence refusal map too, with their own codes', () => {
    expect(normalizeToolError(new WriteAuthorityLostError(workspace))).toMatchObject({
      status: 503, body: { code: 'sync-cell-write-authority-lost', retryable: true },
    })
    expect(normalizeToolError(new StaleSyncCellWriteError('snapshot', 'ownership-unavailable'))).toMatchObject({
      status: 503, body: { code: 'sync-cell-ownership-unavailable' },
    })
  })

  it('a write not known to be stored is a 503 that promises neither "nothing written" nor "safe to repeat"', () => {
    const fenced = normalizeToolError(new UnconfirmedWriteError('refused', ['d'], { cause: new StaleSyncCellWriteError() }))
    expect(fenced).toMatchObject({ status: 503, headers: { 'Retry-After': '15' }, body: { code: 'write-not-confirmed', reason: 'refused', wrote: 'unknown' } })
    expect(fenced.body).not.toHaveProperty('retryable')
    expect(fenced.error).toMatch(/may still appear/)
    expect(normalizeToolError(new UnconfirmedWriteError('timeout', ['d'])).headers).toEqual({ 'Retry-After': '2' })
  })

  it('a tool that failed half-way keeps its status, says so, and leaks nothing', () => {
    const refused = normalizeToolError(new PartialWriteError(new AiToolError('unknown element "Shop"', 404)))
    expect(refused).toMatchObject({ status: 404, error: expect.stringMatching(/unknown element "Shop".*already applied/) })
    const internal = normalizeToolError(new PartialWriteError(new Error('secret at 10.0.0.1')))
    expect(internal.status).toBe(500)
    expect(internal.error).toMatch(/^AI request failed — part of the operation was already applied/)
    // A cause that says "nothing was written, repeat it" speaks for itself only.
    const outage = normalizeToolError(new PartialWriteError(new WriteAuthorityUnavailableError('not-owner', workspace)))
    expect(outage.body).toMatchObject({ wrote: 'part' })
    expect(outage.body).not.toHaveProperty('retryable')
  })

  it('a call that named its operation is told to repeat it', () => {
    const named = <E extends UnconfirmedWriteError | PartialWriteError>(error: E): E => Object.assign(error, { repeatable: true })
    const unconfirmed = normalizeToolError(named(new UnconfirmedWriteError('timeout', ['d'])))
    expect(unconfirmed).toMatchObject({ status: 503, error: expect.stringMatching(/same operationId/), body: { retryable: true, wrote: 'unknown' } })
    const partial = normalizeToolError(named(new PartialWriteError(new WriteAuthorityUnavailableError('not-owner', workspace))))
    expect(partial).toMatchObject({ error: expect.stringMatching(/already applied.*same operationId/), body: { retryable: true, wrote: 'part' } })
  })

  it('everything else keeps the 500 fallback with NO headers and NO body — the control', () => {
    const normalized = normalizeToolError(new Error('boom'))
    expect(normalized).toEqual({ error: 'AI request failed', status: 500 })
  })
})
