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

/** Which cell may merge a draft, and which may diff it. */
import { describe, expect, it } from 'vitest'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { placeDraftChanges } from './draftChangesPlacement.js'
import { MergeTwoOwnersError, requireMergeOwners } from './mergeOwners.js'
import type { WriteAuthorityOwnership } from './writeAuthority.js'

const parent: WorkspaceKey = { landscapeId: 'L', versionId: 'parent' }
const draft: WorkspaceKey = { landscapeId: 'L', versionId: 'draft' }

/** One cell. `slots` and `tokens` (a token = a lease) move under the caller. */
function cell(slots: string[], tokens: Record<string, string>) {
  const state = { slots: new Set(slots), tokens: { ...tokens } as Record<string, string | undefined>, asked: 0, rows: 0 }
  const owns = (key: WorkspaceKey) => state.slots.has(key.versionId) && state.tokens[key.versionId] !== undefined
  const ownership: WriteAuthorityOwnership = {
    enabled: true,
    owns,
    ownsPartition: (key) => state.slots.has(key.versionId),
    fencingToken: (key) => (owns(key) ? state.tokens[key.versionId]! : null),
  }
  const ask = (onQuery?: () => void) => requireMergeOwners({
    db: { query: async () => { state.asked += 1; onQuery?.(); return { rows: Array.from({ length: state.rows }, () => ({})) } } },
    ownership, parent, draft, leaseWaitMs: 60, leasePollMs: 5,
  })
  return { state, ownership, ask }
}
const unavailable = (workspace: WorkspaceKey) => ({ name: 'WriteAuthorityUnavailableError', reason: 'not-owner', workspace })

describe('requireMergeOwners', () => {
  it('both leases here: granted, without a query', async () => {
    const { state, ask } = cell(['parent', 'draft'], { parent: '1', draft: '1' })
    expect((await ask()).lost()).toBeNull()
    expect(state.asked).toBe(0)
  })

  it('the parent is not here: the parent’s refusal, wherever the draft is', async () => {
    await expect(cell(['draft'], { draft: '1' }).ask()).rejects.toMatchObject(unavailable(parent))
  })

  it('the draft’s slot is elsewhere: two owners, even with a lease left over', async () => {
    await expect(cell(['parent'], { parent: '1', draft: '1' }).ask()).rejects.toBeInstanceOf(MergeTwoOwnersError)
  })

  it('a draft no cell ever leased merges at once', async () => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '1' })
    const owners = await ask()
    expect(owners.lost()).toBeNull()
    state.tokens.draft = '1'
    expect(owners.lost(), 'its first lease, taken meanwhile, changes nothing').toBeNull()
    state.tokens.parent = '3'
    expect(owners.lost(), 'the slot left and came back').toEqual(parent)
  })

  it('a draft leased before, its lease not here: refused, retryable, once the wait is over', async () => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '3' })
    state.rows = 1
    await expect(ask()).rejects.toMatchObject(unavailable(draft))
  })

  it('…and granted as soon as this cell takes it, i.e. after its old copies were evicted', async () => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '3' })
    state.rows = 1
    const pending = ask()
    setTimeout(() => { state.tokens.draft = '2' }, 15)
    expect((await pending).lost()).toBeNull()
  })

  it('waits by default: a lease that comes 300 ms later is enough', async () => {
    const { ownership, state } = cell(['parent', 'draft'], { parent: '3' })
    setTimeout(() => { state.tokens.draft = '2' }, 300)
    const owners = await requireMergeOwners({ db: { query: async () => ({ rows: [{}] }) }, ownership, parent, draft })
    expect(owners.lost()).toBeNull()
  })

  it('the only slot lost during the query: "not the owner", never "two servers"', async () => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '1' })
    await expect(ask(() => state.slots.clear())).rejects.toMatchObject(unavailable(parent))
  })

  it('the draft’s slot lost during the query is seen', async () => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '1' })
    await expect(ask(() => { state.slots.delete('draft') })).rejects.toBeInstanceOf(MergeTwoOwnersError)
  })

  it.each([
    ['the draft’s slot moved', (s: ReturnType<typeof cell>['state']) => { s.slots.delete('draft') }],
    ['the draft’s lease was lost', (s: ReturnType<typeof cell>['state']) => { delete s.tokens.draft }],
    ['the draft’s lease was lost and retaken', (s: ReturnType<typeof cell>['state']) => { s.tokens.draft = '2' }],
    ['the parent’s lease was lost', (s: ReturnType<typeof cell>['state']) => { delete s.tokens.parent }],
    ['the parent’s lease was lost and retaken', (s: ReturnType<typeof cell>['state']) => { s.tokens.parent = '2' }],
  ])('lost() names it when %s', async (name, move) => {
    const { ask, state } = cell(['parent', 'draft'], { parent: '1', draft: '1' })
    const owners = await ask()
    move(state)
    expect(owners.lost()).toEqual(name.includes('parent') ? parent : draft)
  })

  it('no cells: granted. Cells required and not built yet: refused', async () => {
    const db = { query: async () => { throw new Error('must not be asked') } }
    const off = { ...cell([], {}).ownership, enabled: false }
    expect((await requireMergeOwners({ db, ownership: off, parent, draft })).lost()).toBeNull()
    expect((await requireMergeOwners({ db, ownership: null, required: false, parent, draft })).lost()).toBeNull()
    await expect(requireMergeOwners({ db, ownership: null, parent, draft })).rejects.toMatchObject({ reason: 'warming-up' })
  })
})

describe('placeDraftChanges', () => {
  const owner = cell(['draft'], { draft: '1' }).ownership
  const slotOnly = cell(['draft'], {}).ownership
  const other = cell([], {}).ownership
  const off = { ...other, enabled: false }
  const refuse = (error: string) => ({ kind: 'refuse', body: { error, retryable: true } })
  const serve = (repair: boolean) => ({ kind: 'serve', repair })
  const NOT_HERE = 'workspace owner unavailable'

  it.each([
    ['its owner', owner, true, true, true, serve(true)],
    ['another cell, placed here by a router', other, true, true, true, refuse(NOT_HERE)],
    ['the slot without the lease, placed here', slotOnly, true, true, true, refuse(NOT_HERE)],
    ['another cell, placed by nobody', other, true, false, true, serve(false)],
    ['another cell, a draft no cell owns any more', other, true, true, false, serve(true)],
    ['a cell still starting, placed here', null, true, true, true, refuse('sync-cell ownership warming up')],
    ['a cell still starting, placed by nobody', null, true, false, true, serve(false)],
    ['cells switched off', off, false, true, true, serve(true)],
    ['no cells at all', null, false, true, true, serve(true)],
  ] as const)('%s', (_name, ownership, ownershipRequired, routed, active, expected) => {
    expect(placeDraftChanges({ ownership, ownershipRequired, routed, draft, active })).toEqual(expected)
  })
})
