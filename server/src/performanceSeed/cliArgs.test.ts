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
import { describe, expect, it } from 'vitest'
import { hasFlag, valueAfter } from './cliArgs.js'

// An organization id is `randomBytes(12).toString('base64url')`
// (auth/provisioning.ts), so one in 4 096 starts with `--`.
const DASHED_ID = '--Qm3xV9_kLp2aZw'

describe('seed-performance argument parsing', () => {
  it('takes an id that starts with -- in the --flag=value form', () => {
    expect(valueAfter(['--profile', 'smoke', `--org-id=${DASHED_ID}`], '--org-id')).toBe(DASHED_ID)
  })

  it('keeps the whole value when it contains =', () => {
    expect(valueAfter(['--name=a=b'], '--name')).toBe('a=b')
  })

  it('still takes the two-argument form', () => {
    expect(valueAfter(['--org-id', 'abc', '--dry-run'], '--org-id')).toBe('abc')
  })

  it('returns null when the flag is absent, including a flag that only shares its prefix', () => {
    expect(valueAfter(['--org-identifier=x'], '--org-id')).toBeNull()
  })

  it.each([
    [['--org-id', '--profile', 'smoke']],
    [['--org-id']],
    [['--org-id=']],
    [['--org-id', DASHED_ID]],
  ])('refuses an option without a value: %j', (args) => {
    expect(() => valueAfter(args, '--org-id')).toThrow('--org-id requires a value')
  })

  it('sees a flag given in either form, so a tier count is never silently ignored', () => {
    expect(hasFlag(['--objects=5'], '--objects')).toBe(true)
    expect(hasFlag(['--objects', '5'], '--objects')).toBe(true)
    expect(hasFlag(['--objects-max=5'], '--objects')).toBe(false)
  })

  // The two callers hand over an id read from the database: it must travel in
  // the form that survives a leading `--`.
  it.each([
    ['../../../scripts/e2e-summary-visibility.mjs', '`--org-id=${paulOrg}`'],
    ['../../scripts/capacity-tier-templates.mjs', '`--org-id=${orgId}`'],
  ])('%s passes the organization id in one argument', (file, argument) => {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    expect(source).toContain(argument)
    expect(source).not.toContain("'--org-id',")
  })

  // The seeder runs `main()` on import, so its wiring is read from its source.
  it('is what the seeder parses its arguments with', () => {
    const script = readFileSync(new URL('../../scripts/seed-performance.ts', import.meta.url), 'utf8')
    expect(script).toContain("import { hasFlag, valueAfter } from '../src/performanceSeed/cliArgs.js'")
    expect(script).toContain("valueAfter(args, '--org-id')")
    expect(script).not.toContain('function valueAfter')
    expect(script).not.toContain('args.includes(flag)')
    expect(script).not.toMatch(/args\.includes\('--(objects|scale|connections)'\)/)
  })
})
