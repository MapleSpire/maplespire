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

/** Written for the mutants IncompleteDiagramNotice.test.tsx let live. */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IncompleteDiagramNotice } from './IncompleteDiagramNotice'

const h = vi.hoisted(() => ({ fetch: vi.fn(), open: (_id: string | null) => {} }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../../lib/api/http', () => ({ workspaceApiFetch: h.fetch }))
vi.mock('../../lib/automerge/bridge', () => ({
  subscribeActiveDiagramHandle: (listen: (handle: { documentId: string } | null) => void) => {
    h.open = (id) => listen(id ? { documentId: id } : null)
    h.open('docA')
    return () => {}
  },
}))

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const lookAt = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(0) })

describe('IncompleteDiagramNotice, what no test held', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    h.fetch.mockReset().mockImplementation(async () => ({ ok: true, json: async () => ({ incomplete: true }) }))
  })
  afterEach(() => { cleanup(); vi.useRealTimers() })

  it('HT12: the question names the workspace', async () => {
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(0)
    const asked = new URL(String(h.fetch.mock.calls[0]![0]), 'http://localhost').searchParams
    expect(asked.get('landscapeId')).toBeTruthy()
    expect(asked.get('versionId')).toBeTruthy()
  })

  it('HT15: looked at again between two asks: one rhythm, not two', async () => {
    render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(6_000)
    await lookAt()
    h.fetch.mockClear()
    await pass(60_000)
    expect(h.fetch).toHaveBeenCalledTimes(4)
  })

  it('HT16, HT3: a diagram that was left is asked about no more, even by an answer that was late', async () => {
    let answer = (_: unknown) => {}
    h.fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const view = render(<IncompleteDiagramNotice diagramId="d1" />)
    await pass(0)
    view.unmount()
    h.fetch.mockClear()
    await act(async () => { answer({ ok: true, json: async () => ({ incomplete: true }) }) })
    await lookAt()
    await pass(120_000)
    expect(h.fetch).not.toHaveBeenCalled()
  })
})
