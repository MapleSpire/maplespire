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
 * Step order key: the order of a flow's steps is a FRACTIONAL ORDER KEY per step
 * (`FlowStep.orderKey`), never the position in the `steps` list.
 *
 * Why: Automerge has no move operation, so reordering a list is a delete of
 * the element and an insert of a copy — and a colleague's concurrent edit of
 * the moved step lands on the deleted element and is lost. With a key, a
 * move writes ONE field of the moved step; the list is only ever appended to
 * and removed from.
 *
 * THE READ RULE (`orderedFlowSteps`), the only one — every reader of step
 * order goes through it (the server keeps a copy, `server/src/ai/core/
 * flowStepOrder.ts`, pinned to this one by shared vectors):
 *  - a step with a valid own `orderKey` sorts at that key (code-unit string
 *    order), then by id, then by list index: two concurrent inserts at the
 *    same place get the same key and are ordered by id on every replica;
 *  - a step without one sorts right after the largest key held by the steps
 *    before it in the list (none: before every key), keyless steps of one
 *    anchor in list order.
 * So a document written before step order keys (no step has a key) reads in list order,
 * unchanged, and a step appended without a key reads last.
 *
 * MIGRATION, lazily and without a write storm: nothing is written to a flow
 * until its first move. That move (`planStepMove`) writes, as `implicitKey`,
 * the key of every keyless step where it reads — for a list without keys,
 * the implicit key of its index `legacyOrderKey(index)`, so nothing moves —
 * and, as `orderKey`, the new keys of the moved steps. Two clients migrating
 * the same list concurrently write the SAME `implicitKey` for each step that
 * sits at the same index in both their copies (a function of the index
 * alone), so those writes converge; and since the reading prefers `orderKey`
 * (`ownOrderKey`), a migration — stale or concurrent — never undoes a
 * colleague's move of the same step. A keyless step that reaches an
 * already keyed flow (appended by a client that had not seen its first move,
 * or by an older build) reads last, and is pinned where it reads before this
 * build deletes a step of that flow (`pinnedOrderKeys`).
 *
 * KEYS are the base-62 "fractional indexing" scheme (an integer part whose
 * first character gives its length, then a fraction without trailing zero):
 * `keyBetween(a, b)` always exists for a < b and appending is O(log n) in key
 * length. Repeated inserts between the same two neighbours lengthen the key
 * by about one character per six inserts; `planStepMove` re-keys the whole
 * flow (`legacyOrderKey` of each step's new position — deterministic, short)
 * when a key it would write exceeds `MAX_ORDER_KEY_LENGTH`. A rebalance
 * writes only keys: no step is deleted or re-inserted.
 */

export const ORDER_KEY_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = ORDER_KEY_DIGITS.length
const ZERO = ORDER_KEY_DIGITS[0]
/** The integer part that has no predecessor (`A` + 26 zeros). */
const SMALLEST_INTEGER = `A${ZERO.repeat(26)}`

/** A key longer than this makes `planStepMove` rebalance the flow. */
export const MAX_ORDER_KEY_LENGTH = 32

function digitOf(char: string): number {
  return ORDER_KEY_DIGITS.indexOf(char)
}

function integerLength(head: string): number | null {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
  return null
}

/** True for a well-formed key: a valid head, its integer digits, base-62
 * characters only, no trailing zero in the fraction, not the smallest
 * integer. Anything else (a number, an empty string, a key written by a
 * client with another alphabet) is not a key and the step reads by index. */
export function isValidOrderKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false
  const length = integerLength(key[0])
  if (length === null || key.length < length) return false
  for (let i = 1; i < key.length; i += 1) if (digitOf(key[i]) < 0) return false
  if (key.slice(0, length) === SMALLEST_INTEGER) return false
  return key.length === length || key[key.length - 1] !== ZERO
}

function integerPart(key: string): string {
  return key.slice(0, integerLength(key[0])!)
}

/** Midpoint of two fractions (`b` null: +infinity). */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0
    while ((a[n] ?? ZERO) === b[n]) n += 1
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n))
  }
  const digitA = a.length > 0 ? digitOf(a[0]) : 0
  const digitB = b !== null ? digitOf(b[0]) : BASE
  if (digitB - digitA > 1) return ORDER_KEY_DIGITS[Math.round((digitA + digitB) / 2)]
  if (b !== null && b.length > 1) return b.slice(0, 1)
  return ORDER_KEY_DIGITS[digitA] + midpoint(a.slice(1), null)
}

function incrementInteger(x: string): string | null {
  const head = x[0]
  const digits = x.slice(1).split('')
  let carry = true
  for (let i = digits.length - 1; carry && i >= 0; i -= 1) {
    const d = digitOf(digits[i]) + 1
    if (d === BASE) digits[i] = ZERO
    else {
      digits[i] = ORDER_KEY_DIGITS[d]
      carry = false
    }
  }
  if (!carry) return head + digits.join('')
  if (head === 'Z') return `a${ZERO}`
  if (head === 'z') return null
  const next = String.fromCharCode(head.charCodeAt(0) + 1)
  if (next > 'a') digits.push(ZERO)
  else digits.pop()
  return next + digits.join('')
}

function decrementInteger(x: string): string | null {
  const head = x[0]
  const digits = x.slice(1).split('')
  let borrow = true
  for (let i = digits.length - 1; borrow && i >= 0; i -= 1) {
    const d = digitOf(digits[i]) - 1
    if (d === -1) digits[i] = ORDER_KEY_DIGITS[BASE - 1]
    else {
      digits[i] = ORDER_KEY_DIGITS[d]
      borrow = false
    }
  }
  if (!borrow) return head + digits.join('')
  if (head === 'a') return `Z${ORDER_KEY_DIGITS[BASE - 1]}`
  if (head === 'A') return null
  const next = String.fromCharCode(head.charCodeAt(0) - 1)
  if (next < 'Z') digits.push(ORDER_KEY_DIGITS[BASE - 1])
  else digits.pop()
  return next + digits.join('')
}

/** A key strictly between `a` and `b` (null: unbounded on that side). */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && !isValidOrderKey(a)) throw new Error(`invalid order key: ${a}`)
  if (b !== null && !isValidOrderKey(b)) throw new Error(`invalid order key: ${b}`)
  if (a !== null && b !== null && a >= b) throw new Error(`order keys out of order: ${a} >= ${b}`)
  if (a === null) {
    if (b === null) return `a${ZERO}`
    const ib = integerPart(b)
    const fb = b.slice(ib.length)
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb)
    if (ib < b) return ib
    const lower = decrementInteger(ib)
    if (lower === null) throw new Error('cannot order before the smallest key')
    return lower
  }
  if (b === null) {
    const ia = integerPart(a)
    const fa = a.slice(ia.length)
    const higher = incrementInteger(ia)
    return higher === null ? ia + midpoint(fa, null) : higher
  }
  const ia = integerPart(a)
  const fa = a.slice(ia.length)
  const ib = integerPart(b)
  const fb = b.slice(ib.length)
  if (ia === ib) return ia + midpoint(fa, fb)
  const higher = incrementInteger(ia)
  if (higher === null) throw new Error('cannot increment the largest key')
  if (higher < b) return higher
  return ia + midpoint(fa, null)
}

/** `n` increasing keys strictly between `a` and `b`, spread so each split
 * stays short. */
export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return []
  if (n === 1) return [keyBetween(a, b)]
  if (b === null) {
    const out: string[] = []
    let previous = a
    for (let i = 0; i < n; i += 1) {
      previous = keyBetween(previous, null)
      out.push(previous)
    }
    return out
  }
  if (a === null) {
    const out: string[] = []
    let next: string = b
    for (let i = 0; i < n; i += 1) {
      next = keyBetween(null, next)
      out.push(next)
    }
    return out.reverse()
  }
  const mid = Math.floor(n / 2)
  const pivot = keyBetween(a, b)
  return [...keysBetween(a, pivot, mid), pivot, ...keysBetween(pivot, b, n - mid - 1)]
}

/** The implicit key of list index `index`: the `index`-th integer key after
 * `a0` (`a0`…`az`, `b00`…`bzz`, `c000`…) — a function of the index alone,
 * strictly increasing, the keys `keyBetween` appends. */
export function legacyOrderKey(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error(`invalid step index: ${index}`)
  let rest = index
  for (let length = 1; length <= 26; length += 1) {
    const span = BASE ** length
    if (rest < span) {
      let digits = ''
      for (let i = 0; i < length; i += 1) {
        digits = ORDER_KEY_DIGITS[rest % BASE] + digits
        rest = Math.floor(rest / BASE)
      }
      return String.fromCharCode('a'.charCodeAt(0) + length - 1) + digits
    }
    rest -= span
  }
  throw new Error(`step index too large: ${index}`)
}

/** What the read rule needs of a step. */
export interface OrderedStep {
  readonly id: string
  readonly orderKey?: unknown
  readonly implicitKey?: unknown
}

/**
 * A step's OWN key: its `orderKey` (written only by a MOVE — the gesture, a
 * rebalance, a creation) when valid, else its `implicitKey` (written only to
 * pin a step where it already reads: the migration of a list-ordered flow at
 * its first move, the pin before a delete) when valid, else none.
 *
 * Two fields, so a migration can never overwrite a move:
 * a concurrent or stale migration writes `implicitKey`, a move `orderKey`,
 * and the move wins in the reading whatever the document's order of writes.
 * Two clients migrating the same list write the same `implicitKey` values.
 */
export function ownOrderKey(step: OrderedStep): string | undefined {
  if (isValidOrderKey(step.orderKey)) return step.orderKey
  if (isValidOrderKey(step.implicitKey)) return step.implicitKey
  return undefined
}

/** THE read rule: `steps` in flow order (a new array; the list is unchanged).
 * A keyed step sorts at its key (ties by id, then list index). A KEYLESS
 * step sorts right after the largest key held by the steps before it in the
 * list (its anchor; none: before every key), keyless steps of one anchor in
 * list order. So a list without keys reads in list order; a step appended
 * without a key (an older client, or a client that saw the flow before its
 * first reorder) reads last; and deleting a step that is not its anchor
 * (the largest key before it) does not move it. Deleting its
 * anchor can: this build pins keyless steps before its own deletes
 * (`pinnedOrderKeys`); a delete by an older build, or one concurrent with
 * nothing pinned yet, is not covered. */
export function orderedFlowSteps<T extends OrderedStep>(steps: readonly T[]): T[] {
  const anchors: string[] = []
  const keyed: boolean[] = []
  let largest = ''
  for (const step of steps) {
    const own = ownOrderKey(step)
    if (own !== undefined) {
      anchors.push(own)
      keyed.push(true)
      if (own > largest) largest = own
    } else {
      anchors.push(largest)
      keyed.push(false)
    }
  }
  const indexes = steps.map((_, index) => index)
  indexes.sort((a, b) => {
    if (anchors[a] !== anchors[b]) return anchors[a] < anchors[b] ? -1 : 1
    if (keyed[a] !== keyed[b]) return keyed[a] ? -1 : 1
    if (keyed[a]) {
      const ida = String(steps[a].id)
      const idb = String(steps[b].id)
      if (ida !== idb) return ida < idb ? -1 : 1
    }
    return a - b
  })
  return indexes.map((index) => steps[index])
}

/**
 * A concrete key per step (by list index) that reads exactly like the read
 * rule: a keyed step's own key; a list without keys, the implicit key of each
 * index (`legacyOrderKey` — a function of the index alone, so two clients
 * migrating the same list write the same keys); a run of keyless steps in a
 * keyed flow, keys between the keyed steps around it in flow order.
 */
export function effectiveOrderKeys(steps: readonly OrderedStep[]): string[] {
  if (!steps.some((step) => ownOrderKey(step) !== undefined)) return steps.map((_, index) => legacyOrderKey(index))
  const keys: string[] = steps.map((step) => ownOrderKey(step) ?? '')
  const indexOf = new Map<OrderedStep, number>()
  steps.forEach((step, index) => indexOf.set(step, index))
  const read = orderedFlowSteps(steps).map((step) => indexOf.get(step)!)
  let position = 0
  while (position < read.length) {
    if (keys[read[position]] !== '') {
      position += 1
      continue
    }
    const start = position
    while (position < read.length && keys[read[position]] === '') position += 1
    const lower = start > 0 ? keys[read[start - 1]] : null
    const upper = position < read.length ? keys[read[position]] : null
    keysBetween(lower, upper, position - start).forEach((key, offset) => { keys[read[start + offset]] = key })
  }
  return keys
}

/** The `implicitKey`s that pin every keyless step of a KEYED flow where it
 * reads now (id → key; empty for a flow without keys or without keyless
 * steps). This build's step DELETE writes them first, so deleting a keyless
 * step's anchor does not move it; as `implicitKey`s, never over
 * a colleague's move. */
export function pinnedOrderKeys(steps: readonly OrderedStep[]): Map<string, string> {
  const pins = new Map<string, string>()
  const anyKeyed = steps.some((step) => ownOrderKey(step) !== undefined)
  if (!anyKeyed || steps.every((step) => ownOrderKey(step) !== undefined)) return pins
  const keys = effectiveOrderKeys(steps)
  steps.forEach((step, index) => { if (ownOrderKey(step) === undefined) pins.set(step.id, keys[index]) })
  return pins
}

/** `flow` with its steps in flow order (the same object when already so),
 * for readers that index steps (playback, panels, the canvas engine). */
export function withOrderedSteps<F extends { steps: readonly OrderedStep[] }>(flow: F): F {
  const ordered = orderedFlowSteps(flow.steps)
  return ordered.every((step, index) => step === flow.steps[index]) ? flow : { ...flow, steps: ordered }
}

/** The key a step appended after every other one gets: none while no step
 * of the flow carries an own key (a list-ordered flow stays list-ordered:
 * its new step is last by index), else the key after the largest. */
export function appendedOrderKey(steps: readonly OrderedStep[]): string | undefined {
  if (!steps.some((step) => ownOrderKey(step) !== undefined)) return undefined
  const keys = effectiveOrderKeys(steps)
  let max = keys[0]
  for (const key of keys) if (key > max) max = key
  return keyBetween(max, null)
}

/** What a move writes: `orderKeys` (id → `orderKey`: the moved steps, the
 * members of a tie the drop splits, or every step on a rebalance) and
 * `implicitKeys` (id → `implicitKey`: the keyless steps the move only
 * migrates). */
export interface StepMovePlan {
  orderKeys: Map<string, string>
  implicitKeys: Map<string, string>
  rebalanced: boolean
}

/**
 * THE GESTURE: move `movedIds` — in that order — to right
 * after `afterId` in flow order (null: first; an id the flow lacks, or one
 * of the moved: last). Only the moved steps get a new `orderKey` (moving
 * a step changes ONLY its order key), between the effective
 * key of `afterId` and the next larger effective key among the others —
 * except a drop INSIDE a tie (steps sharing `afterId`'s key, from concurrent
 * inserts), where the tied steps after `afterId` are re-keyed after the
 * moved ones, the only way to land between them.
 * Every keyless step the move does not touch is given the key it already
 * reads at as its `implicitKey` (the migration of a list-ordered flow).
 *
 * If a key would exceed `MAX_ORDER_KEY_LENGTH`, every step is given the
 * implicit key of its new position as its `orderKey` (the rebalance —
 * deterministic, a write of keys only).
 */
export function planStepMove(steps: readonly OrderedStep[], movedIds: readonly string[], afterId: string | null): StepMovePlan {
  const effective = effectiveOrderKeys(steps)
  const indexOf = new Map<OrderedStep, number>()
  steps.forEach((step, index) => indexOf.set(step, index))
  const read = orderedFlowSteps(steps).map((step) => indexOf.get(step)!)
  const present = new Set(steps.map((step) => step.id))
  const moving = new Set(movedIds.filter((id) => present.has(id)))
  const moved: number[] = []
  for (const id of movedIds) {
    if (!moving.has(id)) continue
    const index = steps.findIndex((step) => step.id === id)
    if (!moved.includes(index)) moved.push(index)
  }
  const others = read.filter((index) => !moving.has(steps[index].id))
  let at = others.length
  if (afterId === null) at = 0
  else {
    const anchor = others.findIndex((index) => steps[index].id === afterId)
    if (anchor >= 0) at = anchor + 1
  }
  const plan: StepMovePlan = { orderKeys: new Map(), implicitKeys: new Map(), rebalanced: false }
  if (moved.length === 0) return plan
  const lower = at > 0 ? effective[others[at - 1]] : null
  // The tied steps after the drop point (same key as `afterId`) follow the
  // moved ones; the next larger key bounds the run.
  let next = at
  while (lower !== null && next < others.length && effective[others[next]] === lower) next += 1
  const run = [...moved, ...others.slice(at, next)]
  const upper = next < others.length ? effective[others[next]] : null
  const keys = keysBetween(lower, upper, run.length)
  if (keys.some((key) => key.length > MAX_ORDER_KEY_LENGTH)) {
    const desired = [...others.slice(0, at), ...moved, ...others.slice(at)]
    desired.forEach((index, position) => {
      const key = legacyOrderKey(position)
      if (steps[index].orderKey !== key) plan.orderKeys.set(steps[index].id, key)
    })
    plan.rebalanced = true
    return plan
  }
  run.forEach((index, offset) => plan.orderKeys.set(steps[index].id, keys[offset]))
  for (const index of others) {
    if (plan.orderKeys.has(steps[index].id) || ownOrderKey(steps[index]) !== undefined) continue
    plan.implicitKeys.set(steps[index].id, effective[index])
  }
  return plan
}
