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
 * One long test file, run as several files side by side.
 *
 * vitest runs FILES in parallel and the tests of one file in turn, so a file
 * whose tests wait on real timers sets the length of the whole run. The tests
 * stay where they are, e.g. in `rc17Qa.test.ts`:
 *
 *     const it = itInParts(4, import.meta.url)
 *
 * and each other part is a file of its own, `rc17Qa.part2.test.ts`, holding
 *
 *     await importPart(2, () => import('./rc17Qa.test'))
 *
 * Test number n (in declaration order, one per `it.each` row) runs in part
 * n modulo the number of parts, so a new test lands in exactly one of them.
 * Tests that need each other, or a nested `describe` with fewer tests than
 * there are parts (vitest refuses an empty one), stay in one part inside
 *
 *     it.together((it) => { describe('…', () => { it('…', …) }) })
 *
 * To change the number of parts, change it in the first file and add or
 * remove part files: loading fails while the two disagree.
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it as vitestIt } from 'vitest'

let currentPart = 1

export async function importPart(part: number, load: () => Promise<unknown>): Promise<void> {
  currentPart = part
  await load()
}

/** What is wrong with the part files beside `file`, or null. */
export function partFilesProblem(file: string, siblings: readonly string[], parts: number): string | null {
  const base = path.basename(file).replace(/\.test\.tsx?$/, '')
  const found = siblings
    .filter((name) => name.startsWith(`${base}.part`) && /^\d+\.test\.tsx?$/.test(name.slice(base.length + 5)))
    .map((name) => Number.parseInt(name.slice(base.length + 5), 10))
    .sort((a, b) => a - b)
  const wanted = Array.from({ length: parts - 1 }, (_, i) => i + 2)
  return found.join() === wanted.join()
    ? null
    : `${base}.test.ts declares ${parts} parts, so it needs part files [${wanted.join(', ')}]; found [${found.join(', ')}]`
}

type It = typeof vitestIt
/** `together` counts as ONE test, whatever it declares with the `it` it is given. */
type SplitIt = It & { together(declare: (it: It) => void): void }

/** `it`, `it.each(rows)` and `it.fails`, keeping one test in `parts`. Any other
 * form is absent, so using it fails the load instead of escaping the split. */
export function splitIt(real: It, part: number, parts: number): SplitIt {
  if (!Number.isInteger(part) || part < 1 || part > parts) throw new Error(`part ${part} of ${parts} does not exist`)
  let declared = 0
  const mine = () => declared++ % parts === part - 1
  const each = (rows: readonly unknown[], ...rest: unknown[]) => {
    if (!Array.isArray(rows) || rest.length > 0) throw new Error('a split suite takes it.each(array) only')
    // vitest spreads the rows only when ALL are arrays: dropping some could change that.
    const spread = rows.filter(Array.isArray).length
    if (spread !== 0 && spread !== rows.length) throw new Error('a split suite cannot mix array and plain rows in it.each')
    const kept = rows.filter(mine)
    return (...args: unknown[]) => { if (kept.length > 0) (real.each(kept) as (...a: unknown[]) => void)(...args) }
  }
  const one = (register: unknown) => (...args: unknown[]) => { if (mine()) (register as (...a: unknown[]) => void)(...args) }
  const together = (declare: (it: It) => void) => { if (mine()) declare(real) }
  return Object.assign(one(real), { each, fails: one(real.fails), together }) as unknown as SplitIt
}

export function itInParts(parts: number, url: string): SplitIt {
  const file = fileURLToPath(url)
  const problem = partFilesProblem(file, readdirSync(path.dirname(file)), parts)
  if (problem) throw new Error(problem)
  return splitIt(vitestIt, currentPart, parts)
}
