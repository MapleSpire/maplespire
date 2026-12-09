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
 * the summary version copy (review, correctness lens B3), the deep-draft merge: a DEEP draft of a summary
 * workspace (`base_manifest.mode = 'deep-static'`) published WITHOUT its merge
 * base (`baseInline`, written by the copy's publication since the deep-draft merge) has no
 * review. Its Changes answer a TYPED refusal (409), never the
 * `baseManifest.docs is not iterable` TypeError (500) it crashed with. A deep
 * draft WITH its base is reviewed and merged (`deepDraftMerge.integration.test.ts`).
 */

import { describe, expect, it, vi } from 'vitest'

const rows: Record<string, unknown[]> = {}
vi.mock('../db.js', () => ({
  pool: {
    query: async (text: string) => {
      if (/FROM versions\s+WHERE id = \$1 AND landscape_id = \$2/.test(text) || /kind = 'draft'/.test(text)) return { rows: rows.draft ?? [] }
      if (/SELECT root_url FROM versions WHERE id = \$1/.test(text)) return { rows: rows.parent ?? [] }
      return { rows: [] }
    },
  },
}))

const deepManifest = {
  schema: 2, mode: 'deep-static', createdAt: '2026-12-01T00:00:00.000Z',
  rootUrl: 'automerge:parent-root', parentVersionId: 'parent',
}

describe('a deep draft of a summary workspace', () => {
  it('without its recorded base, its Changes are a typed 409 refusal, not a TypeError', async () => {
    rows.draft = [{ root_url: 'automerge:draft-root', parent_version_id: 'parent', base_manifest: deepManifest, status: 'active' }]
    rows.parent = [{ root_url: 'automerge:parent-root' }]
    const { computeDraftChanges } = await import('./changes.js')
    const { DeepDraftNotMergeableError } = await import('./manifest.js')
    const failure = await computeDraftChanges({} as never, 'ls', 'deep').then(() => null, (error: unknown) => error)
    expect(failure).toBeInstanceOf(DeepDraftNotMergeableError)
    expect((failure as { status: number }).status).toBe(409)
  })

  it('the manifest is recognised as deep and not as sparse', async () => {
    const { isDeepStaticDraftManifest, isSparseDraftManifest } = await import('./manifest.js')
    expect(isDeepStaticDraftManifest(deepManifest)).toBe(true)
    expect(isSparseDraftManifest(deepManifest)).toBe(false)
    expect(isDeepStaticDraftManifest({ schema: 2, mode: 'sparse-static' })).toBe(false)
  })
})
