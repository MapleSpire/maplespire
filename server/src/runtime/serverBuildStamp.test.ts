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

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { serverBuildStamp, stampOf } from './serverBuildStamp.js'

describe('serverBuildStamp', () => {
  let app: string
  const put = (name: string, text: string) => writeFileSync(join(app, name), text)
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), 'rc52-'))
    mkdirSync(join(app, 'dist/runtime'), { recursive: true })
    put('dist/index.js', 'one')
    put('dist/runtime/serverBuildStamp.js', 'two')
    put('package-lock.json', '{}')
  })
  afterEach(() => { rmSync(app, { recursive: true, force: true }); vi.restoreAllMocks() })

  it('is an opaque digest, the same for the same files', () => {
    const stamp = serverBuildStamp(pathToFileURL(join(app, 'dist/runtime/serverBuildStamp.js')).href)
    expect(stamp).toMatch(/^[0-9a-f]{16}$/)
    expect(stamp).toBe(stampOf(join(app, 'dist')))
  })

  it('changes with a file, its name, and the locked dependencies', () => {
    const seen = new Set([stampOf(join(app, 'dist'))])
    put('dist/index.js', 'changed'); seen.add(stampOf(join(app, 'dist')))
    put('dist/more.js', ''); seen.add(stampOf(join(app, 'dist')))
    put('package-lock.json', '{"v":2}'); seen.add(stampOf(join(app, 'dist')))
    expect(seen.size).toBe(4)
  })

  it('from the sources: none', () => {
    expect(serverBuildStamp()).toBeNull()
  })

  it('unreadable: none, said once, and the server starts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(serverBuildStamp(pathToFileURL(join(app, 'gone/runtime/x.js')).href)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('/api/health gives it, read once at start', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(index).toMatch(/\nconst announcedBuild = serverBuildStamp\(\)\n/)
    expect(index).toMatch(/app\.get\('\/api\/health', [^\n]*\n\s+res\.json\(\{ status: 'ok', cellId: announcedCellId, build: announcedBuild,/)
  })
})
