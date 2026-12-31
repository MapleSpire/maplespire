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
import { hubOf } from '../../lib/diagramHub'
import { alignDrag, boardFor, skyHeadroom } from './layout'

const link = (fromId: string, toId: string) => ({ fromId, toId })

describe('the hub of a diagram', () => {
  it('is the one shape most others talk to', () => {
    expect(hubOf(['web', 'app', 'api', 'sql'], [link('web', 'api'), link('app', 'api'), link('api', 'sql')])).toBe('api')
  })

  it('stays undecided on a tie, on a chain and on a tiny diagram', () => {
    const six = ['a', 'b', 'c', 'x', 'y', 'z']
    expect(hubOf(six, [link('a', 'b'), link('a', 'c'), link('a', 'x'), link('z', 'y'), link('z', 'b'), link('z', 'c')])).toBeNull()
    expect(hubOf(['a', 'b', 'c', 'd'], [link('a', 'b'), link('b', 'c'), link('c', 'd')])).toBeNull()
    expect(hubOf(['a', 'b', 'c'], [link('a', 'b'), link('a', 'c'), link('b', 'c')])).toBeNull()
  })

  it('counts neighbours, not lines: parallel links, loops and links to a missing shape do not elect one', () => {
    const nodes = ['a', 'b', 'c', 'd']
    expect(hubOf(nodes, [link('a', 'b'), link('a', 'b'), link('b', 'a'), link('a', 'c')])).toBeNull()
    expect(hubOf(nodes, [link('a', 'a'), link('a', 'b'), link('a', 'c'), link('a', 'elsewhere')])).toBeNull()
  })
})

describe('the board', () => {
  it('leaves streets around the content and never becomes a stamp', () => {
    const large = boardFor({ cx: 10, cz: 20, width: 9000, height: 4000 })
    expect(large.X).toBeGreaterThan(4500 + large.street)
    expect(large.Z).toBeGreaterThan(2000 + large.street)
    const small = boardFor({ cx: 0, cz: 0, width: 1, height: 1 })
    expect(small.X).toBeGreaterThan(100)
    expect(small.X).toBe(small.Z)
  })

  it('gives the landscape the same place whatever the size of the diagram', () => {
    for (const width of [300, 3000, 30000]) {
      const board = boardFor({ cx: 0, cz: 0, width, height: width / 2 })
      expect(Math.max(board.X, board.Z) / board.scale).toBeCloseTo(6.5)
    }
  })

  it('gives the sky up for the names of a large diagram', () => {
    expect(skyHeadroom(9)).toBeCloseTo(0.19)
    expect(skyHeadroom(36)).toBeLessThan(0.19)
    expect(skyHeadroom(500)).toBeCloseTo(0.12)
  })
})

describe('the landing zone of an orbit', () => {
  it('rests on faces and diagonals and lets go of them without a jump', () => {
    expect(alignDrag(46.4)).toBe(45)
    expect(alignDrag(-91)).toBe(-90)
    expect(alignDrag(60)).toBe(60)
    let last = alignDrag(35)
    for (let a = 35.1; a < 55; a += 0.1) {
      const here = alignDrag(a)
      expect(here).toBeGreaterThanOrEqual(last)
      expect(here - last).toBeLessThan(0.25)
      last = here
    }
  })
})
