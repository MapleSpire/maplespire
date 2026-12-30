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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getIconByName } from '../../lib/techIcons'
import { addTheme, deleteTheme, themeSkin } from '../../themes/registry'
import { getThemeIconPacks, selectedThemeIcon, themeIconFor } from '../../themes/iconCatalog'
import { IconCatalogBrowser } from './IconCatalogBrowser'

const mocks = vi.hoisted(() => ({
  getIconPage: vi.fn(),
  getIconPacks: vi.fn(),
}))

vi.mock('../../lib/icons/api', () => mocks)
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../common/VirtualList', () => ({
  VirtualList: ({
    items,
    renderRow,
    emptyState,
  }: {
    items: Array<{ name: string; id?: string }>
    renderRow: (item: { name: string }, index: number) => React.ReactNode
    emptyState?: React.ReactNode
  }) => <div>{items.length ? items.map((item, index) => <div key={item.id ?? item.name}>{renderRow(item, index)}</div>) : emptyState}</div>,
}))

const postgres = getIconByName('PostgreSQL')!

beforeEach(() => {
  mocks.getIconPacks.mockReset().mockResolvedValue([{ name: 'AWS', iconCount: 500 }])
  mocks.getIconPage.mockReset().mockResolvedValue({ icons: [postgres], nextCursor: 'page-2', total: 3_987 })
})
afterEach(cleanup)

describe('IconCatalogBrowser', () => {
  it('shares paged catalog selection metadata and shape compatibility feedback', async () => {
    const onSelect = vi.fn()
    render(
      <IconCatalogBrowser
        initialSearch="PostgreSQL"
        currentIcon="PostgreSQL"
        shapeType="system"
        onSelect={onSelect}
      />,
    )

    const option = await screen.findByRole('button', { name: 'PostgreSQL' })
    expect(screen.queryByRole('button', { name: 'misc.iconPicker.theme' })).toBeNull()
    expect(option.getAttribute('aria-pressed')).toBe('true')
    expect(within(option).getByLabelText('Recommended for: store, group')).toBeTruthy()
    fireEvent.click(option)

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      name: 'PostgreSQL',
      compatibleWith: ['store', 'group'],
      iconLight: expect.stringMatching(/^\/icons\/light\//),
      iconDark: expect.stringMatching(/^\/icons\/dark\//),
    }))
    await waitFor(() => expect(mocks.getIconPage).toHaveBeenCalledWith(expect.objectContaining({
      q: 'PostgreSQL',
      limit: 50,
    })))
    expect(screen.getAllByTestId('icon-option')).toHaveLength(1)
  })


  it('updates an open catalog without changing the active id and checks only the pinned artwork', () => {
    const ctx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const original = getThemeIconPacks().find((pack) => pack.id === 'c4')!.icons[0]
    const one = 'community:first:drawing', two = 'community:second:drawing'
    const install = (id: string) => {
      const look = { ...themeSkin('c4', 'light'), id, canvas: { bg: '#fff', grid: 'hsl(120,100%,50%)' } }
      addTheme({
        plugin: { meta: { id, name: look.name, version: '1.0.0', trust: 'community' } },
        light: look, dark: look,
      })
    }
    try {
      render(<IconCatalogBrowser currentIcon={original.name} currentIconPath={original.iconLight}
        activeThemeId="c4" initialThemePack onSelect={vi.fn()} />)
      const count = screen.getAllByTestId('theme-icon-pack').length
      act(() => { install(one); install(two) })
      expect(screen.getAllByTestId('theme-icon-pack')).toHaveLength(count + 2)
      expect(screen.getByTestId('theme-icon-c4-web').getAttribute('aria-pressed')).toBe('true')
      expect(screen.getByTestId('theme-icon-' + one + '-web').getAttribute('aria-pressed')).toBe('false')
      const packs = getThemeIconPacks()
      const pin = packs.find((pack) => pack.id === two)!.icons[0]
      expect(selectedThemeIcon(packs, pin.iconLight, original.name)).toBe(pin)
      expect(selectedThemeIcon(packs, undefined, original.name)).toBeUndefined()
      expect(themeIconFor(pin.iconLight)).toEqual({ glyph: 'web', color: '#00ff00' })
      const legacy = 'maplespire:theme-icon/outline/00ff00/web'
      expect(themeIconFor(legacy)).toEqual({ glyph: 'web', color: '#00ff00' })
      expect(selectedThemeIcon(packs, legacy, pin.name)).toBeUndefined()
      act(() => deleteTheme(one))
      expect(selectedThemeIcon(getThemeIconPacks(), legacy, pin.name)?.iconLight).toBe(pin.iconLight)
      act(() => deleteTheme(two))
      expect(screen.getAllByTestId('theme-icon-pack')).toHaveLength(count)
      expect(themeIconFor(pin.iconLight)).toEqual({ glyph: 'web', color: '#00ff00' })
    } finally {
      act(() => { deleteTheme(one); deleteTheme(two) })
      ctx.mockRestore()
    }
  })

  it('lists all local theme packs, prioritises the diagram, searches and pins a glyph without a server page', async () => {
    const onSelect = vi.fn()
    const themeIconPacks = getThemeIconPacks()
    const pack = themeIconPacks.find(({ id }) => id === 'graffiti')!
    const current = pack.icons.find(({ glyph }) => glyph === 'mobile')!
    const ctx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    try {
      render(
        <IconCatalogBrowser
          currentIcon={current.name}
          shapeType="group"
          activeThemeId={pack.id}
          initialThemePack
          onSelect={onSelect}
        />,
      )
      const groups = screen.getAllByTestId('theme-icon-pack')
      expect(groups.map((group) => group.getAttribute('aria-label')).sort())
        .toEqual(themeIconPacks.map(({ name }) => name).sort())
      expect(groups[0].getAttribute('aria-label')).toBe(pack.name)
      for (const group of groups) expect(within(group).getAllByRole('button')).toHaveLength(8)
      expect(mocks.getIconPacks).not.toHaveBeenCalled()
      const filter = screen.getByTestId('theme-icon-filter')
      fireEvent.change(filter, { target: { value: 'slate' } })
      expect(screen.getByTestId('theme-icon-pack').getAttribute('aria-label')).toBe('Slate')
      fireEvent.change(filter, { target: { value: '' } })
      const mobile = screen.getByTestId('theme-icon-graffiti-mobile')
      expect(mobile.getAttribute('aria-pressed')).toBe('true')
      fireEvent.change(screen.getByTestId('icon-search'), { target: { value: 'sketch móbile' } })
      expect(screen.getAllByTestId('theme-icon-pack')).toHaveLength(1)
      expect(screen.queryByTestId('theme-icon-graffiti-api')).toBeNull()
      fireEvent.click(screen.getByTestId('theme-icon-graffiti-mobile'))
      expect(onSelect).toHaveBeenCalledWith(current)
      expect(mocks.getIconPage).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'misc.iconPicker.allPacks' }))
      expect(await screen.findByTestId('icon-option')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'misc.iconPicker.theme' }))
      expect(screen.getByTestId('theme-icon-graffiti-mobile')).toBeTruthy()
    } finally {
      ctx.mockRestore()
    }
  })

  it('keeps visual shape compatibility metadata with same-origin artwork', () => {
    expect(postgres.compatibleWith).toEqual(['store', 'group'])
    expect(postgres.iconLight).toMatch(/^\/icons\/light\//)
    expect(postgres.iconDark).toMatch(/^\/icons\/dark\//)
  })
})
