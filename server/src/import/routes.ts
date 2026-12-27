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

import type { Express, Request, Response } from 'express'
import type { Pool } from 'pg'
import { checkWorkspaceAccess, refuseLandscapeMutation, requireLandscapeInOrg } from '../rbac/workspaceGate.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import {
  enqueueModelImport,
  getModelImport,
  listModelImports,
  MODEL_IMPORT_FORMAT,
  MODEL_IMPORT_MAX_SOURCE_BYTES,
} from './jobs.js'

/**
 * The import routes. Classified in
 * `syncCells/routeClasses.ts` as `global`: the POST inserts a row, the GETs
 * read rows; the owner cell's queue does the work.
 *
 *   POST /api/landscapes/:landscapeId/versions/:versionId/imports
 *        { format: 'structurizr-dsl', source, clientRequestId }
 *        → 202 { job } (created) · 200 { job } (the same request again)
 *          409 { error: 'import-active', job } · 409 { error: 'draft-unsupported' }
 *          413 · 400 · 404 · 503 { error: 'import-queue-off' }
 *   GET  …/imports[?active=1]   → { jobs }
 *   GET  …/imports/:jobId       → { job }
 *
 * Authorization: the POST takes the workspace's EDIT right
 * (`refuseLandscapeMutation` with the version, the gate the draft merge takes
 * for its parent); the GETs take its READ right. A job is only ever served
 * under the workspace it belongs to.
 */

export interface ModelImportRouteDeps {
  pool: Pool
  /** False when no queue runs in this process (READ_MODEL off, kill switch). */
  queueRunning: () => boolean
  nudge: () => void
}

const CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/

function keyOf(req: Request): WorkspaceKey {
  return { landscapeId: String(req.params.landscapeId), versionId: String(req.params.versionId) }
}

async function versionKind(pool: Pool, key: WorkspaceKey): Promise<{ kind: string; status: string } | null> {
  const { rows } = await pool.query<{ kind: string; status: string }>(
    'SELECT kind, status FROM versions WHERE id = $1 AND landscape_id = $2',
    [key.versionId, key.landscapeId],
  )
  return rows[0] ?? null
}

async function refuseRead(pool: Pool, req: Request, res: Response, key: WorkspaceKey): Promise<boolean> {
  if (!(await requireLandscapeInOrg(pool, req, res, key.landscapeId))) return true
  if (!(await checkWorkspaceAccess(pool, req, key))) {
    res.status(403).json({ error: 'Forbidden' })
    return true
  }
  return false
}

export function registerModelImportRoutes(app: Express, deps: ModelImportRouteDeps): void {
  const { pool } = deps

  app.post('/api/landscapes/:landscapeId/versions/:versionId/imports', async (req, res) => {
    try {
      const key = keyOf(req)
      const body = (req.body ?? {}) as Record<string, unknown>
      if (body.format !== MODEL_IMPORT_FORMAT) {
        res.status(400).json({ error: `format must be '${MODEL_IMPORT_FORMAT}'` })
        return
      }
      if (typeof body.source !== 'string' || body.source.trim() === '') {
        res.status(400).json({ error: 'source must be a non-empty string' })
        return
      }
      if (Buffer.byteLength(body.source, 'utf8') > MODEL_IMPORT_MAX_SOURCE_BYTES) {
        res.status(413).json({ error: `source exceeds ${MODEL_IMPORT_MAX_SOURCE_BYTES} bytes` })
        return
      }
      if (typeof body.clientRequestId !== 'string' || !CLIENT_REQUEST_ID.test(body.clientRequestId)) {
        res.status(400).json({ error: 'clientRequestId must be 8–64 characters of [A-Za-z0-9_-]' })
        return
      }
      if (await refuseLandscapeMutation(pool, req, res, key.landscapeId, key.versionId)) return
      const version = await versionKind(pool, key)
      if (version === null) {
        res.status(404).json({ error: 'Version not found' })
        return
      }
      if (version.kind === 'draft') {
        res.status(409).json({ error: 'draft-unsupported' })
        return
      }
      // Only an active version takes an import — a copy
      // still `preparing` is being written by the copy queue, a `copy-failed`
      // one never becomes active. The queue checks again at run time: the
      // status can change after this answer.
      if (version.status !== 'active') {
        res.status(409).json({ error: 'version-not-active', status: version.status })
        return
      }
      if (!deps.queueRunning()) {
        res.status(503).json({ error: 'import-queue-off' })
        return
      }
      const outcome = await enqueueModelImport(pool, {
        workspace: key,
        requestedBy: req.auth?.userId ?? 'anonymous',
        clientRequestId: body.clientRequestId,
        source: body.source,
      })
      if (outcome.kind === 'active') {
        res.status(409).json({ error: 'import-active', job: outcome.job })
        return
      }
      if (outcome.kind === 'created') deps.nudge()
      res.status(outcome.kind === 'created' ? 202 : 200).json({ job: outcome.job })
    } catch (error) {
      console.error('[model-import] enqueue failed:', error)
      res.status(500).json({ error: 'Failed to start the import' })
    }
  })

  app.get('/api/landscapes/:landscapeId/versions/:versionId/imports', async (req, res) => {
    try {
      const key = keyOf(req)
      if (await refuseRead(pool, req, res, key)) return
      const activeOnly = req.query.active === '1' || req.query.active === 'true'
      res.json({ jobs: await listModelImports(pool, key, { activeOnly }) })
    } catch (error) {
      console.error('[model-import] list failed:', error)
      res.status(500).json({ error: 'Failed to list imports' })
    }
  })

  app.get('/api/landscapes/:landscapeId/versions/:versionId/imports/:jobId', async (req, res) => {
    try {
      const key = keyOf(req)
      if (await refuseRead(pool, req, res, key)) return
      const job = await getModelImport(pool, key, String(req.params.jobId))
      if (!job) {
        res.status(404).json({ error: 'Import not found' })
        return
      }
      res.json({ job })
    } catch (error) {
      console.error('[model-import] read failed:', error)
      res.status(500).json({ error: 'Failed to read the import' })
    }
  })
}
