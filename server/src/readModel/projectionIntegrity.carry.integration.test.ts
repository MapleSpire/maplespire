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
 * the two seal writers that are not a publish's stamp, on a real
 * PostgreSQL —
 *
 *  - `carryContentDigestsInTransaction`: a write that moves the generation
 *    INSIDE its own transaction (the static C4 repair, the retired-diagram
 *    removal) carries every seal dated at the generation it read, with the
 *    recorded id delta, whether the advance moved `projected_generation`
 *    (caught up) or not (a publish begun and not committed); a seal already
 *    stale stays stale;
 *  - `sealContentDigestsAtGeneration`: the cold build's seal lands only on a
 *    row still exactly at the generation it compared.
 *
 * And the group and diagram writers now RECORD (the static plane writes them
 * by delta): `upsertGroups` / `deleteGroups` / `upsertDiagrams` /
 * `deleteDiagrams` move the seal by exactly the ids that entered and left.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { ensureReadModelSchema } from './schema.js'
import { advanceReadModelGenerationWithinTransaction, beginReadModelProjection } from './health.js'
import { withReadModelProjectionTransaction } from './projectionTransaction.js'
import { digestOfIds, IdSetDeltaRecorder, withIdSetDeltaRecorder } from './contentDigest.js'
import {
  carryContentDigestsInTransaction,
  sealContentDigestsAtGeneration,
  verifyWorkspaceIntegrity,
} from './projectionIntegrity.js'
import { deleteDiagrams, deleteGroups, upsertDiagrams, upsertGroups, type WorkspaceKey } from './projector.js'
import type { Queryable } from './types.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const WS: WorkspaceKey = { landscapeId: 'ls-carry', versionId: 'v1' }

describe.skipIf(!CONNECTION)('T-SUM-3 — seals carried through in-transaction advances, and the cold build seal (Postgres)', () => {
  let database: IsolatedSchemaDb

  beforeAll(async () => {
    database = await createIsolatedSchemaDb(CONNECTION!, 'integrity_carry')
    await ensureReadModelSchema(database.pool)
  })
  afterAll(async () => { await database?.teardown() })

  beforeEach(async () => {
    for (const table of ['ro_diagrams', 'ro_groups', 'ro_diagram_summaries', 'ro_workspace_stats', 'read_model_projection_state']) {
      await database.pool.query(`DELETE FROM ${table} WHERE landscape_id = $1`, [WS.landscapeId])
    }
    await upsertDiagrams(database.pool, WS, null, [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }] as never)
    await upsertGroups(database.pool, WS, null, [{ id: 'g1', name: 'G' }] as never)
    await database.pool.query(
      `INSERT INTO read_model_projection_state (landscape_id, version_id, observed_generation, projected_generation, content_digest)
       VALUES ($1, $2, 5, 5, $3::jsonb)`,
      [WS.landscapeId, WS.versionId, JSON.stringify({
        object: { ...digestOfIds([]), g: 5 },
        connection: { ...digestOfIds([]), g: 5 },
        group: { ...digestOfIds(['g1']), g: 5 },
        diagram: { ...digestOfIds(['d1', 'd2', 'd3']), g: 5 },
      })],
    )
  })

  /** What `withCarriedSeals` (staticDeltaProjector.ts) does, by hand. */
  async function advanceWith(write: (tx: Queryable) => Promise<void>): Promise<void> {
    await withReadModelProjectionTransaction(database.pool, WS, 'ordinary', async (tx) => {
      const { rows } = await tx.query<{ projected_generation: string }>(
        `SELECT projected_generation::text AS projected_generation FROM read_model_projection_state
          WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
      const recorder = new IdSetDeltaRecorder()
      await withIdSetDeltaRecorder(tx, recorder, async () => {
        await write(tx)
        await advanceReadModelGenerationWithinTransaction(tx, WS, null)
      })
      expect(await carryContentDigestsInTransaction(tx, WS, Number(rows[0]!.projected_generation), recorder.deltasByKind()))
        .toBe(true)
    })
  }

  it('caught up: the seals move to the new generation with the removed diagram XORed out', async () => {
    await advanceWith((tx) => deleteDiagrams(tx, WS, ['d2', 'never-there']).then(() => undefined))
    const report = await verifyWorkspaceIntegrity(database.pool, WS)
    expect(report.projectedGeneration).toBe(6)
    expect(report.outcome, report.summary).toBe('verified')
    expect(report.verdicts.find((verdict) => verdict.kind === 'diagram')?.expected).toEqual({ ...digestOfIds(['d1', 'd3']), g: 6 })
  })

  it('behind (a publish begun, not committed): the generation stays, the seal keeps its date WITH the delta', async () => {
    await beginReadModelProjection(database.pool, WS, null, 'registry') // observed 6, projected 5
    await advanceWith(async (tx) => {
      await deleteDiagrams(tx, WS, ['d1'])
      await upsertGroups(tx, WS, null, [{ id: 'g2', name: 'G2' }] as never)
    })
    const report = await verifyWorkspaceIntegrity(database.pool, WS)
    expect(report.projectedGeneration).toBe(5)
    expect(report.outcome, report.summary).toBe('verified')
    expect(report.verdicts.find((verdict) => verdict.kind === 'diagram')?.expected).toEqual({ ...digestOfIds(['d2', 'd3']), g: 5 })
    expect(report.verdicts.find((verdict) => verdict.kind === 'group')?.expected).toEqual({ ...digestOfIds(['g1', 'g2']), g: 5 })
  })

  it('a seal already stale stays stale (never re-dated onto rows it does not describe)', async () => {
    await database.pool.query(
      `UPDATE read_model_projection_state SET observed_generation = 9, projected_generation = 9
        WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    await advanceWith((tx) => deleteGroups(tx, WS, ['g1']))
    const report = await verifyWorkspaceIntegrity(database.pool, WS)
    expect(report.projectedGeneration).toBe(10)
    expect(report.outcome).toBe('not-verifiable')
    expect(report.verdicts.every((verdict) => verdict.expected?.g === 5)).toBe(true)
  })

  it('the cold build seal lands only on a row still exactly at its generation', async () => {
    const digests = { diagram: digestOfIds(['d1', 'd2', 'd3']), group: digestOfIds(['g1']) }
    const seal = (generation: number) => withReadModelProjectionTransaction(database.pool, WS, 'ordinary', (tx) =>
      sealContentDigestsAtGeneration(tx, WS, generation, digests, []))
    expect(await seal(4), 'a generation the row has left').toBe(false)
    await beginReadModelProjection(database.pool, WS, null, 'registry') // observed 6, projected 5
    expect(await seal(5), 'a projection in flight').toBe(false)
    await database.pool.query(
      `UPDATE read_model_projection_state SET observed_generation = 5, content_digest = NULL, defect_count = NULL
        WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])
    expect(await seal(5)).toBe(true)
    const report = await verifyWorkspaceIntegrity(database.pool, WS)
    expect(report.verdicts.filter((verdict) => verdict.outcome === 'match').map((verdict) => verdict.kind)).toEqual(['group', 'diagram'])
    expect(report.defectCount, 'the full extraction examined the workspace').toBe(0)
  })
})
