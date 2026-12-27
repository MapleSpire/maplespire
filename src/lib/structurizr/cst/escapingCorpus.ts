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

import { dslQuote } from './quote'

const FRAGMENTS = [
  '"', '""', '"""', '\\', '\\\\', '\\"', '\\t', '\n', '\n\n', '\t', ' ', '{', '}', '//', '#', '/*', '*/',
  '=', '->', ',', "'", '$', '$x', '\u00e9', '\u00a0', '\u2019', '\u{1f341}', 'n', 'C:', 'a', 'API',
]

/** Fixed seed: the DSL file and the reference JSON are committed. */
function escapingValues(count: number): string[] {
  let state = 20261223
  const next = (bound: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 16) % bound
  }
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + next(6) }, () => FRAGMENTS[next(FRAGMENTS.length)]).join(''))
}

/** Values that have a spelling, in the order of the elements of the file. */
export const WRITABLE_VALUES = [...FRAGMENTS, ...escapingValues(600)].filter((value) => dslQuote(value) !== undefined)

/** `fixtures/escaping-generated.dsl`: what the official parser is asked to read back. */
export function escapingDsl(): string {
  const lines = WRITABLE_VALUES.map((value, i) => `        softwareSystem "S${i}" ${dslQuote(value)}`)
  return ['workspace {', '    model {', ...lines, '    }', '}', ''].join('\n')
}
