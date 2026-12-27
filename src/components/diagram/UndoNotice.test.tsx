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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { undoHistory, type HistoryHost } from '../../lib/history/undoHistory'
import { UndoNotice, UNDO_NOTICE_MS } from './UndoNotice'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const state = (ids: string[]) => ({
  objects: [], connections: [], groups: [], selectedItems: [],
  diagrams: [{ id: 'd', objectIds: ids, connectionIds: [], groupIds: [] }],
}) as unknown as Parameters<typeof undoHistory.record>[0]

/** A step whose undo leaves `skipped` changes out. */
function undoRefusing(skipped: number) {
  const host: HistoryHost = {
    scope: () => 's',
    apply: (diff) => ({ applied: skipped > 0 ? new Map() : diff, skipped }),
  }
  undoHistory.configure(host)
  undoHistory.record(state(['a']), state([]))
  act(() => { undoHistory.undo() })
}

describe('UndoNotice', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    cleanup()
    undoHistory.clear()
    undoHistory.configure(null)
    vi.useRealTimers()
  })

  it('says it when nothing of the step could be undone, then goes away', () => {
    render(<UndoNotice />)
    undoRefusing(1)
    expect(screen.getByTestId('undo-notice').textContent).toBe('diagramChrome.toolPill.undoRefused')
    act(() => { vi.advanceTimersByTime(UNDO_NOTICE_MS) })
    expect(screen.queryByTestId('undo-notice')).toBeNull()
  })

  it('says it of a redo in its own words', () => {
    render(<UndoNotice />)
    undoRefusing(0)
    undoHistory.configure({ scope: () => 's', apply: () => ({ applied: new Map(), skipped: 1 }) })
    act(() => { undoHistory.redo() })
    expect(screen.getByTestId('undo-notice').textContent).toBe('diagramChrome.toolPill.redoRefused')
  })

  it('says nothing after an undo that worked', () => {
    render(<UndoNotice />)
    undoRefusing(0)
    expect(screen.queryByTestId('undo-notice')).toBeNull()
  })
})
