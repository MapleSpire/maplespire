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

/** A draft sits in its parent's slot; an unread one in no slot. */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { workspacePartition } from './assignment.js'
import { MergeTwoOwnersError, requireMergeOwners } from './mergeOwners.js'
import { createOwnerAwareWsUpgradeHandler } from './ownerAwareWsRouter.js'
import {
  bindPlacementGroups, createPlacementGroups, PlacementGroups, placementGroupsOf, PlacementGroupUnknownError,
} from './placementGroup.js'
import { placementWorkspaceKey, StoredPlacementResolver, WorkspacePlacementLoadingError } from './workspacePlacement.js'
import { decideWorkspaceRoute, parseWorkspaceHttpRoute } from './workspaceHttpRoute.js'
import { getSharedWorkspaceRouteResolver, resolveMergeParentWorkspace, resolveWorkspaceRoute } from './workspaceRoute.js'
import { WriteAuthorityUnavailableError } from './writeAuthority.js'

const L = 'landscape'
const key = (versionId: string, landscapeId = L) => ({ landscapeId, versionId })
/** A draft whose own hash is not its parent's slot, at two partitions. */
const parent = 'main'
const draft = Array.from({ length: 50 }, (_, index) => `draft-${index}`)
  .find((id) => workspacePartition(key(id), 2) !== workspacePartition(key(parent), 2))!

function taught(): PlacementGroups {
  const groups = new PlacementGroups()
  groups.learn({ ...key(parent), kind: 'version', group: null })
  groups.learn({ ...key(draft), kind: 'draft', group: parent })
  return groups
}

/** A pool that answers one catalogue row and records its statements. */
function fakePool(row: Record<string, unknown> | null) {
  const statements: string[] = []
  const pool = {
    options: { max: 5 },
    query: vi.fn(async (sql: string) => { statements.push(sql); return { rows: row ? [row] : [] } }),
  } as unknown as Pool
  return { pool, statements }
}

describe('the slot of a draft', () => {
  it('is its group’s, by hash in shadow mode, whatever the draft hashes to', () => {
    const resolver = new StoredPlacementResolver('shadow', taught())
    expect(workspacePartition(key(draft), 2), 'the premise').not.toBe(workspacePartition(key(parent), 2))
    expect(resolver.partitionOf(key(draft), 2)).toBe(workspacePartition(key(parent), 2))
  })

  it('is its group’s row in placed mode; a row written on the draft itself is not read', () => {
    const resolver = new StoredPlacementResolver('placed', taught())
    expect(() => resolver.partitionOf(key('never-read'), 2)).toThrow(WorkspacePlacementLoadingError)
    const moved = 1 - workspacePartition(key(parent), 2)
    resolver.publish(new Map([[placementWorkspaceKey(key(parent)), moved], [placementWorkspaceKey(key(draft)), 1 - moved]]))
    expect([resolver.partitionOf(key(parent), 2), resolver.partitionOf(key(draft), 2)]).toEqual([moved, moved])
  })

  it('stays with its brothers when the parent is gone', () => {
    const groups = new PlacementGroups()
    for (const id of ['d1', 'd2', 'd3']) groups.learn({ ...key(id), kind: 'draft', group: 'deleted' })
    const resolver = new StoredPlacementResolver('shadow', groups)
    expect(new Set(['d1', 'd2', 'd3'].map((id) => resolver.partitionOf(key(id), 8))).size).toBe(1)
  })

  it('is unknown until its row is read, and for a draft whose row names no group: never hashed', () => {
    const groups = taught()
    const resolver = new StoredPlacementResolver('shadow', groups)
    expect(() => resolver.partitionOf(key('never-read'), 2)).toThrow(PlacementGroupUnknownError)
    expect(groups.learn({ ...key('no-group'), kind: 'draft', group: null })).toBe(false)
    expect(() => resolver.partitionOf(key('no-group'), 2)).toThrow(PlacementGroupUnknownError)
    expect(() => resolver.partitionOf(key(draft, 'another-landscape'), 2)).toThrow(PlacementGroupUnknownError)
  })
})

describe('the doors teach the groups they read', () => {
  const active = { landscape_id: L, version_id: draft, kind: 'draft', placement_group_version_id: parent }

  it('at one partition nothing exists, and the statements are those of before', async () => {
    const { pool, statements } = fakePool({ landscape_id: L, version_id: draft, parent_version_id: parent, kind: 'draft' })
    expect(createPlacementGroups(pool, 1)).toBeNull()
    bindPlacementGroups(pool, null)
    expect(placementGroupsOf(pool)).toBeNull()
    await resolveWorkspaceRoute(pool, key(draft))
    await resolveWorkspaceRoute(pool, key('current'))
    await resolveMergeParentWorkspace(pool, L, draft)
    // Compared with the binary before draft placement groups, white space included.
    expect(statements).toEqual([
      `SELECT landscape_id, id AS version_id
         FROM versions
         WHERE landscape_id = $1 AND id = $2 AND status = 'active'`,
      `SELECT l.id AS landscape_id, v.id AS version_id
         FROM landscapes l
         JOIN versions v ON v.id = l.default_version_id AND v.landscape_id = l.id
         WHERE l.id = $1 AND v.status = 'active'`,
      `SELECT landscape_id, parent_version_id, kind
     FROM versions
     WHERE id = $1 AND landscape_id = $2`,
    ])
  })

  it('above one, the resolution of a workspace brings its group, through the shared cache too', async () => {
    const { pool } = fakePool(active)
    const groups = createPlacementGroups(pool, 2)!
    expect(groups.knows(key(draft))).toBe(false)
    expect(await getSharedWorkspaceRouteResolver(pool)(pool, key(draft))).toEqual(key(draft))
    expect(groups.of(key(draft))).toEqual(key(parent))
    // A repoint empties the route cache; the group is not a route.
    getSharedWorkspaceRouteResolver(pool).invalidate(L)
    getSharedWorkspaceRouteResolver(pool).invalidateAll()
    expect(groups.of(key(draft))).toEqual(key(parent))
  })

  it('the merge lookup teaches the draft it names, merged or not', async () => {
    const { pool } = fakePool({ ...active, parent_version_id: parent })
    const groups = createPlacementGroups(pool, 2)!
    expect(await resolveMergeParentWorkspace(pool, L, draft)).toMatchObject({ kind: 'workspace', workspace: key(parent) })
    expect(groups.of(key(draft))).toEqual(key(parent))
  })

  it('two pools of one process share the groups once bound', () => {
    const [doors, cell] = [fakePool(null).pool, fakePool(null).pool]
    const groups = createPlacementGroups(cell, 2)
    bindPlacementGroups(doors, groups)
    expect(placementGroupsOf(doors)).toBe(groups)
    expect(createPlacementGroups(cell, 2)).toBe(groups)
  })
})

describe('a merge whose draft has not been read', () => {
  const ownership = (slotOfDraft: number | null) => ({
    enabled: true,
    owns: (workspace: { versionId: string }) => workspace.versionId === parent,
    ownsPartition: (workspace: { versionId: string }) => workspace.versionId === parent,
    partitionFor: (workspace: { versionId: string }) => (workspace.versionId === parent ? 0 : slotOfDraft),
    fencingToken: () => '7',
  })
  const merge = (slotOfDraft: number | null) => requireMergeOwners({
    db: { query: async () => ({ rows: [] }) }, ownership: ownership(slotOfDraft), parent: key(parent), draft: key(draft),
  })

  it('is refused as retryable, not as two owners', async () => {
    await expect(merge(null)).rejects.toBeInstanceOf(WriteAuthorityUnavailableError)
    // CONTROL: the same draft, known to be on another slot.
    await expect(merge(1)).rejects.toBeInstanceOf(MergeTwoOwnersError)
  })
})

describe('the other doors, for a draft that has not been read', () => {
  it('the WebSocket router says "again" without asking for an owner, then asks for the parent’s slot', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const groups = new PlacementGroups()
    const placement = new StoredPlacementResolver('shadow', groups)
    const asked: number[] = []
    const handler = createOwnerAwareWsUpgradeHandler({
      partitionCount: 2, resolveWorkspace: (workspace) => workspace, residentOwner: () => null,
      resolveOwner: async (partition) => { asked.push(partition); return null }, refreshPlacement: async () => {},
      partitionOf: (workspace, count) => placement.partitionOf(workspace, count),
    })
    const server = http.createServer()
    server.on('upgrade', (request, socket, head) => { void handler(request, socket, head) })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const ask = () => new Promise<http.IncomingMessage>((resolve, reject) => {
        const request = http.request({
          host: '127.0.0.1', port: (server.address() as AddressInfo).port, agent: false,
          path: `/automerge?landscapeId=${L}&versionId=${draft}`,
          headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==' },
        })
        request.on('response', (response) => { response.resume(); resolve(response) }).on('error', reject).end()
      })
      const first = await ask()
      expect([first.statusCode, first.headers['retry-after']]).toEqual([503, '1'])
      expect(asked).toEqual([])
      expect(error).not.toHaveBeenCalled()
      groups.learn({ ...key(draft), kind: 'draft', group: parent })
      await ask()
      expect(new Set(asked)).toEqual(new Set([workspacePartition(key(parent), 2)]))
    } finally {
      await handler.stop()
      server.close()
      error.mockRestore()
      log.mockRestore()
    }
  })

  it.each([[1, ['nope']], [2, [draft, 'nope']]] as const)('a diff called from an unknown workspace, %i slot(s): 404, after asking for %j', async (partitionCount, expected) => {
    const asked: string[] = []
    const parsed = parseWorkspaceHttpRoute('/api/ai/tools/get_draft_changes', 'POST', { landscapeId: L, versionId: 'nope', input: { draftId: draft } })
    const decision = await decideWorkspaceRoute(parsed as never, {
      db: {}, authorize: async () => true, alreadyRouted: false,
      resolveWorkspace: async (_db: unknown, workspace: { versionId: string }) => { asked.push(workspace.versionId); return null },
      ownership: () => ({ enabled: true, owns: () => false, readSnapshot: () => ({ ready: true, cellId: 'a', partitionIndex: 0, partitionCount }) }),
    } as never)
    expect(decision).toMatchObject({ kind: 'refuse', status: 404 })
    expect(asked).toEqual(expected)
  })
})
