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

// The background search that follows a quick Auto-layout: a fixed list of free
// placements, run in rounds on the layout workers. Everything is decided between two
// rounds, in the order of the list, so neither the number of workers nor their speed
// changes the result.

import type { Diagram } from '../../../types'
import { trimLayoutContext, type LayoutContext, type LayoutSolution } from '../graph'
import type { LayoutJob } from '../layoutRunner'
import { better } from '../solution'
import { clearlyBetter, searchBounds, visibleDefects } from './judge'
import type { PlaceOptions } from './place'

/** Moves per placement, and how many placements. Measured 2026-12-24 on the 11 example
 * views the quick layout leaves with a defect, before the limit on line length (judge.ts):
 * 26 crossings become 10, in 0.2 to 7 s of one core per view. Twenty placements of 60 000 moves found no fewer crossings than
 * twelve; four of 240 000 did no better than twelve of 60 000 (ten views compared). */
const MOVES = 60_000
const ROUNDS = 3
/** What a line going up costs in each placement of a round: the strict value wins on
 * the example views, the looser ones on larger diagrams. One placement per layout
 * worker, of which there are four at most (layoutRunner.ts). */
const UPWARD = [2.5, 1, 2.5, 0.25]
export const SEARCH_ROUNDS: readonly (readonly PlaceOptions[])[] = Array.from({ length: ROUNDS }, (_, round) =>
  UPWARD.map((upward, i) => ({ moves: MOVES, seed: 1 + round * UPWARD.length + i, upward })))

export interface SearchRun {
  /** Runs one job on a layout worker. */
  run(job: LayoutJob): Promise<LayoutSolution | null>
  /** Asked after each round: false ends the search with nothing. */
  keepGoing(): boolean
  onRound?(done: number, total: number): void
}

/** The better layout found, or null when the quick one stays. Rejects when a step fails
 * (a worker crashed, or was too slow to answer), whatever the others found: which step
 * fails depends on the computer, and the layout must not. Steps already sent when the
 * search stops still finish, unread; the pool runs later jobs after them. */
export async function searchLayout(
  diagram: Diagram,
  ctx: LayoutContext,
  quick: LayoutSolution,
  { run, keepGoing, onRound }: SearchRun,
): Promise<LayoutSolution | null> {
  if (!keepGoing()) return null
  const trimmed = trimLayoutContext(diagram, ctx)
  const bounds = searchBounds(diagram, trimmed, quick)
  let best = quick
  for (const [i, round] of SEARCH_ROUNDS.entries()) {
    const found = await Promise.all(round.map((options) => run({ kind: 'search', options, bounds, diagram, ctx: trimmed })))
    for (const drawn of found) if (drawn) best = better(best, drawn)
    if (!keepGoing()) return null
    onRound?.(i + 1, SEARCH_ROUNDS.length)
    if (visibleDefects(best.metrics) === 0) break
  }
  return best !== quick && clearlyBetter(best, quick) ? best : null
}
