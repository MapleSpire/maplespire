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

import { expect, it, vi } from 'vitest'
const trap = vi.hoisted(() => ({ on: false }))
vi.mock('@automerge/automerge', async (original) => {
  const real = await original<typeof import('@automerge/automerge')>()
  return { ...real, loadIncremental: ((...args: Parameters<typeof real.loadIncremental>) => {
    if (trap.on) throw new WebAssembly.RuntimeError('unreachable')
    return real.loadIncremental(...args)
  }) as typeof real.loadIncremental }
})
it('a decoder that traps says nothing of the bytes', async () => {
  const A = await import('@automerge/automerge')
  const { inspectStoredRows } = await import('./storedDocumentState.mjs')
  const rows = [{ key: 'd/snapshot/x', data: A.save(A.from({ a: 1 })) }]
  expect(inspectStoredRows(rows, [], []).unreadable).toEqual([])
  trap.on = true
  expect(() => inspectStoredRows(rows, [], [])).toThrow('unreachable')
})
it('the refusal of an incomplete workspace is an expected one', async () => {
  const { classifyWarmupFailure } = await import('./warmupOutcome.js')
  const { IncompleteStoredDocumentsError } = await import('./arrivalWatermark.js')
  expect(classifyWarmupFailure(new IncompleteStoredDocumentsError([{ documentId: 'd', reason: 'r' }]))).toEqual({ reason: 'document_history_incomplete', expected: true })
})
