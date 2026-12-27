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
 * How many requests may wait for one cell's response headers (design §4.5): a
 * cell that stopped answering must not take every socket of the router. An
 * established response holds no permit.
 */
export class CellPermits {
  private readonly held = new Map<string, number>()

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Cell permit limit must be a positive integer')
  }

  /** The release, or null when the cell is at its limit. Calling the release
   * again does nothing: it is hung on several socket events, any of which may
   * come first. */
  acquire(cell: string): (() => void) | null {
    const count = this.held.get(cell) ?? 0
    if (count >= this.limit) return null
    this.held.set(cell, count + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = this.held.get(cell)! - 1
      if (remaining > 0) this.held.set(cell, remaining)
      else this.held.delete(cell)
    }
  }

  snapshot(): Record<string, number> { return Object.fromEntries(this.held) }
}
