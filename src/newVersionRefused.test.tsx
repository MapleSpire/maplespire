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
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import './lib/i18n'
import { NewVersionStrip } from './components/layout/NewVersionNotice'
import { hasRefusedAction, noteRefusalsSaid } from './lib/version/refusedActions'
import { useWorkspaceStore } from './stores/workspaceStore'

const refuse = () => act(() => {
  useWorkspaceStore.setState({ busy: true, error: null })
  useWorkspaceStore.setState({ busy: false, error: 'refused' })
})
beforeEach(() => {
  noteRefusalsSaid()
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  document.head.innerHTML = '<meta name="maplespire-build" content="aaaaaaaaaaaaaaaa">'
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.head.innerHTML = '' })

it('the strip hears a refused action, before any notice', () => {
  render(<NewVersionStrip />); refuse()
  expect(hasRefusedAction()).toBe(true)
})

it('gone with the strip, listener included', () => {
  const { unmount } = render(<NewVersionStrip />); refuse(); unmount()
  expect(hasRefusedAction()).toBe(false)
  refuse()
  expect(hasRefusedAction()).toBe(false)
})

it('StrictMode: heard after the second mount', () => {
  render(<StrictMode><NewVersionStrip /></StrictMode>); refuse()
  expect(hasRefusedAction()).toBe(true)
})
