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


import { describe, expect, it, vi } from 'vitest'
import { getTheme, listThemes, publishTheme, validateThemePayload } from './themes.js'

const query = vi.hoisted(() => vi.fn())
vi.mock('./db.js', () => ({ pool: { query } }))

const input = {
  id: 'community:qa:one', name: 'Theme', author: 'qa', code: 'example', price: 5,
  baseConfig: { id: 'community:qa:one', name: 'Theme', canvas: { bg: '#000' } },
  sdkVersion: '1.0.0', version: '1.1.0',
}
const assets = { pin: { kind: 'gltf', dataUri: 'data:model/gltf-binary;base64,AAAA' } }

describe('gallery manifest transport', () => {
  it('round trips the existing JSON column, including an older look with no manifest', async () => {
    expect(validateThemePayload({ ...input, assets })).toBeNull()
    let row: Record<string, unknown> = {}
    query.mockImplementation((_sql: string, args: unknown[]) => {
      if (args?.length === 9) {
        row = { ...input, revision: 1, publisher_user_id: args[8], sdk_version: input.sdkVersion, base_config: JSON.parse(String(args[6])) }
      }
      return { rows: [row] }
    })
    const published = await publishTheme({ ...input, assets }, 'publisher')
    expect(published).toMatchObject({ ...input, assets })
    expect(published?.baseConfig).toEqual(input.baseConfig)
    expect((await getTheme(input.id))?.assets).toEqual(assets)
    await publishTheme(input, 'publisher')
    const updated = await getTheme(input.id)
    expect(updated?.assets).toBeUndefined()
    expect(updated?.baseConfig).toEqual(input.baseConfig)
    query.mockResolvedValueOnce({ rows: [{ ...row, has_assets: true }] })
    expect(await listThemes()).toEqual([expect.objectContaining({ hasAssets: true })])
  })

  it('checks both the embedded reference and the decoded byte budget', () => {
    const oversized = { ...assets.pin, dataUri: 'data:image/png;base64,' + 'A'.repeat(700_000) }
    for (const invalid of [
      null, [], { x: null }, { x: { ...assets.pin, kind: 'bad' } },
      { x: { kind: 'texture', dataUri: 'https://invalid.example/p.png' } }, { x: oversized },
      { x: { kind: 'texture', dataUri: 'data:image/png;base64,' } },
      Object.fromEntries(['a', 'b', 'c'].map((id) =>
        [id, { kind: 'texture', dataUri: 'data:image/png;base64,' + 'X'.repeat(480_000) }])),
    ]) {
      expect(validateThemePayload({ ...input, assets: invalid })).toBeTruthy()
    }
    expect(validateThemePayload({ ...input, baseConfig: { __maplespireThemeAssets: assets } })).toBeTruthy()
  })
})
