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

import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { DEFAULT_OUT, parseBuildArgs, compatibilityRevision } from './build-n-minus-1.mjs'
import { parseCompatArgs } from './compat-n-1.mjs'

// Test the revision mapping without requiring history in a shallow checkout.
test('the build defaults to the public release with unknown-field preservation, and every flag parses', () => {
  assert.deepEqual(parseBuildArgs([]), { ref: 'field-preservation', force: false, out: DEFAULT_OUT, help: false })
  assert.equal(parseBuildArgs(['--ref', 'before-field-preservation']).ref, 'before-field-preservation')
  assert.equal(parseBuildArgs(['--ref=abc123']).ref, 'abc123')
  assert.equal(parseBuildArgs(['--force']).force, true)
  assert.equal(parseBuildArgs(['--out', 'x']).out, path.resolve('x'))
  assert.equal(parseBuildArgs(['-h']).help, true)
})

test('a missing value or an unknown flag is an error, not a build', () => {
  assert.match(parseBuildArgs(['--ref']).error, /--ref needs a value/)
  assert.match(parseBuildArgs(['--ref', '--force']).error, /--ref needs a value/)
  assert.match(parseBuildArgs(['--ref=']).error, /--ref needs a value/)
  assert.match(parseBuildArgs(['--rev', 'x']).error, /Unknown argument: --rev/)
  assert.match(parseCompatArgs(['--nope']).error, /Unknown argument: --nope/)
  assert.deepEqual(parseCompatArgs([]), { ref: 'field-preservation', forceBuild: false, stackOnly: false, help: false })
})

test('the default and negative control select the public release and its first parent', () => {
  const release = '2aaf6ea7a9a58fb7f601a20e5cd6da25744725c1'
  assert.equal(compatibilityRevision(parseBuildArgs([]).ref), release)
  assert.equal(compatibilityRevision('before-field-preservation'), release + '^1')
  assert.equal(compatibilityRevision('release-candidate'), 'release-candidate')
  assert.equal(compatibilityRevision('HEAD~3'), 'HEAD~3')
})
