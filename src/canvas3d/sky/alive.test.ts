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

import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { NodeTable, createAlive } from './alive'

const look = (list: { value: THREE.Color[] }) => list.value.map((c) => c.getHexString()).join()

describe('the paint of the board', () => {
  it('keeps the old look outside of the wave, even when the change rebuilds the board twice', () => {
    const { shared, wear, settle } = createAlive()
    expect(wear('daylight')).toBeNull()
    const studio = look(shared.uTo)
    expect(look(shared.uFrom)).toBe(studio)
    expect(wear('neon')).toBe('daylight')
    const neon = look(shared.uTo)
    expect(neon).not.toBe(studio)
    expect(wear('neon')).toBe('neon')
    expect(look(shared.uFrom)).toBe(studio)
    settle()
    expect(look(shared.uFrom)).toBe(neon)
  })
})

describe('NodeTable', () => {
  it('uploads a move once, and nothing while a shape rests', () => {
    const table = new NodeTable(200)
    table.place(150, 1.1, 2.2, 3.3)
    const { version } = table.texture
    table.place(150, 1.1, 2.2, 3.3)
    expect(table.texture.version).toBe(version)
    table.place(150, 1.1, 2.2, 4)
    expect(table.texture.version).toBe(version + 1)
  })

  it('has room for every shape it was made for', () => {
    for (const count of [0, 1, 63, 64, 255, 256, 1000]) {
      const table = new NodeTable(count), data = table.texture.image.data as Float32Array
      table.strength(count, 0.25)
      expect(data.includes(0.25), String(count)).toBe(true)
    }
  })
})
