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
 * asserted on the source: PRODUCTION NEVER REAPS A SUPERSEDED BASE until
 * the superseded-base retirement makes the write gate refuse a reaped document. The integration test
 * pins the reaper's DEFAULT (`staticBaselineCompactionApply.integration.test.ts`,
 * "step 5 — the superseded-base rule"); nothing executes `index.ts` or the operator script, so
 * a caller adding `reapSupersededBases: true` turned no test red (QA12 mutants
 * M5 and M6, both survivors before this file). `index.ts` cannot be loaded in
 * a unit test (`baseShardStorageCompactionWiring.test.ts` does the same).
 *
 * WHAT IT CANNOT DO: a source check, not an execution. It sees the identifier,
 * not a value smuggled in through a spread of some other object. `server/qa/`
 * harnesses are not production and are not scanned.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const SERVER = path.resolve(import.meta.dirname, '..', '..')
const OPTION = 'reapSupersededBases'
const DEFINITION = path.join('src', 'readModel', 'staticPlaneReaper.ts')

/** Source with comment lines (`//`, JSDoc `*`) dropped. */
const code = (source: string) => source.split('\n')
  .filter((line) => !/^\s*(\/\/|\/\*\*|\*)/.test(line)).join('\n')

async function productionSources(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...await productionSources(full))
    } else if (/\.(ts|mts|mjs|js)$/.test(entry.name) && !/\.test\.|\.spec\./.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('Owner decision: no production caller enables the superseded-base reaping', () => {
  it('only the reaper itself names the option, in server/src and server/scripts', async () => {
    const files = [
      ...await productionSources(path.join(SERVER, 'src')),
      ...await productionSources(path.join(SERVER, 'scripts')),
    ]
    const relative = files.map((file) => path.relative(SERVER, file))
    // Controls: the scan sees both production callers and the definition.
    expect(relative).toContain(path.join('src', 'index.ts'))
    expect(relative).toContain(path.join('scripts', 'reap-static-plane.ts'))
    expect(relative).toContain(DEFINITION)
    const naming: string[] = []
    for (const file of files) {
      const source = code(await readFile(file, 'utf8'))
      if (source.includes(OPTION)) naming.push(path.relative(SERVER, file))
    }
    expect(naming).toEqual([DEFINITION])
  })

  it('both production callers do call the reaper (the scan is not vacuous)', async () => {
    for (const caller of [path.join('src', 'index.ts'), path.join('scripts', 'reap-static-plane.ts')]) {
      const source = code(await readFile(path.join(SERVER, caller), 'utf8'))
      expect(source, caller).toMatch(/runStaticPlaneReaper\(\{/)
    }
  })

  it('the reaper reads the option only as `=== true` (a truthy string never enables it)', async () => {
    const source = code(await readFile(path.join(SERVER, DEFINITION), 'utf8'))
    const reads = source.match(/options\.reapSupersededBases[^,)\n]*/g) ?? []
    expect(reads.length, 'control: the plan and the page both read it').toBeGreaterThanOrEqual(2)
    for (const read of reads) expect(read).toBe('options.reapSupersededBases === true')
  })
})
