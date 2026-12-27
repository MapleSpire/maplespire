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
import { readRepository } from './client'

describe('readRepository', () => {
  it.each([
    'acme/models', ' https://bitbucket.org/acme/models ', 'https://bitbucket.org/acme/models/src/main/shop.dsl', 'https://bitbucket.org/acme/models?at=main',
    'https://someone@bitbucket.org/acme/models.git', 'git@bitbucket.org:acme/models.git', 'ssh://git@bitbucket.org/acme/models.git',
    'http://127.0.0.1:5203/acme/models.git',
  ])('reads %s', (text) => {
    expect(readRepository(text)).toEqual({ workspace: 'acme', repository: 'models' })
  })

  it.each(['', 'acme', 'https://github.com/acme/models', 'https://bitbucket.org.evil.example/acme/models', 'http://bitbucket.org/acme/models', 'two words/x'])('refuses "%s"', (text) => {
    expect(readRepository(text)).toBeNull()
  })
})
