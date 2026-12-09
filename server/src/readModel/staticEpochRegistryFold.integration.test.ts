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

// the static-pass epoch fence, QA lens (its probe, adopted): a registry-inbox pass whose
// document is detached (an eviction, a release) while the COMMIT of its
// phase-2 fence transaction is in flight — AFTER that transaction's
// `beforeCommit` ran — must not merge its sample into the shared registry
// head. Measured on 2ff6010f: it did (`['dg-a']`), the pass then fenced at its
// next transaction only.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import type { Pool } from 'pg'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { markStaticReadModelWorkspace, registerStaticReadModelDocuments } from './staticWorkspace.js'
import { StaticDeltaProjector } from './staticDeltaProjector.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const WS = { landscapeId: 'ls-static-epoch-fold', versionId: 'v1' }

type Meta = { id: string; name: string; type: string; docUrl: string; objectIds: string[]; connectionIds: string[]; groupIds: string[] }
type Shard = { diagrams: Record<string, Meta>; registryInbox?: number }
type Root = { registrySummaryOnly: boolean; modelMetaUrl: string; shardUrls: string[]; registryWriteUrl?: string }
type ModelMetaDoc = { registryInboxUrls?: string[]; deletedDiagramIds: string[] }

const meta = (id: string, name = `Diagram ${id}`): Meta => ({
  id, name, type: 'context', docUrl: `automerge:${id}doc`, objectIds: [], connectionIds: [], groupIds: [],
})

function hookedPool(pool: Pool, hook: (sql: string, proceed: () => Promise<unknown>) => Promise<unknown>): Pool {
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(subject, property) {
      if (property === 'query') {
        return (sql: unknown, values?: unknown[]) => {
          const proceed = () => (Reflect.get(subject, 'query', subject) as (sql: unknown, values?: unknown[]) => Promise<unknown>)
            .call(subject, sql, values)
          return typeof sql === 'string' ? hook(sql, proceed) : proceed()
        }
      }
      if (property === 'connect') {
        return async () => wrap(await (Reflect.get(subject, 'connect', subject) as () => Promise<object>).call(subject))
      }
      const value = Reflect.get(subject, property, subject)
      return typeof value === 'function' ? value.bind(subject) : value
    },
  })
  return wrap(pool)
}

type Internal = {
  project(descriptor: Record<string, unknown>, handle: DocHandle<unknown>): Promise<void>
  passScope: { getStore(): { documentId: string } | undefined }
  detach(documentId: string): void
  reloadDescriptors(): Promise<void>
  zeroCertificateSweepSnapshot(): { fencedPasses: number }
  inFlightRuns: Set<Promise<void>>
}

describe.skipIf(!CONNECTION)('T-STATIC-EPOCH — a registry-inbox pass fenced during its phase-2 fence transaction', () => {
  let database: IsolatedSchemaDb
  let repo: Repo
  let projector: StaticDeltaProjector | undefined
  let head: DocHandle<Shard>
  let modelMeta: DocHandle<ModelMetaDoc>
  // The inbox pass's own statements: its claim (the fold row), then the
  // COMMIT of that transaction, then the COMMIT of the phase-2 fence
  // transaction — where the document is detached.
  let phase: 'idle' | 'claimed' | 'armed' | 'done' = 'idle'
  let inboxId = ''
  let fenceAtSecondCommit = true
  const previousCeiling = process.env.AM_REGISTRY_HEAD_CEILING

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'static_epoch_fold')
    await ensureReadModelSchema(database.pool)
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
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT)`)
    await database.pool.query(
      `INSERT INTO versions (landscape_id, id, root_url) VALUES ($1, $2, 'automerge:root') ON CONFLICT DO NOTHING`,
      [WS.landscapeId, WS.versionId],
    )
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    process.env.AM_REGISTRY_HEAD_CEILING = '3'
    repo = new Repo({ network: [] })
    phase = 'idle'
    inboxId = ''
    const pool = hookedPool(database.pool, (sql, proceed) => {
      const internal = projector as unknown as Internal | undefined
      const inPass = Boolean(inboxId) && internal?.passScope.getStore()?.documentId === inboxId
      if (inPass && /INSERT INTO read_model_registry_folds/.test(sql) && phase === 'idle') phase = 'claimed'
      if (inPass && sql.trim() === 'COMMIT') {
        if (phase === 'claimed') phase = 'armed'
        else if (phase === 'armed') {
          phase = 'done'
          // `beforeCommit` already ran, synchronously, before this call: the
          // document is detached while the COMMIT round trip is in flight.
          if (fenceAtSecondCommit) internal!.detach(inboxId)
        }
      }
      return proceed()
    })
    projector = new StaticDeltaProjector(repo, pool)
    for (const table of [
      'ro_diagrams', 'ro_diagram_summaries', 'read_model_static_documents', 'read_model_static_document_queue',
      'read_model_static_membership_deltas', 'ro_workspace_stats', 'automerge_document_workspace',
      'read_model_registry_folds', 'read_model_registry_head_rotations',
    ]) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    }
    await markStaticReadModelWorkspace(database.pool, WS, 'test')
    modelMeta = repo.create<ModelMetaDoc>({ registryInboxUrls: [], deletedDiagramIds: [] })
    head = repo.create<Shard>({ diagrams: {} })
    const base = repo.create<Shard>({ diagrams: { base1: meta('base1') } })
    const root = repo.create<Root>({
      registrySummaryOnly: true, modelMetaUrl: modelMeta.url,
      shardUrls: [base.url, head.url], registryWriteUrl: head.url,
    })
    await registerStaticReadModelDocuments(database.pool, WS, [
      { documentId: root.documentId, kind: 'root' },
      { documentId: modelMeta.documentId, kind: 'model-meta' },
      { documentId: base.documentId, kind: 'registry' },
      { documentId: head.documentId, kind: 'registry-shard' },
    ])
    await (projector as unknown as Internal).reloadDescriptors()
  })
  afterEach(async () => {
    await projector?.stop()
    projector = undefined
    await repo.shutdown()
    if (previousCeiling === undefined) delete process.env.AM_REGISTRY_HEAD_CEILING
    else process.env.AM_REGISTRY_HEAD_CEILING = previousCeiling
  })

  const dispatch = (handle: DocHandle<unknown>, kind: string) => (projector as unknown as Internal)
    .project({ ...WS, documentId: handle.documentId, kind, entityId: null, orgId: null }, handle)

  async function runFold(fence: boolean): Promise<{ headIds: string[]; fenced: number; phase: string }> {
    fenceAtSecondCommit = fence
    const box = repo.create<Shard>({ diagrams: { 'dg-a': meta('dg-a') }, registryInbox: 1 })
    modelMeta.change((doc) => { doc.registryInboxUrls ??= []; doc.registryInboxUrls.push(box.url) })
    await dispatch(modelMeta, 'model-meta')
    inboxId = box.documentId
    // A fenced pass ends in `StaleStaticPassError` only when nothing swallowed it.
    await dispatch(box, 'registry-inbox').catch(() => undefined)
    const runs = (projector as unknown as Internal).inFlightRuns
    for (let i = 0; i < 200 && runs.size; i += 1) await Promise.allSettled([...runs])
    return {
      headIds: Object.keys(head.doc()?.diagrams ?? {}).sort(),
      fenced: (projector as unknown as Internal).zeroCertificateSweepSnapshot().fencedPasses,
      phase,
    }
  }

  it('control: unfenced, the fold writes dg-a into the head', async () => {
    const result = await runFold(false)
    expect(result.phase, 'control: the pass went through both COMMITs').toBe('done')
    expect(result.headIds).toEqual(['dg-a'])
  })

  it('a pass fenced during its phase-2 COMMIT does not change the shared registry head', async () => {
    const result = await runFold(true)
    expect(result.phase, 'the fence landed at the phase-2 COMMIT').toBe('done')
    expect(result.fenced, 'the pass was fenced').toBeGreaterThanOrEqual(1)
    // Measured on 2ff6010f: ['dg-a'].
    expect(result.headIds, 'a fenced pass wrote the registry head').toEqual([])
  })
})
