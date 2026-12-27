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
import { applyDslEdits, type DslEdit } from './edit'

const lines = (...text: string[]) => text.join('\n')
const edit = (source: string, ...edits: DslEdit[]) => {
  const { text, refused } = applyDslEdits(source, edits)
  expect(refused).toEqual([])
  return text
}
const refusal = (source: string, wanted: DslEdit) => {
  const { text, refused } = applyDslEdits(source, [wanted])
  expect(text).toBe(source)
  return refused.map(({ reason }) => reason)
}

describe('a value that is there', () => {
  it('changes alone: comments, spacing and line ends stay', () => {
    const source = '// Shop\r\n  shop  =  softwareSystem "Shop"   "Sells"  {\r\n    // keep\r\n  }\r\n'
    expect(edit(source, { line: 2, field: 'name', value: 'Store' }))
      .toBe(source.replace('"Shop"', '"Store"'))
    expect(edit(source, { line: 2, field: 'description', value: 'Sells "books"' }))
      .toBe(source.replace('"Sells"', '"Sells \\"books\\""'))
  })

  it('stays without quotes while it can', () => {
    expect(edit('api = container API', { line: 1, field: 'name', value: 'Backend' })).toBe('api = container Backend')
    expect(edit('api = container API', { line: 1, field: 'name', value: 'Back end' })).toBe('api = container "Back end"')
  })

  it('is the one of the block when both are written, since the block wins', () => {
    expect(edit(lines('container "A" "first" {', '  description "second"', '}'), { line: 1, field: 'description', value: 'new' }))
      .toBe(lines('container "A" "first" {', '  description "new"', '}'))
  })

  it('can be emptied', () => {
    expect(edit('person "Ann" "Buys"', { line: 1, field: 'description', value: '' })).toBe('person "Ann" ""')
    expect(edit(lines('person "Ann" {', '  url "https://a"', '  // b', '}'), { line: 1, field: 'url', value: '' }))
      .toBe(lines('person "Ann" {', '  // b', '}'))
  })

  it('keeps its text block', () => {
    const source = lines('container "A" {', '  description """', '    one', '    two', '    """', '}')
    expect(edit(source, { line: 1, field: 'description', value: 'one\nthree\nfour' }))
      .toBe(lines('container "A" {', '  description """', '    one', '    three', '    four', '    """', '}'))
  })

  it('is left alone when it holds a constant', () => {
    expect(refusal('container "${ORG} API"', { line: 1, field: 'name', value: 'X' })).toEqual(['constant'])
    expect(refusal(lines('container "A" {', '  tags "${T}"', '}'), { line: 1, field: 'tags', value: 'X' })).toEqual(['constant'])
  })
})

describe('a value that is missing', () => {
  it('goes in its position when it is the next one', () => {
    expect(edit('a = person "Ann"', { line: 1, field: 'description', value: 'Buys' })).toBe('a = person "Ann" "Buys"')
    expect(edit('a -> b', { line: 1, field: 'description', value: 'Calls' }, { line: 1, field: 'technology', value: 'HTTPS' }))
      .toBe('a -> b "Calls" "HTTPS"')
    expect(edit('  -> b "Calls"  ', { line: 1, field: 'technology', value: 'HTTPS' })).toBe('  -> b "Calls" "HTTPS"  ')
    expect(edit('person "Ann" {', { line: 1, field: 'description', value: 'Buys' })).toBe('person "Ann" "Buys" {')
  })

  it('goes in the block otherwise, indented like the rest', () => {
    expect(edit(lines('model {', '\ta = container "A" {', '\t\t// c', '\t\turl "https://a"', '\t}', '}'), { line: 2, field: 'technology', value: 'Go' }))
      .toBe(lines('model {', '\ta = container "A" {', '\t\ttechnology "Go"', '\t\t// c', '\t\turl "https://a"', '\t}', '}'))
  })

  it('opens a block when there is none', () => {
    expect(edit(lines('model {', '  a = container "A"', '  // c', '  b = container "B"', '}'), { line: 2, field: 'url', value: 'https://a' }))
      .toBe(lines('model {', '  a = container "A" {', '    url "https://a"', '  }', '  // c', '  b = container "B"', '}'))
  })

  it('adds nothing for an empty value', () => {
    expect(edit('person "Ann"', { line: 1, field: 'description', value: '' }, { line: 1, field: 'url', value: '' })).toBe('person "Ann"')
  })
})

describe('tags', () => {
  it('stay where each of them is', () => {
    const source = lines('container "A" "" "" "one,two" {', '  tags "three" "four"', '}')
    expect(edit(source, { line: 1, field: 'tags', value: 'one,two,three,four' })).toBe(source)
    expect(edit(source, { line: 1, field: 'tags', value: 'two,four,five' }))
      .toBe(lines('container "A" "" "" "two" {', '  tags "four,five"', '}'))
  })

  it('go when the last one goes', () => {
    expect(edit(lines('container "A" {', '  tags "one"', '  tag "two"', '}'), { line: 1, field: 'tags', value: 'one' }))
      .toBe(lines('container "A" {', '  tags "one"', '}'))
    expect(edit(lines('container "A" {', '  tag "one"', '}'), { line: 1, field: 'tags', value: 'two' }))
      .toBe(lines('container "A" {', '  tags "two"', '}'))
  })
})

describe('the MapleSpire id', () => {
  it('is added to the properties, which are created when needed', () => {
    expect(edit(lines('  a = person "Ann" {', '    properties {', '      owner "x"', '    }', '  }'), { line: 1, field: 'id', value: 'abc1' }))
      .toBe(lines('  a = person "Ann" {', '    properties {', '      owner "x"', '      maplespire.id "abc1"', '    }', '  }'))
    expect(edit(lines('model {', '  a = person "Ann"', '  a -> b', '}'), { line: 2, field: 'id', value: 'abc1' }, { line: 3, field: 'id', value: 'abc2' }))
      .toBe(lines(
        'model {', '  a = person "Ann" {', '    properties {', '      maplespire.id "abc1"', '    }', '  }',
        '  a -> b {', '    properties {', '      maplespire.id "abc2"', '    }', '  }', '}'))
    expect(edit(lines('a = person "Ann" {', '  properties {', '    maplespire.id "old"', '  }', '}'), { line: 1, field: 'id', value: 'abc1' }))
      .toBe(lines('a = person "Ann" {', '  properties {', '    maplespire.id "abc1"', '  }', '}'))
  })
})

describe('refusals', () => {
  it('names why, and still writes the others', () => {
    expect(refusal('person "Ann"', { line: 1, field: 'technology', value: 'Go' })).toEqual(['no such field'])
    expect(refusal('person "Ann"', { line: 3, field: 'name', value: 'Go' })).toEqual(['no declaration'])
    expect(refusal('group "Ann" {', { line: 1, field: 'name', value: 'Go' })).toEqual(['no declaration'])
    expect(refusal('person "Ann"', { line: 1, field: 'name', value: '{' })).toEqual(['unwritable value'])
    const block = lines('container "A" """', '  old', '  """')
    expect(applyDslEdits(block, [{ line: 1, field: 'name', value: 'B' }, { line: 1, field: 'url', value: 'https://b' }]))
      .toMatchObject({ text: block.replace('"A"', '"B"'), refused: [{ edit: { field: 'url' }, reason: 'text block' }] })
    const { text, refused } = applyDslEdits('container "${X}" "old"', [
      { line: 1, field: 'name', value: 'A' }, { line: 1, field: 'description', value: 'new' },
    ])
    expect(text).toBe('container "${X}" "new"')
    expect(refused.map(({ edit: { field }, reason }) => [field, reason])).toEqual([['name', 'constant']])
  })
})
