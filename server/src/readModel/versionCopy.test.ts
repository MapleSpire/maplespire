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
 * the summary version copy — the pure parts of the asynchronous summary copy, its queue, and
 * the import boundary that keeps the job off the takeover and request paths.
 * The database behaviour is `versionCopy.integration.test.ts`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
// The hash automerge-repo keys a snapshot with, compared to ours rather than
// to a constant.
import { headsHash } from '../../node_modules/@automerge/automerge-repo/dist/storage/keyHash.js'
import { remapDocumentUrls, snapshotOf } from './versionCopy.js'
import { MAINTENANCE_JOBS, WORKSPACE_KEYABLE_JOBS } from '../maintenance/coordinator.js'
import {
  createVersionCopyQueue,
  versionCopyQueueEnabled,
  type VersionCopyFailureKind,
  type VersionCopyPassOutcome,
  type VersionCopyQueueSeam,
} from '../maintenance/versionCopyQueue.js'
import type { DueWorkClaim } from '../maintenance/dueWork.js'

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'testing' ? [] : sources(path)
    return /\.(ts|mts)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : []
  })
}

const importersOf = (module: string) => sources(SRC)
  .filter((path) => new RegExp(`from '(?:\\.{1,2}/)+(?:[A-Za-z]+/)?${module}\\.js'`).test(readFileSync(path, 'utf8')))
  .map((path) => relative(SRC, path).replaceAll('\\', '/'))
  .sort()

describe('the summary version copy — the copy job is never on the takeover, recovery or request path', () => {
  it('the job module is imported by the maintenance wiring (index.ts) and by nothing else', () => {
    expect(importersOf('versionCopy')).toEqual(['index.ts'])
  })
  it('the queue is imported by the wiring and by nothing else', () => {
    expect(importersOf('versionCopyQueue')).toEqual(['index.ts'])
  })
  it('the request half is what the route path imports — it reaches no writer of the job', () => {
    // `draft/applyMerge.ts` is on the merge ROUTE's path: it reads
    // the request half's `preparing` status, and reaches no writer of the job.
    // `import/importQueue.ts` is on the import queue's path: it reads
    // the request half's `preparing` status, and reaches no writer of the job.
    expect(importersOf('versionCopyRequest')).toEqual(['draft/applyMerge.ts', 'draft/deepDraft.ts', 'import/importQueue.ts', 'landscapes.ts', 'maintenance/versionCopyQueue.ts', 'readModel/versionCopy.ts'])
    const request = readFileSync(join(SRC, 'readModel', 'versionCopyRequest.ts'), 'utf8')
    expect(request).not.toMatch(/staticColdBuild|versionCopy\.js'/)
  })
  it('the job is registered and keyable per workspace (keyed by the COPY)', () => {
    expect(MAINTENANCE_JOBS.version_copy).toBe(9)
    expect(WORKSPACE_KEYABLE_JOBS.version_copy).toBe(true)
  })
})

describe('remapDocumentUrls', () => {
  const map = new Map([['src1', 'copy1'], ['src2', 'copy2']])
  it('rewrites every automerge url the map holds, at any depth, and keeps other strings', () => {
    const unknown = new Set<string>()
    expect(remapDocumentUrls({
      modelMetaUrl: 'automerge:src1',
      shardUrls: ['automerge:src2', 'automerge:src1'],
      diagrams: { d1: { docUrl: 'automerge:src2', name: 'automerge is a word' } },
      count: 3,
      nothing: null,
    }, map, unknown)).toEqual({
      modelMetaUrl: 'automerge:copy1',
      shardUrls: ['automerge:copy2', 'automerge:copy1'],
      diagrams: { d1: { docUrl: 'automerge:copy2', name: 'automerge is a word' } },
      count: 3,
      nothing: null,
    })
    expect([...unknown]).toEqual([])
  })
  it('collects a url the map does not hold, and leaves it as it is (the caller refuses or pins it)', () => {
    const unknown = new Set<string>()
    expect(remapDocumentUrls({ docUrl: 'automerge:elsewhere' }, map, unknown)).toEqual({ docUrl: 'automerge:elsewhere' })
    expect([...unknown]).toEqual(['automerge:elsewhere'])
  })
})

describe('snapshotOf', () => {
  it('keys the snapshot as automerge-repo would (headsHash), and the bytes load to the value', () => {
    const value = { diagrams: { d1: { id: 'd1', docUrl: 'automerge:x' } }, n: 1 }
    const { key, data } = snapshotOf('doc-1', value)
    const loaded = A.load<Record<string, unknown>>(data)
    try {
      expect(JSON.parse(JSON.stringify(loaded))).toEqual(value)
      expect(key).toBe(`doc-1/snapshot/${headsHash(A.getHeads(loaded))}`)
    } finally {
      A.free(loaded)
    }
  })
})

const claimOf = (attempts = 1): DueWorkClaim => ({
  job: 'version_copy', landscapeId: 'ls', versionId: 'copy', slot: new Date(0), attempts,
} as unknown as DueWorkClaim)

function fakeSeam(claims: DueWorkClaim[]) {
  const calls: string[] = []
  const seam: VersionCopyQueueSeam = {
    owedCopies: async () => [{ landscapeId: 'ls', versionId: 'copy' }],
    enqueue: async () => { calls.push('enqueue'); return false },
    claim: async () => { calls.push('claim'); return claims },
    complete: async () => { calls.push('complete') },
    release: async (_claim, error) => { calls.push(`release:${error}`) },
    releaseUncounted: async (_claim, reason) => { calls.push(`uncounted:${reason}`) },
    markFailed: async (_workspace, error) => { calls.push(`failed:${error}`); return true },
  }
  return { seam, calls }
}

const queueWith = (claims: DueWorkClaim[], run: () => Promise<VersionCopyPassOutcome>, kind: VersionCopyFailureKind = 'transient', on = true) => {
  const fake = fakeSeam(claims)
  const queue = createVersionCopyQueue({
    queue: fake.seam, killSwitch: () => on, run, classify: () => kind,
    log: () => undefined, warn: () => undefined, maxAttempts: 3,
  })
  return { queue, calls: fake.calls }
}

describe('the version copy queue', () => {
  it('is ON unless the environment says off', () => {
    expect(versionCopyQueueEnabled({})).toBe(true)
    expect(versionCopyQueueEnabled({ VERSION_COPY_QUEUE: 'off' })).toBe(false)
  })
  it('a published run completes its row', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => ({ ran: true, outcome: 'published', summary: 'ok' }))
    const tick = await queue.tick()
    expect(tick.published).toBe(1)
    expect(calls).toEqual(['enqueue', 'claim', 'complete'])
  })
  it('a transient failure releases the row, COUNTED, for a retry', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => { throw new Error('boom') })
    await queue.tick()
    expect(calls).toEqual(['enqueue', 'claim', 'release:boom'])
  })
  it('a defect marks the copy failed and completes the row (no retry can fix it)', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => { throw new Error('names its source') }, 'defect')
    await queue.tick()
    expect(calls).toEqual(['enqueue', 'claim', 'failed:names its source', 'complete'])
  })
  it('a fenced run (deleted, superseded) hands its row back UNCOUNTED and never completes it — the row may be a live attempt\'s (locks lens I1)', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => { throw new Error('superseded') }, 'fenced')
    await queue.tick()
    expect(calls).toEqual(['enqueue', 'claim', 'uncounted:fenced: superseded'])
  })
  it('a BUSY run (another holds the copy\'s rows lock) is handed back uncounted — a stuck holder cannot spend the attempts (round 2)', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => { throw new Error('rows lock') }, 'busy')
    await queue.tick()
    expect(calls).toEqual(['enqueue', 'claim', 'uncounted:busy: rows lock'])
  })
  it('past maxAttempts the copy is marked failed instead of run', async () => {
    let ran = false
    const { queue, calls } = queueWith([claimOf(4)], async () => { ran = true; return { ran: true, outcome: 'published', summary: '' } })
    await queue.tick()
    expect(ran).toBe(false)
    expect(calls).toEqual(['enqueue', 'claim', 'failed:gave up after 3 attempts', 'complete'])
  })
  it('a run that did not run (coordinator lock held) is handed back uncounted', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => ({ ran: false, reason: 'skipped_locked' }))
    await queue.tick()
    expect(calls).toEqual(['enqueue', 'claim', 'uncounted:not run: skipped_locked'])
  })
  it('switched off, a tick claims nothing', async () => {
    const { queue, calls } = queueWith([claimOf()], async () => ({ ran: true, outcome: 'published', summary: '' }), 'transient', false)
    expect((await queue.tick()).refused).toBe('kill_switch')
    expect(calls).toEqual([])
  })
})
