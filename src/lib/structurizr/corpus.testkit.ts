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

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeDsl } from './cst/lexer'
import type { DslSource } from './cst/source'

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

export interface Corpus {
  name: string
  root: string
  goldens: string
}

/**
 * `STRUCTURIZR_PRIVATE_CORPUS=<dir>` adds a corpus that must stay out of the
 * repository. Its goldens are read from `<dir>-goldens`
 * (`node scripts/structurizr-goldens.mjs --corpus <dir> --out <dir>-goldens`).
 */
export const CORPORA: Corpus[] = [
  { name: 'fixtures', root: FIXTURES, goldens: path.join(FIXTURES, 'goldens') },
  ...(process.env.STRUCTURIZR_PRIVATE_CORPUS
    ? [{
        name: 'private',
        root: path.resolve(process.env.STRUCTURIZR_PRIVATE_CORPUS),
        goldens: `${path.resolve(process.env.STRUCTURIZR_PRIVATE_CORPUS)}-goldens`,
      }]
    : []),
]

function under(dir: string, suffix: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith(suffix))
    .sort()
}

export const dslFiles = (corpus: Corpus) => under(corpus.root, '.dsl')

export type Golden = { file: string; json: string } & ({ refused: string } | { refused?: undefined })

export function goldensOf(corpus: Corpus): Golden[] {
  return under(corpus.goldens, '.dsl.json').map((name) => {
    const json = readFileSync(path.join(corpus.goldens, name), 'utf8')
    const { error } = JSON.parse(json) as { error?: string }
    return { file: name.slice(0, -'.json'.length), json, ...(error === undefined ? {} : { refused: error }) }
  })
}

/** What the official parser reads in the marked copy of a workspace. */
export function markedGoldenOf(corpus: Corpus, file: string): string {
  const golden = path.join(`${corpus.goldens}-marked`, `${file}.json`)
  if (!existsSync(golden)) throw new Error(`${golden} is missing: run scripts/structurizr-goldens.mjs`)
  return readFileSync(golden, 'utf8')
}

export function sourceOf(corpus: Corpus): DslSource {
  const at = (file: string) => path.join(corpus.root, file)
  const isDirectory = (file: string) => existsSync(at(file)) && statSync(at(file)).isDirectory()
  return {
    read: (file) => (existsSync(at(file)) && !isDirectory(file) ? decodeDsl(readFileSync(at(file))) : undefined),
    list: (file) => (isDirectory(file) ? readdirSync(at(file)) : undefined),
  }
}
