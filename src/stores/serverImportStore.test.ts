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

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerImportJob } from '../lib/import/serverImport'

const followed: { versionId: string; signal: AbortSignal }[] = []
let answerActive: (job: ServerImportJob | null) => void = () => {}

vi.mock('../lib/import/serverImport', () => ({
  getActiveServerImport: () => new Promise<ServerImportJob | null>((resolve) => { answerActive = resolve }),
  followServerImport: (ref: { versionId: string }, _id: string, _onJob: unknown, options: { signal: AbortSignal }) => {
    followed.push({ versionId: ref.versionId, signal: options.signal })
    return new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve(), { once: true }))
  },
}))

const { useServerImportStore, serverImportFor } = await import('./serverImportStore')

const A = { landscapeId: 'l', versionId: 'A' }
const B = { landscapeId: 'l', versionId: 'B' }
const job = (id: string): ServerImportJob => ({ id, state: 'pending', phase: 'layout' } as ServerImportJob)

afterEach(() => {
  useServerImportStore.getState().reset()
  followed.length = 0
})

describe('server import store', () => {
  it('a late discovery of workspace A never takes the follower from the import running on B', async () => {
    const discovering = useServerImportStore.getState().discover(A)
    // The user moved to B and started an import there, before A answered.
    useServerImportStore.getState().track(B, job('jb'))
    answerActive(job('ja'))
    await discovering

    const state = useServerImportStore.getState()
    expect(serverImportFor(state, B)?.id).toBe('jb')
    expect(followed.map((f) => [f.versionId, f.signal.aborted])).toEqual([['B', false]])
  })

  it('a discovery replaces an ENDED job of another workspace', async () => {
    useServerImportStore.getState().track(B, { ...job('jb'), state: 'applied' } as ServerImportJob)
    const discovering = useServerImportStore.getState().discover(A)
    answerActive(job('ja'))
    await discovering
    expect(serverImportFor(useServerImportStore.getState(), A)?.id).toBe('ja')
  })
})
