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
vi.mock('../../lib/api/http', () => ({ apiFetch: async () => new Response('{"themes":[]}') }))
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
  it('the collection lists every built-in but the default, each with its cover look', async () => {
    await click('shop-tab-collection')
    const looks = [...host.querySelectorAll('[data-look]')].map((el) => el.getAttribute('data-look')!)
    expect(looks).toHaveLength(builtinThemes.length - 1)
    expect(looks.some((look) => look.startsWith('default:'))).toBe(false)
    expect(looks).toContain('cyberpunk:dark')
    expect(looks).toContain('studio:light')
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
