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


// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkinConfig } from '../../skins/types'

const confirm = vi.hoisted(() => ({ confirmAction: vi.fn(async () => true) }))
vi.mock('../../lib/confirm', () => confirm)
vi.mock('idb-keyval', () => ({ get: async () => undefined, set: async () => {}, del: async () => {} }))
const gallery = vi.hoisted(() => ({ themes: [] as unknown[], fetch: vi.fn<() => Promise<Response>>() }))
vi.mock('../../lib/api/http', () => ({ apiFetch: gallery.fetch }))
// Previews draw on real canvases and workers; which look they get is what matters.
vi.mock('./SkinPreview', () => ({ SkinPreview: ({ skin }: { skin: SkinConfig }) => <i data-look={`${skin.id}:${skin.appearance ?? 'light'}`} /> }))
vi.mock('../../plugins/sandbox/thumbnail', () => ({ renderThemeThumbnail: async () => null }))

import { ShopModal } from './ShopModal'
import { defaultSkin } from '../../themes/default/light'
import { builtinThemes, getTheme } from '../../themes/registry'
import { installCommunityTheme } from '../../themes/community'

const ID = 'community:me:neon'
let root: Root
let host: HTMLDivElement
beforeEach(async () => {
  gallery.themes = []
  gallery.fetch.mockReset().mockImplementation(async () => Response.json({ themes: gallery.themes, theme: gallery.themes[0] }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await installCommunityTheme({ code: 'x', meta: { id: ID, name: 'Neon', version: '1.0.0', trust: 'community' } }, { ...defaultSkin, id: ID })
  await act(async () => root.render(<ShopModal open onClose={() => {}} />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

const click = (testId: string) => act(async () => host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click())

describe('theme shop', () => {
  it('the collection lists every built-in including the default, each with its cover look', async () => {
    await click('shop-tab-collection')
    const looks = [...host.querySelectorAll('[data-look]')].map((el) => el.getAttribute('data-look')!)
    expect(looks).toHaveLength(builtinThemes.length)
    expect(looks.some((look) => look.startsWith('default:'))).toBe(true)
    expect(looks).toContain('cyberpunk:dark')
    expect(looks).toContain('studio:light')
  })

  it.each(['2.0.0', '1.0.0'])('uses the same update decision on both cards for SDK %s', async (sdkVersion) => {
    gallery.themes = [{
      id: ID, name: 'Neon', version: '1.1.0', sdkVersion, author: 'me', revision: 2, publisher: '123456abcdef',
      price: 10, code: 'v2', baseConfig: { ...defaultSkin, id: ID },
    }]
    await click('shop-tab-community')
    const galleryButton = () => host.querySelectorAll<HTMLButtonElement>(`[data-testid="community-equip-${ID}"]`)[1]
    const updateButton = () => host.querySelector<HTMLButtonElement>(`[data-testid="community-update-${ID}"]`)
    if (sdkVersion === '2.0.0') {
      expect(galleryButton().disabled).toBe(true)
      expect(updateButton()).toBeNull()
      expect(getTheme(ID)?.plugin.meta.version).toBe('1.0.0')
    } else {
      expect(galleryButton().disabled).toBe(false)
      await click(`community-update-${ID}`)
      expect(getTheme(ID)?.plugin.meta.version).toBe('1.1.0')
      expect(updateButton()).toBeNull()
      expect(galleryButton().disabled).toBe(true)
    }
  })

  it('ignores an obsolete gallery response after reopening the tab', async () => {
    let release!: (response: Response) => void
    gallery.fetch.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    await click('shop-tab-community')
    await click('shop-tab-collection')
    await click('shop-tab-community')
    const stale = {
      id: ID, name: 'Neon', version: '1.1.0', sdkVersion: '1.0.0', author: 'me', revision: 2, publisher: '123456abcdef',
      price: 0, code: 'v2', baseConfig: { ...defaultSkin, id: ID },
    }
    await act(async () => { release(Response.json({ themes: [stale] })) })
    expect(gallery.fetch).toHaveBeenCalledTimes(2)
    expect(host.querySelector(`[data-testid="community-update-${ID}"]`)).toBeNull()
  })

  it('removes a community theme only once confirmed', async () => {
    await click('shop-tab-community')
    confirm.confirmAction.mockResolvedValueOnce(false)
    await click(`community-remove-${ID}`)
    expect(getTheme(ID)).toBeDefined()
    await click(`community-remove-${ID}`)
    expect(getTheme(ID)).toBeUndefined()
    expect(host.querySelector(`[data-testid="community-remove-${ID}"]`)).toBeNull()
  })
})
