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

/** The real Git, on the fake Bitbucket: what is pushed by hand is what the API gives, and the other way round. */

import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeBitbucket } from './fakeBitbucket.js'

describe('git on the fake Bitbucket', () => {
  let folder: string
  let fake: FakeBitbucket
  let origin: string
  // Not the settings of the person who runs the tests.
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', ['-c', 'user.name=A', '-c', 'user.email=a@example.test', '-c', 'core.autocrlf=false', ...args], {
    cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(folder, 'none'), GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim()

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'maplespire-fake-git-'))
    writeFileSync(join(folder, 'none'), '')
    fake = new FakeBitbucket('demo', 'modele', { 'shop.dsl': 'workspace {\n}\n', 'parts/a.dsl': '// é\n', 'parts.dsl': '' }, join(folder, 'bare'))
    origin = await fake.listen()
  })
  afterEach(async () => {
    await fake.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('is cloned with the hashes of the API, and takes what is pushed', async () => {
    fake.push({ 'shop.dsl': 'workspace "Shop" {\n}\n' })
    await git(folder, 'clone', '--quiet', `${origin}/demo/modele.git`, 'copy')
    const copy = join(folder, 'copy')
    expect(await git(copy, 'rev-parse', 'HEAD')).toBe(fake.branches.get('main'))
    expect(await git(copy, 'fsck', '--strict')).toBe('')
    expect(readFileSync(join(copy, 'parts/a.dsl'), 'utf8')).toBe('// é\n')

    writeFileSync(join(copy, 'parts/a.dsl'), '// by hand\n')
    await git(copy, 'commit', '--quiet', '-am', 'By hand')
    await git(copy, 'push', '--quiet', 'origin', 'HEAD:main', 'HEAD:refs/heads/other/one')
    expect(fake.branches.get('main')).toBe(await git(copy, 'rev-parse', 'HEAD'))
    expect(fake.files()).toEqual({ 'shop.dsl': 'workspace "Shop" {\n}\n', 'parts/a.dsl': '// by hand\n', 'parts.dsl': '' })
    expect(fake.files('other/one')).toEqual(fake.files())

    // The app commits on top of it, the page renames the repository, and a restart keeps all of it.
    const head = fake.push({ 'parts.dsl': '// theirs\n' })
    await fetch(`${origin}/rename`, { method: 'POST', body: new URLSearchParams({ name: 'renamed' }), redirect: 'manual' })
    fake.load(fake.dump())
    await git(copy, 'pull', '--quiet', `${origin}/demo/renamed.git`, 'main')
    expect(await git(copy, 'rev-parse', 'HEAD')).toBe(head)
    await expect(git(copy, 'fetch', `${origin}/demo/modele.git`)).rejects.toThrow()
  }, 60_000)
})
