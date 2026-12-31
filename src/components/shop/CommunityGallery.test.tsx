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
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSkin } from '../../themes/default/light'
import type { GalleryTheme } from '../../lib/themeGallery'

vi.mock('idb-keyval', () => ({ get: async () => undefined, set: async () => {}, del: async () => {} }))
let detail: GalleryTheme
vi.mock('../../lib/api/http', () => ({ apiFetch: async () => Response.json({ theme: detail }) }))
const session = vi.hoisted(() => ({ user: { isPlatformAdmin: false }, config: { stage: 'on' }, impersonation: null as null | { by: string } }))
vi.mock('../../stores/authStore', () => ({ useAuthStore: (select: (s: typeof session) => unknown) => select(session) }))
// The card's preview runs a worker; only its button matters here.
vi.mock('./CommunityCard', () => ({
  CommunityCard: ({ primaryLabel, primaryDisabled, onPrimary }: { primaryLabel: ReactNode; primaryDisabled?: boolean; onPrimary: () => void }) => (
    <button data-testid="primary" disabled={primaryDisabled} onClick={onPrimary}>{primaryLabel}</button>
  ),
}))

import { CommunityGallery } from './CommunityGallery'
import { getTheme } from '../../themes/registry'
import { removeCommunityTheme } from '../../themes/community'
import { useSkinStore } from '../../stores/skinStore'

function priced(id: string, bg = '#0B1220'): GalleryTheme {
  return {
    id, name: 'Neon', author: 'me', version: '1.0.0', sdkVersion: '1.0.0', code: 'x', price: 400,
    baseConfig: { ...defaultSkin, id, canvas: { ...defaultSkin.canvas, bg } },
    revision: 1, publisher: '123456abcdef', installs: 0, createdAt: '', updatedAt: '',
  }
}

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  useSkinStore.setState({ currency: 1000, installedSkinIds: ['default'], ownedSkinIds: [] })
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function clickInstall(theme: GalleryTheme) {
  detail = theme
  await act(async () => root.render(<CommunityGallery themes={[theme]} status="ready" reload={() => {}} />))
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="primary"]')!.click())
}

it('shows publishing controls only to a platform administrator in an enforced, direct session', async () => {
  async function buttons() {
    await act(async () => root.render(<CommunityGallery themes={[]} status="ready" reload={() => {}} />))
    return Array.from(host.querySelectorAll('button'), b => b.textContent)
  }
  expect(await buttons()).toEqual([])
  session.user.isPlatformAdmin = true
  expect(await buttons()).toEqual(['shop.communityGallery.publishSample', 'shop.communityGallery.createTheme'])
  session.impersonation = { by: 'p' }
  expect(await buttons()).toEqual([])
  session.impersonation = null
  session.config.stage = 'dual'
  expect(await buttons()).toEqual([])
  session.config.stage = 'on'
  session.user.isPlatformAdmin = false
})

describe('paying for a gallery theme', () => {
  it('charges the first install (control)', async () => {
    await clickInstall(priced('community:me:first'))
    expect(useSkinStore.getState().currency).toBe(600)
    expect(getTheme('community:me:first')).toBeDefined()
  })

  it('does not charge again for a theme already owned whose code is gone', async () => {
    useSkinStore.setState({ installedSkinIds: ['default', 'community:me:owned'] })
    await clickInstall(priced('community:me:owned'))
    expect(useSkinStore.getState().currency).toBe(1000)
    expect(getTheme('community:me:owned')).toBeDefined()
  })

  it('does not charge to install again a theme that was removed', async () => {
    const theme = priced('community:me:removed')
    await clickInstall(theme)
    expect(useSkinStore.getState().currency).toBe(600)
    await act(async () => removeCommunityTheme(theme.id))
    expect(getTheme(theme.id)).toBeUndefined()
    await clickInstall(theme)
    expect(getTheme(theme.id)).toBeDefined()
    expect(useSkinStore.getState().currency).toBe(600)
  })

  it('offers an owned theme for free, even with an empty balance', async () => {
    const theme = priced('community:me:broke')
    useSkinStore.setState({ currency: 0, ownedSkinIds: [theme.id] })
    await act(async () => root.render(<CommunityGallery themes={[theme]} status="ready" reload={() => {}} />))
    expect(host.querySelector('[data-testid="primary"]')!.textContent).toBe('shop.communityGallery.install')
    await clickInstall(theme)
    expect(getTheme(theme.id)).toBeDefined()
    expect(useSkinStore.getState().currency).toBe(0)
  })

  it('does not hand over a theme nobody can afford', async () => {
    const theme = priced('community:me:dear')
    useSkinStore.setState({ currency: 10 })
    await clickInstall(theme)
    expect(host.querySelector('[data-testid="primary"]')!.textContent).toBe('shop.communityGallery.needCurrency')
    expect(host.querySelector<HTMLButtonElement>('[data-testid="primary"]')!.disabled).toBe(true)
    expect(getTheme(theme.id)).toBeUndefined()
  })

  it('does not charge for a theme it refuses, and says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await clickInstall(priced('community:me:bad', 'url(https://example.com)'))
    expect(useSkinStore.getState().currency).toBe(1000)
    expect(getTheme('community:me:bad')).toBeUndefined()
    expect(host.querySelectorAll('p')).not.toHaveLength(0)
  })
})
