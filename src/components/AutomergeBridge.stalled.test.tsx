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
//
// A server that accepts and never answers neither opens the workspace
// nor fails it. The greyed commands then say so, after a while, for each
// opening, and never once the workspace is open.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/authStore'
import { OPENING_STALLED_MS, openingPhase, useAutomergeStatus } from '../stores/automergeStatusStore'

vi.mock('../lib/automerge/bridge', () => ({ startBridge: vi.fn(), stopBridge: vi.fn() }))
const { AutomergeBridge } = await import('./AutomergeBridge')

const phase = () => openingPhase(useAutomergeStatus.getState())
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  useAuthStore.setState({ config: null, loading: true }) // the server never answered
  useAutomergeStatus.getState().beginWorkspaceSwitch()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('says it after OPENING_STALLED_MS, and again for the next opening', () => {
  render(<AutomergeBridge />)
  wait(OPENING_STALLED_MS - 1)
  expect(phase()).toBe('opening')
  wait(1)
  expect(phase()).toBe('stalled')

  act(() => useAutomergeStatus.getState().beginWorkspaceSwitch())
  expect(phase()).toBe('opening')
  wait(OPENING_STALLED_MS)
  expect(phase()).toBe('stalled')
})

it('never says it of a workspace that opened in time', () => {
  render(<AutomergeBridge />)
  wait(OPENING_STALLED_MS - 1)
  act(() => useAutomergeStatus.getState().markWorkspaceProjected('l1/v1'))
  wait(OPENING_STALLED_MS)
  expect(phase()).toBe('open')
  expect(useAutomergeStatus.getState().openingStalled).toBe(false)
})
