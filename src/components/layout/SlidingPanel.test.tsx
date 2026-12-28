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

import { StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exitPop } from '../../lib/motion'
import { SlidingPanel } from './SlidingPanel'

const ghosts = () => document.querySelectorAll<HTMLElement>('[data-motion-ghost]')
let reduced = false

beforeEach(() => {
  reduced = false
  vi.stubGlobal('matchMedia', () => ({ matches: reduced, addEventListener: () => undefined, removeEventListener: () => undefined }))
  // jsdom animates nothing and lays nothing out.
  Element.prototype.animate = vi.fn(() => ({ finished: new Promise(() => undefined) })) as never
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 600))
})
afterEach(() => {
  cleanup()
  ghosts().forEach((ghost) => ghost.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (Element.prototype as Partial<Element>).animate
})

const settle = () => act(async () => { await Promise.resolve() })
const panel = (open: boolean) => (
  <StrictMode>
    <SlidingPanel side="left" open={open} data-testid="shell"><button data-testid="inside">Shapes</button></SlidingPanel>
  </StrictMode>
)

describe('SlidingPanel', () => {
  it('slides when the user closes and reopens it, not when the page appears', async () => {
    const { container, rerender } = render(panel(true))
    await settle()
    expect(container.querySelector('.ms-slide-from-left')).toBeNull()
    expect(ghosts()).toHaveLength(0)

    rerender(panel(false))
    await settle()
    // Gone at once for a click, the keyboard and a test: only a picture leaves.
    expect(screen.queryByTestId('inside')).toBeNull()
    expect(ghosts()).toHaveLength(1)
    expect(ghosts()[0].getAttribute('aria-hidden')).toBe('true')

    rerender(panel(true))
    await settle()
    expect(container.querySelector('.ms-slide-from-left')).not.toBeNull()
  })

  it('plays nothing when the whole page leaves with it', async () => {
    const { rerender } = render(panel(true))
    rerender(<p>Another page</p>)
    await settle()
    expect(ghosts()).toHaveLength(0)
  })

  it('plays nothing under reduced motion', async () => {
    reduced = true
    const { rerender } = render(panel(true))
    rerender(panel(false))
    await settle()
    expect(ghosts()).toHaveLength(0)
  })
})

describe('exitPop', () => {
  it('fades a copy of a popover that closes, and none of one that stays', async () => {
    const popover = (open: boolean, text = 'Menu') => <StrictMode>{open && <div ref={exitPop}>{text}</div>}</StrictMode>
    const { rerender } = render(popover(true))
    await settle()
    rerender(popover(true, 'Menu again'))
    await settle()
    expect(ghosts()).toHaveLength(0)
    rerender(popover(false))
    await settle()
    expect(Array.from(ghosts(), (g) => g.textContent)).toEqual(['Menu again'])
  })
})
