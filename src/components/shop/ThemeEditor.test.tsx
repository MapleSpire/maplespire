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
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderThemeThumbnailDetailed } from '../../plugins/sandbox/thumbnail'
import { publishGalleryTheme } from '../../lib/themeGallery'
import { ThemeEditor } from './ThemeEditor'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../plugins/sandbox/thumbnail', () => ({ renderThemeThumbnailDetailed: vi.fn() }))
vi.mock('../../lib/themeGallery', () => ({ publishGalleryTheme: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('publishes only the last previewed code with its own version, target SDK and assets', async () => {
  vi.useFakeTimers()
  const close = vi.fn()
  const bitmap = { width: 320, height: 188, close } as unknown as ImageBitmap
  const assets = { paper: { kind: 'texture' as const, dataUri: 'data:image/png;base64,iVBORw0KGgo=' } }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=')
  vi.mocked(renderThemeThumbnailDetailed)
    .mockResolvedValueOnce({ bitmap, meta: { version: '1.0.0' } })
    .mockResolvedValueOnce({ bitmap, meta: { version: '1.1.0', sdkVersion: '1.0.1', assets } })
  const onPublished = vi.fn()
  render(<ThemeEditor onClose={vi.fn()} onPublished={onPublished} />)
  const publish = screen.getByRole('button', { name: 'shop.themeEditor.publishToGallery' }) as HTMLButtonElement
  const code = document.querySelector('textarea')!
  expect(publish.disabled).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(500))
  expect(publish.disabled).toBe(false)
  const changed = code.value.replace("version: '1.0.0'", "version: '1.1.0'")
  fireEvent.change(code, { target: { value: changed } })
  fireEvent.click(publish)
  expect(publishGalleryTheme).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTimeAsync(500))
  await act(async () => { fireEvent.click(publish) })
  expect(close).toHaveBeenCalledTimes(2)
  expect(onPublished).toHaveBeenCalledOnce()
  expect(publishGalleryTheme).toHaveBeenCalledWith(expect.objectContaining({
    version: '1.1.0', sdkVersion: '1.0.1', assets, code: changed,
  }))
})
