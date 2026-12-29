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
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderThemeThumbnail } from '../../plugins/sandbox/thumbnail'
import { CommunityCard } from './CommunityCard'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../plugins/sandbox/thumbnail', () => ({ renderThemeThumbnail: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function card(code: string, version = '1.0.0') {
  const meta = { id: 'community:qa:card', name: 'Test', trust: 'community' as const, version }
  return <CommunityCard plugin={{ code, meta }} baseBg="#123" primaryLabel="Use" onPrimary={() => {}} />
}

it('refreshes a replaced preview and closes a late bitmap without overwriting the next revision', async () => {
  const bitmap = () => ({ width: 12, height: 12, close: vi.fn() }) as unknown as ImageBitmap
  const old = bitmap(), late = bitmap(), next = bitmap()
  let release!: (image: ImageBitmap) => void
  vi.mocked(renderThemeThumbnail)
    .mockResolvedValueOnce(old)
    .mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    .mockResolvedValueOnce(next)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValueOnce('one').mockReturnValueOnce('two')

  const view = render(card('first'))
  expect((await screen.findByRole('img')).getAttribute('src')).toBe('one')
  view.rerender(card('second', '1.1.0'))
  expect(screen.queryByRole('img')).toBeNull()
  view.rerender(card('corrected', '1.1.0'))
  expect((await screen.findByRole('img')).getAttribute('src')).toBe('two')
  await act(async () => { release(late) })
  for (const image of [old, late, next]) expect(image.close).toHaveBeenCalledOnce()
  view.unmount()
  render(card('corrected', '1.1.0'))
  expect(screen.getByRole('img').getAttribute('src')).toBe('two')
  expect(renderThemeThumbnail).toHaveBeenCalledTimes(3)
})
