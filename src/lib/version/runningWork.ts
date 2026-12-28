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
 * An action of the user's that no journal holds until it ends, and that a
 * reload would cut: an import made in this browser. Landscapes and drafts say it
 * themselves (`busy`).
 */

let running = 0

/** Counts `work` until it ends, well or not. */
export function trackRunningWork(work: Promise<unknown>): void {
  running += 1
  const end = () => { running -= 1 }
  work.then(end, (error: unknown) => {
    end()
    // Counting it must not hide a failure that its own code did not catch.
    console.error('[version] an action failed:', error)
  })
}

export const isWorkRunning = (): boolean => running > 0
