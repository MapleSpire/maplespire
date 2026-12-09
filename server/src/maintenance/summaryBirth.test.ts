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
 * the decisions of a born-summary creation — who may ask
 * for it, what counts as asking, what it waits out, how the listing shows it
 * while its promotion is owed, and the audit line it leaves. The queue that
 * runs the promotion is `summaryBirthQueue.test.ts` (unit) and
 * `summaryBirthQueue.integration.test.ts` (real PostgreSQL); the route end to
 * end is `e2e/boot/summary-born-workspace.spec.ts` (single process) and
 * `e2e/sync-cell-born-summary.spec.ts` (sync cells).
 */

import { describe, expect, it } from 'vitest'
import {
  SUMMARY_BIRTH_AUDIT_ACTION,
  SUMMARY_BIRTH_TRANSIENT_BLOCKERS,
  authorizeSummaryBirth,
  summaryBirthAuditEvent,
  summaryBirthRequested,
  withSummaryBirths,
} from './summaryBirth.js'

const KEY = { landscapeId: 'L1', versionId: 'V1' }

describe('summaryBirthRequested', () => {
  it('only an explicit `summary: true` asks for a summary birth', () => {
    expect(summaryBirthRequested({ name: 'x', summary: true })).toBe(true)
    for (const body of [{}, undefined, null, { summary: 'true' }, { summary: 1 }, { summary: false }, { regime: 'summary' }]) {
      expect(summaryBirthRequested(body)).toBe(false)
    }
  })
})

describe('authorizeSummaryBirth — operator only', () => {
  it('allows an identified platform admin at every auth stage', () => {
    for (const stage of ['off', 'dual', 'on'] as const) {
      expect(authorizeSummaryBirth({ stage, isPlatformAdmin: true, authenticated: true })).toEqual({ allowed: true })
    }
  })
  it('refuses an org admin or any other signed-in user, at every stage', () => {
    for (const stage of ['off', 'dual', 'on'] as const) {
      const verdict = authorizeSummaryBirth({ stage, isPlatformAdmin: false, authenticated: true })
      expect(verdict.allowed).toBe(false)
      expect(verdict.allowed === false && verdict.status).toBe(403)
      expect(verdict.allowed === false && verdict.error).toContain('platform admin')
    }
  })
  it('refuses an anonymous request even below stage on — no "open on a dev stack" half', () => {
    for (const stage of ['off', 'dual', 'on'] as const) {
      const verdict = authorizeSummaryBirth({ stage, isPlatformAdmin: false, authenticated: false })
      expect(verdict.allowed).toBe(false)
      expect(verdict.allowed === false && verdict.error).toContain('no session')
    }
    // A forged admin bit without a session is still no session.
    expect(authorizeSummaryBirth({ stage: 'off', isPlatformAdmin: true, authenticated: false }).allowed).toBe(false)
  })
})

describe('SUMMARY_BIRTH_TRANSIENT_BLOCKERS', () => {
  it('is pinned as a set: widening what a birth waits out is a decision', () => {
    expect([...SUMMARY_BIRTH_TRANSIENT_BLOCKERS].sort()).toEqual([
      'projector-instance-mismatch',
      'promotion-in-flight',
      'read-model-not-caught-up',
      'read-model-not-sealed',
    ])
    // The in-request set never held the quiesce (the queue WAITS it out —
    // `SUMMARY_BIRTH_WAITED`, pinned in summaryBirthQueue.test.ts — never overrides it).
    expect(SUMMARY_BIRTH_TRANSIENT_BLOCKERS.has('peers-connected')).toBe(false)
    expect(SUMMARY_BIRTH_TRANSIENT_BLOCKERS.has('quiesce-unproven')).toBe(false)
  })
})

describe('withSummaryBirths — what the listing says while a promotion is owed', () => {
  const landscapes = [{
    id: 'L1',
    versions: [
      { id: 'V1', status: 'active', rootUrl: 'automerge:root-v1', label: 'Main' },
      { id: 'V2', status: 'active', rootUrl: 'automerge:root-v2', label: 'Other' },
    ],
  }]
  it('a pending birth is `preparing`, with no root handed out; others are untouched', () => {
    const [listed] = withSummaryBirths(landscapes, new Map([['V1', { state: 'pending', reason: null }]]))
    expect(listed.versions[0]).toEqual({
      id: 'V1', status: 'preparing', rootUrl: '', label: 'Main', summaryBirth: { state: 'pending' },
    })
    expect(listed.versions[1]).toEqual(landscapes[0].versions[1])
  })
  it('a finished birth is listed as it is, with its outcome and reason for the creator', () => {
    const [applied] = withSummaryBirths(landscapes, new Map([['V1', { state: 'applied', reason: null }]]))
    expect(applied.versions[0]).toMatchObject({ status: 'active', rootUrl: 'automerge:root-v1', summaryBirth: { state: 'applied' } })
    const [refused] = withSummaryBirths(landscapes, new Map([['V1', { state: 'refused', reason: 'refused: fsck-not-clean' }]]))
    expect(refused.versions[0]).toMatchObject({
      status: 'active', rootUrl: 'automerge:root-v1', summaryBirth: { state: 'refused', reason: 'refused: fsck-not-clean' },
    })
  })
  it('never turns a non-active version into a preparing one', () => {
    const merged = [{ id: 'L1', versions: [{ id: 'V1', status: 'merged', rootUrl: 'automerge:r' }] }]
    const [listed] = withSummaryBirths(merged, new Map([['V1', { state: 'pending', reason: null }]]))
    expect(listed.versions[0].status).toBe('merged')
  })
})

describe('summaryBirthAuditEvent — who, when, which workspace', () => {
  it('writes the applied birth with its actor, org, workspace, runner and write head', () => {
    const event = summaryBirthAuditEvent({
      actorUserId: 'user-paul', orgId: 'org-1', workspace: KEY, name: 'Entreprise',
      final: {
        state: 'applied', via: 'promote', runs: 2, elapsedMs: 16_500, cellId: 'cell-a',
        writeHeadUrl: 'automerge:head', allowListSize: 7, fenceWaitMs: 15_001,
      },
    })
    expect(event).toEqual({
      orgId: 'org-1',
      actorUserId: 'user-paul',
      action: SUMMARY_BIRTH_AUDIT_ACTION,
      targetKind: 'workspace',
      targetId: 'L1/V1',
      detail: {
        name: 'Entreprise', outcome: 'applied', via: 'promote', queued: true, runs: 2, elapsedMs: 16_500, cellId: 'cell-a',
        writeHeadUrl: 'automerge:head', allowListSize: 7, fenceWaitMs: 15_001,
      },
    })
    expect(SUMMARY_BIRTH_AUDIT_ACTION).toBe('platform.create-summary-workspace')
  })
  it('writes a refused birth too, with its reason and blockers', () => {
    const event = summaryBirthAuditEvent({
      actorUserId: 'user-paul', orgId: 'org-1', workspace: KEY, name: 'Entreprise',
      final: { state: 'refused', via: 'promote', runs: 1, elapsedMs: 40, cellId: 'c', reason: 'refused: fsck-not-clean', blockers: ['fsck-not-clean'] },
    })
    expect(event.detail).toEqual({
      name: 'Entreprise', outcome: 'refused', via: 'promote', queued: true, runs: 1, elapsedMs: 40, cellId: 'c',
      reason: 'refused: fsck-not-clean', blockers: ['fsck-not-clean'],
    })
  })
  it('never drops the line for want of an actor', () => {
    const event = summaryBirthAuditEvent({
      actorUserId: undefined, orgId: null, workspace: KEY, name: 'x',
      final: { state: 'failed', via: 'promote', runs: 5, elapsedMs: 0, cellId: 'c', reason: 'r' },
    })
    expect(event.actorUserId).toBe('system:unattributed')
    expect(event.detail).toMatchObject({ blockers: [], outcome: 'failed' })
  })
})
