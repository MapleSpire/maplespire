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

/** The longest delay a Node timer holds: 2^31-1 ms, i.e. 596.5 h. */
const MAX_TIMER_MS = 2_147_483_647

export interface LongTimeout {
  /** Do not keep the process alive for this wait, in any of its slices. */
  unref(): void
  /** No effect once fired. */
  cancel(): void
}

/**
 * `setTimeout`, for a delay that may exceed what one Node timer holds.
 *
 * Past 2^31-1 ms Node does not refuse: it prints a `TimeoutOverflowWarning` and
 * fires after 1 ms. `drillSchedule` accepts a cadence of 720 h, and bounds the
 * drill's deadline and its abort grace by that cadence only, so those three
 * waits go through here. The delay is waited in slices.
 */
export function setLongTimeout(callback: () => void, delayMs: number): LongTimeout {
  let timer: ReturnType<typeof setTimeout>
  let unreferenced = false
  const arm = (remainingMs: number): void => {
    const sliceMs = Math.min(remainingMs, MAX_TIMER_MS)
    timer = setTimeout(() => {
      if (remainingMs > sliceMs) arm(remainingMs - sliceMs)
      else callback()
    }, sliceMs)
    if (unreferenced) timer.unref()
  }
  arm(delayMs)
  return {
    unref: () => { unreferenced = true; timer.unref() },
    cancel: () => { clearTimeout(timer) },
  }
}
