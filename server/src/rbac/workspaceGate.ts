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

import type { Pool } from 'pg'
import type { Request, Response } from 'express'
import type { WorkspaceKey } from '../readModel/projector.js'
import { authStage } from '../auth/middleware.js'
import { ensureDefaultOrg } from '../auth/schema.js'
import { allowedWorkspaceKeys, writableWorkspaceKeys } from './docScope.js'
import { explainAccess } from './access.js'
import { orgRoleIfAdmitted } from '../auth/tenantPolicy.js'
import { WorkspaceRegistryUnavailableError } from './workspaceRegistryErrors.js'

/**
 * Shared org/workspace access gates for the landscape + Automerge-root + read
 * model HTTP surface. Everything here honors the staged-auth rollout
 * (auth/middleware.ts `authStage`) with the SAME semantics as `requireAuth`:
 *
 *   - 'off'          → always allow (byte-identical pre-auth behavior).
 *   - claims absent  → allow (stage 'off'/'dual' with no cookie; stage 'on'
 *                      never reaches here since requireAuth 401s first).
 *   - claims present → enforce, except 'dual' logs a warning and allows
 *                      (telemetry to find misscoped clients without breaking
 *                      them).
 */

/**
 * Resolve the 'current' version sentinel to the landscape's REAL default
 * version id (landscapes.default_version_id — the same resolution
 * resolveRootUrl does). Everything downstream is keyed CANONICALLY: ro_* rows,
 * the fleet's LRU entries, and the access check all use real version ids, so
 *   - the same workspace addressed as 'current' and by its real id never
 *     splits into two disjoint row-sets, and
 *   - `allowedWorkspaceKeys` (built from the scopes table's real ids) matches —
 *     with alias keys the check denied EVERYONE, platform admins included.
 * Also means a set-default repoint naturally switches 'current' callers to the
 * new head's rows instead of serving rows projected from the old head.
 * Returns null when the landscape doesn't exist or has no default (caller
 * 404s). A failed READ throws `WorkspaceRegistryUnavailableError` instead:
 * answered as null, it was a 404 "unknown workspace" for a workspace that
 * exists — and, on the routes that skip the access check for an unknown one,
 * a path past the check.
 */
export async function canonicalWorkspaceKey(pool: Pool, key: WorkspaceKey): Promise<WorkspaceKey | null> {
  if (key.versionId !== 'current') return key
  let rows: Array<{ default_version_id: string | null }>
  try {
    rows = (await pool.query<{ default_version_id: string | null }>(
      'SELECT default_version_id FROM landscapes WHERE id = $1',
      [key.landscapeId]
    )).rows
  } catch (err) {
    throw new WorkspaceRegistryUnavailableError(err)
  }
  const vid = rows[0]?.default_version_id
  return vid ? { landscapeId: key.landscapeId, versionId: vid } : null
}

/**
 * the default-version carry work (G1): the landscape's default version, for a durable-heads ask that
 * says `default=1` (a tab that follows the default; it names its documents'
 * version, never the alias). For up to REPOINT_RESIDUAL_DRAIN_DELAY_MS after a
 * repoint its socket can be bound to the old version again, and what that
 * version confirms meanwhile is held for the follow only if the tab learns here
 * that the default moved. Undefined when not asked, when the landscape has no
 * default, and on an error: the acknowledgement stands without it.
 */
export async function askedDefaultVersion(
  pool: Pool,
  query: Record<string, unknown>,
  landscapeId: string,
  deadlineMs: number = ASKED_DEFAULT_DEADLINE_MS,
): Promise<string | undefined> {
  // Never inside a latch ask (its tab has input blocked).
  if (query.default !== '1' || query.latch === '1') return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), deadlineMs)
    timer.unref?.()
  })
  // The deadline bounds the WAIT only: a read still running keeps its pool
  // client until the database answers, and its late result is dropped.
  const read = canonicalWorkspaceKey(pool, { landscapeId, versionId: 'current' })
  try {
    const outcome = await Promise.race([read, deadline])
    if (outcome === 'deadline') {
      read.catch(() => undefined)
      console.warn(JSON.stringify({ event: 'durable_heads.default_version_omitted', reason: 'deadline', deadlineMs, landscapeId }))
      return undefined
    }
    return outcome?.versionId
  } catch (error) {
    console.warn(JSON.stringify({ event: 'durable_heads.default_version_omitted', reason: 'error', landscapeId, error: String(error) }))
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/** How long a durability answer waits for the default (`askedDefaultVersion`):
 * a choice, not a measurement — well under the 6 s window it protects. */
export const ASKED_DEFAULT_DEADLINE_MS = 500

/** Whether `checkWorkspaceAccess` can REFUSE this request: stage 'on' with a
 * session. Below that it allows every key (see the module doc), so a root that
 * no check ran on discloses nothing a check would have withheld. */
export function workspaceAccessEnforced(req: Request): boolean {
  return authStage() === 'on' && Boolean(req.auth)
}

/** Stage-aware workspace READ gate (see module doc): true = allowed. `key`
 * must be canonical (real version id, not 'current'). */
export async function checkWorkspaceAccess(pool: Pool, req: Request, key: WorkspaceKey): Promise<boolean> {
  const stage = authStage()
  if (stage === 'off') return true
  const claims = req.auth
  if (!claims) return true
  const allowed = await allowedWorkspaceKeys(pool, claims)
  if (allowed.has(`${key.landscapeId}/${key.versionId}`)) return true
  if (stage === 'dual') {
    console.warn(`[workspace-gate] dual: ${claims.userId} lacks read on ${key.landscapeId}/${key.versionId}`)
    return true
  }
  return false // stage 'on'
}

/**
 * The org a request acts AS for resource creation:
 *   - stage 'off' or no claims → the Default Org (legacy single-tenant world);
 *   - a session → its pinned org, which may be NULL (an invite-intent login
 *     that never joined an org) — callers must refuse creation in that case
 *     rather than silently landing resources in the Default Org.
 */
export async function sessionOrgId(pool: Pool, req: Request): Promise<string | null> {
  if (authStage() === 'off' || !req.auth) return ensureDefaultOrg(pool)
  return req.auth.orgId
}

/**
 * Landscape-in-session-org gate for every `/api/landscapes/:landscapeId/*`
 * mutation/list endpoint. Returns true when the caller may proceed; writes the
 * 403 itself otherwise. A MISSING landscape passes the gate — the endpoint's
 * own lookup 404s exactly as before, and doing it here would duplicate (and
 * risk diverging from) that behavior. Platform admins bypass (their console
 * legitimately operates across orgs).
 */
export async function requireLandscapeInOrg(
  pool: Pool,
  req: Request,
  res: Response,
  landscapeId: string
): Promise<boolean> {
  const stage = authStage()
  if (stage === 'off') return true
  const claims = req.auth
  if (!claims) return true
  if (claims.isPlatformAdmin) return true
  try {
    const { rows } = await pool.query<{ org_id: string | null }>(
      'SELECT org_id FROM landscapes WHERE id = $1',
      [landscapeId]
    )
    if (rows.length === 0) return true // let the endpoint's own lookup 404
    const owner = rows[0].org_id
    if (owner !== null && owner === claims.orgId) return true
    if (stage === 'dual') {
      console.warn(
        `[workspace-gate] dual: ${claims.userId} (org ${claims.orgId ?? 'none'}) touched landscape ${landscapeId} owned by ${owner ?? 'none'}`
      )
      return true
    }
    res.status(403).json({ error: 'forbidden' })
    return false
  } catch (err) {
    console.error('[workspace-gate] requireLandscapeInOrg failed:', err)
    res.status(500).json({ error: 'access check failed' })
    return false
  }
}

/** Operational endpoints (stats/GC/compaction): platform admin only once auth
 * is enforced; open below stage 'on' (unchanged legacy/dev behavior). */
export function requirePlatformAdminAtStageOn(req: Request, res: Response): boolean {
  if (authStage() !== 'on') return true
  if (req.auth?.isPlatformAdmin) return true
  res.status(403).json({ error: 'forbidden' })
  return false
}

// =====================================================================
// WRITE gates — org membership (requireLandscapeInOrg above) only proves the
// caller belongs to the owning org; these prove the caller may MUTATE. A
// read-only ("View") team grant passes the org gate and must fail these.
// Same staged semantics as everything else in this module: off/no-claims ->
// allow, dual -> warn + allow, on -> 403. Callers stack them AFTER
// requireLandscapeInOrg (org isolation first, then privilege level).
// =====================================================================

/** The winning scope row for a landscape (its owning org's landscape scope). */
async function landscapeScopeId(pool: Pool, landscapeId: string, orgId: string | null): Promise<string | null> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM scopes
     WHERE kind = 'landscape' AND landscape_id = $1 AND org_id IS NOT DISTINCT FROM $2 AND deleted_at IS NULL`,
    [landscapeId, orgId]
  )
  return rows[0]?.id ?? null
}

interface WriteDecisionTarget {
  landscapeId: string
  /** When set, the check runs against the VERSION scope (which inherits
   * landscape/org grants via the ancestor chain) instead of the landscape
   * scope — so a team granted write on a single version passes for that
   * version's mutations without holding landscape-wide write. */
  versionId?: string
}

export interface WriteGateOptions {
  /** What a MISSING landscape row means. 'allow' (default) keeps the historical
   * contract for `/api/landscapes/*` endpoints, whose own lookup 404s. 'deny' is
   * for callers that act on a row which merely REFERENCES a landscape — share
   * links: a share of a deleted landscape has no owner to check write
   * against, so it is refused with a 404 instead of falling through. Applies
   * wherever the gate evaluates (stages 'dual' and 'on' with claims); stage
   * 'off', claim-less requests and platform admins return before the lookup. */
  missingLandscape?: 'allow' | 'deny'
  /** The STRICT verdict, for a caller that
   * only asks (`canWriteVersion`): at stage 'dual' a non-writer is NO, and no
   * `[workspace-gate] dual` warning is logged — dual's "allow and warn" is for
   * the mutation routes it is phasing in, not for a read that records more. */
  strict?: boolean
}

/** Shared body of requireLandscapeWrite / requireVersionWrite. */
async function requireWorkspaceWrite(
  pool: Pool,
  req: Request,
  res: Response,
  target: WriteDecisionTarget,
  opts: WriteGateOptions = {}
): Promise<boolean> {
  const stage = authStage()
  if (stage === 'off') return true
  const claims = req.auth
  if (!claims) return true
  if (claims.isPlatformAdmin) return true
  try {
    const { rows } = await pool.query<{ org_id: string | null; status: string | null }>(
      `SELECT l.org_id, o.status FROM landscapes l LEFT JOIN orgs o ON o.id = l.org_id WHERE l.id = $1`,
      [target.landscapeId]
    )
    if (rows.length === 0) {
      if (opts.missingLandscape === 'deny') {
        res.status(404).json({ error: 'Landscape not found' })
        return false
      }
      return true // missing landscape: the endpoint's own lookup 404s
    }
    const ownerOrgId = rows[0].org_id
    const suspended = rows[0].status === 'suspended'

    let canWrite = false
    if (!suspended) {
      let scopeId: string | null = null
      if (target.versionId) {
        const { rows: vs } = await pool.query<{ id: string }>(
          `SELECT id FROM scopes
           WHERE kind = 'version' AND landscape_id = $1 AND version_id = $2
             AND org_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL`,
          [target.landscapeId, target.versionId, ownerOrgId]
        )
        scopeId = vs[0]?.id ?? null
      }
      // Version scope not registered (or landscape-level target): decide on
      // the landscape scope — grants inherit DOWN, so this is never more
      // permissive than the version scope would have been.
      if (!scopeId) scopeId = await landscapeScopeId(pool, target.landscapeId, ownerOrgId)

      if (scopeId) {
        canWrite = (await explainAccess(pool, claims.userId, scopeId)).canWrite
      } else if (ownerOrgId) {
        // No scope row at all (pre-backfill edge): fail closed for members,
        // but an org admin of the owning org still writes.
        // …if the org's Entra tenant policy admits them.
        canWrite = (await orgRoleIfAdmitted(pool, ownerOrgId, claims.userId)) === 'admin'
      }
    }

    if (canWrite) return true
    if (opts.strict) return false
    if (stage === 'dual') {
      console.warn(
        `[workspace-gate] dual: ${claims.userId} lacks WRITE on landscape ${target.landscapeId}` +
          (target.versionId ? `/${target.versionId}` : '')
      )
      return true
    }
    res.status(403).json({ error: 'forbidden' })
    return false
  } catch (err) {
    console.error('[workspace-gate] write gate failed:', err)
    res.status(500).json({ error: 'access check failed' })
    return false
  }
}

/** Landscape-level mutations (rename, create version/draft, set default,
 * snapshots): requires can_write on the landscape scope (org admins pass via
 * rbac_effective_access; a version-only grant does NOT restructure the
 * landscape). */
export async function requireLandscapeWrite(
  pool: Pool,
  req: Request,
  res: Response,
  landscapeId: string
): Promise<boolean> {
  return requireWorkspaceWrite(pool, req, res, { landscapeId })
}

/** Version-level mutations (rename/delete a version, merge a draft into its
 * parent): requires can_write on THAT version's scope — satisfied by a grant
 * on the version itself or any ancestor (landscape/org). */
export async function requireVersionWrite(
  pool: Pool,
  req: Request,
  res: Response,
  landscapeId: string,
  versionId: string,
  opts: WriteGateOptions = {}
): Promise<boolean> {
  return requireWorkspaceWrite(pool, req, res, { landscapeId, versionId }, opts)
}

/**
 * THE GATES OF THE LANDSCAPE MUTATIONS THE AI TOOLS MIRROR: create a version,
 * create a draft, set the default version, merge a draft. `requireLandscapeInOrg`,
 * then `requireLandscapeWrite` — or, with `parentVersionId`, `requireVersionWrite`
 * on it, the merge route's rule when the draft has a parent.
 *
 * One function for the four routes (`index.ts`) and the four tools
 * (`landscapeWriteRefusal` below), so the two cannot compose the gates apart.
 * Returns null when every gate passes; otherwise the gate that refused, having
 * written its answer to `res`.
 */
export async function refuseLandscapeMutation(
  pool: Pool,
  req: Request,
  res: Response,
  landscapeId: string,
  parentVersionId?: string | null,
): Promise<'org' | 'write' | null> {
  if (!(await requireLandscapeInOrg(pool, req, res, landscapeId))) return 'org'
  const canWrite = parentVersionId
    ? await requireVersionWrite(pool, req, res, landscapeId, parentVersionId)
    : await requireLandscapeWrite(pool, req, res, landscapeId)
  return canWrite ? null : 'write'
}

/**
 * `refuseLandscapeMutation` for a caller that has no response to write to (the
 * AI tools). Null when every gate passes, else which gate refused and the
 * answer it wrote. The staged semantics are the gates' own: at 'dual' this
 * warns and allows, unlike `canWriteVersion`.
 */
export async function landscapeWriteRefusal(
  pool: Pool,
  req: Request,
  landscapeId: string,
  parentVersionId?: string | null,
): Promise<{ gate: 'org' | 'write'; status: number; error: string } | null> {
  // A gate that refuses without writing an answer still reads as a 403.
  const answer = { status: 403, error: 'forbidden' }
  const res = {
    status(code: number) { answer.status = code; return res },
    json(body: { error: string }) { answer.error = body.error; return res },
  } as unknown as Response
  const gate = await refuseLandscapeMutation(pool, req, res, landscapeId, parentVersionId)
  return gate ? { gate, ...answer } : null
}

/**
 * `requireVersionWrite`'s verdict WITHOUT answering the request: for a route
 * open to readers that does one more thing for a writer (the epoch override
 * actors). The gate's own answer goes to a sink; a gate fault
 * reads as "no write". STRICT: at stage
 * 'dual' a reader is no writer here, and nothing is logged for it.
 */
export async function canWriteVersion(pool: Pool, req: Request, landscapeId: string, versionId: string): Promise<boolean> {
  const sink = { status() { return sink }, json() { return sink } } as unknown as Response
  return requireWorkspaceWrite(pool, req, sink, { landscapeId, versionId }, { strict: true })
}

/**
 * Org-admin gate for org-shaping actions (create/delete a landscape): these
 * change what exists for EVERY team in the org — scope rows, grants, version
 * history — so a per-scope write grant is not enough. Suspended orgs are
 * refused outright at stage 'on'.
 */
export async function requireOrgAdmin(pool: Pool, req: Request, res: Response): Promise<boolean> {
  const stage = authStage()
  if (stage === 'off') return true
  const claims = req.auth
  if (!claims) return true
  if (claims.isPlatformAdmin) return true
  try {
    let allowed = false
    if (claims.orgId) {
      const { rows } = await pool.query<{ role: string; status: string | null }>(
        `SELECT m.role, o.status FROM org_members m JOIN orgs o ON o.id = m.org_id
         WHERE m.org_id = $1 AND m.user_id = $2`,
        [claims.orgId, claims.userId]
      )
      allowed = rows.length > 0 && rows[0].role === 'admin' && rows[0].status !== 'suspended'
    }
    if (allowed) return true
    if (stage === 'dual') {
      console.warn(`[workspace-gate] dual: ${claims.userId} is not an admin of org ${claims.orgId ?? 'none'}`)
      return true
    }
    res.status(403).json({ error: 'forbidden' })
    return false
  } catch (err) {
    console.error('[workspace-gate] org-admin gate failed:', err)
    res.status(500).json({ error: 'access check failed' })
    return false
  }
}

/**
 * The session's effective access to one canonical workspace key — the payload
 * of `GET /api/me/workspace-access`, which the client uses to lock its editor
 * UI read-only. `enforced` tells the client whether the server actually drops
 * writes (stage 'on'): below that, the UI must not lock anything (dual keeps
 * legacy behavior while telemetry runs).
 */
export async function workspaceAccessForRequest(
  pool: Pool,
  req: Request,
  key: WorkspaceKey
): Promise<{ canRead: boolean; canWrite: boolean; enforced: boolean }> {
  const stage = authStage()
  if (stage === 'off' || !req.auth) return { canRead: true, canWrite: true, enforced: false }
  const claims = req.auth
  const k = `${key.landscapeId}/${key.versionId}`
  const [readable, writable] = await Promise.all([
    allowedWorkspaceKeys(pool, claims),
    writableWorkspaceKeys(pool, claims),
  ])
  return { canRead: readable.has(k), canWrite: writable.has(k), enforced: stage === 'on' }
}
