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

import { createHash, randomUUID } from 'node:crypto'
import type { Queryable } from '../readModel/types.js'
import type { WorkspaceKey } from '../rbac/docScope.js'

/**
 * `model_import_jobs`: one row per server-side DSL import.
 *
 * GLOBAL (`db/tableHomes.json`): keyed by version with a foreign key to
 * `versions`, like `summary_birth_requests`, and never written in the same
 * transaction as a workspace table.
 *
 * Concurrency: at most ONE pending job per workspace, by the partial unique
 * index — in the database, so it holds across cells.
 * Fencing: every write a RUN makes (its plan, its progress, its finish) is
 * fenced on the `generation` its claim returned and on `claimed_by`, so a run
 * whose lease lapsed and was taken over cannot overwrite the newer run's row.
 */

export const MODEL_IMPORT_FORMAT = 'structurizr-dsl'
/** `structurizr-json` is written by the Git sync only (`gitSync/`): the route takes DSL. */
export type ModelImportFormat = typeof MODEL_IMPORT_FORMAT | 'structurizr-json'
/** The route's ceiling on a source. */
export const MODEL_IMPORT_MAX_SOURCE_BYTES = 2 * 1024 * 1024

export type ModelImportState = 'pending' | 'applied' | 'failed'
export type ModelImportPhase = 'queued' | 'parsing' | 'layout' | 'writing' | 'projecting' | 'done'

export interface ModelImportProgress {
  done: number
  total: number
  step?: string
}

/** What a reader is shown: never the source, never the plan. */
export interface ModelImportJobView {
  id: string
  landscapeId: string
  versionId: string
  state: ModelImportState
  phase: ModelImportPhase
  progress: ModelImportProgress | null
  requestedBy: string
  requestedAt: string
  completedAt: string | null
  lastError: string | null
  attempts: number
  outcome: Record<string, unknown> | null
}

export interface ModelImportClaim {
  id: string
  workspace: WorkspaceKey
  generation: string
  runs: number
  attempts: number
  format: ModelImportFormat
  source: string
  plan: unknown | null
  /** `structurizr-json`: what the workspace had already, by id in the source (`gitSync/`). */
  known?: Record<string, string> | null
  /** Set when an earlier run finished the write: this run only waits for
   *  the projection and finishes. */
  written: { mode: string; documents: number } | null
  requestedBy: string
  /** Milliseconds since the first claim, by the database's clock. */
  firstClaimAgeMs: number
}

export async function ensureModelImportSchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS model_import_jobs (
      id                 TEXT PRIMARY KEY,
      version_id         TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      landscape_id       TEXT NOT NULL,
      requested_by       TEXT NOT NULL,
      requested_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      client_request_id  TEXT NOT NULL,
      format             TEXT NOT NULL,
      source             TEXT NOT NULL,
      source_sha256      TEXT NOT NULL,
      state              TEXT NOT NULL DEFAULT 'pending'
                           CHECK (state IN ('pending', 'applied', 'failed')),
      phase              TEXT NOT NULL DEFAULT 'queued',
      progress           JSONB,
      plan               JSONB,
      claimed_by         TEXT,
      claimed_until      TIMESTAMPTZ,
      generation         BIGINT NOT NULL DEFAULT 0,
      runs               INTEGER NOT NULL DEFAULT 0,
      attempts           INTEGER NOT NULL DEFAULT 0,
      first_claimed_at   TIMESTAMPTZ,
      last_error         TEXT,
      outcome            JSONB,
      completed_at       TIMESTAMPTZ,
      written            JSONB,
      known              JSONB
    )
  `)
  // `written`: set once the write finished (fenced), so a resumed run goes
  // straight to the projection wait instead of writing the plan again over
  // edits made since.
  await db.query('ALTER TABLE model_import_jobs ADD COLUMN IF NOT EXISTS written JSONB, ADD COLUMN IF NOT EXISTS known JSONB')
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS model_import_jobs_one_pending
    ON model_import_jobs (version_id) WHERE state = 'pending'`)
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS model_import_jobs_request
    ON model_import_jobs (version_id, requested_by, client_request_id)`)
  await db.query(`CREATE INDEX IF NOT EXISTS model_import_jobs_pending_at
    ON model_import_jobs (requested_at) WHERE state = 'pending'`)
}

type JobRow = {
  id: string
  landscape_id: string
  version_id: string
  state: ModelImportState
  phase: ModelImportPhase
  progress: ModelImportProgress | null
  requested_by: string
  requested_at: Date
  completed_at: Date | null
  last_error: string | null
  attempts: number
  outcome: Record<string, unknown> | null
}

const VIEW_COLUMNS = `id, landscape_id, version_id, state, phase, progress, requested_by, requested_at,
  completed_at, last_error, attempts, outcome`

function viewOf(row: JobRow): ModelImportJobView {
  return {
    id: row.id,
    landscapeId: row.landscape_id,
    versionId: row.version_id,
    state: row.state,
    phase: row.phase,
    progress: row.progress,
    requestedBy: row.requested_by,
    requestedAt: new Date(row.requested_at).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    lastError: row.last_error,
    attempts: Number(row.attempts),
    outcome: row.outcome,
  }
}

export type EnqueueOutcome =
  | { kind: 'created'; job: ModelImportJobView }
  /** The same request (same author, same `clientRequestId`) again. */
  | { kind: 'replayed'; job: ModelImportJobView }
  /** Another import is pending on this workspace. */
  | { kind: 'active'; job: ModelImportJobView }

async function byRequest(db: Queryable, workspace: WorkspaceKey, requestedBy: string, clientRequestId: string) {
  const { rows } = await db.query<JobRow>(
    `SELECT ${VIEW_COLUMNS} FROM model_import_jobs
      WHERE version_id = $1 AND landscape_id = $2 AND requested_by = $3 AND client_request_id = $4`,
    [workspace.versionId, workspace.landscapeId, requestedBy, clientRequestId],
  )
  return rows[0] ? viewOf(rows[0]) : null
}

async function activeJob(db: Queryable, workspace: WorkspaceKey) {
  const { rows } = await db.query<JobRow>(
    `SELECT ${VIEW_COLUMNS} FROM model_import_jobs
      WHERE version_id = $1 AND landscape_id = $2 AND state = 'pending'`,
    [workspace.versionId, workspace.landscapeId],
  )
  return rows[0] ? viewOf(rows[0]) : null
}

export async function enqueueModelImport(
  db: Queryable,
  input: { workspace: WorkspaceKey; requestedBy: string; clientRequestId: string; source: string; format?: ModelImportFormat; known?: Record<string, string> },
): Promise<EnqueueOutcome> {
  const { workspace, requestedBy, clientRequestId, source } = input
  const replay = await byRequest(db, workspace, requestedBy, clientRequestId)
  if (replay) return { kind: 'replayed', job: replay }
  const id = randomUUID()
  try {
    const { rows } = await db.query<JobRow>(
      `INSERT INTO model_import_jobs
         (id, version_id, landscape_id, requested_by, client_request_id, format, source, source_sha256, known)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       RETURNING ${VIEW_COLUMNS}`,
      [id, workspace.versionId, workspace.landscapeId, requestedBy, clientRequestId, input.format ?? MODEL_IMPORT_FORMAT,
        source, createHash('sha256').update(source).digest('hex'), input.known ? JSON.stringify(input.known) : null],
    )
    return { kind: 'created', job: viewOf(rows[0]) }
  } catch (error) {
    if ((error as { code?: string }).code !== '23505') throw error
    // Which uniqueness lost decides the answer: the same request raced
    // itself (replayed), or another import holds the workspace (active).
    const again = await byRequest(db, workspace, requestedBy, clientRequestId)
    if (again) return { kind: 'replayed', job: again }
    const active = await activeJob(db, workspace)
    if (active) return { kind: 'active', job: active }
    throw error
  }
}

export async function getModelImport(db: Queryable, workspace: WorkspaceKey, id: string): Promise<ModelImportJobView | null> {
  const { rows } = await db.query<JobRow>(
    `SELECT ${VIEW_COLUMNS} FROM model_import_jobs WHERE id = $1 AND version_id = $2 AND landscape_id = $3`,
    [id, workspace.versionId, workspace.landscapeId],
  )
  return rows[0] ? viewOf(rows[0]) : null
}

export async function listModelImports(
  db: Queryable,
  workspace: WorkspaceKey,
  options: { activeOnly: boolean; limit?: number },
): Promise<ModelImportJobView[]> {
  const { rows } = await db.query<JobRow>(
    `SELECT ${VIEW_COLUMNS} FROM model_import_jobs
      WHERE version_id = $1 AND landscape_id = $2 ${options.activeOnly ? `AND state = 'pending'` : ''}
      ORDER BY requested_at DESC LIMIT $3`,
    [workspace.versionId, workspace.landscapeId, options.limit ?? 20],
  )
  return rows.map(viewOf)
}

// ---------------------------------------------------------------------------
// The queue's statements (the runner: `importQueue.ts`)
// ---------------------------------------------------------------------------

export interface ModelImportStore {
  /** `versionStatus`: the job's version status, so a cell that does not own
   * the workspace can still tell a version that NO cell will ever own. */
  candidates(limit: number): Promise<Array<{ id: string; workspace: WorkspaceKey; versionStatus: string | null }>>
  claim(id: string): Promise<ModelImportClaim | null>
  renew(claim: ModelImportClaim): Promise<boolean>
  release(claim: ModelImportClaim, input: { reason: string; retryAfterMs: number; counted: boolean }): Promise<void>
  /** Fenced, once: the write is done (see `written`). */
  markWritten(claim: ModelImportClaim, written: { mode: string; documents: number }): Promise<boolean>
  /** Fenced; false = this run no longer holds the row. */
  savePlan(claim: ModelImportClaim, plan: unknown): Promise<boolean>
  progress(claim: ModelImportClaim, phase: ModelImportPhase, progress: ModelImportProgress | null): Promise<boolean>
  finish(claim: ModelImportClaim, input: { state: Exclude<ModelImportState, 'pending'>; outcome: Record<string, unknown>; error?: string }): Promise<boolean>
  /** Does this run still hold its row (lease not lapsed, still pending)? */
  holds(claim: ModelImportClaim): Promise<boolean>
  releaseOwnClaims(): Promise<number>
}

type ClaimRow = {
  id: string
  landscape_id: string
  version_id: string
  generation: string
  runs: number
  attempts: number
  format: ModelImportFormat
  source: string
  plan: unknown | null
  known: Record<string, string> | null
  written: { mode: string; documents: number } | null
  requested_by: string
  first_claim_age_ms: string
}

export function modelImportPgStore(db: Queryable, cellId: string, leaseMs: number): ModelImportStore {
  const fence = 'id = $1 AND generation = $2::bigint AND claimed_by = $3 AND state = \'pending\''
  return {
    candidates: async (limit) => (await db.query<{ id: string; landscape_id: string; version_id: string; version_status: string | null }>(
      `SELECT job.id, job.landscape_id, job.version_id, version.status AS version_status
         FROM model_import_jobs job
         LEFT JOIN versions version ON version.id = job.version_id AND version.landscape_id = job.landscape_id
        WHERE job.state = 'pending' AND (job.claimed_until IS NULL OR job.claimed_until < now())
        ORDER BY job.requested_at, job.id LIMIT $1`,
      [limit],
    )).rows.map((row) => ({
      id: row.id,
      workspace: { landscapeId: row.landscape_id, versionId: row.version_id },
      versionStatus: row.version_status,
    })),
    claim: async (id) => {
      const { rows } = await db.query<ClaimRow>(
        `UPDATE model_import_jobs
            SET claimed_by = $2,
                claimed_until = now() + ($3::bigint * interval '1 millisecond'),
                generation = generation + 1,
                runs = runs + 1,
                first_claimed_at = coalesce(first_claimed_at, now())
          WHERE id = $1 AND state = 'pending' AND (claimed_until IS NULL OR claimed_until < now())
          RETURNING id, landscape_id, version_id, generation::text AS generation, runs, attempts, format, source, plan,
                    known, written, requested_by,
                    (extract(epoch FROM (now() - first_claimed_at)) * 1000)::bigint::text AS first_claim_age_ms`,
        [id, cellId, Math.floor(leaseMs)],
      )
      const row = rows[0]
      if (!row) return null
      return {
        id: row.id,
        workspace: { landscapeId: row.landscape_id, versionId: row.version_id },
        generation: row.generation,
        runs: Number(row.runs),
        attempts: Number(row.attempts),
        format: row.format,
        source: row.source,
        plan: row.plan,
        known: row.known,
        written: row.written ?? null,
        requestedBy: row.requested_by,
        firstClaimAgeMs: Number(row.first_claim_age_ms),
      }
    },
    renew: async (claim) => (await db.query(
      `UPDATE model_import_jobs SET claimed_until = now() + ($4::bigint * interval '1 millisecond') WHERE ${fence}`,
      [claim.id, claim.generation, cellId, Math.floor(leaseMs)],
    )).rowCount === 1,
    release: async (claim, { reason, retryAfterMs, counted }) => {
      await db.query(
        `UPDATE model_import_jobs
            SET claimed_by = NULL,
                claimed_until = now() + ($4::bigint * interval '1 millisecond'),
                last_error = $5,
                attempts = attempts + $6
          WHERE ${fence}`,
        [claim.id, claim.generation, cellId, Math.max(0, Math.floor(retryAfterMs)), reason.slice(0, 2_000), counted ? 1 : 0],
      )
    },
    savePlan: async (claim, plan) => (await db.query(
      `UPDATE model_import_jobs SET plan = $4::jsonb WHERE ${fence} AND plan IS NULL`,
      [claim.id, claim.generation, cellId, JSON.stringify(plan)],
    )).rowCount === 1,
    markWritten: async (claim, written) => (await db.query(
      `UPDATE model_import_jobs SET written = $4::jsonb WHERE ${fence} AND written IS NULL`,
      [claim.id, claim.generation, cellId, JSON.stringify(written)],
    )).rowCount === 1,
    progress: async (claim, phase, progress) => (await db.query(
      `UPDATE model_import_jobs SET phase = $4, progress = $5::jsonb WHERE ${fence}`,
      [claim.id, claim.generation, cellId, phase, progress === null ? null : JSON.stringify(progress)],
    )).rowCount === 1,
    finish: async (claim, { state, outcome, error }) => (await db.query(
      `UPDATE model_import_jobs
          SET state = $4, phase = CASE WHEN $4 = 'applied' THEN 'done' ELSE phase END,
              outcome = $5::jsonb, last_error = coalesce($6, last_error), completed_at = now(),
              claimed_by = NULL, claimed_until = NULL
        WHERE ${fence}`,
      [claim.id, claim.generation, cellId, state, JSON.stringify(outcome), error ?? null],
    )).rowCount === 1,
    holds: async (claim) => (await db.query(
      `SELECT 1 FROM model_import_jobs WHERE ${fence} AND claimed_until > now()`,
      [claim.id, claim.generation, cellId],
    )).rows.length === 1,
    releaseOwnClaims: async () => (await db.query(
      `UPDATE model_import_jobs SET claimed_by = NULL, claimed_until = NULL
        WHERE claimed_by = $1 AND state = 'pending'`,
      [cellId],
    )).rowCount ?? 0,
  }
}
