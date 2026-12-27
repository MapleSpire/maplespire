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

import { randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import pg from 'pg'
import { createClient } from 'redis'
import { ensureReadModelSchema } from './schema.js'
import {
  beginReadModelProjection,
  clearReadModelWorkspaceDegraded,
  completeReadModelProjection,
  detachProjectorOfFormerOwner,
  failReadModelProjection,
  getFleetReadModelStatusCounts,
  getOrgReadModelHealth,
  getWorkspaceProjectionFreshness,
  markReadModelProjectorAttached,
  markReadModelProjectorDetached,
  markReadModelWorkspaceDegraded,
} from './health.js'
import type { WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import type { RedisRuntime } from '../runtime/redis.js'
import {
  SyncCellOwnershipCoordinator,
  ensureSyncCellOwnershipSchema,
  type SyncCellOwnershipConfig,
} from '../syncCells/ownership.js'

const URL = process.env.DATABASE_URL ?? 'postgres://maplespire:maplespire@localhost:5432/maplespire'
const ORG = 'org-health'
const WS: WorkspaceKey = { landscapeId: 'landscape-health', versionId: 'version-health' }

async function probePool(): Promise<pg.Pool | null> {
  const p = guardIdleClientErrors(new pg.Pool({
    connectionString: URL,
    max: 3,
    connectionTimeoutMillis: 4000,
    options: '-c search_path=rmhealth_test,public',
  }), 'health')
  try {
    const client = await p.connect()
    try {
      await client.query('CREATE SCHEMA IF NOT EXISTS rmhealth_test')
      await client.query(`CREATE TABLE IF NOT EXISTS rmhealth_test.landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT)`)
      await client.query(`CREATE TABLE IF NOT EXISTS rmhealth_test.versions (
        id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, label TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
      )`)
      await client.query(`CREATE TABLE IF NOT EXISTS rmhealth_test.scopes (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL, kind TEXT NOT NULL,
        landscape_id TEXT, version_id TEXT, deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`)
      // The out-of-band freshness signal reads these two. They live in `public`
      // in a real database, and `search_path` would happily resolve them there —
      // which is precisely the "never touch rows you did not create" failure
      // src/testing/isolatedSchema.ts exists to prevent, since the storage table
      // of a running dev stack is shared. Own local copies instead. Only the
      // columns the health query reads.
      await client.query(`CREATE TABLE IF NOT EXISTS rmhealth_test.automerge_storage (
        key TEXT PRIMARY KEY, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), arrival_seq BIGINT
      )`)
      await client.query(`CREATE TABLE IF NOT EXISTS rmhealth_test.automerge_document_workspace (
        document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL
      )`)
      await ensureReadModelSchema(client)
    } finally {
      client.release()
    }
    await ensureSyncCellOwnershipSchema(p)
    return p
  } catch (error) {
    // Named: with a server that answers, a broken fixture must not read as « no Postgres ».
    console.warn('[read-model health] probe failed', error)
    await p.end().catch(() => {})
    return null
  }
}

const pool = await probePool()
const suite = pool ? describe : describe.skip
if (!pool) console.warn(`[read-model health] no Postgres at ${URL} — skipping`)

suite('read-model projector health', () => {
  beforeEach(async () => {
    await pool!.query(
      'TRUNCATE read_model_incomplete_documents, read_model_projection_state, scopes, versions, landscapes, automerge_storage, automerge_document_workspace, read_model_document_watermarks, read_model_adopt_watermarks CASCADE'
    )
    await pool!.query(`INSERT INTO landscapes (id, name) VALUES ($1, 'Commerce')`, [WS.landscapeId])
    await pool!.query(`INSERT INTO versions (id, landscape_id, label) VALUES ($1, $2, 'Main')`, [WS.versionId, WS.landscapeId])
    await pool!.query(
      `INSERT INTO scopes (id, org_id, kind, landscape_id, version_id) VALUES ('scope-health', $1, 'version', $2, $3)`,
      [ORG, WS.landscapeId, WS.versionId]
    )
  })

  afterAll(async () => {
    const client = await pool!.connect()
    try {
      await client.query('DROP SCHEMA IF EXISTS rmhealth_test CASCADE')
    } finally {
      client.release()
      await pool!.end()
    }
  })

  it('failed, with its own code, while a document blocks the workspace; not once it is accepted or back', async () => {
    const generation = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
    await completeReadModelProjection(pool!, WS, generation)
    await markReadModelProjectorAttached(pool!, WS, ORG, 'projector')
    expect((await getOrgReadModelHealth(pool!, ORG)).counts.healthy).toBe(1)
    const { rows } = await pool!.query(`INSERT INTO read_model_incomplete_documents (document_id, landscape_id, version_id, role, state)
      VALUES ('lost', $1, $2, 'shard', 'blocking') RETURNING id`, [WS.landscapeId, WS.versionId])
    const refused = await getOrgReadModelHealth(pool!, ORG)
    expect(refused.counts).toMatchObject({ healthy: 0, failed: 1 })
    expect(refused.workspaces[0]).toMatchObject({ status: 'failed', lastErrorCode: 'document_history_incomplete' })
    for (const change of [`state = 'observed'`, `state = 'accepted', accepted_at = now(), accepted_by = 'qa', accepted_digest = 'd'`, `state = 'blocking', resolved_at = now()`]) {
      await pool!.query(`UPDATE read_model_incomplete_documents SET ${change} WHERE id = $1`, [rows[0].id])
      expect((await getOrgReadModelHealth(pool!, ORG)).counts).toMatchObject({ healthy: 1, failed: 0 })
    }
  })

  it('tracks monotonic generations, unresolved failures and compare-and-set attachment', async () => {
    const cold = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
    await completeReadModelProjection(pool!, WS, cold)
    await markReadModelProjectorAttached(pool!, WS, ORG, 'projector-new')
    await markReadModelProjectorDetached(pool!, WS, 'projector-old')

    let summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts.healthy).toBe(1)
    expect(summary.workspaces).toEqual([])

    const failed = await beginReadModelProjection(pool!, WS, ORG, 'object_shard')
    await failReadModelProjection(pool!, WS, failed, new Error('customer model text must not be persisted'))
    summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts.failed).toBe(1)
    expect(summary.workspaces[0]).toMatchObject({
      landscapeName: 'Commerce',
      versionName: 'Main',
      status: 'failed',
      pendingGenerations: 1,
      lastErrorCode: 'error',
    })
    const persisted = await pool!.query(`SELECT last_error_code FROM read_model_projection_state WHERE landscape_id = $1`, [WS.landscapeId])
    expect(JSON.stringify(persisted.rows)).not.toContain('customer model text')

    await completeReadModelProjection(pool!, WS, failed)
    summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts.healthy).toBe(1)

    // An older concurrent failure that arrives after a newer success must not
    // regress the health cursor or replace the resolved error generation.
    const older = await beginReadModelProjection(pool!, WS, ORG, 'object_shard')
    const newer = await beginReadModelProjection(pool!, WS, ORG, 'object_shard')
    await completeReadModelProjection(pool!, WS, newer)
    await failReadModelProjection(pool!, WS, older, new Error('late older failure'))
    summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts.healthy).toBe(1)
    const staleFailure = await pool!.query(
      `SELECT last_error_generation, last_error_code FROM read_model_projection_state WHERE landscape_id = $1`,
      [WS.landscapeId]
    )
    expect(staleFailure.rows).toEqual([{ last_error_generation: null, last_error_code: null }])

    await beginReadModelProjection(pool!, WS, ORG, 'metadata')
    await markReadModelProjectorDetached(pool!, WS, 'projector-new')
    summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts.idle).toBe(1)
    expect(summary.workspaces[0]).toMatchObject({ status: 'idle', pendingGenerations: 1, projectorAttached: false })
  })

  it('reports a caught-up but incomplete workspace as degraded until a full projection clears it', async () => {
    const cold = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
    await completeReadModelProjection(pool!, WS, cold)
    await markReadModelProjectorAttached(pool!, WS, ORG, 'projector-1')
    expect((await getOrgReadModelHealth(pool!, ORG)).counts.healthy).toBe(1)

    await markReadModelWorkspaceDegraded(
      pool!, WS, ORG, 'document_resolution',
      Object.assign(new Error('customer diagram name must not be persisted'), {
        code: 'read_model_document_unavailable',
      })
    )

    let summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts).toMatchObject({ degraded: 1, healthy: 0 })
    expect(summary.workspaces[0]).toMatchObject({
      status: 'degraded',
      projectorAttached: true,
      degradedKind: 'document_resolution',
      degradedErrorCode: 'read_model_document_unavailable',
    })
    expect(summary.workspaces[0].degradedSince).not.toBeNull()
    const persisted = await pool!.query(
      `SELECT degraded_error_code FROM read_model_projection_state WHERE landscape_id = $1`,
      [WS.landscapeId]
    )
    expect(JSON.stringify(persisted.rows)).not.toContain('customer diagram name')

    // A later successful generation does NOT by itself restore healthy: the
    // workspace is still knowingly incomplete.
    const incremental = await beginReadModelProjection(pool!, WS, ORG, 'registry')
    await completeReadModelProjection(pool!, WS, incremental)
    expect((await getOrgReadModelHealth(pool!, ORG)).counts.degraded).toBe(1)

    // The first degradation timestamp survives a repeat during the same incident.
    const first = (await getOrgReadModelHealth(pool!, ORG)).workspaces[0].degradedSince
    await markReadModelWorkspaceDegraded(pool!, WS, ORG, 'registry', new Error('again'))
    expect((await getOrgReadModelHealth(pool!, ORG)).workspaces[0].degradedSince).toBe(first)

    await clearReadModelWorkspaceDegraded(pool!, WS)
    summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.counts).toMatchObject({ degraded: 0, healthy: 1 })
    expect(summary.workspaces).toEqual([])
  })

  it('ranks a failed workspace above a degraded one in the capped detail payload', async () => {
    const degradedOnly: WorkspaceKey = { landscapeId: 'landscape-degraded', versionId: 'version-degraded' }
    await pool!.query(`INSERT INTO landscapes (id, name) VALUES ($1, 'Billing')`, [degradedOnly.landscapeId])
    await pool!.query(
      `INSERT INTO versions (id, landscape_id, label) VALUES ($1, $2, 'Main')`,
      [degradedOnly.versionId, degradedOnly.landscapeId]
    )
    await pool!.query(
      `INSERT INTO scopes (id, org_id, kind, landscape_id, version_id) VALUES ('scope-degraded', $1, 'version', $2, $3)`,
      [ORG, degradedOnly.landscapeId, degradedOnly.versionId]
    )

    const degradedCold = await beginReadModelProjection(pool!, degradedOnly, ORG, 'cold_build')
    await completeReadModelProjection(pool!, degradedOnly, degradedCold)
    await markReadModelProjectorAttached(pool!, degradedOnly, ORG, 'projector-degraded')
    await markReadModelWorkspaceDegraded(pool!, degradedOnly, ORG, 'registry', new Error('flow projection failed'))

    const failedCold = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
    await completeReadModelProjection(pool!, WS, failedCold)
    await markReadModelProjectorAttached(pool!, WS, ORG, 'projector-failed')
    const broken = await beginReadModelProjection(pool!, WS, ORG, 'object_shard')
    await failReadModelProjection(pool!, WS, broken, new Error('boom'))

    const summary = await getOrgReadModelHealth(pool!, ORG)

    expect(summary.counts).toMatchObject({ failed: 1, degraded: 1 })
    expect(summary.workspaces.map((workspace) => workspace.status)).toEqual(['failed', 'degraded'])
  })

  it('counts all workspaces in SQL while capping the diagnostic detail payload', async () => {
    const landscapes = Array.from({ length: 55 }, (_, index) => `landscape-${index}`)
    for (const [index, landscapeId] of landscapes.entries()) {
      await pool!.query(`INSERT INTO landscapes (id, name) VALUES ($1, $2)`, [landscapeId, `Landscape ${index}`])
      await pool!.query(`INSERT INTO versions (id, landscape_id, label) VALUES ($1, $2, 'Main')`, [`version-${index}`, landscapeId])
      await pool!.query(
        `INSERT INTO scopes (id, org_id, kind, landscape_id, version_id) VALUES ($1, $2, 'version', $3, $4)`,
        [`scope-${index}`, ORG, landscapeId, `version-${index}`]
      )
    }

    const summary = await getOrgReadModelHealth(pool!, ORG)
    expect(summary.totalWorkspaceCount).toBe(56)
    expect(summary.counts.uninitialized).toBe(56)
    expect(summary.listedWorkspaceCount).toBe(50)
    expect(summary.workspaces).toHaveLength(50)
  })

  /**
   * The detector that can contradict `healthy`.
   *
   * Every other status in this file is derived from counters the projector
   * writes about itself, and `observed_generation` only advances from inside the
   * change watcher. Orphan that watcher and the counters freeze in a consistent,
   * caught-up-looking state forever: the workspace is wrong and every signal
   * says healthy, because the detector's input is produced by the path that
   * failed. `automerge_storage.updated_at` is written by the storage adapter
   * regardless, so it is the one input that can disagree.
   */
  describe('stale — durable writes the projector never observed', () => {
    /** Put the projector in the state an orphaned watcher leaves: attached,
     * caught up (observed == projected), last projection at a known instant. */
    async function projectedAgo(minutes: number): Promise<void> {
      const token = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
      await completeReadModelProjection(pool!, WS, token)
      await markReadModelProjectorAttached(pool!, WS, ORG, 'projector-stale-test')
      await pool!.query(
        `UPDATE read_model_projection_state SET last_projected_at = now() - ($1 || ' minutes')::interval
         WHERE landscape_id = $2 AND version_id = $3`,
        [String(minutes), WS.landscapeId, WS.versionId]
      )
    }

    async function durableWriteAgo(minutes: number, documentId = 'doc-stale'): Promise<void> {
      await pool!.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3)
         ON CONFLICT (document_id) DO NOTHING`,
        [documentId, WS.landscapeId, WS.versionId]
      )
      await pool!.query(
        `INSERT INTO automerge_storage (key, updated_at) VALUES ($1, now() - ($2 || ' minutes')::interval)`,
        [`${documentId}/chunk-${minutes}`, String(minutes)]
      )
    }

    it('reports stale, and surfaces the durable write that proves it', async () => {
      await projectedAgo(10)
      await durableWriteAgo(5)

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(1)
      expect(summary.counts.healthy).toBe(0)
      const workspace = summary.workspaces[0]
      expect(workspace).toMatchObject({ status: 'stale', projectorAttached: true, pendingGenerations: 0 })
      // The evidence, not just the verdict: an operator has to be able to tell
      // this from a projector that simply has nothing to do.
      expect(workspace.newestDurableWriteAt).not.toBeNull()
      expect(Date.parse(workspace.newestDurableWriteAt!)).toBeGreaterThan(Date.parse(workspace.lastProjectedAt!))
    })

    it('is NOT stale while the write is younger than the grace period', async () => {
      // A write landing just after a projection is ordinary. The projector is
      // about to notice it — at which point observed > projected and the status
      // is `catching_up`. Calling that stale would fire on every busy workspace,
      // which is how a detector gets switched off.
      await projectedAgo(10)
      await durableWriteAgo(0)

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(0)
      expect(summary.counts.healthy).toBe(1)
    })

    it('is NOT stale when the newest durable write predates the last projection', async () => {
      await projectedAgo(1)
      await durableWriteAgo(30)

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(0)
      expect(summary.counts.healthy).toBe(1)
    })

    it('a projector that knows it is behind reads catching_up, not stale', async () => {
      // Both conditions hold at once here, and the ranking has to prefer the one
      // that is self-correcting: `catching_up` means work is queued and moving.
      await projectedAgo(10)
      await durableWriteAgo(5)
      await beginReadModelProjection(pool!, WS, ORG, 'object_shard') // observed > projected

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(0)
      expect(summary.workspaces[0]).toMatchObject({ status: 'catching_up' })
    })

    it('only counts documents mapped to the workspace', async () => {
      // The join is through automerge_document_workspace. A write to some other
      // workspace's document must not make this one look stale — a detector that
      // fires on unrelated traffic is noise, and noise gets muted.
      await projectedAgo(10)
      await pool!.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id)
         VALUES ('doc-elsewhere', 'landscape-other', 'version-other')`
      )
      await pool!.query(
        `INSERT INTO automerge_storage (key, updated_at) VALUES ('doc-elsewhere/chunk', now() - interval '5 minutes')`
      )

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(0)
      expect(summary.counts.healthy).toBe(1)
      expect(summary.workspaces).toEqual([])
    })

    it('takes the NEWEST write across the workspace, not an arbitrary one', async () => {
      // max() over documents. With `min` or a first-row pick, an old chunk on a
      // quiet document would mask a recent write on a busy one.
      await projectedAgo(10)
      await durableWriteAgo(30, 'doc-quiet')
      await durableWriteAgo(5, 'doc-busy')

      const summary = await getOrgReadModelHealth(pool!, ORG)
      expect(summary.counts.stale).toBe(1)
    })
  })

  /**
   * The alert rang on the demo without ever falling back to 0, for two
   * reasons that say nothing about late content: `sync-state` chunks, and
   * attachments left by processes that no longer exist. Every verdict below is
   * asked of the org view, the fleet metric AND the durability witness: they
   * must not disagree.
   */
  describe('stale means content nobody projected, by a projector that still exists', () => {
    const verdict = async (): Promise<string> => {
      const org = (await getOrgReadModelHealth(pool!, ORG)).counts
      const fleet = await getFleetReadModelStatusCounts(pool!)
      expect(fleet, 'the metric and the org view').toEqual(org)
      const { status } = await getWorkspaceProjectionFreshness(pool!, WS)
      expect(org[status], `the witness says ${status}, the counts ${JSON.stringify(org)}`).toBe(1)
      return status
    }

    /** Attached, caught up, last projection `seconds` ago. */
    async function projected(seconds: number, instance: string): Promise<void> {
      const token = await beginReadModelProjection(pool!, WS, ORG, 'cold_build')
      await completeReadModelProjection(pool!, WS, token)
      await markReadModelProjectorAttached(pool!, WS, ORG, instance)
      await pool!.query(
        `UPDATE read_model_projection_state SET last_projected_at = now() - $1::float8 * interval '1 second'`, [seconds])
    }
    async function stored(chunk: string, secondsAgo: number, arrival: number | null = null): Promise<void> {
      await pool!.query(
        `INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ('doc', $1, $2)
         ON CONFLICT (document_id) DO NOTHING`, [WS.landscapeId, WS.versionId])
      await pool!.query(
        `INSERT INTO automerge_storage (key, updated_at, arrival_seq) VALUES ($1, now() - $2::float8 * interval '1 second', $3)`,
        [`doc/${chunk}`, secondsAgo, arrival])
    }
    const row = async () => (await pool!.query<{ projector_attached: boolean; projector_instance_id: string | null }>(
      'SELECT projector_attached, projector_instance_id FROM read_model_projection_state')).rows[0]
    const attachedTo = (instance: string) => ({ projector_attached: true, projector_instance_id: instance })
    const DETACHED = { projector_attached: false, projector_instance_id: null }

    it('(1) a sync-state chunk written after the projection, 61 s old: healthy', async () => {
      await projected(120, 'live')
      await stored('incremental/a', 180)
      await stored('sync-state/peer', 61)
      expect(await verdict()).toBe('healthy')
    })

    it('(3) control: content nobody projected, 61 s old, server alive: stale', async () => {
      await projected(120, 'live')
      await stored('incremental/a', 61)
      expect(await verdict()).toBe('stale')
    })

    it.each([['after', 0], ['before', 100]])('a sync-state chunk written %s unprojected content does not hide it', async (_, seconds) => {
      await projected(120, 'live')
      await stored('incremental/a', 61)
      await stored('sync-state/peer', seconds)
      expect(await verdict()).toBe('stale')
    })

    it('a chunk of a kind nobody knows counts: only sync-state is left out', async () => {
      await projected(120, 'live')
      await stored('unreadable/a', 61)
      expect(await verdict()).toBe('stale')
    })

    it.each([
      ['the document certificate covers it', 7, null, 'healthy'],
      ['the document certificate is below it', 6, null, 'stale'],
      ['the document certificate is an explicit refusal', 0, 7, 'stale'],
      ['the adopt certificate covers it', null, 7, 'healthy'],
      ['the adopt certificate is below it', null, 6, 'stale'],
      ['the adopt certificate says nothing', null, 0, 'stale'],
    ])('content saved after its projection, arrival 7: %s', async (_, document, adopt, expected) => {
      await projected(120, 'live')
      await stored('incremental/a', 61, 7)
      if (document !== null) await pool!.query(
        `INSERT INTO read_model_document_watermarks (landscape_id, version_id, document_id, projected_watermark) VALUES ($1, $2, 'doc', $3)`,
        [WS.landscapeId, WS.versionId, document])
      if (adopt !== null) await pool!.query(
        `INSERT INTO read_model_adopt_watermarks (landscape_id, version_id, document_id, adopt_watermark) VALUES ($1, $2, 'doc', $3)`,
        [WS.landscapeId, WS.versionId, adopt])
      expect(await verdict()).toBe(expected)
    })

    it('a covered document does not hide another one that is not', async () => {
      await projected(120, 'live')
      await stored('incremental/a', 61, 7)
      await pool!.query(
        `INSERT INTO read_model_document_watermarks (landscape_id, version_id, document_id, projected_watermark) VALUES ($1, $2, 'doc', 7)`,
        [WS.landscapeId, WS.versionId])
      expect(await verdict()).toBe('healthy')
      await pool!.query(`INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ('late', $1, $2)`,
        [WS.landscapeId, WS.versionId])
      await pool!.query(`INSERT INTO automerge_storage (key, updated_at, arrival_seq) VALUES ('late/incremental/a', now() - interval '61 seconds', 8)`)
      expect(await verdict()).toBe('stale')
    })

    it('two chunks of one document: the newest decides, for the age and for the certificate', async () => {
      await projected(120, 'live')
      await stored('snapshot/a', 180, 6)
      await stored('incremental/a', 61, 7)
      expect(await verdict()).toBe('stale')
      await pool!.query(
        `INSERT INTO read_model_document_watermarks (landscape_id, version_id, document_id, projected_watermark) VALUES ($1, $2, 'doc', 6)`,
        [WS.landscapeId, WS.versionId])
      expect(await verdict()).toBe('stale')
    })

    it.each([
      ['another version of the landscape', { ...WS, versionId: 'version-neighbour' }],
      ['the same version id in another landscape', { ...WS, landscapeId: 'landscape-neighbour' }],
    ])('unprojected content makes its own workspace stale, not %s', async (_, neighbour) => {
      await projected(120, 'live')
      await stored('incremental/a', 61)
      await pool!.query(`INSERT INTO scopes (id, org_id, kind, landscape_id, version_id) VALUES ('scope-neighbour', $1, 'version', $2, $3)`,
        [ORG, neighbour.landscapeId, neighbour.versionId])
      const token = await beginReadModelProjection(pool!, neighbour, ORG, 'cold_build')
      await completeReadModelProjection(pool!, neighbour, token)
      await markReadModelProjectorAttached(pool!, neighbour, ORG, 'neighbour')
      // As old as the other's projection, or its youth would hide the mistake.
      await pool!.query(`UPDATE read_model_projection_state SET last_projected_at = now() - interval '120 seconds'`)
      const { workspaces, counts } = await getOrgReadModelHealth(pool!, ORG)
      expect(counts).toMatchObject({ stale: 1, healthy: 1 })
      expect(workspaces.filter((row) => row.status === 'stale')).toEqual([expect.objectContaining(WS)])
      expect(await getFleetReadModelStatusCounts(pool!)).toEqual(counts)
    })

    it('the metric reads storage for attached workspaces only', async () => {
      await projected(120, 'live')
      await stored('incremental/a', 61)
      const storageLoops = async (): Promise<number> => {
        let loops = 0
        const explaining = { query: async (sql: string, params?: unknown[]) => {
          const { rows } = await pool!.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params)
          const walk = (node: Record<string, unknown>): void => {
            if (node['Relation Name'] === 'automerge_storage') loops += Number(node['Actual Loops'])
            for (const child of (node.Plans ?? []) as Record<string, unknown>[]) walk(child)
          }
          walk(rows[0]['QUERY PLAN'][0].Plan)
          return { rows: [] }
        } } as unknown as Queryable
        await getFleetReadModelStatusCounts(explaining)
        return loops
      }
      expect(await storageLoops(), 'the control: an attached workspace is read').toBeGreaterThan(0)
      await markReadModelProjectorDetached(pool!, WS, 'live')
      expect(await storageLoops()).toBe(0)
    })

    describe('the attachment of a former owner', () => {
      const CELL = { cellId: 'cell-new', fencingToken: '7' }
      const lease = (cellId: string, token: number, released = false) => pool!.query(
        `INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at, released_at)
         VALUES ($1, $2, $3, $4, now() + interval '1 minute', CASE WHEN $5 THEN now() END)
         ON CONFLICT (landscape_id, version_id) DO UPDATE SET cell_id = $3, fencing_token = $4, released_at = EXCLUDED.released_at`,
        [WS.landscapeId, WS.versionId, cellId, token, released])

      it('is cleared under the lease, and under nothing less', async () => {
        await projected(120, 'dead')
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'no lease at all').toBe(false)
        await lease('cell-other', 7)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'another cell owns it').toBe(false)
        await lease('cell-new', 8)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'a newer token').toBe(false)
        await pool!.query('DELETE FROM sync_workspace_ownership')
        await pool!.query(`INSERT INTO versions (id, landscape_id, label) VALUES ('elsewhere', $1, 'Other')`, [WS.landscapeId])
        for (const [landscapeId, versionId] of [[WS.landscapeId, 'elsewhere'], ['elsewhere', WS.versionId]]) {
          await pool!.query(`INSERT INTO sync_workspace_ownership (landscape_id, version_id, cell_id, fencing_token, lease_observed_expires_at)
            VALUES ($1, $2, 'cell-new', 7, now() + interval '1 minute')`, [landscapeId, versionId])
        }
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'the lease of another workspace').toBe(false)
        await lease('cell-new', 7, true)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'a released lease').toBe(false)
        expect(await row()).toEqual(attachedTo('dead'))
        await lease('cell-new', 7)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL)).toBe(true)
        expect(await row()).toEqual(DETACHED)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL), 'nothing left to clear').toBe(false)
      })

      it('only for the workspace it was asked about', async () => {
        await projected(120, 'dead')
        await lease('cell-new', 7)
        for (const other of [{ ...WS, versionId: 'elsewhere' }, { ...WS, landscapeId: 'elsewhere' }]) {
          await markReadModelProjectorAttached(pool!, other, ORG, 'dead')
        }
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL)).toBe(true)
        const { rows } = await pool!.query('SELECT 1 FROM read_model_projection_state WHERE projector_attached')
        expect(rows).toHaveLength(2)
      })

      it('a projector that attaches between the read and the write stays attached', async () => {
        await projected(120, 'dead')
        await lease('cell-new', 7)
        let raced = false
        const racing = { query: async (sql: string, params?: unknown[]) => {
          const result = await pool!.query(sql, params)
          if (!raced) { raced = true; await markReadModelProjectorAttached(pool!, WS, ORG, 'live') }
          return result
        } } as unknown as Queryable
        expect(await detachProjectorOfFormerOwner(racing, WS, CELL)).toBe(false)
        expect(raced).toBe(true)
        expect(await row()).toEqual(attachedTo('live'))
      })

      it('an attachment that names nobody is cleared too', async () => {
        await projected(120, 'dead')
        await pool!.query('UPDATE read_model_projection_state SET projector_instance_id = NULL')
        await lease('cell-new', 7)
        expect(await detachProjectorOfFormerOwner(pool!, WS, CELL)).toBe(true)
      })
    })

    describe.skipIf(!process.env.TEST_REDIS_URL)('a real owner takes over (PostgreSQL and Redis)', () => {
      const client = createClient({ url: process.env.TEST_REDIS_URL })
      const base = `test:rc41:${randomBytes(8).toString('hex')}`
      let prefix = ''
      const running: SyncCellOwnershipCoordinator[] = []
      beforeAll(async () => { await client.connect() })
      beforeEach(() => { prefix = `${base}:${randomBytes(4).toString('hex')}` })
      afterEach(async () => { for (const cell of running.splice(0)) await cell.stop() })
      afterAll(async () => {
        const keys = await client.keys(`${base}:*`)
        if (keys.length > 0) await client.del(keys)
        await client.close()
      })

      async function cell(cellId: string, onAcquired?: () => void, onCreated?: (cell: SyncCellOwnershipCoordinator) => void): Promise<SyncCellOwnershipCoordinator> {
        const runtime = {
          configured: true,
          get ready() { return client.isReady },
          prefix,
          send<T>(args: string[]) { return client.sendCommand(args) as Promise<T> },
        } as unknown as RedisRuntime
        const started = new SyncCellOwnershipCoordinator(pool!, runtime, {
          enabled: true, cellId, advertiseUrl: null,
          leaseTtlMs: 60_000, renewIntervalMs: 25_000,
          partitionLeaseTtlMs: 30_000, partitionRenewIntervalMs: 10_000,
          leaseCommandTimeoutMs: 5_000, partitionProbeIntervalMs: 60_000,
          partitionWorker: false, versionCreationNotify: false,
          reconcileIntervalMs: 600_000, telemetryIntervalMs: 600_000, reconcilePassDeadlineMs: 300_000,
          concurrency: 4, admissionConcurrency: 4, partitionCount: 1, topologyGeneration: 'rc41',
        } as unknown as SyncCellOwnershipConfig)
        running.push(started)
        onCreated?.(started)
        if (onAcquired) started.onOwnershipAcquired(onAcquired)
        await started.start()
        return started
      }

      it('(2) attached by a dead server, content saved 3 ms after the projection: idle once a new owner has started', async () => {
        await projected(120, 'dead')
        await stored('incremental/a', 119.997)
        // Nobody owns it: it still says so.
        expect(await verdict()).toBe('stale')
        const owner = await cell('cell-new')
        expect(owner.owns(WS)).toBe(true)
        expect(await verdict()).toBe('idle')
        expect(await row()).toEqual(DETACHED)
        // The evidence stays in the org view: what is stored is newer than what was projected.
        const [listed] = (await getOrgReadModelHealth(pool!, ORG)).workspaces
        expect(Date.parse(listed.newestDurableWriteAt!)).toBeGreaterThan(Date.parse(listed.lastProjectedAt!))
      }, 60_000)

      it('clears before the workspace is owned: none of its own projectors can be attached yet', async () => {
        await projected(120, 'dead')
        const owned: boolean[] = []
        const real = pool!.query
        let owner: SyncCellOwnershipCoordinator | undefined
        pool!.query = function (this: pg.Pool, ...args: unknown[]) {
          const cleared = String(args[0]).includes('projector_instance_id IS NOT DISTINCT FROM')
          const answer = (real as (...a: unknown[]) => Promise<unknown>).apply(this, args)
          // Asked when the write is DONE, not when it is sent.
          return cleared ? answer.then((result) => { owned.push(owner!.owns(WS)); return result }) : answer
        } as typeof real
        try {
          await cell('cell-new', undefined, (created) => { owner = created })
        } finally {
          pool!.query = real
        }
        expect(owned).toEqual([false])
        expect(owner!.owns(WS)).toBe(true)
      }, 60_000)

      it('a live cell keeps its workspace when another starts; a dead one does not', async () => {
        const first = await cell('cell-a')
        await projected(120, 'projector-of-a')
        await stored('incremental/a', 61)
        const second = await cell('cell-b')
        await second.reconcileNow()
        expect(first.owns(WS)).toBe(true)
        expect(await row()).toEqual(attachedTo('projector-of-a'))
        expect(await verdict(), 'a real delay of a live server').toBe('stale')
        // Gone without its projector's detach, as after a SIGKILL.
        await first.stop()
        await second.reconcileNow()
        expect(second.owns(WS)).toBe(true)
        expect(await row()).toEqual(DETACHED)
      }, 60_000)

      it('an owner that reconciles, renews or repairs its lease keeps its own projector attached', async () => {
        const owner = await cell('cell-a')
        await projected(120, 'own')
        await owner.reconcileNow()
        await owner.renewNow()
        await pool!.query('DELETE FROM sync_workspace_ownership')
        await owner.reconcileNow()
        expect((await pool!.query('SELECT 1 FROM sync_workspace_ownership')).rows, 'repaired').toHaveLength(1)
        expect(await row()).toEqual(attachedTo('own'))
      }, 60_000)

      it('a workspace lease recovered in place keeps the projector attached', async () => {
        const owner = await cell('cell-a')
        await projected(120, 'own')
        // The recovery path of a cell with a partition worker; its heartbeat is simulated.
        const inside = owner as unknown as { partitionWorker: unknown }
        const observedAt = Date.now()
        inside.partitionWorker = { lastRenewStartedAt: () => observedAt }
        try {
          const owners = await client.keys(`${prefix}:sync-cell:owner:*`)
          expect(owners).toHaveLength(1)
          await client.del(owners)
          await owner.renewNow().catch(() => undefined)
          expect(owner.snapshot().workspaceLeaseRecoveryCount).toBe(1)
          expect(await row()).toEqual(attachedTo('own'))
        } finally {
          inside.partitionWorker = null
        }
      }, 60_000)

      it('an admission that a listener refuses leaves the attachment, and the alert, as they were', async () => {
        const owner = await cell('cell-new')
        await owner.stop()
        await projected(120, 'dead')
        await stored('incremental/a', 61)
        const refused = await cell('cell-refused', () => { throw new Error('rc41 refused') })
        expect(refused.owns(WS)).toBe(false)
        expect(await row()).toEqual(attachedTo('dead'))
        expect(await verdict()).toBe('stale')
      }, 60_000)

      it('a detach that fails refuses nothing, is counted, and leaves the alert on', async () => {
        await projected(120, 'dead')
        await stored('incremental/a', 61)
        await pool!.query(`CREATE FUNCTION rc41_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'rc41'; END $$`)
        await pool!.query(`CREATE TRIGGER rc41_refuse BEFORE UPDATE OF projector_attached ON read_model_projection_state
          FOR EACH ROW EXECUTE FUNCTION rc41_refuse()`)
        try {
          const owner = await cell('cell-new')
          expect(owner.owns(WS)).toBe(true)
          expect(owner.snapshot().errorCount).toBe(1)
          expect(await verdict()).toBe('stale')
        } finally {
          await pool!.query('DROP FUNCTION rc41_refuse CASCADE')
        }
      }, 60_000)
    })
  })
})
