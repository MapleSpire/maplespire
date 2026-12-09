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
 * the operator's dashboard RECOMMENDS a summary promotion
 * past observed, cited thresholds — and never applies it (« le régime est
 * recommandé au tableau de bord, jamais appliqué par le contrôleur » ;
 * the regime is the client's boot contract, never automatic). Nothing in this
 * module writes; the route that serves it is a GET, and the page offers no
 * button that promotes.
 *
 * ── THE THRESHOLDS, AND WHERE EACH ONE WAS OBSERVED ──
 *
 * Each is a size at which a MEASURED cost of the ordinary regime was recorded
 * above its target, never an extrapolation:
 *
 *  - {@link PROMOTION_THRESHOLDS}.diagrams = 3 000. The hydrating docScope walk
 *    of an ordinary workspace was measured at 48 463–57 183 ms for 3 000
 *    diagrams (3 023 documents), linear at ~17 ms per diagram between 900 and
 *    3 000 (2026-08-12).
 *    That walk is paid at boot, at takeover and after eviction; under the
 *    summary contract it skips the registry (`promoteSummaryWorkspace.ts`
 *    header).
 *  - {@link PROMOTION_THRESHOLDS}.objects = 12 000. At 12 000 ordinary objects
 *    the read model's freshness after a takeover was measured at
 *    3 919–4 062 ms, above the 3 s
 *    orientation mark kept for the operator, whose summary promotion is the
 *    named remedy. That decision's own reserve is carried into the
 *    recommendation text: that remedy was never measured on a takeover.
 *
 * Below both, no recommendation: « pour un petit espace le gain est
 * négligeable », and a promotion is a
 * boot-contract change with its own costs (no fork of the static baseline
 * before the summary version copy, the demotion's re-exposure of the client walls).
 *
 * ── THE INPUT ──
 *
 * `ro_workspace_stats`, the read model's per-workspace counters. They are
 * incremental and not reconciled, so the figure is
 * an indication for a human, not a gate — which is all a recommendation is.
 * A workspace with no stats row is `unmeasured`, never "small".
 */

import type { Queryable } from '../readModel/types.js'

export interface RegimeThreshold {
  /** The size at or above which the recommendation fires. */
  value: number
  /** What was measured at that size, in one line. */
  observed: string
  /** The path (and section) of the measurement. */
  source: string
}

export const PROMOTION_THRESHOLDS: Readonly<{ diagrams: RegimeThreshold; objects: RegimeThreshold }> = Object.freeze({
  diagrams: Object.freeze({
    value: 3_000,
    observed: 'hydrating docScope walk 48 463–57 183 ms at 3 000 diagrams (~17 ms per diagram, linear from 900)',
    source: 'scale measurement of the hydrating docScope walk (2026-08-12)',
  }),
  objects: Object.freeze({
    value: 12_000,
    observed: 'read-model freshness after takeover 3 919–4 062 ms at 12 000 objects, above the 3 s orientation mark',
    source: 'capacity bench on three native cells',
  }),
})

/** The owner decision's reserve, carried verbatim in meaning into every objects-based reason. */
export const OBJECTS_REMEDY_RESERVE = 'Reserve: the summary remedy was never measured on a takeover'

export type WorkspaceRegime = 'ordinary' | 'summary'

export interface RegimeFacts {
  regime: WorkspaceRegime
  /** Null when the workspace has no `ro_workspace_stats` row. */
  diagramCount: number | null
  objectCount: number | null
}

export interface RegimeReason {
  metric: 'diagrams' | 'objects'
  count: number
  threshold: number
  observed: string
  source: string
  reserve?: string
}

export type RegimeRecommendation =
  | { kind: 'already-summary' }
  | { kind: 'unmeasured' }
  | { kind: 'none' }
  | { kind: 'recommend-promotion'; reasons: RegimeReason[] }

/** Pure: the recommendation for one workspace. Never more than a word to a human. */
export function recommendRegime(facts: RegimeFacts): RegimeRecommendation {
  if (facts.regime === 'summary') return { kind: 'already-summary' }
  if (facts.diagramCount === null || facts.objectCount === null) return { kind: 'unmeasured' }
  const reasons: RegimeReason[] = []
  if (facts.diagramCount >= PROMOTION_THRESHOLDS.diagrams.value) {
    reasons.push({
      metric: 'diagrams',
      count: facts.diagramCount,
      threshold: PROMOTION_THRESHOLDS.diagrams.value,
      observed: PROMOTION_THRESHOLDS.diagrams.observed,
      source: PROMOTION_THRESHOLDS.diagrams.source,
    })
  }
  if (facts.objectCount >= PROMOTION_THRESHOLDS.objects.value) {
    reasons.push({
      metric: 'objects',
      count: facts.objectCount,
      threshold: PROMOTION_THRESHOLDS.objects.value,
      observed: PROMOTION_THRESHOLDS.objects.observed,
      source: PROMOTION_THRESHOLDS.objects.source,
      reserve: OBJECTS_REMEDY_RESERVE,
    })
  }
  return reasons.length > 0 ? { kind: 'recommend-promotion', reasons } : { kind: 'none' }
}

export interface WorkspaceRegimeRow {
  landscapeId: string
  versionId: string
  landscapeName: string
  versionLabel: string
  orgId: string | null
  regime: WorkspaceRegime
  /** `read_model_static_workspaces.source` (`promoted`, a fixture, a sparse draft…), null when ordinary. */
  staticSource: string | null
  diagramCount: number | null
  objectCount: number | null
  connectionCount: number | null
  statsUpdatedAt: string | null
  recommendation: RegimeRecommendation
}

/** At most this many workspaces per answer — the page is a list for a human. */
export const REGIME_LIST_LIMIT = 500

const toCount = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))

/**
 * Every ACTIVE editable version (drafts and preparing copies excluded), its
 * regime and its recommendation; recommended workspaces first, then by size.
 * Read-only: three tables, one query.
 */
export async function listWorkspaceRegimes(db: Queryable, limit = REGIME_LIST_LIMIT): Promise<{
  thresholds: typeof PROMOTION_THRESHOLDS
  workspaces: WorkspaceRegimeRow[]
  truncated: boolean
}> {
  const { rows } = await db.query<{
    landscape_id: string
    version_id: string
    landscape_name: string
    version_label: string
    org_id: string | null
    static_source: string | null
    diagram_count: string | null
    object_count: string | null
    connection_count: string | null
    stats_updated_at: Date | null
  }>(
    `SELECT v.landscape_id, v.id AS version_id, l.name AS landscape_name, v.label AS version_label, l.org_id,
            sw.source AS static_source,
            s.diagram_count, s.object_count, s.connection_count, s.updated_at AS stats_updated_at
       FROM versions v
       JOIN landscapes l ON l.id = v.landscape_id
       LEFT JOIN ro_workspace_stats s ON s.landscape_id = v.landscape_id AND s.version_id = v.id
       LEFT JOIN read_model_static_workspaces sw ON sw.landscape_id = v.landscape_id AND sw.version_id = v.id
      WHERE v.kind = 'version' AND v.status = 'active'
      ORDER BY COALESCE(s.object_count, 0) DESC, v.landscape_id, v.id
      LIMIT $1`,
    [limit + 1],
  )
  const workspaces = rows.slice(0, limit).map((row): WorkspaceRegimeRow => {
    const regime: WorkspaceRegime = row.static_source ? 'summary' : 'ordinary'
    const diagramCount = toCount(row.diagram_count)
    const objectCount = toCount(row.object_count)
    return {
      landscapeId: row.landscape_id,
      versionId: row.version_id,
      landscapeName: row.landscape_name,
      versionLabel: row.version_label,
      orgId: row.org_id,
      regime,
      staticSource: row.static_source,
      diagramCount,
      objectCount,
      connectionCount: toCount(row.connection_count),
      statsUpdatedAt: row.stats_updated_at ? new Date(row.stats_updated_at).toISOString() : null,
      recommendation: recommendRegime({ regime, diagramCount, objectCount }),
    }
  })
  const rank = (row: WorkspaceRegimeRow) => (row.recommendation.kind === 'recommend-promotion' ? 0 : 1)
  workspaces.sort((a, b) => rank(a) - rank(b))
  return { thresholds: PROMOTION_THRESHOLDS, workspaces, truncated: rows.length > limit }
}
