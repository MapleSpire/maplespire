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
 * Writes the marked copies of a corpus (`src/lib/structurizr/sync/locate.ts`):
 * for each workspace, a folder of its own path with the files that change.
 * Run by `structurizr-goldens.mjs`, with nothing installed:
 *
 *   node --experimental-strip-types structurizr-mark-corpus.mjs <corpus> <goldens> <out>
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import path from 'node:path'

// The sources import each other without extension, as Vite and tsc allow.
register(`data:text/javascript,${encodeURIComponent(`
  export const resolve = (specifier, context, next) =>
    next(specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier) ? specifier + '.ts' : specifier, context)
`)}`)
const { goldensOf, sourceOf } = await import('../src/lib/structurizr/corpus.testkit.ts')
const { markWorkspace } = await import('../src/lib/structurizr/sync/locate.ts')

const [root, goldens, out] = process.argv.slice(2)
const corpus = { name: 'corpus', root, goldens }
const source = sourceOf(corpus)
for (const { file, refused } of goldensOf(corpus)) {
  if (refused !== undefined) continue
  const marked = markWorkspace(file, source)
  if (!marked.editable) continue
  mkdirSync(path.join(out, file), { recursive: true })
  for (const [copy, text] of marked.copies) {
    const target = path.join(out, file, copy)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
}
