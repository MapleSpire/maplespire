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
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { installCommunityTheme, removeCommunityTheme } from '../../themes/community'
import { useThemeNoticeStore } from '../../stores/themeNoticeStore'
import { sampleCommunityTheme, sampleCommunityBaseConfig } from '../../plugins/sandbox/sampleCommunityTheme'
import { useThemeStore } from '../../stores/themeStore'
import { useSkinStore } from '../../stores/skinStore'
import { interfaceColors } from '../../themes/interfaceColors'
import { themeSkin } from '../../themes/registry'
import { ThemeColors } from './ThemeColors'

const diagram = vi.hoisted(() => ({ skinId: 'c4' as string | undefined }))
vi.mock('../../stores/modelStore', () => ({
  useModelStore: (select: (s: unknown) => unknown) => select({ getCurrentDiagram: () => diagram }),
}))
vi.mock('idb-keyval', () => ({ get: async () => undefined, set: async () => undefined, del: async () => undefined }))

const root = document.documentElement.style
const accent = () => root.getPropertyValue('--color-accent')
const expected = (id: string, mode: 'light' | 'dark') => interfaceColors(themeSkin(id, mode), mode)['--color-accent']

afterEach(() => {
  cleanup()
  diagram.skinId = 'c4'
  useThemeNoticeStore.getState().setFailedSkin(null)
  useSkinStore.getState().setDefaultSkin('studio')
  root.removeProperty('--color-accent')
})

it('a late completion cannot hide the next startup or its failure notice', () => {
  const { beginLoading, setFailedSkin } = useThemeNoticeStore.getState()
  const look = sampleCommunityBaseConfig
  const first = beginLoading(look)
  const second = beginLoading(look)
  first()
  expect(useThemeNoticeStore.getState().activation?.status).toBe('loading')
  setFailedSkin(look, 'startup failed')
  second()
  expect(useThemeNoticeStore.getState().activation).toMatchObject({ status: 'failed', reason: 'startup failed' })
})

it('follows a late plugin, a local failure and a corrected revision without modifying the requested id', async () => {
  const id = sampleCommunityTheme.meta.id
  diagram.skinId = id
  useThemeStore.getState().setMode('dark')
  render(<ThemeColors />)
  expect(accent()).toBe(expected('studio', 'dark'))
  try {
    await act(async () => { await installCommunityTheme(sampleCommunityTheme, sampleCommunityBaseConfig) })
    const first = themeSkin(id, 'dark')
    expect(accent()).not.toBe(expected('studio', 'dark'))
    act(() => useThemeNoticeStore.getState().setFailedSkin(first))
    expect(accent()).toBe(expected('studio', 'dark'))
    expect(diagram.skinId).toBe(id)
    await act(async () => { await installCommunityTheme(sampleCommunityTheme, sampleCommunityBaseConfig) })
    expect(themeSkin(id, 'dark')).not.toBe(first)
    expect(accent()).toBe(expected(id, 'dark'))
    expect(useThemeNoticeStore.getState().activation).toBeNull()
  } finally {
    await act(async () => removeCommunityTheme(id))
  }
  expect(accent()).toBe(expected('studio', 'dark'))
})

it('tracks the diagram, appearance and workspace default, then restores the original page styles', () => {
  root.setProperty('--color-accent', '#123456', 'important')
  useThemeStore.getState().setMode('light')
  const view = render(<ThemeColors />)
  expect(accent()).toBe(expected('c4', 'light'))
  diagram.skinId = 'maplespire'
  view.rerender(<ThemeColors />)
  expect(accent()).toBe(expected('maplespire', 'light'))
  act(() => useThemeStore.getState().setMode('dark'))
  expect(accent()).toBe(expected('maplespire', 'dark'))
  act(() => useSkinStore.getState().setDefaultSkin('cyberpunk'))
  expect(accent()).toBe(expected('maplespire', 'dark'))
  diagram.skinId = undefined
  view.rerender(<ThemeColors />)
  expect(accent()).toBe(expected('cyberpunk', 'dark'))
  diagram.skinId = 'community:missing'
  view.rerender(<ThemeColors />)
  expect(accent()).toBe(expected('cyberpunk', 'dark'))
  view.unmount()
  expect(accent()).toBe('#123456')
  expect(root.getPropertyPriority('--color-accent')).toBe('important')
  expect(root.getPropertyValue('--color-surface-100')).toBe('')
})
