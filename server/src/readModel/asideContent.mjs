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

/** @param {Uint8Array} bytes @param {number} at */
const prefixAt = (bytes, at) => Buffer.from(bytes.buffer, bytes.byteOffset + at, 4).toString('hex')

/** Where the chunk that starts at `at` says it ends, or -1.
 * @param {Uint8Array} bytes @param {number} at */
export function declaredEnd(bytes, at) {
  let length = 0
  let cursor = at + 9
  for (let scale = 1; scale <= 2 ** 35; scale *= 128) {
    if (cursor >= bytes.length) return -1
    const byte = /** @type {number} */ (bytes[cursor++])
    length += (byte & 0x7f) * scale
    if (byte < 0x80) return cursor + length
  }
  return -1
}

/** @param {Uint8Array | string} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * A stored row whose bytes are damaged, by the name the storage patch
 * gives it when it sets it aside: `<kind>-<sha256 of the damaged bytes>-<the
 * name it had>`. The same before and after, so that a row noted in place is
 * still followed once it is set aside, or gone.
 * @param {string} key a row's key, `<document>/<kind>/<name>`
 * @param {Uint8Array} bytes */
export function lostRowName(key, bytes) {
  const [, kind, name = ''] = key.split('/')
  return kind === 'unreadable' ? name : `${kind}-${sha256(bytes)}-${name}`
}

/**
 * Is everything the damaged row `name` held in the document again?
 * `damaged`: its bytes, when storage still has them. `rows`: the sha256 of the
 * rows that read whole.
 *
 * A snapshot is named by the heads it was saved at (automerge-repo's
 * `headsHash`). When the document, read in its own order, passes by heads of
 * that name, it holds all the snapshot did. With concurrent changes it may not
 * pass by them: the answer is then false.
 *
 * @param {string} name
 * @param {Uint8Array | null} damaged
 * @param {readonly Uint8Array[]} changes every change of a COMPLETE document
 * @param {ReadonlySet<string>} rows
 * @param {(change: Uint8Array) => { hash: string, deps: string[] }} decode
 */
export function rowIsBack(name, damaged, changes, rows, decode) {
  // An undecodable document names every row: this one reads whole after all.
  const bytes = /^(?:incremental|snapshot)-([0-9a-f]{64})-/.exec(name)?.[1]
  if (bytes && rows.has(bytes)) return true
  const [, kind, original] = /^(incremental|snapshot)-[0-9a-f]{64}-([0-9a-f]{64})$/.exec(name) ?? []
  if (!original) return false
  if (kind === 'incremental') {
    return rows.has(original) || (damaged !== null && incrementIsBack(changes, damaged, original))
      || changes.some((change) => sha256(change) === original)
  }
  const heads = new Set()
  for (const change of changes) {
    const { hash, deps } = decode(change)
    for (const dep of deps) heads.delete(dep)
    heads.add(hash)
    if (sha256([...heads].sort().join('')) === original) return true
  }
  return false
}

/**
 * Is everything a damaged increment held in the document again?
 *
 * automerge-repo names an increment by the sha256 of its bytes (`keyHash`), and
 * the set-aside row keeps that name (`patch-automerge-chunk-coverage.mjs`). An
 * increment is a run of change chunks, and a change encodes to the same bytes
 * wherever it is read from. So when changes of the document, put end to end,
 * have that sha256, they ARE the lost bytes. Anything else answers false: the
 * damaged bytes only say where to look, never that the content is back.
 *
 * The run is followed through the headers that survive (each carries the first
 * four bytes of its change's hash), then through the document's own order for a
 * tail that was cut off.
 *
 * @param {readonly Uint8Array[]} changes every change of a COMPLETE document
 * @param {Uint8Array} damaged
 * @param {string} originalSha256 hex
 * @returns {boolean}
 */
export function incrementIsBack(changes, damaged, originalSha256) {
  /** @type {Map<string, number>} */
  const byPrefix = new Map()
  changes.forEach((change, index) => {
    const prefix = prefixAt(change, 4)
    // Two changes with one prefix: the header cannot say which.
    byPrefix.set(prefix, byPrefix.has(prefix) ? -1 : index)
  })
  const hash = createHash('sha256')
  const matches = () => hash.copy().digest('hex') === originalSha256
  let last = -1
  for (let at = 0; at >= 0 && at + 9 <= damaged.length;) {
    const index = byPrefix.get(prefixAt(damaged, at + 4))
    if (index === undefined || index < 0) break
    hash.update(/** @type {Uint8Array} */ (changes[index]))
    last = index
    if (matches()) return true
    at = declaredEnd(damaged, at)
  }
  if (last < 0) return false
  for (const change of changes.slice(last + 1)) {
    hash.update(change)
    if (matches()) return true
  }
  return false
}
