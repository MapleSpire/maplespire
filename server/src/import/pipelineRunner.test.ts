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
 * The pipeline worker and its runner.
 *
 *  - the REAL worker on the PRET fixture: a plan of 20 diagrams and 5 flows,
 *    the same ids for the same seed (a resumed job recomputing its plan would
 *    name the same entities), other ids for another seed;
 *  - the error classes the queue relies on to decide "fail now" or "retry";
 *  - the worker is terminated on EVERY path, including the deadline.
 */

import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'

import { ImportPipelineError, runPipelineInWorker } from './pipelineRunner.js'
import { assertImportPlan, planCounts } from './plan.js'
// @ts-expect-error — plain .mjs worker, no declaration file.
import { seededIdFactory } from './pipelineWorker.mjs'

const PRET = readFileSync(fileURLToPath(new URL('../../../src/lib/structurizr/fixtures/pret.dsl', import.meta.url)), 'utf8')

/** A fake worker: records postMessage/terminate; the test drives its events. */
function fakeWorker(onPost: (worker: EventEmitter & { terminated: number }) => void) {
  const worker = Object.assign(new EventEmitter(), {
    terminated: 0,
    postMessage() { queueMicrotask(() => onPost(worker)) },
    async terminate() { worker.terminated += 1; return 0 },
  })
  return worker
}

describe('import pipeline worker', () => {
  it('plans PRET in a real worker: 20 diagrams, 5 flows, phases and per-diagram layout progress', async () => {
    const phases: string[] = []
    const layout: Array<[number, number]> = []
    const plan = await runPipelineInWorker(PRET, 'job-seed-1', 'domain-1', {
      onPhase: (phase) => phases.push(phase),
      onLayoutProgress: (done, total) => layout.push([done, total]),
    })
    assertImportPlan(plan)
    expect(planCounts(plan)).toMatchObject({ diagrams: 20, flows: 5 })
    expect(phases).toEqual(['parsing', 'layout'])
    expect(layout.at(-1)).toEqual([20, 20])
    expect(plan.objects.every((object) => (object as { domainId?: string }).domainId === 'domain-1')).toBe(true)
    expect(Object.keys(plan.diagramDocs).sort()).toEqual(plan.diagrams.map((diagram) => diagram.id).sort())
    // Each document has the routes of its direct lines in its own fields, only the
    // derived ones in the map (`routeFields.ts`).
    const docs = Object.values(plan.diagramDocs) as Array<Record<string, unknown>>
    expect(docs.some((doc) => Object.keys(doc).some((key) => key.startsWith('route:')))).toBe(true)
    expect(docs.flatMap((doc) => Object.keys(doc.lowerRouting ?? {})).filter((key) => !key.includes('→'))).toEqual([])

    const again = await runPipelineInWorker(PRET, 'job-seed-1', 'domain-1')
    expect(again.objects.map((object) => object.id)).toEqual(plan.objects.map((object) => object.id))
    const other = await runPipelineInWorker(PRET, 'job-seed-2', 'domain-1')
    const ids = new Set(plan.objects.map((object) => object.id))
    expect(other.objects.some((object) => ids.has(object.id))).toBe(false)
  }, 120_000)

  it('a DSL syntax error is a `parse` error (failed now, never retried)', async () => {
    await expect(runPipelineInWorker('workspace { model { a = softwareSystem ', 'job-seed-3', undefined))
      .rejects.toMatchObject({ name: 'ImportPipelineError', code: 'parse' })
  }, 60_000)

  it('seededIdFactory: deterministic, 10 hex characters, distinct per call', () => {
    const a = seededIdFactory('s')
    const b = seededIdFactory('s')
    const first = [a(), a(), a()]
    expect([b(), b(), b()]).toEqual(first)
    expect(new Set(first).size).toBe(3)
    for (const id of first) expect(id).toMatch(/^[0-9a-f]{10}$/)
  })
})

describe('runPipelineInWorker — every path terminates the worker', () => {
  const run = (worker: ReturnType<typeof fakeWorker>, timeoutMs = 5_000) =>
    runPipelineInWorker('src', 'seed', undefined, {}, { timeoutMs, createWorker: () => worker as unknown as Worker })

  it('result', async () => {
    const worker = fakeWorker((w) => w.emit('message', { type: 'result', result: { ok: 1 } }))
    await expect(run(worker)).resolves.toEqual({ ok: 1 })
    expect(worker.terminated).toBe(1)
  })

  it.each([
    ['elk-unavailable', 'elk-unavailable'],
    ['parse', 'parse'],
    ['anything-else', 'pipeline'],
  ])('error message %s → %s', async (code, expected) => {
    const worker = fakeWorker((w) => w.emit('message', { type: 'error', code, message: 'm' }))
    const error = await run(worker).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ImportPipelineError)
    expect((error as ImportPipelineError).code).toBe(expected)
    expect(worker.terminated).toBe(1)
  })

  it('a crash (error event) or an exit is `worker-crashed`', async () => {
    const crashed = fakeWorker((w) => w.emit('error', new Error('ERR_WORKER_OUT_OF_MEMORY')))
    await expect(run(crashed)).rejects.toMatchObject({ code: 'worker-crashed' })
    expect(crashed.terminated).toBe(1)
    const exited = fakeWorker((w) => w.emit('exit', 1))
    await expect(run(exited)).rejects.toMatchObject({ code: 'worker-crashed' })
    expect(exited.terminated).toBe(1)
  })

  it('a worker that never answers is `timeout`, and is terminated', async () => {
    const silent = fakeWorker(() => {})
    await expect(run(silent, 50)).rejects.toMatchObject({ code: 'timeout' })
    expect(silent.terminated).toBe(1)
  })
})
