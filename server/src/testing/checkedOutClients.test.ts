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

import { EventEmitter } from 'node:events'
import type pg from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { watchCheckedOutClients } from './checkedOutClients.js'

describe('watchCheckedOutClients', () => {
  const setup = () => {
    const pool = new EventEmitter()
    const release = vi.fn()
    return { pool, client: { release }, release, allGivenBack: watchCheckedOutClients(pool as unknown as pg.Pool) }
  }

  it('a client never given back fails the test once, and is destroyed', async () => {
    const { pool, client, release, allGivenBack } = setup()
    pool.emit('acquire', client)
    await expect(allGivenBack()).rejects.toThrow('1 pool client(s) never given back')
    expect(release).toHaveBeenCalledExactlyOnceWith(true)
    await expect(allGivenBack(), 'blamed on the next test too').resolves.toBeUndefined()
  })

  it('a client given back, even a little late, is fine', async () => {
    const { pool, client, release, allGivenBack } = setup()
    pool.emit('acquire', client)
    setTimeout(() => pool.emit('release', undefined, client), 50)
    await expect(allGivenBack()).resolves.toBeUndefined()
    expect(release).not.toHaveBeenCalled()
  })
})
