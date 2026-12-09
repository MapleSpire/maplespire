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

// the static-pass epoch fence, exit (2) on the overlay heal path: a static overlay pass
// that samples a whole-entity (`$`) conflict heals it by one Automerge change
// made AFTER awaits on the pool (`captureOverlayEntityBases`,
// `overlayEntityBases`, the conflict ledger). Its document detached (an
// eviction, a release) inside that window, the pass is a zombie: the heal must
// write nothing. The sampled heads do not move on a detach, so the `sampledHeads`
// check cannot stand in for the epoch; only `mayWrite` does (mutant M29).
//
// Control arm: the same schedule with no detach heals (one more `makeMap` put),
// so the fenced arm's "no put" is not a heal that never ran.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { roObject } from './queries.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'

const CONNECTION = process.env.TEST_DATABASE_URL

const CONTROL = { landscapeId: 'ls-static-epoch-heal-control', versionId: 'v1' }
const FENCED = { landscapeId: 'ls-static-epoch-heal-fenced', versionId: 'v1' }

type Head = { objects: Record<string, Record<string, unknown>>; writeHeadVersion: number; writeBatchIds: string[] }

interface Internal {
  project(
    descriptor: { landscapeId: string; versionId: string; documentId: string; kind: string; entityId: null; orgId: null },
    handle: DocHandle<unknown>,
  ): Promise<void>
  detach(documentId: string): void
  zeroCertificateSweepSnapshot(): { fencedPasses: number }
}

/** The test's pool, with one hook: while `latch.armed`, the first read of the
 *  overlay entity bases — an `await` between the heal's sample and its
 *  `handle.change` — runs `latch.onBasesRead` before the query is answered. */
function latchedPool(pool: IsolatedSchemaDb['pool'], latch: { armed: boolean; fired: number; onBasesRead: () => void }): IsolatedSchemaDb['pool'] {
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === 'query') {
        return async (text: unknown, params?: unknown[]) => {
          if (latch.armed && typeof text === 'string' && text.includes('FROM read_model_overlay_entity_bases')) {
            latch.armed = false
            latch.fired += 1
            latch.onBasesRead()
          }
          return (target as unknown as { query(text: unknown, params?: unknown[]): Promise<unknown> }).query(text, params)
        }
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

/** How many times `objects[<id>]` was PUT in the document's whole history: the
 *  creation, each concurrent replacement, and each heal. */
function makeMapPuts(doc: A.Doc<unknown>, id: string): number {
  let count = 0
  for (const change of A.getAllChanges(doc)) {
    for (const op of A.decodeChange(change).ops ?? []) {
      if (op.action === 'makeMap' && op.key === id) count += 1
    }
  }
  return count
}

describe.skipIf(!CONNECTION)('T-STATIC-EPOCH — a fenced static overlay pass heals nothing', () => {
  let database: IsolatedSchemaDb
  let projector: StaticDeltaProjector | null = null

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_epoch_heal')
    await ensureReadModelSchema(database.pool)
    // The admission tables' minimal shape, as in `loadGateSeedProjection.integration.test.ts`.
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version',
      status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
      PRIMARY KEY (landscape_id, id))`)
    await database.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    for (const workspace of [CONTROL, FENCED]) {
      await database.pool.query(
        `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root') ON CONFLICT DO NOTHING`,
        [workspace.landscapeId, workspace.versionId],
      )
    }
  })
  afterAll(async () => { await database?.teardown() })
  afterEach(async () => {
    await projector?.stop()
    projector = null
  })

  /** One static overlay head with `o9` projected, then a `$` conflict on `o9`;
   *  the next pass runs with the latch armed. Returns the puts before and
   *  after that pass, and whether the conflict survived it. */
  async function healPass(workspace: typeof CONTROL, detachOnBasesRead: boolean) {
    const repo = new Repo({ network: [] })
    await markStaticReadModelWorkspace(database.pool, workspace, 'test')
    const head = repo.create<Head>({ objects: { o9: { id: 'o9', type: 'app', name: 'Nine' } }, writeHeadVersion: 1, writeBatchIds: [] })
    await head.whenReady()
    await registerStaticReadModelDocuments(database.pool, workspace, [{ documentId: head.documentId, kind: 'object-overlay' }])
    const latch = { armed: false, fired: 0, onBasesRead: () => {} }
    projector = new StaticDeltaProjector(repo, latchedPool(database.pool, latch))
    const internal = projector as unknown as Internal
    latch.onBasesRead = () => { if (detachOnBasesRead) internal.detach(head.documentId) }
    const descriptor = { ...workspace, documentId: head.documentId, kind: 'object-overlay', entityId: null, orgId: null }
    await internal.project(descriptor, head as unknown as DocHandle<unknown>)
    expect(await roObject(database.pool, workspace, 'o9')).toMatchObject({ id: 'o9' })

    const before = head.doc()!
    const left = A.change(A.clone(before), (doc) => { doc.objects.o9 = { id: 'o9', type: 'app', name: 'Nine', fromLeft: 'L' } })
    const right = A.change(A.clone(before), (doc) => { doc.objects.o9 = { id: 'o9', type: 'app', name: 'Nine', fromRight: 'R' } })
    head.update((doc) => A.merge(A.merge(doc, left), right))
    // Witness: the merge really produced a whole-entity conflict.
    expect(Object.keys(A.getConflicts(head.doc()!.objects, 'o9') ?? {})).toHaveLength(2)
    const putsBefore = makeMapPuts(head.doc()!, 'o9')
    const fencedBefore = internal.zeroCertificateSweepSnapshot().fencedPasses

    latch.armed = true
    await internal.project(descriptor, head as unknown as DocHandle<unknown>)
    return {
      head,
      internal,
      descriptor,
      fired: latch.fired,
      putsBefore,
      putsAfter: makeMapPuts(head.doc()!, 'o9'),
      conflictKeys: Object.keys(A.getConflicts(head.doc()!.objects, 'o9') ?? {}).length,
      fenced: internal.zeroCertificateSweepSnapshot().fencedPasses - fencedBefore,
    }
  }

  it('control: with no detach, the pass that samples the `$` conflict heals it (one more put, the union)', async () => {
    const run = await healPass(CONTROL, false)
    expect(run.fired).toBe(1)
    expect(run.putsAfter).toBe(run.putsBefore + 1)
    expect(run.head.doc()!.objects.o9).toMatchObject({ fromLeft: 'L', fromRight: 'R' })
    expect(run.conflictKeys).toBeLessThanOrEqual(1)
    expect(run.fenced).toBe(0)
  }, 30_000)

  it('detached during the heal\'s bases read, the pass — fenced — writes no heal; the next pass heals', async () => {
    const run = await healPass(FENCED, true)
    // The detach happened INSIDE the heal's window.
    expect(run.fired).toBe(1)
    // The zombie wrote nothing into the document: no put, the conflict intact.
    expect(run.putsAfter, 'a fenced pass wrote its heal').toBe(run.putsBefore)
    expect(run.conflictKeys).toBe(2)
    // ...because the epoch fenced it (not, say, a heal that never ran).
    expect(run.fenced).toBeGreaterThanOrEqual(1)
    // The next pass (a new epoch) heals: the document is not left broken.
    await run.internal.project(run.descriptor, run.head as unknown as DocHandle<unknown>)
    expect(makeMapPuts(run.head.doc()!, 'o9')).toBe(run.putsBefore + 1)
    expect(run.head.doc()!.objects.o9).toMatchObject({ fromLeft: 'L', fromRight: 'R' })
  }, 30_000)
})
