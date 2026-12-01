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
 * The step order's READ RULE for the server: a copy of `orderedFlowSteps` from the
 * client's `src/lib/flows/stepOrder.ts` (the server does not import client
 * code). Pinned to it by the shared vectors `src/lib/flows/stepOrderVectors.json`,
 * which both test suites read (`flowStepOrder.test.ts` here, `stepOrder.test.ts`
 * there): a divergence fails one of them.
 *
 * A keyed step sorts at its own key — a valid `orderKey`, else a valid
 * `implicitKey` (code-unit order; ties by
 * id, then list index); a keyless step right after the largest key held by
 * the steps before it in the list, keyless steps of one anchor in list
 * order. A document written before step order keys (no key) reads in list order.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = DIGITS.length
const SMALLEST_INTEGER = `A${'0'.repeat(26)}`

function integerLength(head: string): number | null {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
  return null
}

export function isValidOrderKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false
  const length = integerLength(key[0])
  if (length === null || key.length < length) return false
  for (let i = 1; i < key.length; i += 1) if (!DIGITS.includes(key[i])) return false
  if (key.slice(0, length) === SMALLEST_INTEGER) return false
  return key.length === length || key[key.length - 1] !== '0'
}

export function legacyOrderKey(index: number): string {
  let rest = index
  for (let length = 1; length <= 26; length += 1) {
    const span = BASE ** length
    if (rest < span) {
      let digits = ''
      for (let i = 0; i < length; i += 1) {
        digits = DIGITS[rest % BASE] + digits
        rest = Math.floor(rest / BASE)
      }
      return String.fromCharCode('a'.charCodeAt(0) + length - 1) + digits
    }
    rest -= span
  }
  throw new Error(`step index too large: ${index}`)
}

/** A step's own key: a valid `orderKey` (a move), else a valid `implicitKey`
 * (a pin where it already read), else none — the client's `ownOrderKey`. */
function ownOrderKey(step: { orderKey?: unknown; implicitKey?: unknown }): string | undefined {
  if (isValidOrderKey(step.orderKey)) return step.orderKey
  if (isValidOrderKey(step.implicitKey)) return step.implicitKey
  return undefined
}

export function orderedFlowSteps<T extends { id?: unknown; orderKey?: unknown; implicitKey?: unknown }>(steps: readonly T[]): T[] {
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
