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

import { readFileSync } from 'node:fs'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { clear } from 'idb-keyval'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GalleryTheme } from './themeGallery'
import type { SkinConfig } from '../skins/types'
import { defaultSkin } from '../themes/default/light'

/**
 * Gallery installs against the REAL stores (zustand persist + idb-keyval over
 * fake-indexeddb). `loadPage()` drops every module and keeps the database: a
 * page reload.
 */

const http = vi.hoisted(() => ({ apiFetch: vi.fn(async () => new Response('{}')) }))
vi.mock('./api/http', () => http)

const ID = 'community:me:neon'

function galleryTheme(over: Partial<GalleryTheme> = {}): GalleryTheme {
  return {
    id: ID, name: 'Neon', author: 'me', version: '1.0.0', sdkVersion: '1.0.0', code: 'CODE v1',
    baseConfig: { ...defaultSkin, id: ID, name: 'Neon', canvas: { bg: '#0B1220', grid: '#1E293B' } },
    revision: 1, publisher: '123456abcdef', price: 0, installs: 0, createdAt: '', updatedAt: '', ...over,
  }
}

function install(page: Awaited<ReturnType<typeof loadPage>>, theme: GalleryTheme) {
  http.apiFetch.mockResolvedValueOnce(Response.json({ theme }))
  return page.gallery.installGalleryTheme(theme)
}

async function loadPage() {
  vi.resetModules()
  const { useSkinStore } = await import('../stores/skinStore')
  const { getTheme } = await import('../themes/registry')
  const { installCommunityTheme, removeCommunityTheme, restoreCommunityThemes } = await import('../themes/community')
  const gallery = await import('./themeGallery')
  return { useSkinStore, getCommunityTheme: (id: string) => id.startsWith('community:') ? getTheme(id)?.plugin : undefined, gallery, restoreCommunityThemes, installCommunityTheme, removeCommunityTheme }
}

/** The skin store writes its ids to IndexedDB without anything to await. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

// One database for the file: idb-keyval keeps its connection, across `loadPage` too.
vi.stubGlobal('indexedDB', new IDBFactory())

beforeEach(async () => {
  await clear()
  http.apiFetch.mockClear()
})
afterEach(async () => { vi.restoreAllMocks(); await settle() })
afterAll(() => { vi.unstubAllGlobals() })

describe('installing a gallery theme', () => {
  it('survives a page reload: code, base look and selection', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    await install(first, galleryTheme())
    first.useSkinStore.getState().setDefaultSkin(ID)
    await settle()

    const second = await loadPage()
    expect(second.getCommunityTheme(ID)).toBeUndefined() // control: really a fresh page
    const seen: string[] = []
    second.useSkinStore.subscribe((s) => seen.push(s.getResolvedSkin(undefined, 'light').id))
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(ID)?.code).toBe('CODE v1')
    expect(second.useSkinStore.getState().getResolvedSkin(undefined, 'light').canvas.bg).toBe('#0B1220')
    // components already on screen hear about it
    expect(seen.at(-1)).toBe(ID)
  })

  it('restores the updated version, and notifies the canvas of the update', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    await install(first, galleryTheme())
    first.useSkinStore.getState().setDefaultSkin(ID)
    const before = first.useSkinStore.getState().getResolvedSkin(undefined, 'light')
    const heard = vi.fn()
    first.useSkinStore.subscribe(heard)
    await install(first, galleryTheme({ version: '1.1.0', code: 'CODE v2' }))
    expect(heard).toHaveBeenCalled()
    expect(first.useSkinStore.getState().getResolvedSkin(undefined, 'light')).not.toBe(before)
    await settle()

    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(ID)?.meta.version).toBe('1.1.0')
  })

  it('refuses a newer SDK before replacing a compatible installation or charging', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    const future = galleryTheme({ sdkVersion: '2.0.0', version: '2.0.0', price: 400 })
    expect(first.gallery.galleryOffer(future)).toBe('incompatible')
    await expect(first.gallery.installGalleryTheme(future)).rejects.toThrow(/sdk/i)
    expect(first.useSkinStore.getState().currency).toBe(5000)
    await install(first, galleryTheme())
    first.useSkinStore.getState().setDefaultSkin(ID)
    const old = first.getCommunityTheme(ID)
    expect(first.gallery.galleryOffer(future)).toBe('incompatible')
    expect(first.gallery.galleryOffer(galleryTheme({ version: '1.1.0' }))).toBe('update')
    await expect(first.installCommunityTheme(first.gallery.galleryThemeToPlugin(future), future.baseConfig)).rejects.toThrow(/sdk/i)
    await expect(first.gallery.installGalleryTheme(future)).rejects.toThrow(/sdk/i)
    expect(first.getCommunityTheme(ID)).toBe(old)
    expect(http.apiFetch).toHaveBeenCalledTimes(2)
    await settle()
    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(ID)?.meta.version).toBe('1.0.0')
    expect(second.useSkinStore.getState().getResolvedSkin().id).toBe(ID)
  })

  it('transports the declared version, SDK and embedded assets through installation and offline restore', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    const { sampleCommunityTheme } = await import('../plugins/sandbox/sampleCommunityTheme')
    const assets = sampleCommunityTheme.meta.assets!
    const theme = galleryTheme({ assets, version: '1.1.0', sdkVersion: '1.2.3' })
    http.apiFetch.mockResolvedValueOnce(Response.json({ theme }))
    await first.gallery.publishGalleryTheme(theme)
    expect(http.apiFetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/themes$/), expect.objectContaining({
      body: JSON.stringify(theme),
    }))
    http.apiFetch.mockResolvedValueOnce(Response.json({ theme }))
    await first.gallery.installGalleryTheme({ ...theme, assets: undefined, hasAssets: true })
    expect(Object.keys(first.getCommunityTheme(ID)!.meta.assets!)).toEqual(['pin', 'beacon', 'paper'])
    await settle()
    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(ID)?.meta).toMatchObject({ version: '1.1.0', sdkVersion: '1.2.3', assets })
    await expect(second.gallery.installGalleryTheme({ ...theme, assets: { wrong: { kind: 'texture', dataUri: 'https://invalid.example/image.png' } } })).rejects.toThrow(/embedded/)
  })

  it('keeps the balance and previous revision when the manifest changes mid-install', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    const row = galleryTheme({ price: 100, hasAssets: true })
    http.apiFetch.mockResolvedValueOnce(Response.json({ theme: { ...row, version: '1.1.0', assets: {} } }))
    await expect(page.gallery.installGalleryTheme(row)).rejects.toThrow(/changed/)
    expect(page.getCommunityTheme(ID)).toBeUndefined()
    expect(page.useSkinStore.getState().currency).toBe(5000)
  })

  it('excludes unpublished rows and binds both counters to the displayed revision', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    const theme = galleryTheme({ revision: 7 })
    http.apiFetch.mockResolvedValueOnce(Response.json({ themes: [theme, galleryTheme({ revision: 0 }), galleryTheme({ publisher: '' })] }))
    expect(await page.gallery.fetchGalleryThemes()).toEqual([theme])
    await install(page, theme)
    await page.gallery.reportGalleryTheme(theme)
    for (const action of ['install', 'report']) {
      expect(http.apiFetch).toHaveBeenCalledWith(expect.stringContaining('/' + action), expect.objectContaining({
        method: 'POST', body: JSON.stringify({ revision: 7 }),
      }))
    }
  })

  it('rechecks even a listing without assets and never charges for hidden or replaced content', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    const theme = galleryTheme({ price: 300 })
    const changed = { ...theme, revision: 2 }
    http.apiFetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(page.gallery.installGalleryTheme(theme)).rejects.toThrow(/unavailable/)
    http.apiFetch.mockResolvedValueOnce(Response.json({ theme: changed }))
    await expect(page.gallery.installGalleryTheme(theme)).rejects.toThrow(/changed/)
    expect(page.useSkinStore.getState().currency).toBe(5000)
    expect(page.getCommunityTheme(ID)).toBeUndefined()
    expect(http.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('one unreadable theme does not take the others down', async () => {
    const other = 'community:me:other'
    const first = await loadPage()
    await first.restoreCommunityThemes()
    await install(first, galleryTheme())
    await install(first, galleryTheme({ id: other, baseConfig: { ...defaultSkin, id: other } }))
    const { set } = await import('idb-keyval')
    await set(`maplespire-community-theme:${ID}`, { plugin: null })
    await settle()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(other)).toBeDefined()
    expect(second.getCommunityTheme(ID)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('an update installed while the restore is reading wins over the stored copy', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    await install(first, galleryTheme())
    await settle()

    const second = await loadPage()
    await vi.waitFor(() => expect(second.useSkinStore.persist.hasHydrated()).toBe(true))
    const restoring = second.restoreCommunityThemes()
    await Promise.resolve() // the read is on its way, before the install writes
    const installing = install(second, galleryTheme({ version: '2.0.0' }))
    await Promise.all([restoring, installing])
    expect(second.getCommunityTheme(ID)?.meta.version).toBe('2.0.0')
  })

  it('the app restores them at boot', () => {
    const main = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8')
    expect(main).toMatch(/^void restoreCommunityThemes\(\)$/m)
  })

  const { selection: _selection, ...withoutSelection } = defaultSkin
  const refused: Array<[string, Partial<GalleryTheme>]> = [
    ['an unsafe color', { baseConfig: { ...defaultSkin, id: ID, canvas: { bg: 'url(https://example.com)', grid: '#000000' } } }],
    ['a missing section', { baseConfig: { ...withoutSelection, id: ID } as SkinConfig }],
    ['a section of the wrong type', { baseConfig: { ...defaultSkin, id: ID, bottomBar: 'x' } as unknown as SkinConfig }],
    ['a missing object type', { baseConfig: { ...defaultSkin, id: ID, objects: { app: defaultSkin.objects.app } } as SkinConfig }],
    ['a base config that names another theme', { baseConfig: { ...defaultSkin, id: 'studio' } }],
    ['a theme without code', { code: '' }],
    ['a theme without a name', { name: '' }],
    ['a malformed version', { version: 'latest' }],
    ['a malformed SDK version', { sdkVersion: 'x' }],
    ['the id of a built-in', { id: 'studio', baseConfig: { ...defaultSkin, id: 'studio' } }],
  ]
  for (const [what, over] of refused) {
    it(`refuses ${what}, and registers nothing`, async () => {
      const page = await loadPage()
      await page.restoreCommunityThemes()
      const theme = galleryTheme(over)
      expect(page.gallery.galleryThemeProblem(theme)).not.toBeNull()
      await expect(page.gallery.installGalleryTheme(theme)).rejects.toThrow()
      expect(page.getCommunityTheme(theme.id)).toBeUndefined()
      expect(page.useSkinStore.getState().getResolvedSkin('studio', 'light').id).toBe('studio')
      expect(http.apiFetch).not.toHaveBeenCalled()
    })
  }

  it('says so when the browser could not keep the theme, which still works until reload', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (String(key).startsWith('maplespire-community-theme:')) throw new Error('quota')
      return put.call(this, value, key)
    })
    expect(await install(page, galleryTheme())).toEqual({ kept: false })
    expect(page.getCommunityTheme(ID)).toBeDefined()
  })
})

describe('removing a community theme', () => {
  it('takes away its code, its look and its stored copy, and stays gone after a reload', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    await install(page, galleryTheme())
    const store = page.useSkinStore
    store.getState().setDefaultSkin(ID)
    expect(store.getState().getResolvedSkin(ID, 'light').id).toBe(ID) // control

    const seen: string[] = []
    store.subscribe((s) => seen.push(s.getResolvedSkin(ID, 'light').id))
    await page.removeCommunityTheme(ID)
    expect(page.getCommunityTheme(ID)).toBeUndefined()
    expect(store.getState().defaultSkinId).toBe('studio')
    expect(seen).toEqual(['studio']) // an open diagram that uses it hears once, and falls back
    const { keys } = await import('idb-keyval')
    expect(await keys()).not.toContain(`maplespire-community-theme:${ID}`)
    await settle()

    const warn = vi.spyOn(console, 'warn')
    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.getCommunityTheme(ID)).toBeUndefined()
    expect(second.useSkinStore.getState().installedSkinIds).not.toContain(ID)
    expect(second.useSkinStore.getState().ownedSkinIds).toEqual([ID])
    expect(warn).not.toHaveBeenCalled()
  })

  it('wins over a restore that is still reading it', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    await install(first, galleryTheme())
    await settle()

    const second = await loadPage()
    await vi.waitFor(() => expect(second.useSkinStore.persist.hasHydrated()).toBe(true))
    const restoring = second.restoreCommunityThemes()
    await Promise.resolve() // the restore has listed the ids
    await Promise.all([second.removeCommunityTheme(ID), restoring])
    expect(second.getCommunityTheme(ID)).toBeUndefined()
    expect(second.useSkinStore.getState().installedSkinIds).not.toContain(ID)
  })

  it('never installs a theme that would run outside the sandbox', async () => {
    const page = await loadPage()
    const plugin = page.gallery.galleryThemeToPlugin(galleryTheme())
    const trusted = { ...plugin, meta: { ...plugin.meta, trust: 'official' as const } }
    await expect(page.installCommunityTheme(trusted, galleryTheme().baseConfig)).rejects.toThrow('meta.trust')
    expect(page.getCommunityTheme(ID)).toBeUndefined()
  })

  it('remembers every theme it removed, not only the last', async () => {
    const other = 'community:me:other'
    const page = await loadPage()
    await page.restoreCommunityThemes()
    await install(page, galleryTheme())
    await install(page, galleryTheme({ id: other, baseConfig: { ...defaultSkin, id: other } }))
    await page.removeCommunityTheme(ID)
    await page.removeCommunityTheme(other)
    expect(page.useSkinStore.getState().ownedSkinIds).toEqual([ID, other])
  })

  it('takes a look copied from a built-in, without its 3D board', async () => {
    const page = await loadPage()
    await page.restoreCommunityThemes()
    const { builtinThemes } = await import('../themes/registry')
    const model = builtinThemes.map((theme) => theme.light).find((look) => look.three?.board && look.three.floorBg)!
    const hostile = { ...model.three!.board, cards: 'x', cable: { jacket: 5 } }
    const baseConfig = { ...model, id: ID, three: { ...model.three, board: hostile } } as unknown as typeof model
    await install(page, galleryTheme({ baseConfig }))
    const look = page.useSkinStore.getState().getResolvedSkin(ID, 'light')
    expect(look.three!.board).toBeUndefined()
    expect(look.three!.floorBg).toBe(model.three!.floorBg)
  })

  it('leaves the built-ins alone', async () => {
    const page = await loadPage()
    await page.removeCommunityTheme('studio')
    expect(page.useSkinStore.getState().getResolvedSkin('studio', 'light').id).toBe('studio')
  })
})

describe('what a returning user finds', () => {
  it('keeps the balance, and gets the built-ins added since', async () => {
    const first = await loadPage()
    await first.restoreCommunityThemes()
    first.useSkinStore.setState({ installedSkinIds: ['default'] }) // an older app's list
    first.useSkinStore.getState().spendCurrency(400)
    const { currency } = first.useSkinStore.getState()
    await settle()

    const second = await loadPage()
    await second.restoreCommunityThemes()
    expect(second.useSkinStore.getState().currency).toBe(currency)
    expect(second.useSkinStore.getState().installedSkinIds).toContain('studio')
  })

  it('sees the look of the app theme', async () => {
    const { useSkinStore } = await loadPage()
    const look = (theme: 'light' | 'dark') => useSkinStore.getState().getResolvedSkin('studio', theme).appearance
    expect([look('light'), look('dark')]).toEqual(['light', 'dark'])
  })
})
