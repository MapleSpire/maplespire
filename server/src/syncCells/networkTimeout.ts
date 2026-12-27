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

/** A timer this late says that the event loop was blocked. */
const LATE_MS = 20
/** What a blocked loop then gets to read what arrived meanwhile. Once: a cell
 * that gives nothing is found this much later, not never. */
const GRACE_MS = 500

/**
 * A timeout on something the network must bring, which does not take a stall of
 * THIS process for silence of the other side.
 *
 * After a blocked loop Node runs the timers that are due before it reads its
 * sockets: a connection made during the stall would be destroyed unseen.
 */
export function networkTimeout(milliseconds: number, act: () => void): { clear: () => void } {
  const due = performance.now() + milliseconds
  let timer = setTimeout(() => {
    if (performance.now() - due <= LATE_MS) { act(); return }
    timer = setTimeout(act, GRACE_MS)
    timer.unref?.()
  }, milliseconds)
  timer.unref?.()
  return { clear: () => clearTimeout(timer) }
}
