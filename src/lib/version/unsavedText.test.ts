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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { unsavedText, watchTyping } from './unsavedText'

describe('unsavedText', () => {
  let stop: () => void
  beforeEach(() => { stop = watchTyping() })
  afterEach(() => { stop(); document.body.innerHTML = '' })

  const field = (html: string) => {
    document.body.insertAdjacentHTML('beforeend', html)
    return document.querySelector<HTMLInputElement>('[data-f]')!
  }
  const type = (el: HTMLInputElement, value: string) => {
    el.value = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('a text typed and still on screen, with its field', () => {
    const el = field('<textarea data-f></textarea>')
    type(el, '  Ask the team  ')
    expect(unsavedText()).toEqual({ field: el, text: 'Ask the team' })
  })

  it('a text that was there before is not the user\'s', () => {
    field('<textarea data-f>already saved</textarea>')
    expect(unsavedText()).toBeNull()
  })

  it('sent (the field is emptied) or closed (the field is gone): nothing', () => {
    const el = field('<input data-f>')
    type(el, 'hello')
    el.value = ''
    expect(unsavedText()).toBeNull()
    el.value = 'hello'
    expect(unsavedText()).not.toBeNull()
    el.remove()
    expect(unsavedText()).toBeNull()
  })

  it('a field that stops the event is heard all the same', () => {
    const el = field('<textarea data-f></textarea>')
    el.addEventListener('input', (event) => event.stopPropagation())
    type(el, 'x')
    expect(unsavedText()?.text).toBe('x')
  })

  it.each([
    '<div data-saves-while-typing><input data-f></div>', '<input data-f data-saves-while-typing>',
    '<input data-f type="search">', '<input data-f type="password">', '<input data-f type="checkbox">',
  ])('%s is not asked about', (html) => {
    type(field(html), 'x')
    expect(unsavedText()).toBeNull()
  })

  it('stopped: forgets', () => {
    type(field('<input data-f>'), 'x')
    stop()
    expect(unsavedText()).toBeNull()
  })
})
