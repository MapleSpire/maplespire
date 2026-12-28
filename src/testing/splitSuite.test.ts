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

import { describe, expect, it } from 'vitest'
import { partFilesProblem, splitIt } from './splitSuite.testkit'

type It = typeof it

/** The tests a suite registers in one part, with a recording `it`. */
function registered(part: number, parts: number, suite: (it: ReturnType<typeof splitIt>) => void): string[] {
  const names: string[] = []
  const record = (kind: string) => (name: string) => { names.push(`${kind}${name}`) }
  const fake = Object.assign(record(''), {
    fails: record('fails: '),
    each: (rows: unknown[]) => (name: string) => { for (const row of rows) names.push(`${name} ${JSON.stringify(row)}`) },
  }) as unknown as It
  suite(splitIt(fake, part, parts))
  return names
}

const suite = (test: It) => {
  test('a', () => undefined)
  test.each([1, 2, 3])('row', () => undefined)
  test.fails('b', () => undefined)
  test.each([[1, 'x'], [2, 'y']])('pair', () => undefined)
  test('c', () => undefined)
}
const ALL = ['a', 'row 1', 'row 2', 'row 3', 'fails: b', 'pair [1,"x"]', 'pair [2,"y"]', 'c']

describe('a test file run in parts', () => {
  it.each([1, 2, 3, 5])('%i part(s): every test runs in exactly one', (parts) => {
    const byPart = Array.from({ length: parts }, (_, i) => registered(i + 1, parts, suite))
    expect(byPart.flat().sort()).toEqual([...ALL].sort())
    const sizes = byPart.map((names) => names.length)
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1)
  })

  it('what is declared together lands in one part, whole and once', () => {
    const byPart = [1, 2, 3].map((part) => registered(part, 3, (test) => {
      test('a', () => undefined)
      test.together((it) => { it('b1', () => undefined); it('b2', () => undefined) })
      test('c', () => undefined)
      test('d', () => undefined)
    }))
    expect(byPart).toEqual([['a', 'd'], ['b1', 'b2'], ['c']])
  })

  it('a part that does not exist, or a form that would escape the split, fails the load', () => {
    expect(() => splitIt(it, 0, 3)).toThrow('part 0 of 3')
    expect(() => splitIt(it, 4, 3)).toThrow('part 4 of 3')
    expect(() => registered(1, 2, (test) => { test.skip('x', () => undefined) })).toThrow(TypeError)
    expect(() => registered(1, 2, (test) => { test.each([[1], 2])('x', () => undefined) })).toThrow('cannot mix')
  })

  it('the part files must be exactly the declared ones', () => {
    const files = ['x.test.ts', 'x.part2.test.ts', 'x.part3.test.ts', 'xy.part4.test.ts', 'x.party.test.ts']
    expect(partFilesProblem('/d/x.test.ts', files, 3)).toBeNull()
    expect(partFilesProblem('/d/x.test.ts', files, 4)).toContain('needs part files [2, 3, 4]; found [2, 3]')
    expect(partFilesProblem('/d/x.test.ts', files, 2)).toContain('needs part files [2]; found [2, 3]')
  })
})
