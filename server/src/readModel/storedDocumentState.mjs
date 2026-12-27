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

// @ts-check
import { createHash } from 'node:crypto'
import * as Automerge from '@automerge/automerge'
import { declaredEnd, lostRowName, rowIsBack } from './asideContent.mjs'
import { decodeFailureKind } from './durableDecodeFailure.mjs'

/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** @typedef {{ key: string, data: Uint8Array }} StoredBytes */

/**
 * Every readable part of these rows in one document. `loose`: the changes read
 * on their own, applied or not, hash -> the ones it depends on. `unreadable`:
 * the rows that did not read to their end.
 * @param {readonly StoredBytes[]} rows
 */
export function readRowParts(rows) {
  let doc = Automerge.init()
  /** @type {StoredBytes[]} */
  const unreadable = []
  /** @type {Map<string, string[]>} */
  const loose = new Map()
  for (const stored of rows) {
    const row = stored.data
    // Never written empty: whatever it held is lost.
    if (!row.length) unreadable.push(stored)
    for (let at = 0; at < row.length;) {
      const end = declaredEnd(row, at)
      const chunk = end > at && end <= row.length ? row.subarray(at, end) : null
      let read = false
      if (chunk) {
        try {
          // On an empty document this checks the checksum and rejects.
          Automerge.free(Automerge.loadIncremental(Automerge.init(), chunk))
          doc = Automerge.loadIncremental(doc, chunk)
          if (chunk[8] === 1) {
            const change = Automerge.decodeChange(chunk)
            loose.set(/** @type {string} */ (change.hash), change.deps)
          }
          read = true
        } catch (error) {
          // Out of memory says nothing of the bytes, and a module that
          // trapped answers for no other chunk.
          if (error instanceof WebAssembly.RuntimeError || decodeFailureKind(error) === 'transient') throw error
        }
      }
      if (!read) {
        unreadable.push(stored)
        break
      }
      at = /** @type {number} */ (end)
    }
  }
  return { doc, loose, unreadable }
}

/**
 * What the rows of ONE document hold, damaged or not. The slow path:
 * it reads each chunk on its own, and runs only for a document the strict
 * decode refused or one with an incident.
 *
 * `rows` are content rows; `aside`, the rows a save set aside; `lost`, the
 * damaged rows an earlier reading named. `unreadable`: those whose content is
 * not back, by the name of `lostRowName`, whether storage still has their bytes
 * or not. `held`: every change stored, applied or not. Bad bytes are the
 * answer, not a failure, except when they make the decoder itself trap.
 *
 * @param {readonly StoredBytes[]} rows
 * @param {readonly StoredBytes[]} aside
 * @param {readonly string[]} lost
 */
export function inspectStoredRows(rows, aside, lost) {
  const { doc, loose, unreadable: damaged } = readRowParts(rows)
  const changes = Automerge.getAllChanges(doc)
  /** @param {Uint8Array} change */
  const decode = (change) => {
    const { hash, deps } = Automerge.decodeChange(change)
    return { hash: /** @type {string} */ (hash), deps }
  }
  const applied = new Set(changes.map((change) => decode(change).hash))
  const missing = Automerge.getMissingDeps(doc, [])
  // A snapshot carries its orphans behind its document chunk, as change
  // chunks: they are in `loose` too.
  const orphans = [...loose.keys()].filter((hash) => !applied.has(hash)).sort()
  /** @type {Record<string, string[]>} */
  const neededBy = Object.fromEntries([...missing, ...orphans].map((hash) => [hash, []]))
  for (const orphan of orphans) for (const dep of loose.get(orphan) ?? []) neededBy[dep]?.push(orphan)
  const unreadable = new Set(damaged.map(({ key, data }) => lostRowName(key, data)))
  const toProve = new Map([
    ...lost.map((name) => /** @type {[string, Uint8Array | null]} */ ([name, null])),
    ...aside.map(({ key, data }) => /** @type {[string, Uint8Array | null]} */ ([lostRowName(key, data), data])),
  ])
  if (toProve.size) {
    const whole = new Set(rows.filter((row) => !damaged.includes(row)).map(({ data }) => sha256(data)))
    for (const [name, data] of toProve) {
      if (!unreadable.has(name) && !rowIsBack(name, data, changes, whole, decode)) unreadable.add(name)
    }
  }
  const heads = Automerge.getHeads(doc)
  const fields = Object.keys(doc)
  Automerge.free(doc)
  return { fields, heads: [...heads], missing: [...missing].sort(), neededBy, orphans, unreadable: [...unreadable].sort(), held: [...applied, ...orphans] }
}
