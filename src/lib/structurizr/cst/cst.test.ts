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

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseWorkspaceJson } from '../json/parse'
import { CORPORA, dslFiles, goldensOf } from '../corpus.testkit'
import { escapingDsl, WRITABLE_VALUES } from './escapingCorpus'
import { decodeDsl } from './lexer'
import { dslQuote } from './quote'
import { parseDsl, printDsl } from './tree'

const reprint = (text: string) => printDsl(parseDsl(text))

describe.each(CORPORA)('byte-for-byte reprint: $name', (corpus) => {
  const files = dslFiles(corpus)
  const bytesOf = (file: string) => readFileSync(path.join(corpus.root, file))
  const notUtf8 = (file: string) => corpus.name === 'fixtures' && file === 'upstream/iso-8859.dsl'

  it.each(files.filter((file) => !notUtf8(file)))('%s', (file) => {
    const bytes = bytesOf(file)
    expect(Buffer.from(reprint(decodeDsl(bytes)), 'utf8').equals(bytes)).toBe(true)
  })

  if (corpus.name !== 'fixtures') return

  it('covers the corpus', () => {
    expect(files.length).toBeGreaterThan(110)
  })

  it('refuses a file that is not UTF-8 instead of damaging it', () => {
    expect(() => decodeDsl(bytesOf('upstream/iso-8859.dsl'))).toThrow(TypeError)
  })

  it('survives other line ends, and a cut at any point', () => {
    for (const file of files.filter((name) => !notUtf8(name))) {
      const lf = decodeDsl(bytesOf(file)).replaceAll('\r\n', '\n')
      const variants = [lf.replaceAll('\n', '\r\n'), `\ufeff${lf}`, lf.trimEnd()]
      for (let cut = 1; cut < 20; cut++) variants.push(lf.slice(0, Math.floor((lf.length * cut) / 20)))
      for (const text of variants) expect(reprint(text) === text, file).toBe(true)
    }
  })
})

describe('dslQuote', () => {
  it('is what the committed escaping corpus was written with', () => {
    const file = path.join(CORPORA[0].root, 'escaping-generated.dsl')
    expect(readFileSync(file, 'utf8')).toBe(escapingDsl())
  })

  it('is read back unchanged by the official parser', () => {
    const golden = goldensOf(CORPORA[0]).find(({ file }) => file === 'escaping-generated.dsl')!
    const read = new Map(parseWorkspaceJson(golden.json).elements.map((e) => [e.name, e.description ?? '']))
    expect(WRITABLE_VALUES.length).toBeGreaterThan(500)
    expect(WRITABLE_VALUES.map((_, i) => read.get(`S${i}`))).toEqual(WRITABLE_VALUES)
  })

  it('does not double backslashes', () => {
    expect(dslQuote('a\\b "c"\nd')).toBe('"a\\b \\"c\\"\\nd"')
  })

  it.each(['C:\\new', 'ends with \\', '{', '${NAME}', 'bell \u0007'])('has no spelling for %j', (value) => {
    expect(dslQuote(value)).toBeUndefined()
  })
})
