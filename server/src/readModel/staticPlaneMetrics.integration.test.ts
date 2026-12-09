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

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { gatherStaticPlaneFleetFacts } from './staticPlaneMetrics.js'
import { asLegacyStaticOrphan } from '../testing/legacyStaticOrphan.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

/**
 * the two fleet aggregates behind the static plane alerts, against
 * the real schema. A faulty corpus each way: a current head above the
 * ceiling (and a ROTATED one far above it, which must not count), and a
 * pending queue row of a static workspace (and an older one of a workspace
 * that is no longer static, which must not count).
 */
describe.skipIf(!TEST_DATABASE_URL)('static plane fleet metrics (live Postgres)', () => {
  let db: import('../testing/isolatedSchema.js').IsolatedSchemaDb

  beforeAll(async () => {
    const { createIsolatedSchemaDb } = await import('../testing/isolatedSchema.js')
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'static_plane_metrics')
    const { ensureReadModelSchema } = await import('./schema.js')
    await ensureReadModelSchema(db.pool)
  })

  afterAll(async () => { await db?.teardown() })

  const allow = (landscapeId: string, documentId: string, kind: string) => db.pool.query(
    `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ($1, 'V', $2, $3)`,
    [landscapeId, documentId, kind],
  )
  const member = (landscapeId: string, ownerId: string, entityId: string, tombstone = false) => db.pool.query(
    `INSERT INTO read_model_static_membership_deltas
       (landscape_id, version_id, membership_kind, owner_id, entity_id, tombstone, generation)
     VALUES ($1, 'V', 'registry_shard_diagram', $2, $3, $4, 1)`,
    [landscapeId, ownerId, entityId, tombstone],
  )

  it('an empty plane: nothing over, nothing pending, and the age is NaN — never 0', async () => {
    const facts = await gatherStaticPlaneFleetFacts(db.pool, 2)
    expect(facts).toEqual({
      registryHeadDiagramsMax: 0, registryHeadsOverCeiling: 0, pendingDocuments: 0, oldestPendingSeconds: Number.NaN,
    })
  })

  it('a CURRENT head above the ceiling counts; a rotated one does not; tombstones and the baseline do not', async () => {
    await db.pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ('L1', 'V', 'promoted')`)
    await allow('L1', 'head-old', 'registry-shard')
    await allow('L1', 'head-now', 'registry-shard')
    await allow('L1', 'base', 'registry')
    await db.pool.query(
      `INSERT INTO read_model_registry_head_rotations (landscape_id, version_id, old_document_id, new_document_id, new_url, status)
       VALUES ('L1', 'V', 'head-old', 'head-now', 'automerge:head-now', 'published')`,
    )
    for (const id of ['a', 'b', 'c', 'd', 'e']) await member('L1', 'head-old', id)
    for (const id of ['f', 'g', 'h']) await member('L1', 'head-now', id)
    await member('L1', 'head-now', 'gone', true)
    for (const id of ['x', 'y', 'z', 'w']) await member('L1', 'base', id)

    const over = await gatherStaticPlaneFleetFacts(db.pool, 2)
    expect(over.registryHeadDiagramsMax).toBe(3)
    expect(over.registryHeadsOverCeiling).toBe(1)
    // AT the ceiling is not over it (the fsck rule: `count > ceiling`).
    expect((await gatherStaticPlaneFleetFacts(db.pool, 3)).registryHeadsOverCeiling).toBe(0)
    // A rotation that is only ADMITTED has not retired the old head yet.
    await db.pool.query(`UPDATE read_model_registry_head_rotations SET status = 'admitted' WHERE old_document_id = 'head-old'`)
    expect((await gatherStaticPlaneFleetFacts(db.pool, 3)).registryHeadDiagramsMax).toBe(5)
    await db.pool.query(`UPDATE read_model_registry_head_rotations SET status = 'published' WHERE old_document_id = 'head-old'`)
  })

  it('the oldest pending static document, and only of a STATIC workspace', async () => {
    await db.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
       VALUES ('L1', 'V', 'slow', 3, 2, now() - interval '20 minutes'),
              ('L1', 'V', 'done', 4, 4, now() - interval '90 minutes'),
              ('L-demoted', 'V', 'left-over', 2, 1, now() - interval '5 hours')`,
    )
    // Not allow-listed (a re-seed or a demotion dropped its row): not owed.
    await allow('L1', 'slow', 'diagram')
    await allow('L1', 'slower', 'diagram')
    await db.pool.query(
      `INSERT INTO read_model_static_document_queue (landscape_id, version_id, document_id, revision, projected_revision, enqueued_at)
       VALUES ('L1', 'V', 'stranded', 2, 1, now() - interval '9 hours'),
              ('L1', 'V', 'slower', 2, 1, now() - interval '40 minutes')`,
    )
    // A LEGACY allow-list orphan (its workspace row gone; the foreign key is
    // NOT VALID, so such rows survive): no static projector serves it.
    await asLegacyStaticOrphan(db.pool, () => allow('L-demoted', 'left-over', 'diagram'))
    const facts = await gatherStaticPlaneFleetFacts(db.pool, 3)
    expect(facts.pendingDocuments).toBe(2)
    // The OLDEST of the owed ones (min, not max).
    expect(facts.oldestPendingSeconds).toBeGreaterThanOrEqual(2_400)
    expect(facts.oldestPendingSeconds).toBeLessThan(2_700)
  })
})
