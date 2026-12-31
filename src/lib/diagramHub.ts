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

/** A unique shape with at least three distinct neighbours in this diagram.
 * Both views use this for emphasis, independently of object names and types. */
export function hubOf(nodes: readonly string[], links: readonly { fromId: string; toId: string }[]): string | null {
  if (nodes.length < 4) return null
  const known = new Set(nodes), degree = new Map<string, Set<string>>()
  for (const { fromId, toId } of links) {
    if (fromId === toId || !known.has(fromId) || !known.has(toId)) continue
    for (const [a, b] of [[fromId, toId], [toId, fromId]]) {
      const peers = degree.get(a)
      if (peers) peers.add(b)
      else degree.set(a, new Set([b]))
    }
  }
  let best: string | null = null, most = 2, tie = false
  for (const [id, { size }] of degree) {
    if (size > most) [best, most, tie] = [id, size, false]
    else if (size === most) tie = true
  }
  return tie ? null : best
}
