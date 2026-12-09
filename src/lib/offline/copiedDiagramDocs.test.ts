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
import { __setCopiedDocumentStoreForTest, documentIdOfAutomergeUrl, storeCopiedDiagramDocs } from './copiedDiagramDocs'

const repoMocks = vi.hoisted(() => ({ storeCopiedDocumentBytes: vi.fn() }))
vi.mock('../automerge/repo', () => ({ storeCopiedDocumentBytes: repoMocks.storeCopiedDocumentBytes }))

describe('the default store is the local Automerge store (the wire)', () => {
  it('without a seam, every document goes to `storeCopiedDocumentBytes`, and its refusal is counted', async () => {
    repoMocks.storeCopiedDocumentBytes.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const outcome = await storeCopiedDiagramDocs([
      { docUrl: 'automerge:2j9knpCseyhnK8izDmLpGP5WMdZQ', doc: btoa(String.fromCharCode(5)) },
      { docUrl: 'automerge:3fW2nSJwtAhPt2Q6jZp8Hk1u3K9X', doc: btoa(String.fromCharCode(6)) },
    ])
    expect(repoMocks.storeCopiedDocumentBytes.mock.calls.map(([id, bytes]) => [id, [...bytes]])).toEqual([
      ['2j9knpCseyhnK8izDmLpGP5WMdZQ', [5]],
      ['3fW2nSJwtAhPt2Q6jZp8Hk1u3K9X', [6]],
    ])
    expect(outcome).toEqual({ stored: 1, missing: 0, rejected: 1 })
  })
})

const ID = '2j9knpCseyhnK8izDmLpGP5WMdZQ'

afterEach(() => __setCopiedDocumentStoreForTest(null))

describe('storeCopiedDiagramDocs', () => {
  it('stores each document under its id and counts what the server did not send or what was refused', async () => {
    const store = vi.fn(async (_id: string, bytes: Uint8Array) => bytes[0] !== 9)
    __setCopiedDocumentStoreForTest(store)
    const outcome = await storeCopiedDiagramDocs([
      { docUrl: `automerge:${ID}`, doc: btoa(String.fromCharCode(1, 2)) },
      { docUrl: `automerge:${ID}` },
      { docUrl: 'not-a-url', doc: btoa('x') },
      { docUrl: `automerge:${ID}`, doc: '%%%not base64%%%' },
      { docUrl: `automerge:${ID}`, doc: btoa(String.fromCharCode(9)) },
    ])
    expect(outcome).toEqual({ stored: 1, missing: 1, rejected: 3 })
    expect(store).toHaveBeenCalledTimes(2)
    expect(store.mock.calls[0][0]).toBe(ID)
    expect([...store.mock.calls[0][1]]).toEqual([1, 2])
  })

  it('a store FAILURE rejects (the page is fetched again), never counted as done', async () => {
    __setCopiedDocumentStoreForTest(async () => { throw new Error('disk full') })
    await expect(storeCopiedDiagramDocs([{ docUrl: `automerge:${ID}`, doc: btoa('x') }])).rejects.toThrow('disk full')
  })

  it('reads an id only from an automerge URL', () => {
    expect(documentIdOfAutomergeUrl(`automerge:${ID}`)).toBe(ID)
    expect(documentIdOfAutomergeUrl(`automerge:${ID}/x`)).toBeNull()
    expect(documentIdOfAutomergeUrl(undefined)).toBeNull()
  })
})
