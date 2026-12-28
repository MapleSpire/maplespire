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

/**
 * Text typed in a field that has not been sent, which no journal holds
 * and a reload would lose: a comment being written, a form in a dialog.
 *
 * Nothing in the page says which fields save by themselves, so every field
 * typed in counts while it is on screen and not empty. Those that write into the
 * model at each keystroke, or only search, say so with `data-saves-while-typing`, on
 * themselves or around them. A field nobody marked is asked about for nothing; it is never
 * lost without a word.
 */

type TextField = HTMLInputElement | HTMLTextAreaElement | HTMLElement

/** Inputs whose text is no work of the user's, or not text at all. */
const NOT_TEXT = new Set(['search', 'password', 'checkbox', 'radio', 'range', 'color', 'file', 'button', 'submit', 'reset', 'hidden', 'image'])

const typedIn = new Set<TextField>()

function noteTyping(event: Event): void {
  // Before the dead ones pile up: a field that left the page has nothing to lose.
  for (const field of typedIn) if (!field.isConnected) typedIn.delete(field)
  const field = event.target
  if (!(field instanceof HTMLElement) || field.closest('[data-saves-while-typing]')) return
  if (field instanceof HTMLInputElement ? NOT_TEXT.has(field.type) : !(field instanceof HTMLTextAreaElement || field.isContentEditable)) return
  typedIn.add(field)
}

/** From now on, remember the fields the user types in. */
export function watchTyping(): () => void {
  document.addEventListener('input', noteTyping, true)
  return () => {
    document.removeEventListener('input', noteTyping, true)
    typedIn.clear()
  }
}

const textOf = (field: TextField): string =>
  (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value : field.textContent ?? '').trim()

/** The first field that still holds typed text, with that text; not a text in `except`. */
export function unsavedText(except: readonly string[] = []): { field: HTMLElement; text: string } | null {
  for (const field of typedIn) {
    const text = field.isConnected ? textOf(field) : ''
    if (text && !except.includes(text)) return { field, text }
  }
  return null
}
