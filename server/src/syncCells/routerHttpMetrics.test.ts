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
import { renderPrometheus } from '../runtime/metrics.js'
import { LoopDelay, RouterHttpCounters, syncRouterHttpMetricSamples, topologyFingerprint, type CellPoolMetrics } from './routerHttpMetrics.js'

const A = 'http://a:3001'
const pool: CellPoolMetrics = {
  unlistedOwners: 2,
  cells: [
    { id: 'a', url: A, ready: true, exits: { unreachable: 3, probes: 4, identity: 5 }, returns: 6 },
    { id: 'b', url: 'http://b:3001', ready: false, exits: { unreachable: 0, probes: 0, identity: 0 }, returns: 0 },
  ],
}
const expose = (input: Partial<Parameters<typeof syncRouterHttpMetricSamples>[0]> = {}) => renderPrometheus(
  syncRouterHttpMetricSamples({ loop: new LoopDelay().snapshot(), fingerprint: 1, waitingLimit: 256, ...input }),
).split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.replace('maplespire_sync_router_', ''))

describe('what the router says of its HTTP', () => {
  it('names cells by their id in the list, and puts every other address under one name', () => {
    const counters = new RouterHttpCounters()
    for (const origin of [A, A, 'http://x:1', 'http://y:1']) counters.cellFull(origin)
    const lines = expose({ pool, http: counters.snapshot(), waiting: { [A]: 7, 'http://x:1': 8, 'http://y:1': 9 } })
    for (const line of [
      'cell_waiting_requests{cell="a"} 7', 'cell_waiting_requests{cell="b"} 0', 'cell_waiting_requests{cell="unlisted"} 17', 'cell_waiting_limit 256',
      'cell_full_total{cell="a"} 2', 'cell_full_total{cell="b"} 0', 'cell_full_total{cell="unlisted"} 2',
      'cell_ready{cell="a"} 1', 'cell_ready{cell="b"} 0', 'cell_returns_total{cell="a"} 6', 'unlisted_owners 2',
      'cell_exits_total{cell="a",reason="unreachable"} 3', 'cell_exits_total{cell="a",reason="probes"} 4', 'cell_exits_total{cell="a",reason="identity"} 5',
    ]) expect(lines).toContain(line)
    expect(lines.join('\n')).not.toMatch(/http:|x:1/)
  })

  it('has the same series whatever was asked, all at zero from the start; none about a cell without a list', () => {
    const series = (lines: string[]) => lines.map((line) => line.slice(0, line.lastIndexOf(' ')))
    const counters = new RouterHttpCounters()
    counters.ended('global', 'answered'); counters.ended('global', 'answered'); counters.ended('mixed', 'lost')
    counters.answerLost('abandoned'); counters.triedAgain()
    const [empty, used] = [expose(), expose({ http: counters.snapshot() })]
    expect(series(used)).toEqual(series(empty))
    expect(new Set(series(empty)).size).toBe(empty.length)
    expect(empty.filter((line) => line.startsWith('http_requests_total'))).toHaveLength(48)
    expect(empty.filter((line) => /^cell_(ready|exits|returns)/.test(line))).toEqual([])
    expect(used.filter((line, index) => line !== empty[index])).toEqual([
      'http_requests_total{kind="mixed",outcome="lost"} 1', 'http_requests_total{kind="global",outcome="answered"} 2',
      'http_answers_lost_total{cause="abandoned"} 1', 'http_second_tries_total 1',
    ])
  })

  it('a delay enters every bucket that holds it, bound included', () => {
    const loop = new LoopDelay()
    for (const seconds of [0, 0.1, 0.11, 60]) loop.observe(seconds)
    expect(loop.snapshot()).toEqual({ buckets: [1, 1, 1, 2, 3, 3, 3, 3, 3, 4], sum: 60.21, count: 4 })
    const lines = expose({ loop: loop.snapshot() })
    expect(lines).toContain('event_loop_delay_seconds_bucket{le="0.1"} 2')
    expect(lines).toContain('event_loop_delay_seconds_bucket{le="+Inf"} 4')
    expect(lines).toContain('event_loop_delay_seconds_count 4')
  })

  it('measures a blocked loop, and stops', async () => {
    const loop = new LoopDelay()
    loop.start()
    const until = performance.now() + 150
    while (performance.now() < until) { /* busy */ }
    await new Promise((done) => setTimeout(done, 60))
    loop.stop()
    const { count, sum } = loop.snapshot()
    expect(count).toBeGreaterThan(1)
    expect(sum).toBeGreaterThan(0.12)
    await new Promise((done) => setTimeout(done, 60))
    expect(loop.snapshot().count).toBe(count)
  })

  it('the fingerprint moves with each thing two routers must share, and with nothing else', () => {
    const base = { topologyGeneration: 'g', partitionCount: 2, placementMode: 'placed', reservedPartitions: [1], cells: [{ id: 'a', url: A }] }
    const others = [
      { topologyGeneration: 'h' }, { partitionCount: 3 }, { placementMode: 'shadow' }, { reservedPartitions: [] },
      { cells: [] }, { cells: [{ id: 'b', url: A }] }, { cells: [{ id: 'a', url: 'http://b:3001' }] },
    ].map((change) => topologyFingerprint({ ...base, ...change }))
    expect(new Set([topologyFingerprint(base), ...others]).size).toBe(8)
    expect(topologyFingerprint({ ...base, port: 1 } as typeof base)).toBe(topologyFingerprint(base))
    for (const value of others) expect(Number.isSafeInteger(value)).toBe(true)
  })
})
