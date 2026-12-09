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

import { describe, expect, it, vi } from 'vitest'
import type { Queryable } from './types.js'
import {
  attachDiagramDocs,
  concatDocumentChunks,
  createLoadGate,
  diagramDocumentIdOf,
  DiagramDocRequestClosedError,
  DIAGRAM_DOC_PROCESS_PERMITS,
  roDiagramCacheByIds,
  roDiagramCachePage,
  withoutDocumentUrls,
  type DiagramCacheManifest,
} from './diagramOffline.js'

const workspace = { landscapeId: 'large', versionId: 'v1' }

/** A DiagramDoc source over byte SIZES by document id; every id is claimed
 * unless `claimedIds` names the claimed ones. */
function source(sizes: Record<string, number>, claimedIds?: string[]) {
  return {
    claimed: vi.fn(async (ids: readonly string[]) => new Set(ids.filter((id) => !claimedIds || claimedIds.includes(id)))),
    load: vi.fn(async (id: string) => (sizes[id] ? new Uint8Array(sizes[id]).fill(7) : null)),
  }
}

function manifest(id: string): DiagramCacheManifest {
  return { diagramId: id, objectIds: [], connectionIds: [], groupIds: [], docUrl: `automerge:${id}` }
}

describe('roDiagramCachePage', () => {
  it('returns bounded reference-only manifests with a signed cursor', async () => {
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM ro_diagrams') && sql.includes('ORDER BY id')) {
        expect(sql).toContain('landscape_id = $1 AND version_id = $2')
        expect(params?.slice(0, 2)).toEqual(['large', 'v1'])
        return {
          rows: [
            { id: 'dg-a', object_ids: ['a', 'a'], connection_ids: ['c1'], group_ids: [] },
            { id: 'dg-b', object_ids: ['b'], connection_ids: [], group_ids: ['g1'] },
            { id: 'dg-c', object_ids: ['c'] },
          ],
          rowCount: 3,
        }
      }
      if (sql.includes('projected_generation')) return { rows: [{ projected_generation: 44 }], rowCount: 1 }
      if (sql.includes('count(*) AS total')) return { rows: [{ total: 3 }], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const page = await roDiagramCachePage({ query } as unknown as Queryable, workspace, { limit: 2 })
    expect(page.projectionGeneration).toBe(44)
    expect(page.total).toBe(3)
    expect(page.items).toEqual([
      { diagramId: 'dg-a', objectIds: ['a'], connectionIds: ['c1'], groupIds: [] },
      { diagramId: 'dg-b', objectIds: ['b'], connectionIds: [], groupIds: ['g1'] },
    ])
    expect(page.nextCursor).toEqual(expect.any(String))
  })

  it('the complete offline copy: carries the list metadata a complete offline copy answers the Diagrams page with', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM ro_diagrams') && sql.includes('ORDER BY id')) {
        // The page reads the SAME columns as the by-ids feed and its digest.
        for (const column of ["data->>'name' AS name", "data->>'type' AS type", "data->>'domainId' AS domain_id", 'parent_object_id', "data->>'docUrl' AS doc_url"]) {
          expect(sql).toContain(column)
        }
        return {
          rows: [{
            id: 'dg-a', object_ids: ['a'], connection_ids: [], group_ids: [],
            name: 'Payments', type: 'container', domain_id: 'dom-1', parent_object_id: 'sys-1',
            doc_url: 'automerge:2j9knpCseyhnK8izDmLpGP5WMdZQ',
          }, { id: 'dg-b', object_ids: [], connection_ids: [], group_ids: [], name: '', type: null, domain_id: '', parent_object_id: null, doc_url: null }],
          rowCount: 2,
        }
      }
      if (sql.includes('projected_generation')) return { rows: [{ projected_generation: 7 }], rowCount: 1 }
      if (sql.includes('count(*) AS total')) return { rows: [{ total: 2 }], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const page = await roDiagramCachePage({ query } as unknown as Queryable, workspace)
    expect(page.items).toEqual([
      {
        diagramId: 'dg-a', objectIds: ['a'], connectionIds: [], groupIds: [],
        name: 'Payments', type: 'container', domainId: 'dom-1', parentObjectId: 'sys-1',
        docUrl: 'automerge:2j9knpCseyhnK8izDmLpGP5WMdZQ',
      },
      // An empty name is a name; absent fields stay absent.
      { diagramId: 'dg-b', objectIds: [], connectionIds: [], groupIds: [], name: '' },
    ])
  })

  it('the complete offline copy exit (2): attaches each DiagramDoc, keeps a diagram whose document is not stored, and cuts the page at the byte budget', async () => {
    const rows = ['dg-1', 'dg-2', 'dg-3', 'dg-4'].map((id, index) => ({
      id, object_ids: [], connection_ids: [], group_ids: [], name: id, type: 'context',
      doc_url: index === 1 ? null : `automerge:doc${index + 1}`,
    }))
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM ro_diagrams') && sql.includes('ORDER BY id')) return { rows, rowCount: rows.length }
      if (sql.includes('projected_generation')) return { rows: [{ projected_generation: 3 }], rowCount: 1 }
      if (sql.includes('count(*) AS total')) return { rows: [{ total: 4 }], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const docs = source({ doc1: 4, doc3: 4, doc4: 4 })
    const page = await roDiagramCachePage({ query } as unknown as Queryable, workspace, { docs, docByteBudget: 8 })
    // dg-1 (4 bytes) + dg-2 (no document) + dg-3 (4 bytes) = 8; dg-4 would pass the budget.
    expect(page.items.map((item) => item.diagramId)).toEqual(['dg-1', 'dg-2', 'dg-3'])
    expect(page.items[0].doc).toBe(Buffer.from(new Uint8Array(4).fill(7)).toString('base64'))
    expect(page.items[1].doc).toBeUndefined()
    expect(page.items[2].doc).toEqual(expect.any(String))
    // The next page resumes at dg-4, not after it.
    expect(page.nextCursor).toEqual(expect.any(String))
    const resumed = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM ro_diagrams') && sql.includes('ORDER BY id')) {
        expect(params?.[2]).toBe('dg-3')
        return { rows: [rows[3]], rowCount: 1 }
      }
      if (sql.includes('projected_generation')) return { rows: [{ projected_generation: 3 }], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const second = await roDiagramCachePage({ query: resumed } as unknown as Queryable, workspace, { after: page.nextCursor, docs, docByteBudget: 8 })
    expect(second.items.map((item) => item.diagramId)).toEqual(['dg-4'])
    expect(second.nextCursor).toBeNull()
  })

  it('never stalls: a single document over the budget is still attached', async () => {
    const out = await attachDiagramDocs([manifest('big')], source({ big: 100 }), 8, 'cut')
    expect(out).toHaveLength(1)
    expect(out[0].doc).toEqual(expect.any(String))
  })

  it('the budget bounds the WORK: no load is started once it is reached', async () => {
    const docs = source(Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`d${index + 1}`, 4])))
    const out = await attachDiagramDocs(Array.from({ length: 40 }, (_, index) => manifest(`d${index + 1}`)), docs, 8, 'cut')
    expect(out).toHaveLength(2)
    // One window of four at most — never the forty the page named.
    expect(docs.load.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('a budget filled EXACTLY at a window boundary starts no further load', async () => {
    const docs = source(Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`e${index + 1}`, 2])))
    const out = await attachDiagramDocs(Array.from({ length: 8 }, (_, index) => manifest(`e${index + 1}`)), docs, 8, 'cut')
    expect(out).toHaveLength(4)
    expect(docs.load).toHaveBeenCalledTimes(4)
  })

  it('never reads a document the workspace has not CLAIMED — the URL came from a client-written registry', async () => {
    const docs = source({ mine: 4, foreign: 4 }, ['mine'])
    const out = await attachDiagramDocs([manifest('mine'), manifest('foreign')], docs, 1_000, 'cut')
    expect(out.map((item) => [item.diagramId, Boolean(item.doc)])).toEqual([['mine', true], ['foreign', false]])
    expect(docs.load.mock.calls.map(([id]) => id)).toEqual(['mine'])
    expect(docs.claimed).toHaveBeenCalledWith(['mine', 'foreign'])
  })

  it('by-ids (defer): every id named comes back; documents past the budget are DEFERRED, never dropped (a missing id is a deletion)', async () => {
    const rows = ['b1', 'b2', 'b3'].map((id) => ({ id, object_ids: [], connection_ids: [], group_ids: [], name: id, doc_url: `automerge:${id}` }))
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('id = ANY($3::text[])')) return { rows, rowCount: rows.length }
      if (sql.includes('projected_generation')) return { rows: [{ projected_generation: 5 }], rowCount: 1 }
      throw new Error(`unexpected SQL: ${sql}`)
    })
    const page = await roDiagramCacheByIds({ query } as unknown as Queryable, workspace, ['b1', 'b2', 'b3'], source({ b1: 6, b2: 6, b3: 6 }), 8)
    expect(page.items.map((item) => item.diagramId)).toEqual(['b1', 'b2', 'b3'])
    expect(page.items.map((item) => [Boolean(item.doc), item.docDeferred ?? false])).toEqual([[true, false], [false, true], [false, true]])
  })

  it('stops when the client has gone, and a failed load fails the page', async () => {
    const closed = { ...source({ a: 4 }), aborted: () => true }
    await expect(attachDiagramDocs([manifest('a')], closed, 100, 'cut')).rejects.toThrow(DiagramDocRequestClosedError)
    const failing = { ...source({}), load: vi.fn(async () => { throw new Error('storage down') }) }
    await expect(attachDiagramDocs([manifest('a')], failing, 100, 'cut')).rejects.toThrow('storage down')
  })

  it('the process-wide gate holds concurrent loads to its permits, across requests', async () => {
    const gate = createLoadGate(2)
    let inFlight = 0
    let peak = 0
    await Promise.all(Array.from({ length: 10 }, () => gate(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 2))
      inFlight -= 1
    })))
    expect(peak).toBe(2)
    expect(DIAGRAM_DOC_PROCESS_PERMITS).toBe(2)
    // A failing load gives its permit back.
    await expect(gate(async () => { throw new Error('x') })).rejects.toThrow('x')
    await expect(gate(async () => 'still served')).resolves.toBe('still served')
  })

  it('a draft answered from its base carries neither URLs nor documents', () => {
    expect(withoutDocumentUrls([{ ...manifest('d'), doc: 'AAAA', docDeferred: true as const }])).toEqual([
      { diagramId: 'd', objectIds: [], connectionIds: [], groupIds: [] },
    ])
  })

  it('concatenates snapshots before incrementals and ignores sync states', () => {
    const bytes = concatDocumentChunks([
      { key: ['d', 'incremental', 'h2'], data: new Uint8Array([3]) },
      { key: ['d', 'sync-state', 'peer'], data: new Uint8Array([9]) },
      { key: ['d', 'snapshot', 'h1'], data: new Uint8Array([1, 2]) },
      { key: ['d', 'incremental', 'h3'], data: undefined },
    ])
    expect([...(bytes ?? [])]).toEqual([1, 2, 3])
    expect(concatDocumentChunks([{ key: ['d', 'sync-state', 'p'], data: new Uint8Array([1]) }])).toBeNull()
  })

  it('reads a document id only from an automerge URL', () => {
    expect(diagramDocumentIdOf('automerge:2j9knpCseyhnK8izDmLpGP5WMdZQ')).toBe('2j9knpCseyhnK8izDmLpGP5WMdZQ')
    expect(diagramDocumentIdOf('automerge:../../etc')).toBeNull()
    expect(diagramDocumentIdOf('2j9knpCseyhnK8izDmLpGP5WMdZQ')).toBeNull()
    expect(diagramDocumentIdOf('automerge:abc%')).toBeNull()
    // A URL pinned to heads still names its document.
    expect(diagramDocumentIdOf('automerge:2j9knpCseyhnK8izDmLpGP5WMdZQ#3d2c')).toBe('2j9knpCseyhnK8izDmLpGP5WMdZQ')
  })

  it('rejects a cursor that was not issued for this query', async () => {
    await expect(roDiagramCachePage({ query: vi.fn() } as unknown as Queryable, workspace, {
      after: encodeURIComponent(JSON.stringify({ id: 'dg-a' })),
    })).rejects.toThrow(/cursor/i)
  })
})
