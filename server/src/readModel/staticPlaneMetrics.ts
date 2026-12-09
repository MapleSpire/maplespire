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
 * the static-plane checks and alerts — the static plane's FLEET facts for `/metrics`, read from the
 * database at scrape time: the size of the registry write heads and the age
 * of the static projection backlog.
 *
 * Fleet facts, not per-cell ones: every cell reads the same rows and reports
 * the same value, so a rule aggregates with `max()`, never `sum()` (the
 * `maplespire_read_model_workspaces` precedent). Read from SQL rather than
 * from a projector's memory because the fault each one watches for is a
 * projector that stopped: an in-memory gauge would stop with it.
 *
 * Two aggregates per scrape over the static plane only, no document resolved:
 * the heads reached per static workspace through the allow-list's
 * (landscape_id, version_id, kind, …) index and the membership primary key,
 * the backlog through the pending-queue partial index. Their cost on a large
 * fleet is NOT measured, and they run on the
 * primary pool with no statement timeout, like `fleetDefectSummary`. A database that predates a table (42P01) answers NaN, never 0: a
 * zero would read as "healthy" for a question nobody could ask.
 */

import type { Queryable } from './types.js'
import type { MetricSample } from '../runtime/metrics.js'
import { registryHeadCeiling } from './registryFold.js'

export interface StaticPlaneFleetFacts {
  /** The most diagrams any CURRENT registry write head holds, as projected
   * (live `registry_shard_diagram` memberships); 0 when there is none. */
  registryHeadDiagramsMax: number
  /** CURRENT registry write heads holding more diagrams than the ceiling. */
  registryHeadsOverCeiling: number
  /** Static queue rows with a revision not yet projected. */
  pendingDocuments: number
  /** Seconds since the last write of the OLDEST still-unprojected static
   * document (`enqueued_at` is restamped by every write); NaN when none. */
  oldestPendingSeconds: number
}

const isMissingRelation = (error: unknown) => (error as { code?: string }).code === '42P01'

/**
 * "Current" head: a writable registry shard (`registry-shard`) of a static
 * workspace that no PUBLISHED server rotation has retired. Rotated heads are
 * not judged (the fsck rule): an older build may have overfilled one before
 * its rotation, and it is projected, not lost. A client-created duplicate
 * head of an older root (revue C3) is never rotated, so it is counted.
 */
export async function gatherStaticPlaneFleetFacts(
  db: Queryable,
  ceiling: number = registryHeadCeiling(),
): Promise<StaticPlaneFleetFacts> {
  let registryHeadDiagramsMax = Number.NaN
  let registryHeadsOverCeiling = Number.NaN
  try {
    const { rows } = await db.query<{ max_entries: string | number; over: string | number }>(
      `SELECT COALESCE(max(heads.entries), 0) AS max_entries,
              count(*) FILTER (WHERE heads.entries > $1) AS over
         FROM (
           -- DRIVEN FROM THE WORKSPACES (durability lens N1): the allow-list is
           -- reached by (landscape_id, version_id, kind), the prefix of
           -- idx_read_model_static_documents_entity, never by a scan of every
           -- DiagramDoc row of the fleet for its kind.
           SELECT allow.landscape_id, allow.version_id, allow.document_id,
                  count(membership.entity_id) AS entries
             FROM read_model_static_workspaces workspace
             JOIN read_model_static_documents allow
               ON allow.landscape_id = workspace.landscape_id AND allow.version_id = workspace.version_id
              AND allow.kind = 'registry-shard'
             LEFT JOIN read_model_static_membership_deltas membership
               ON membership.landscape_id = allow.landscape_id AND membership.version_id = allow.version_id
              AND membership.membership_kind = 'registry_shard_diagram'
              AND membership.owner_id = allow.document_id AND NOT membership.tombstone
            WHERE NOT EXISTS (
                SELECT 1 FROM read_model_registry_head_rotations rotation
                 WHERE rotation.landscape_id = allow.landscape_id AND rotation.version_id = allow.version_id
                   AND rotation.old_document_id = allow.document_id AND rotation.status = 'published')
            GROUP BY allow.landscape_id, allow.version_id, allow.document_id
         ) heads`,
      [ceiling],
    )
    registryHeadDiagramsMax = Number(rows[0]?.max_entries ?? 0)
    registryHeadsOverCeiling = Number(rows[0]?.over ?? 0)
  } catch (error) {
    if (!isMissingRelation(error)) throw error
  }

  let pendingDocuments = Number.NaN
  let oldestPendingSeconds = Number.NaN
  try {
    const { rows } = await db.query<{ pending: string | number; oldest_s: string | number | null }>(
      `SELECT count(*) AS pending,
              EXTRACT(EPOCH FROM (now() - min(queue.enqueued_at))) AS oldest_s
         FROM read_model_static_document_queue queue
         JOIN read_model_static_workspaces workspace
           ON workspace.landscape_id = queue.landscape_id AND workspace.version_id = queue.version_id
        WHERE queue.revision > queue.projected_revision
          -- Only a document still ALLOW-LISTED is owed a pass (both lenses):
          -- a re-seed or a demotion drops allow-list rows and keeps the queue
          -- (no foreign key), and such a row would pin the age for ever.
          AND EXISTS (SELECT 1 FROM read_model_static_documents allow
                       WHERE allow.landscape_id = queue.landscape_id AND allow.version_id = queue.version_id
                         AND allow.document_id = queue.document_id)`,
    )
    pendingDocuments = Number(rows[0]?.pending ?? 0)
    const oldest = rows[0]?.oldest_s
    oldestPendingSeconds = oldest === null || oldest === undefined ? Number.NaN : Math.max(0, Number(oldest))
  } catch (error) {
    if (!isMissingRelation(error)) throw error
  }

  return { registryHeadDiagramsMax, registryHeadsOverCeiling, pendingDocuments, oldestPendingSeconds }
}

/** The `/metrics` samples of {@link gatherStaticPlaneFleetFacts}. Pure. */
export function staticPlaneFleetMetricSamples(facts: StaticPlaneFleetFacts): MetricSample[] {
  return [
    {
      name: 'maplespire_read_model_static_registry_head_diagrams_max',
      help: 'Most diagrams any current static registry write head holds, as projected (fleet fact: aggregate with max()). The server rotates a head at AM_REGISTRY_HEAD_CEILING; NaN when the tables could not be read.',
      type: 'gauge',
      values: [{ value: facts.registryHeadDiagramsMax }],
    },
    {
      name: 'maplespire_read_model_static_registry_heads_over_ceiling',
      help: 'Current static registry write heads holding more diagrams than AM_REGISTRY_HEAD_CEILING as this cell reads it: the server-side rotation is not running for them (fsck registry-head-bounded). Fleet fact: aggregate with max().',
      type: 'gauge',
      values: [{ value: facts.registryHeadsOverCeiling }],
    },
    {
      name: 'maplespire_read_model_static_queue_pending_documents',
      help: 'Static documents with a saved revision not yet projected (read_model_static_document_queue). Fleet fact: aggregate with max().',
      type: 'gauge',
      values: [{ value: facts.pendingDocuments }],
    },
    {
      name: 'maplespire_read_model_static_queue_oldest_pending_seconds',
      help: 'Seconds since the last write of the oldest static document still waiting for its projection (enqueued_at is restamped by every write, so a document written continuously reads young). NaN when nothing is pending. Fleet fact: aggregate with max().',
      type: 'gauge',
      values: [{ value: facts.oldestPendingSeconds }],
    },
  ]
}
