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

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MAX_ORDER_KEY_LENGTH,
  appendedOrderKey,
  effectiveOrderKeys,
  isValidOrderKey,
  ownOrderKey,
  pinnedOrderKeys,
  keyBetween,
  keysBetween,
  legacyOrderKey,
  orderedFlowSteps,
  planStepMove,
  type OrderedStep,
  type StepMovePlan,
} from './stepOrder'

type Step = OrderedStep & { orderKey?: unknown; implicitKey?: unknown }
const steps = (...ids: string[]): Step[] => ids.map((id) => ({ id }))
const ids = (list: readonly OrderedStep[]) => list.map((step) => step.id)
/** A plan applied as the store applies it. */
const applyPlan = (list: readonly Step[], plan: StepMovePlan): Step[] => list.map((step) => ({
  ...step,
  ...(plan.orderKeys.has(step.id) ? { orderKey: plan.orderKeys.get(step.id) } : {}),
  ...(plan.implicitKeys.has(step.id) ? { implicitKey: plan.implicitKeys.get(step.id) } : {}),
}))
const applyPins = (list: readonly Step[], pins: ReadonlyMap<string, string>): Step[] =>
  list.map((step) => (pins.has(step.id) ? { ...step, implicitKey: pins.get(step.id) } : step))

/** Deterministic pseudo-random sequence (no Math.random in a test oracle). */
function rng(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

describe('step order keys', () => {
  it('legacyOrderKey is the sequence keyBetween appends, strictly increasing', () => {
    expect(legacyOrderKey(0)).toBe('a0')
    expect(legacyOrderKey(61)).toBe('az')
    expect(legacyOrderKey(62)).toBe('b00')
    expect(legacyOrderKey(62 + 62 * 62)).toBe('c000')
    let previous: string | null = null
    for (let i = 0; i < 5_000; i += 1) {
      const key: string = previous === null ? keyBetween(null, null) : keyBetween(previous, null)
      expect(legacyOrderKey(i)).toBe(key)
      if (previous !== null) expect(previous < key).toBe(true)
      previous = key
    }
  })

  it('keyBetween is strictly between its bounds, and keysBetween increasing', () => {
    const next = rng(7)
    const pool = [keyBetween(null, null)]
    for (let i = 0; i < 400; i += 1) {
      const sorted = [...pool].sort()
      const at = Math.floor(next() * (sorted.length + 1))
      const a = at > 0 ? sorted[at - 1] : null
      const b = at < sorted.length ? sorted[at] : null
      const key = keyBetween(a, b)
      expect(isValidOrderKey(key)).toBe(true)
      if (a !== null) expect(a < key).toBe(true)
      if (b !== null) expect(key < b).toBe(true)
      pool.push(key)
    }
    const many = keysBetween('a1', 'a2', 50)
    expect(many.length).toBe(50)
    for (let i = 0; i < many.length; i += 1) {
      expect('a1' < many[i] && many[i] < 'a2').toBe(true)
      if (i > 0) expect(many[i - 1] < many[i]).toBe(true)
    }
    expect(() => keyBetween('a2', 'a1')).toThrow()
    expect(() => keyBetween('a1', 'a1')).toThrow()
  })

  it('isValidOrderKey refuses what is not a key (the step then reads by index)', () => {
    for (const bad of [undefined, null, 3, '', 'a', '!0', 'a0 ', 'a10', `A${'0'.repeat(26)}`, 'b0']) {
      expect(isValidOrderKey(bad)).toBe(false)
    }
    for (const good of ['a0', 'a1V', 'b00', 'Zz', 'a0001']) expect(isValidOrderKey(good)).toBe(true)
  })

  it('a document with no key reads in list order (legacy)', () => {
    expect(ids(orderedFlowSteps(steps('s3', 's1', 's2', 's0')))).toEqual(['s3', 's1', 's2', 's0'])
  })

  it('ownOrderKey: a valid orderKey (a move) wins over an implicitKey (a pin), an invalid one is ignored', () => {
    expect(ownOrderKey({ id: 'a', orderKey: 'Zz', implicitKey: 'a1' })).toBe('Zz')
    expect(ownOrderKey({ id: 'a', orderKey: 'bad0', implicitKey: 'a1' })).toBe('a1')
    expect(ownOrderKey({ id: 'a', implicitKey: 7 })).toBeUndefined()
  })

  it('a keyless step appended to a keyed flow reads last, and stays put when another step is deleted', () => {
    const merged: Step[] = [
      { id: 's1', implicitKey: 'a0' }, { id: 's2', implicitKey: 'a1' }, { id: 's3', orderKey: 'Zz' }, { id: 's4' },
    ]
    expect(ids(orderedFlowSteps(merged))).toEqual(['s3', 's1', 's2', 's4'])
    expect(ids(orderedFlowSteps(merged.filter((s) => s.id !== 's2')))).toEqual(['s3', 's1', 's4'])
    expect(ids(orderedFlowSteps(merged.filter((s) => s.id !== 's1')))).toEqual(['s3', 's2', 's4'])
  })

  it('fuzz: effective keys reproduce the reading; pins change nothing visible; a move writes only the gesture', () => {
    const next = rng(99)
    const pool = keysBetween(null, null, 6)
    for (let round = 0; round < 800; round += 1) {
      const n = 1 + Math.floor(next() * 8)
      const list: Step[] = Array.from({ length: n }, (_, i) => {
        const roll = next()
        const key = () => pool[Math.floor(next() * pool.length)]
        if (roll < 0.35) return { id: `s${i}` }
        if (roll < 0.45) return { id: `s${i}`, orderKey: 'bad0' }
        if (roll < 0.65) return { id: `s${i}`, implicitKey: key() }
        if (roll < 0.75) return { id: `s${i}`, implicitKey: key(), orderKey: key() }
        return { id: `s${i}`, orderKey: key() }
      })
      const read = ids(orderedFlowSteps(list))
      const keys = effectiveOrderKeys(list)
      expect(ids(orderedFlowSteps(list.map((s, i) => ({ id: s.id, orderKey: keys[i] }))))).toEqual(read)
      expect(ids(orderedFlowSteps(applyPins(list, pinnedOrderKeys(list))))).toEqual(read)
      const mover = read[Math.floor(next() * read.length)]
      const rest = read.filter((id) => id !== mover)
      const afterAt = Math.floor(next() * (rest.length + 1))
      const after = afterAt > 0 ? rest[afterAt - 1] : null
      const plan = planStepMove(list, [mover], after)
      // implicitKeys only for steps with no own key; orderKeys for the mover
      // and the tie it splits (or all, on a rebalance).
      for (const id of plan.implicitKeys.keys()) expect(ownOrderKey(list.find((s) => s.id === id)!)).toBeUndefined()
      const out = ids(orderedFlowSteps(applyPlan(list, plan)))
      const expected = [...rest]
      expected.splice(afterAt, 0, mover)
      expect(out).toEqual(expected)
      for (const id of plan.orderKeys.keys()) {
        if (plan.rebalanced || id === mover) continue
        // A tie member re-keyed: it shared `after`'s key and follows it.
        expect(ownOrderKey(list.find((s) => s.id === id)!)).toBe(ownOrderKey(list.find((s) => s.id === after)!) ?? effectiveOrderKeys(list)[list.findIndex((s) => s.id === after)])
      }
    }
  })

  it('pinnedOrderKeys: nothing for a list-ordered or fully keyed flow', () => {
    expect(pinnedOrderKeys(steps('a', 'b')).size).toBe(0)
    expect(pinnedOrderKeys([{ id: 'a', orderKey: 'a0' }]).size).toBe(0)
    expect([...pinnedOrderKeys([{ id: 'a', orderKey: 'a0' }, { id: 'b' }]).keys()]).toEqual(['b'])
  })

  it('keys order the steps; equal keys by id; an invalid key reads as keyless', () => {
    const list = [
      { id: 'z', orderKey: 'a1' },
      { id: 'b', orderKey: 'a0V' },
      { id: 'a', orderKey: 'a0V' },
      { id: 'x', orderKey: 42 },
    ]
    // x has no valid key: it reads after the largest key before it in the list ('a1').
    expect(ids(orderedFlowSteps(list))).toEqual(['a', 'b', 'z', 'x'])
  })

  it('a move writes the moved step\'s orderKey and, the first time, the others\' implicitKey (migration)', () => {
    const list = steps('s1', 's2', 's3', 's4')
    const plan = planStepMove(list, ['s4'], null)
    expect(Object.fromEntries(plan.orderKeys)).toEqual({ s4: keyBetween(null, 'a0') })
    expect(Object.fromEntries(plan.implicitKeys)).toEqual({ s1: 'a0', s2: 'a1', s3: 'a2' })
    const moved = applyPlan(list, plan)
    expect(ids(orderedFlowSteps(moved))).toEqual(['s4', 's1', 's2', 's3'])
    // A second move writes ONE key, nothing implicit.
    const again = planStepMove(moved, ['s2'], 's4')
    expect([...again.orderKeys.keys()]).toEqual(['s2'])
    expect(again.implicitKeys.size).toBe(0)
    expect(ids(orderedFlowSteps(applyPlan(moved, again)))).toEqual(['s4', 's2', 's1', 's3'])
  })

  it('dragging s2 to the end of a keyed flow writes s2 only — never a neighbour', () => {
    const keyed = [{ id: 's1', orderKey: 'a0' }, { id: 's2', orderKey: 'a1' }, { id: 's3', orderKey: 'a2' }]
    const plan = planStepMove(keyed, ['s2'], 's3')
    expect([...plan.orderKeys.keys()]).toEqual(['s2'])
    expect(plan.implicitKeys.size).toBe(0)
    expect(ids(orderedFlowSteps(applyPlan(keyed, plan)))).toEqual(['s1', 's3', 's2'])
    const legacy = planStepMove(steps('s1', 's2', 's3'), ['s2'], 's3')
    expect([...legacy.orderKeys.keys()]).toEqual(['s2'])
    expect([...legacy.implicitKeys.keys()].sort()).toEqual(['s1', 's3'])
  })

  it('concurrent first moves of a legacy list by two clients: both moves hold, the migrations agree', () => {
    const list = steps('s1', 's2', 's3', 's4')
    const paul = planStepMove(list, ['s4'], null)
    const marie = planStepMove(list, ['s1'], 's4')
    // Same implicit key for every step from both; each move only in orderKey.
    for (const id of ['s2', 's3']) expect(paul.implicitKeys.get(id)).toBe(marie.implicitKeys.get(id))
    // Merged as Automerge would, whichever writer wins each implicitKey conflict.
    for (const winner of ['paul', 'marie']) {
      const merged = list.map((step) => {
        const implicit = (winner === 'paul' ? [paul, marie] : [marie, paul]).map((p) => p.implicitKeys.get(step.id)).find((k) => k !== undefined)
        const order = paul.orderKeys.get(step.id) ?? marie.orderKeys.get(step.id)
        return { ...step, ...(implicit ? { implicitKey: implicit } : {}), ...(order ? { orderKey: order } : {}) }
      })
      const out = ids(orderedFlowSteps(merged))
      expect(out[0]).toBe('s4')
      expect(out.at(-1)).toBe('s1')
    }
  })

  it('a drop inside a tie lands inside it (the tied steps after the anchor follow the moved one)', () => {
    const list = [{ id: 'A', orderKey: 'a1' }, { id: 'B', orderKey: 'a1' }, { id: 'C', orderKey: 'a2' }]
    const plan = planStepMove(list, ['C'], 'A')
    expect(ids(orderedFlowSteps(applyPlan(list, plan)))).toEqual(['A', 'C', 'B'])
    expect([...plan.orderKeys.keys()].sort()).toEqual(['B', 'C'])
  })

  it('random moves read back exactly as asked, and write only the moved step', () => {
    const next = rng(42)
    let list = steps(...Array.from({ length: 12 }, (_, i) => `s${i}`))
    for (let round = 0; round < 300; round += 1) {
      const desired = ids(orderedFlowSteps(list))
      const [moved] = desired.splice(Math.floor(next() * desired.length), 1)
      const at = Math.floor(next() * (desired.length + 1))
      desired.splice(at, 0, moved)
      const plan = planStepMove(list, [moved], at > 0 ? desired[at - 1] : null)
      if (!plan.rebalanced) expect([...plan.orderKeys.keys()]).toEqual([moved])
      if (round > 0) expect(plan.implicitKeys.size).toBe(0)
      list = applyPlan(list, plan)
      expect(ids(orderedFlowSteps(list))).toEqual(desired)
    }
  })

  it('key length stays bounded under repeated inserts between the same two neighbours (rebalance)', () => {
    let list: Step[] = [{ id: 'first', orderKey: 'a0' }, { id: 'last', orderKey: 'a1' }]
    let rebalances = 0
    for (let i = 0; i < 1_000; i += 1) {
      const id = `n${String(i).padStart(4, '0')}`
      const desired = ids(orderedFlowSteps(list))
      desired.splice(1, 0, id)
      list = [...list, { id, orderKey: appendedOrderKey(list) }]
      const plan = planStepMove(list, [id], 'first')
      if (plan.rebalanced) rebalances += 1
      list = applyPlan(list, plan)
      expect(ids(orderedFlowSteps(list))).toEqual(desired)
      for (const step of list) expect(String(step.orderKey).length).toBeLessThanOrEqual(MAX_ORDER_KEY_LENGTH)
    }
    expect(rebalances).toBeGreaterThan(0)
  })

  it('a rebalance writes every step\'s orderKey (over any implicit key), so it reads exactly as asked', () => {
    const long = `a0${'V'.repeat(40)}`
    const list: Step[] = [{ id: 'p', implicitKey: long }, { id: 'q', orderKey: `${long}V` }, { id: 'r' }]
    const plan = planStepMove(list, ['r'], 'p')
    expect(plan.rebalanced).toBe(true)
    expect([...plan.orderKeys.keys()].sort()).toEqual(['p', 'q', 'r'])
    expect(ids(orderedFlowSteps(applyPlan(list, plan)))).toEqual(['p', 'r', 'q'])
  })

  it('several steps move together in their given order; unknown ids are ignored; an unknown anchor means last', () => {
    const list = steps('s1', 's2', 's3', 's4')
    expect(ids(orderedFlowSteps(applyPlan(list, planStepMove(list, ['s4', 'ghost', 's3'], 's1'))))).toEqual(['s1', 's4', 's3', 's2'])
    expect(ids(orderedFlowSteps(applyPlan(list, planStepMove(list, ['s1'], 'nowhere'))))).toEqual(['s2', 's3', 's4', 's1'])
    expect(planStepMove(list, ['ghost'], null).orderKeys.size).toBe(0)
  })

  it('appendedOrderKey: none on a list-ordered flow, after the largest otherwise', () => {
    expect(appendedOrderKey(steps('a', 'b'))).toBeUndefined()
    const key = appendedOrderKey([{ id: 'a', orderKey: 'a5' }, { id: 'b' }])!
    expect(key > 'a5').toBe(true)
    expect(appendedOrderKey([{ id: 'a', implicitKey: 'a7' }])! > 'a7').toBe(true)
  })

  it('the shared read-rule vectors (pinned for the server copy)', () => {
    const file = path.join(__dirname, 'stepOrderVectors.json')
    const vectors = JSON.parse(readFileSync(file, 'utf8')) as Array<{ steps: OrderedStep[]; ordered: string[] }>
    expect(vectors.length).toBeGreaterThan(3)
    for (const vector of vectors) expect(ids(orderedFlowSteps(vector.steps))).toEqual(vector.ordered)
  })
})
