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

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Diagram } from '../../../types'
import { mapWorkspace } from '../../structurizr/mapper'
import { parseWorkspace } from '../../structurizr/parser'
import bigBank from '../../structurizr/fixtures/big-bank-plc.dsl?raw'
import pret from '../../structurizr/fixtures/pret.dsl?raw'
import type { LayoutContext, LayoutSolution } from '../graph'
import { bestLayout } from '../index'
import { runLayoutJob } from '../layoutJob'
import type { LayoutJob } from '../layoutRunner'
import { againstReading, clearlyBetter, searchBounds, visibleDefects, withinBounds, worthSearching } from './judge'
import { SEARCH_ROUNDS, searchLayout } from './search'

let n = 0
const model = mapWorkspace(parseWorkspace(pret), { idFactory: () => `id${++n}` })
const ctx: LayoutContext = { objects: model.objects, connections: model.connections, groups: model.groups }
const view = (name: string) => model.diagrams.find((d) => d.name === name)!

type SearchJob = Extract<LayoutJob, { kind: 'search' }>
const seedOf = (job: LayoutJob) => (job as SearchJob).options.seed

/** One view searched by the real jobs, each computed once for the whole file. */
const flow = view('SynchronizationFlow')
let quick: LayoutSolution
const answers = new Map<number, Promise<LayoutSolution | null>>()
const real = (job: LayoutJob) => {
  const seed = seedOf(job)
  if (!answers.has(seed)) answers.set(seed, runLayoutJob(job))
  return answers.get(seed)!
}

beforeAll(async () => {
  quick = await bestLayout(flow, ctx)
}, 60_000)

afterEach(() => {
  vi.restoreAllMocks()
})

const always = () => true
/** `quick` with some measures changed, its shapes where they are. */
const like = (over: Partial<LayoutSolution['metrics']>, source = 'fake'): LayoutSolution =>
  ({ ...quick, source, metrics: { ...quick.metrics, ...over } })
/** The same without its crossing, that many points better. */
const clean = (points: number) => like({ edgeCrossings: 0, score: quick.metrics.score - points })

describe('searchLayout on pret SynchronizationFlow, a crossing after the quick layout', () => {
  it('takes the crossing away without turning lines against the page', async () => {
    expect(quick.metrics.edgeCrossings).toBe(1)
    const found = await searchLayout(flow, ctx, quick, { run: real, keepGoing: always })
    expect(found).not.toBeNull()
    expect(visibleDefects(found!.metrics)).toBe(0)
    expect(found!.metrics.score).toBeLessThanOrEqual(quick.metrics.score - 10)
    expect(againstReading(flow, ctx, found!.layouts)).toBeLessThanOrEqual(againstReading(flow, ctx, quick.layouts) + 1)
    // Every shape and group of the view is placed, and nothing else.
    expect(Object.keys(found!.layouts).sort()).toEqual([...flow.objectIds, ...flow.groupIds].sort())
  }, 60_000)

  it('gives the same layout whatever order the workers answer in, and whatever order the connections are stored in', async () => {
    const straight = await searchLayout(flow, ctx, quick, { run: real, keepGoing: always })
    const lastFirst = await searchLayout(flow, ctx, quick, {
      run: async (job) => {
        await new Promise((resolve) => setTimeout(resolve, 40 - 10 * ((seedOf(job) - 1) % 4)))
        return real(job)
      },
      keepGoing: always,
    })
    expect(lastFirst!.source).toBe(straight!.source)
    const seed = Number(straight!.source.split('-').at(-2))
    const options = SEARCH_ROUNDS.flat().find((o) => o.seed === seed)!
    const again = await runLayoutJob({
      kind: 'search', options, bounds: searchBounds(flow, ctx, quick), diagram: flow,
      ctx: { ...ctx, connections: [...ctx.connections].reverse() },
    })
    expect(again!.layouts).toEqual(straight!.layouts)
    expect(again!.connPatches).toEqual(straight!.connPatches)
  }, 60_000)

  it('stops after the first round that leaves nothing to fix', async () => {
    const run = vi.fn(real)
    const rounds: number[] = []
    await searchLayout(flow, ctx, quick, { run, keepGoing: always, onRound: (done) => rounds.push(done) })
    expect(run).toHaveBeenCalledTimes(4)
    expect(rounds).toEqual([1])
  }, 60_000)
})

describe('searchLayout, with made-up answers', () => {
  const seeds = SEARCH_ROUNDS.flat().map((o) => o.seed)

  it('runs every round while a defect remains, and sends the limits with only the view’s part of the model', async () => {
    const run = vi.fn(async (job: LayoutJob) => (seedOf(job) === 7 ? like({ score: quick.metrics.score - 12 }, 'seventh') : null))
    const rounds: string[] = []
    const two = like({ edgeCrossings: 2 })
    const found = await searchLayout(flow, ctx, two, { run, keepGoing: always, onRound: (done, total) => rounds.push(`${done}/${total}`) })
    expect(found!.source).toBe('seventh')
    expect(run.mock.calls.map(([job]) => seedOf(job))).toEqual(seeds)
    expect(new Set(seeds).size).toBe(seeds.length)
    expect(rounds).toEqual(['1/3', '2/3', '3/3'])
    expect(run.mock.calls[0][0].ctx.objects.length).toBeLessThan(ctx.objects.length)
    const limits = run.mock.calls.map(([job]) => (job as SearchJob).bounds)
    expect(limits).toEqual(seeds.map(() => ({ crossings: 2, against: againstReading(flow, ctx, quick.layouts), lineLength: quick.metrics.totalEdgeLength * 1.1 })))
  })

  it('keeps the quick layout for a gain too small to move every shape again', async () => {
    const gain = (points: number) => searchLayout(flow, ctx, quick, { run: async () => clean(points), keepGoing: always })
    expect(await gain(9)).toBeNull()
    expect(await gain(10)).not.toBeNull()
  })

  it('answers nothing and sends nothing more once told to stop', async () => {
    const run = vi.fn(async () => like({ score: quick.metrics.score - 20 }))
    let asked = 0
    // Asked before the first round, then after each one.
    expect(await searchLayout(flow, ctx, quick, { run, keepGoing: () => ++asked < 2 })).toBeNull()
    expect(run).toHaveBeenCalledTimes(4)
  })

  it('among equals, keeps the first asked for, not the first to answer', async () => {
    const run = async (job: LayoutJob) => {
      await new Promise((resolve) => setTimeout(resolve, 40 - 10 * seedOf(job)))
      return like({ edgeCrossings: 0, score: quick.metrics.score - 20 }, `from-${seedOf(job)}`)
    }
    expect((await searchLayout(flow, ctx, quick, { run, keepGoing: always }))!.source).toBe('from-1')
  })

  it('gives up when a step fails, whatever the others found: which one fails depends on the computer', async () => {
    const run = vi.fn(async (job: LayoutJob) => {
      if (seedOf(job) === 2) throw new Error('worker crashed')
      return clean(20)
    })
    await expect(searchLayout(flow, ctx, quick, { run, keepGoing: always })).rejects.toThrow('worker crashed')
    expect(run).toHaveBeenCalledTimes(4)
  })
})

describe('what may replace the quick layout', () => {
  it('never more crossings, whatever the score', () => {
    const bounds = searchBounds(flow, ctx, quick)
    expect(withinBounds(flow, ctx, like({}), bounds)).toBe(true)
    expect(withinBounds(flow, ctx, like({ edgeCrossings: 2, score: 0 }), bounds)).toBe(false)
    expect(withinBounds(flow, ctx, like({ mergedEdges: 1, score: 0 }), bounds)).toBe(false)
  })

  it('never lines more than a tenth longer', () => {
    const bounds = searchBounds(flow, ctx, quick)
    const long = (share: number) => withinBounds(flow, ctx, like({ edgeCrossings: 0, totalEdgeLength: quick.metrics.totalEdgeLength * share, score: 0 }), bounds)
    expect([long(0.5), long(1.1), long(1.11)]).toEqual([true, true, false])
  })

  // Without the limit: two crossings of three fewer, for lines twice as long (2026-12-25).
  it('leaves big-bank-plc "Components" as the quick layout drew it', async () => {
    let k = 0
    const bank = mapWorkspace(parseWorkspace(bigBank), { idFactory: () => `b${++k}` })
    const components = bank.diagrams.find((d) => d.name === 'Components')!
    const bankCtx: LayoutContext = { objects: bank.objects, connections: bank.connections, groups: bank.groups }
    const drawn = await bestLayout(components, bankCtx)
    expect(drawn.metrics.edgeCrossings).toBe(3)
    expect(worthSearching(components, drawn)).toBe(true)
    expect(await searchLayout(components, bankCtx, drawn, { run: runLayoutJob, keepGoing: always })).toBeNull()
  }, 60_000)

  // A limit on the room taken lost this one in half of the imports (2026-12-25).
  it('still improves pret DataverseComponents, the busiest view', async () => {
    const tables = view('DataverseComponents')
    const drawn = await bestLayout(tables, ctx)
    const found = await searchLayout(tables, ctx, drawn, { run: runLayoutJob, keepGoing: always })
    expect(found!.metrics.edgeCrossings).toBeLessThan(drawn.metrics.edgeCrossings - 1)
  }, 60_000)

  it('never a page read backwards', () => {
    const bounds = searchBounds(flow, ctx, quick)
    const upsideDown = Object.fromEntries(Object.entries(quick.layouts).map(([id, box]) => [id, {
      ...box,
      position: { x: -box.position.x - box.size.width, y: -box.position.y - box.size.height },
    }]))
    expect(againstReading(flow, ctx, upsideDown)).toBeGreaterThan(bounds.against)
    expect(withinBounds(flow, ctx, { ...like({}), layouts: upsideDown }, bounds)).toBe(false)
  })

  it('one line in twenty more against the page', () => {
    const allowed = (edgeCount: number) => searchBounds(flow, ctx, like({ edgeCount })).against - againstReading(flow, ctx, quick.layouts)
    expect([19, 20, 39, 40].map(allowed)).toEqual([0, 1, 1, 2])
  })

  it('a page may read left to right as well as down, people first either way', () => {
    const small = { ...flow, objectIds: ['person', 'app', 'store'], connectionIds: ['notifies', 'saves'], groupIds: [] } as Diagram
    const object = (id: string, type: string) => ({ ...ctx.objects[0], id, type }) as (typeof ctx.objects)[number]
    const line = (id: string, fromId: string, toId: string) => ({ id, fromId, toId, type: 'solid' }) as (typeof ctx.connections)[number]
    const smallCtx: LayoutContext = {
      objects: [object('person', 'actor'), object('app', 'app'), object('store', 'store')],
      connections: [line('notifies', 'app', 'person'), line('saves', 'app', 'store')],
      groups: [],
    }
    const placed = (at: (i: number) => { x: number; y: number }) => againstReading(small, smallCtx,
      Object.fromEntries(small.objectIds.map((id, i) => [id, { position: at(i), size: { width: 100, height: 60 } }])))
    expect(placed((i) => ({ x: 0, y: i * 200 }))).toBe(0)
    expect(placed((i) => ({ x: i * 200, y: -i * 200 }))).toBe(0)
    expect(placed((i) => ({ x: -i * 200, y: -i * 200 }))).toBe(2)
  })

  it('counts everything a reader sees as wrong', () => {
    const seen = ['edgeCrossings', 'mergedEdges', 'selfOverlaps', 'edgeNodeOverlaps', 'labelOverlaps',
      'headerBandHits', 'groupStraddles', 'boundaryViolations', 'nodeOverlaps'] as const
    const none = Object.fromEntries(seen.map((key) => [key, 0]))
    expect(seen.map((key) => visibleDefects({ ...quick.metrics, ...none, [key]: 1 }))).toEqual(seen.map(() => 1))
  })

  it('never a layout ranked worse, a shape under a line for instance', () => {
    expect(clearlyBetter(like({ score: 0, edgeCrossings: 0 }), quick)).toBe(true)
    const two = like({ edgeCrossings: 2 })
    expect(clearlyBetter(like({ score: 0, edgeCrossings: 0, edgeNodeOverlaps: 1 }), two)).toBe(false)
  })

  it('never for a better score alone, when the reader still sees as many defects', () => {
    expect(clearlyBetter(like({ score: 0 }), quick)).toBe(false)
  })

  it('is not looked for on a clean view, a tiny one or a huge one', () => {
    const sized = (count: number) => ({ ...flow, objectIds: Array.from({ length: count }, (_, i) => `o${i}`) }) as Diagram
    expect(worthSearching(flow, quick)).toBe(true)
    expect(worthSearching(flow, like({ edgeCrossings: 0, labelOverlaps: 0 }))).toBe(false)
    expect([2, 3, 60, 61].map((count) => worthSearching(sized(count), quick))).toEqual([false, true, true, false])
    expect([100, 101].map((edgeCount) => worthSearching(flow, like({ edgeCount })))).toEqual([true, false])
  })
})
