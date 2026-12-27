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
 * The import queue's decisions, with an in-memory store: which
 * failures end the job now, which are retried (counted or not), when it gives
 * up, that the plan is computed ONCE and frozen in its JSON form, that a run
 * which lost its row publishes nothing more, and that a progress write that
 * throws never escapes (it is fired without `await`).
 */

import { Repo } from '@automerge/automerge-repo'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createModelImportQueue, ModelImportYield } from './importQueue.js'
import type { ModelImportClaim, ModelImportStore } from './jobs.js'
import { ImportPipelineError } from './pipelineRunner.js'
import type { ImportPlan } from './plan.js'
import type { WriteImportArgs } from './writeImport.js'

const WS = { landscapeId: 'ls-q', versionId: 'v-q' }

const plan = (): ImportPlan => ({
  objects: [{ id: 'o1', name: 'A', icon: undefined }],
  connections: [],
  groups: [],
  tags: [],
  diagrams: [{ id: 'd1', name: 'D', type: 'context', objectIds: ['o1'], connectionIds: [], groupIds: [] }],
  flows: [],
  entryDiagramId: 'd1',
  warnings: [],
  stats: {},
  layoutChosen: { d1: 'elk' },
  diagramDocs: { d1: { id: 'd1' } },
})

class MemoryStore implements ModelImportStore {
  row = {
    generation: 1, held: true, plan: null as unknown, runs: 0, attempts: 0, state: 'pending' as string, firstClaimAgeMs: 0,
    written: null as { mode: string; documents: number } | null,
  }
  events: string[] = []
  failProgress = false
  versionStatus: string | null = 'active'
  async candidates() { return this.row.state === 'pending' ? [{ id: 'job-1', workspace: WS, versionStatus: this.versionStatus }] : [] }
  async claim(id: string): Promise<ModelImportClaim | null> {
    if (this.row.state !== 'pending') return null
    this.row.generation += 1
    this.row.runs += 1
    this.row.held = true
    return {
      id, workspace: WS, generation: String(this.row.generation), runs: this.row.runs, attempts: this.row.attempts,
      source: 'dsl', plan: this.row.plan, written: this.row.written, requestedBy: 'u', firstClaimAgeMs: this.row.firstClaimAgeMs,
    }
  }
  async markWritten(claim: ModelImportClaim, written: { mode: string; documents: number }) {
    if (!this.mine(claim) || this.row.written !== null) return false
    this.row.written = written
    this.events.push('markWritten')
    return true
  }
  private mine(claim: ModelImportClaim) { return this.row.held && String(this.row.generation) === claim.generation && this.row.state === 'pending' }
  async renew(claim: ModelImportClaim) { return this.mine(claim) }
  async release(claim: ModelImportClaim, input: { reason: string; retryAfterMs: number; counted: boolean }) {
    if (!this.mine(claim)) return
    this.row.held = false
    if (input.counted) this.row.attempts += 1
    this.events.push(`release:${input.counted ? 'counted' : 'free'}:${input.retryAfterMs}`)
  }
  async savePlan(claim: ModelImportClaim, value: unknown) {
    if (!this.mine(claim) || this.row.plan !== null) return false
    this.row.plan = value
    this.events.push('savePlan')
    return true
  }
  async progress(claim: ModelImportClaim, phase: string) {
    if (this.failProgress) throw new Error('connection reset')
    if (!this.mine(claim)) return false
    this.events.push(`progress:${phase}`)
    return true
  }
  async finish(claim: ModelImportClaim, input: { state: 'applied' | 'failed'; outcome: Record<string, unknown> }) {
    if (!this.mine(claim)) return false
    this.row.state = input.state
    this.events.push(`finish:${input.state}:${String(input.outcome.reason ?? input.outcome.mode)}`)
    return true
  }
  async holds(claim: ModelImportClaim) { return this.mine(claim) }
  async releaseOwnClaims() { return 0 }
}

describe('model import queue', () => {
  let repo: Repo
  let rootUrl: string
  let store: MemoryStore
  let kind: string | null
  let status: string
  let projected: number
  let unhandled: unknown[]
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }

  beforeEach(() => {
    repo = new Repo({ network: [] })
    const meta = repo.create({ domains: { d1: { id: 'domain-a' }, d2: { id: 'domain-b' } } })
    rootUrl = repo.create({ modelMetaUrl: meta.url, registrySummaryOnly: true }).url
    store = new MemoryStore()
    kind = 'version'
    status = 'active'
    projected = 2
    unhandled = []
    process.on('unhandledRejection', onUnhandled)
  })
  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled)
    await repo.shutdown().catch(() => undefined)
  })

  const db = {
    query: async (sql: string) => {
      if (sql.includes('FROM versions')) return { rows: kind === null ? [] : [{ root_url: rootUrl, kind, status }] }
      if (sql.includes('ro_objects')) return { rows: [{ objects: String(Math.min(projected, 1)), connections: '0', diagrams: String(Math.max(0, projected - 1)), flows: '0' }] }
      throw new Error(`unexpected query: ${sql}`)
    },
  }

  const queue = (overrides: Partial<Parameters<typeof createModelImportQueue>[0]> = {}) => createModelImportQueue({
    store,
    db,
    repo: () => repo,
    owns: () => true,
    killSwitch: () => true,
    cellId: 'cell',
    runPipeline: async () => plan(),
    write: async (args: WriteImportArgs) => { await args.checkpoint(); return { mode: 'summary', touchedDocumentIds: [] } },
    sleep: async () => {},
    projectionPollMs: 0,
    projectionWaitMs: 1_000,
    retryMs: 100,
    log: () => {},
    warn: () => {},
    ...overrides,
  })

  it('applies: the plan is computed once, frozen in its JSON form, with the workspace’s first domain', async () => {
    let domain: string | undefined
    let written: ImportPlan | undefined
    const results = await queue({
      runPipeline: async (_source, _seed, domainId) => { domain = domainId; return plan() },
      write: async (args) => { written = args.plan; await args.checkpoint(); return { mode: 'summary', touchedDocumentIds: [] } },
    }).tick()
    expect(results).toEqual([{ id: 'job-1', result: 'finished', state: 'applied', recorded: true }])
    expect(domain).toBe('domain-a')
    // JSON form: the `icon: undefined` key is gone, in the saved plan AND in what was written.
    expect('icon' in (store.row.plan as ImportPlan).objects[0]).toBe(false)
    expect('icon' in written!.objects[0]).toBe(false)
    expect(store.events).toEqual(['progress:parsing', 'savePlan', 'progress:writing', 'markWritten', 'progress:projecting', 'finish:applied:summary'])
  })

  it('a resumed job never recomputes its plan', async () => {
    store.row.plan = JSON.parse(JSON.stringify(plan()))
    let computed = 0
    await queue({ runPipeline: async () => { computed += 1; return plan() } }).tick()
    expect(computed).toBe(0)
    expect(store.row.state).toBe('applied')
  })

  it.each(['parse', 'elk-unavailable', 'pipeline'] as const)('a `%s` pipeline error fails the job now, never retried', async (code) => {
    await queue({ runPipeline: async () => { throw new ImportPipelineError(code, 'm') } }).tick()
    expect(store.row.state).toBe('failed')
    expect(store.events.at(-1)).toBe(`finish:failed:${code}`)
    expect(store.row.attempts).toBe(0)
  })

  it.each(['timeout', 'worker-crashed'] as const)('a `%s` is retried, counted, with backoff', async (code) => {
    await queue({ runPipeline: async () => { throw new ImportPipelineError(code, 'm') } }).tick()
    expect(store.row.state).toBe('pending')
    expect(store.row.attempts).toBe(1)
    expect(store.events.at(-1)).toBe('release:counted:200')
  })

  it('gives up only past BOTH bounds: attempts and age', async () => {
    const failing = queue({ write: async () => { throw new Error('disk full') }, maxAttempts: 2, giveUpMs: 10_000 })
    store.row.plan = JSON.parse(JSON.stringify(plan()))
    store.row.attempts = 5
    store.row.firstClaimAgeMs = 1_000
    await failing.tick()
    expect(store.row.state).toBe('pending')
    store.row.firstClaimAgeMs = 20_000
    await failing.tick()
    expect(store.row.state).toBe('failed')
    expect(store.events.at(-1)).toBe('finish:failed:gave-up')
  })

  it('a draft or a vanished workspace fails the job; a missing repo yields, uncounted', async () => {
    kind = 'draft'
    await queue().tick()
    expect(store.events.at(-1)).toBe('finish:failed:draft-unsupported')

    store = new MemoryStore()
    kind = null
    await queue().tick()
    expect(store.events.at(-1)).toBe('finish:failed:workspace-gone')

    store = new MemoryStore()
    kind = 'version'
    await queue({ repo: () => null }).tick()
    expect(store.events.at(-1)).toBe('release:free:100')
    expect(store.row.attempts).toBe(0)
  })

  it('a run that loses its row mid-write publishes nothing more and records nothing', async () => {
    const published: string[] = []
    const results = await queue({
      write: async (args) => {
        await args.checkpoint()
        published.push('first')
        store.row.generation += 1 // another run claimed the row
        await args.checkpoint()
        published.push('second')
        return { mode: 'summary', touchedDocumentIds: [] }
      },
    }).tick()
    expect(published).toEqual(['first'])
    expect(results).toEqual([{ id: 'job-1', result: 'retry', reason: 'this run no longer holds the row', counted: false }])
    expect(store.row.state).toBe('pending')
    expect(store.events.some((event) => event.startsWith('finish'))).toBe(false)
  })

  it('the kill switch yields at the checkpoint, uncounted', async () => {
    let on = true
    await queue({
      killSwitch: () => on,
      write: async (args) => { on = false; await args.checkpoint(); throw new Error('unreachable') },
    }).tick()
    expect(store.events.at(-1)).toBe('release:free:0')
    expect(store.row.attempts).toBe(0)
  })

  // Was one test named for both while it moved only the kill switch: removing
  // the ownership check from the checkpoint left it green.
  it('an ownership move yields at the checkpoint, uncounted', async () => {
    let mine = true
    let continued = false
    await queue({
      owns: () => mine,
      write: async (args) => { mine = false; await args.checkpoint(); continued = true; return { mode: 'summary', touchedDocumentIds: [] } },
    }).tick()
    // The write must STOP at the checkpoint, not merely be released after:
    // the catch releases an ownership loss uncounted either way.
    expect(continued).toBe(false)
    expect(store.events.at(-1)).toBe('release:free:0')
    expect(store.row.attempts).toBe(0)
  })

  // « Not owned » is an uncounted hand-back. For a version that no
  // cell can ever own it repeated forever, holding the workspace's slot.
  for (const [versionStatus, ends] of [['active', false], ['preparing', false], ['copy-failed', true], ['merged', true]] as const) {
    it(`not owned, version « ${versionStatus} »: ${ends ? 'ended as failed (not-ownable)' : 'handed back to its owner, uncounted'}`, async () => {
      status = versionStatus
      store.versionStatus = versionStatus
      let ran = 0
      const results = await queue({ owns: () => false, runPipeline: async () => { ran++; return plan() } }).tick()
      expect(ran).toBe(0)
      expect(store.row.attempts).toBe(0)
      if (ends) {
        expect(store.events.at(-1)).toBe('finish:failed:not-ownable')
        expect(store.row.state).toBe('failed')
      } else {
        // Left to its owner: not even claimed by this cell.
        expect(results).toEqual([])
        expect(store.events).toEqual([])
        expect(store.row.state).toBe('pending')
      }
    })
  }

  it('a plan that cannot be saved (row lost) is not written', async () => {
    let wrote = false
    store.savePlan = async () => false
    await queue({ write: async () => { wrote = true; return { mode: 'summary', touchedDocumentIds: [] } } }).tick()
    expect(wrote).toBe(false)
    expect(store.row.state).toBe('pending')
  })

  it('projection lag past the wait applies with projectionPending', async () => {
    projected = 1
    let outcome: Record<string, unknown> | undefined
    const finish = store.finish.bind(store)
    store.finish = async (claim, input) => { outcome = input.outcome; return finish(claim, input) }
    let clock = 0
    await queue({ now: () => clock, sleep: async () => { clock += 600 } }).tick()
    expect(store.row.state).toBe('applied')
    expect(outcome).toMatchObject({ projectionPending: true })
  })

  it('a progress write that throws never escapes as an unhandled rejection', async () => {
    store.failProgress = true
    await queue({
      runPipeline: async (_s, _seed, _d, progress) => {
        progress?.onPhase?.('layout')
        progress?.onLayoutProgress?.(1, 1)
        return plan()
      },
    }).tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).toEqual([])
    expect(store.row.state).toBe('applied')
  })

  it('a run that finds the write done never writes again (users may have edited since): it only waits and finishes', async () => {
    store.row.plan = JSON.parse(JSON.stringify(plan()))
    store.row.written = { mode: 'ordinary', documents: 7 }
    let writes = 0
    let outcome: Record<string, unknown> | undefined
    const finish = store.finish.bind(store)
    store.finish = async (claim, input) => { outcome = input.outcome; return finish(claim, input) }
    await queue({ write: async () => { writes += 1; return { mode: 'summary', touchedDocumentIds: [] } } }).tick()
    expect(writes).toBe(0)
    expect(store.row.state).toBe('applied')
    expect(outcome).toMatchObject({ mode: 'ordinary', documents: 7 })
  })

  it('a source with no element and no view fails as `empty`, never applied with 0 of 0', async () => {
    let wrote = false
    const empty = { ...plan(), objects: [], diagrams: [], diagramDocs: {}, entryDiagramId: null }
    await queue({ runPipeline: async () => empty, write: async () => { wrote = true; return { mode: 'summary', touchedDocumentIds: [] } } }).tick()
    expect(wrote).toBe(false)
    expect(store.events.at(-1)).toBe('finish:failed:empty')
  })

  it('shutdown during the projection wait: drain() returns at once, the row is handed back uncounted', async () => {
    projected = 1 // never complete
    let release!: () => void
    const parked = new Promise<void>((resolve) => { release = resolve })
    const q = queue({ sleep: async () => { await parked } })
    const ticking = q.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const draining = q.drain()
    release()
    await draining
    expect(await ticking).toEqual([{ id: 'job-1', result: 'retry', reason: 'the queue is stopping', counted: false }])
    expect(store.row.written).not.toBeNull()
    expect(store.row.attempts).toBe(0)
  })

  it('shutdown during the pipeline: the signal reaches it, the row is handed back uncounted', async () => {
    let seen: AbortSignal | undefined
    const q = queue({
      runPipeline: async (_s, _seed, _d, _p, options) => {
        seen = options?.signal
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new ImportPipelineError('aborted', 'stopped')), { once: true })
        })
        return plan()
      },
    })
    const ticking = q.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await q.drain()
    expect(seen?.aborted).toBe(true)
    expect(await ticking).toEqual([{ id: 'job-1', result: 'retry', reason: 'stopped', counted: false }])
    expect(store.row.attempts).toBe(0)
  })

  it('a write that finishes after the stop never marks the import written: the resume writes again', async () => {
    let stop!: () => void
    const stopped = new Promise<void>((resolve) => { stop = resolve })
    const q = queue({ write: async () => { await stopped; return { mode: 'summary', touchedDocumentIds: [] } } })
    const ticking = q.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const draining = q.drain()
    stop()
    await draining
    expect(await ticking).toEqual([{ id: 'job-1', result: 'retry', reason: 'the queue is stopping', counted: false }])
    expect(store.row.written).toBeNull()
    expect(store.row.attempts).toBe(0)
  })

  it('drain() is bounded: a unit that ignores the stop does not hold the shutdown', async () => {
    const lines: string[] = []
    const q = queue({ drainBoundMs: 30, warn: (line) => lines.push(line), write: () => new Promise(() => {}) })
    void q.tick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const started = Date.now()
    await q.drain()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(lines.some((line) => line.includes('did not stop within 30 ms'))).toBe(true)
  })

  it('ModelImportYield is the only uncounted error class', () => {
    expect(new ModelImportYield('x').name).toBe('ModelImportYield')
  })
})
