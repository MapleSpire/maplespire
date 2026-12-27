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
 * The open incidents of `read_model_incomplete_documents`, counted by
 * state for /metrics. A fleet fact, like the stuck epoch rows
 * (`epochStuckRows.ts`, which carries the reasons for the statement timeout,
 * the client deadline and NaN): every cell reads the same table, so read it
 * with max(). Which workspace and which document are in the log line
 * (`read_model.stored_document_incomplete`), never in a label.
 *
 * Only versions that still exist: deleting one does not delete its incidents.
 */

import type { MetricSample } from '../runtime/metrics.js'
import { queryWithStatementTimeout } from './epochStuckRows.js'
import type { IncidentState } from './incompleteDocumentStore.js'
import type { Queryable } from './types.js'

const SAMPLE_TIMEOUT_MS = 5_000
const STATES: readonly IncidentState[] = ['blocking', 'accepted', 'observed']

export const OPEN_INCIDENTS_SQL = `SELECT incident.state, count(*)::int AS total
  FROM read_model_incomplete_documents incident
  WHERE incident.resolved_at IS NULL
    AND EXISTS (SELECT 1 FROM versions v WHERE v.landscape_id = incident.landscape_id AND v.id = incident.version_id)
  GROUP BY incident.state`

/** What the gauge counts, by name: `unblockIncompleteDocumentMain.js --list`,
 * the command the alerts carry. */
export async function listOpenIncidents(db: Queryable): Promise<Array<{ landscapeId: string; versionId: string; documentId: string; role: string; state: IncidentState }>> {
  const { rows } = await db.query<{ landscapeId: string; versionId: string; documentId: string; role: string; state: IncidentState }>(
    `SELECT incident.landscape_id AS "landscapeId", incident.version_id AS "versionId", incident.document_id AS "documentId", incident.role, incident.state
     FROM read_model_incomplete_documents incident
     JOIN versions v ON v.landscape_id = incident.landscape_id AND v.id = incident.version_id
     WHERE incident.resolved_at IS NULL
     ORDER BY incident.state, incident.document_id`)
  return rows
}

export class IncompleteDocumentSampler {
  private counts: Record<IncidentState, number> | null = null
  private failures = 0
  private running = false

  constructor(private readonly db: Parameters<typeof queryWithStatementTimeout>[0]) {}

  /** Never rejects; one at a time. Until it answers, and after a failure, the
   * gauge reads NaN: unknown, not zero. */
  async sample(): Promise<void> {
    if (this.running) { this.counts = null; return }
    this.running = true
    try {
      const { rows } = await queryWithStatementTimeout<{ state: IncidentState; total: number }>(this.db, OPEN_INCIDENTS_SQL, [], SAMPLE_TIMEOUT_MS)
      const counts = { blocking: 0, accepted: 0, observed: 0 }
      for (const { state, total } of rows) counts[state] = Number(total)
      this.counts = counts
    } catch (error) {
      this.counts = null
      this.failures += 1
      console.warn('[read-model] the incomplete-document sample failed; the gauge reads NaN until the next one', error)
    } finally {
      this.running = false
    }
  }

  samples(): MetricSample[] {
    return [
      {
        name: 'maplespire_read_model_incomplete_documents',
        help: 'Stored documents known incomplete, fleet-wide: blocking (their workspace answers 503), accepted (served on an administrator\'s word, never compacted), observed (nothing is refused for them). Every cell reads the same table: aggregate with max(). NaN when unknown.',
        type: 'gauge',
        values: STATES.map((state) => ({ labels: { state }, value: this.counts?.[state] ?? Number.NaN })),
      },
      {
        name: 'maplespire_read_model_incomplete_documents_sample_failures_total',
        help: 'Samples of the incomplete-document incidents that failed.',
        type: 'counter',
        values: [{ value: this.failures }],
      },
    ]
  }
}

let processSampler: IncompleteDocumentSampler | null = null

export function startIncompleteDocumentSampler(db: ConstructorParameters<typeof IncompleteDocumentSampler>[0], intervalMs: number): () => void {
  const sampler = processSampler = new IncompleteDocumentSampler(db)
  void sampler.sample()
  const timer = setInterval(() => void sampler.sample(), intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

export function incompleteDocumentMetricSamples(): MetricSample[] {
  return processSampler?.samples() ?? []
}
