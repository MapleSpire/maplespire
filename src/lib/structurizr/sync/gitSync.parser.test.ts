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
 * Edits every value of every workspace of the corpus and has the official parser
 * read the result. Runs only with the parser service:
 *
 *   node scripts/structurizr-parser.mjs --port 8790
 *   STRUCTURIZR_PARSER_URL=http://127.0.0.1:8790 npx vitest run src/lib/structurizr/sync/gitSync.parser.test.ts
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CORPORA, goldensOf } from '../corpus.testkit'
import { WRITABLE_VALUES } from '../cst/escapingCorpus'
import { decodeDsl } from '../cst/lexer'
import { editFiles, markedCopies, readGit, stampEdits, verifyEdits, type GitEdit } from './gitSync'

const SERVICE = process.env.STRUCTURIZR_PARSER_URL

type Files = Record<string, Buffer>

async function parse(files: Files, root: string, ...changes: Array<Record<string, string>>): Promise<string[]> {
  const encoded = Object.fromEntries(Object.entries(files).map(([name, content]) => [name, content.toString('base64')]))
  const answer = await fetch(`${SERVICE}/parse`, { method: 'POST', body: JSON.stringify({ root, files: encoded, changes }) })
  if (!answer.ok) throw new Error(await answer.text())
  return ((await answer.json()) as { workspaces: unknown[] }).workspaces.map((workspace) => JSON.stringify(workspace))
}

const LINES = WRITABLE_VALUES.filter((value) => value.trim() !== '' && value === value.trim())
/** Names and tags take one line; a tag takes no comma. */
const WORDS = LINES.filter((value) => !/[\n\r,]/.test(value))

describe.skipIf(!SERVICE).each(CORPORA)('edits read back by the official parser: $name', (corpus) => {
  const all: Files = Object.fromEntries(readdirSync(corpus.root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('goldens'))
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return [path.relative(corpus.root, file).replaceAll('\\', '/'), readFileSync(file)]
    }))
  const roots = goldensOf(corpus).filter(({ refused }) => refused === undefined).map(({ file }) => file)

  it('writes what it says and nothing else', { timeout: 600_000 }, async () => {
    const tally = { workspaces: 0, edits: 0, stamps: 0, refused: {} as Record<string, number>, parserRefused: 0 }
    for (const root of roots) {
      // The files next to the root and below, as a repository of its own.
      const folder = root.includes('/') ? root.slice(0, root.indexOf('/') + 1) : ''
      const files = Object.fromEntries(Object.entries(all).filter(([name]) => (folder ? name.startsWith(folder) : true)))
      const texts: Record<string, string> = {}
      for (const [name, content] of Object.entries(files)) {
        if (name.endsWith('.dsl')) try { texts[name] = decodeDsl(content) } catch { /* not UTF-8: never edited */ }
      }
      if (texts[root] === undefined) continue
      const copies = markedCopies(texts, root)
      if (!copies) continue
      const [json, markedJson] = await parse(files, root, copies)
      let next = 0
      const git = readGit({
        files: texts, root, json, markedJson, base: {}, app: {}, retired: [], decisions: {}, idFor: () => `id${next++}`,
      })
      if (git.notEditable) continue
      tally.workspaces += 1

      let n = roots.indexOf(root) * 7
      const pick = (from: string[]) => from[(n = (n * 31 + 17) % 1_000_003) % from.length]
      for (let round = 0; round < 2; round += 1) {
        const edits: GitEdit[] = Object.entries(git.items).flatMap(([id, { kind }]): GitEdit[] => [
          ...(kind === 'relationship' ? [] : [{ id, field: 'name' as const, value: `${pick(WORDS)} ${id}` }, { id, field: 'url' as const, value: `https://example.com/${id}` }]),
          { id, field: 'description', value: kind === 'relationship' ? `${pick(WORDS)} ${id}` : pick(LINES) },
          ...(kind === 'person' || kind === 'softwareSystem' ? [] : [{ id, field: 'technology' as const, value: pick(WORDS) }]),
          { id, field: 'tags', value: `${pick(WORDS)},T${n % 5}` },
        ]).filter((_, index) => round === 0 || index % 3 === 0)
        const plan = editFiles(texts, git, edits)
        for (const { reason } of plan.refused) tally.refused[reason] = (tally.refused[reason] ?? 0) + 1
        const [, after] = await parse(files, root, plan.files)
        const { error } = JSON.parse(after) as { error?: string }
        if (error) {
          // A tag or a name that the views or an identifier rely on: the caller sends nothing.
          tally.parserRefused += 1
          continue
        }
        expect({ root, wrong: verifyEdits(json, after, plan.written) }).toEqual({ root, wrong: [] })
        tally.edits += plan.written.length
      }

      const stamps = editFiles(texts, git, stampEdits(git))
      const [, stamped] = await parse(files, root, stamps.files)
      expect({ root, error: (JSON.parse(stamped) as { error?: string }).error }).toEqual({ root, error: undefined })
      expect({ root, wrong: verifyEdits(json, stamped, stamps.written) }).toEqual({ root, wrong: [] })
      tally.stamps += stamps.written.length
    }
    console.log(JSON.stringify(tally))
    expect(tally.workspaces).toBeGreaterThan(corpus.name === 'fixtures' ? 40 : 0)
    expect(tally.parserRefused).toBeLessThan(tally.workspaces / 4)
  })
})
