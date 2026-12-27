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

import { isValidAutomergeUrl, type Repo } from '@automerge/automerge-repo'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { materializeFullModel } from '../draft/materialize.js'
import type { AutomergeResidencyLeases } from '../automergeResidency.js'
import { openBootstrapScope, type BootstrapScope } from '../bootstrapScope.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { Queryable } from '../readModel/types.js'
import { VERSION_COPY_PREPARING_STATUS } from '../readModel/versionCopyRequest.js'
import type { ModelImportClaim, ModelImportStore } from './jobs.js'
import { assertImportPlan, layoutFallbacks, planCounts, withoutDeleted, type ImportPlan } from './plan.js'
import { ImportPipelineError, runPipelineInWorker } from './pipelineRunner.js'
import { writeImport, type WriteImportArgs } from './writeImport.js'

/**
 * The server-side DSL import queue, the shape of
 * `maintenance/summaryBirthQueue.ts`: claimed rows with a renewed lease, one
 * unit at a time, rows handed back on every path, resumed at boot.
 *
 * A UNIT, in order:
 *  1. the workspace: still there, not a draft;
 *  2. the PLAN: read back from the row, or computed once in a worker
 *     (`pipelineRunner.ts`) and saved, fenced, BEFORE anything is written —
 *     every later run writes from the saved plan;
 *  3. the WRITE (`writeImport.ts`), under a bootstrap scope opened for the
 *     workspace, each publication behind a checkpoint that
 *     re-asks the lease, the ownership and the version;
 *  4. PROJECTING: the presence witness built from the plan —
 *     every plan id in `ro_objects`, `ro_connections`, `ro_diagrams`,
 *     `ro_flows` — bounded; past the bound the job is applied with
 *     `projectionPending: true` (the data is durable; only the index lags);
 *  5. finished, fenced on the claim's generation.
 */

export const MODEL_IMPORT_LEASE_MS = 60_000
export const MODEL_IMPORT_RENEW_MS = 15_000
export const MODEL_IMPORT_RETRY_MS = 2_000
export const MODEL_IMPORT_MAX_ATTEMPTS = 5
export const MODEL_IMPORT_GIVE_UP_MS = 10 * 60_000
export const MODEL_IMPORT_MAX_BACKOFF_MS = 5 * 60_000
export const MODEL_IMPORT_PROJECTION_WAIT_MS = 120_000
export const MODEL_IMPORT_PROJECTION_POLL_MS = 1_000
/** How long `drain()` waits for the unit in flight to stop: below the 30 s
 * forced exit of `serverShutdown.ts`, leaving it time for the Automerge drain,
 * the late-write flush and the ownership release that follow. */
export const MODEL_IMPORT_DRAIN_BOUND_MS = 10_000

export const MODEL_IMPORT_QUEUE_ENV = 'MODEL_IMPORT_QUEUE'
export function modelImportQueueEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[MODEL_IMPORT_QUEUE_ENV]?.trim().toLowerCase() !== 'off'
}

/** This run must stop and hand the row back (lease lapsed, ownership moved,
 * not ready yet). Never counted as a failed attempt. */
export class ModelImportYield extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'ModelImportYield'
  }
}

export interface ModelImportQueueDeps {
  store: ModelImportStore
  db: Queryable
  /** Null while the repo warms up (the unit yields). */
  repo: () => Repo | null
  residency?: () => AutomergeResidencyLeases | null
  owns: (workspace: WorkspaceKey) => boolean
  killSwitch: () => boolean
  cellId: string
  /** Test seams. */
  runPipeline?: typeof runPipelineInWorker
  write?: (args: WriteImportArgs) => ReturnType<typeof writeImport>
  openScope?: (workspace: WorkspaceKey) => BootstrapScope
  projectionWaitMs?: number
  projectionPollMs?: number
  drainBoundMs?: number
  /** Attach the ordinary read-model projector of a workspace (`readModelFleet.ensure`).
   *  Without it an ordinary import resumed with no client attached waited its
   *  whole projection bound for rows nobody projects (measured). */
  ensureOrdinaryProjection?: (workspace: WorkspaceKey) => Promise<unknown>
  renewMs?: number
  retryMs?: number
  maxAttempts?: number
  giveUpMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
  warn?: (line: string) => void
}

export type ModelImportUnitResult =
  | { id: string; result: 'finished'; state: 'applied' | 'failed'; recorded: boolean }
  | { id: string; result: 'retry'; reason: string; counted: boolean }
  | { id: string; result: 'not-owned' }

interface VersionRow { root_url: string | null; kind: string | null; status: string | null }

/** Whether some cell owns, or will own, a version in this status: cells own
 * `status = 'active'` (`OWNABLE_WORKSPACES_SQL`, syncCells/ownership.ts), and
 * a `preparing` copy ends `active` or `copy-failed` (readModel/versionCopy.ts).
 * A missing row (null) counts as ownable: the job row goes with its version
 * (`ON DELETE CASCADE`), and the run reads « gone » for itself. */
function ownable(status: string | null): boolean {
  return status === null || status === 'active' || status === VERSION_COPY_PREPARING_STATUS
}

const notOwnableMessage = (status: string | null) =>
  `this version cannot take an import: it is « ${String(status)} », and no server will ever run an import for it. Import into an active version.`

async function workspaceRoot(db: Queryable, workspace: WorkspaceKey): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow & Record<string, unknown>>(
    'SELECT root_url, kind, status FROM versions WHERE id = $1 AND landscape_id = $2',
    [workspace.versionId, workspace.landscapeId],
  )
  return rows[0] ?? null
}

/** The first domain of the workspace, as the client store orders them
 * (`Object.values(ModelMeta.domains)`), stamped into the plan. */
export async function defaultDomainId(repo: Repo, rootUrl: string): Promise<string | undefined> {
  const root = (await findReadyDocument<{ modelMetaUrl?: string; modelUrl?: string }>(repo, rootUrl)).doc()
  const holder = root?.modelMetaUrl ?? root?.modelUrl
  if (!holder || !isValidAutomergeUrl(holder)) return undefined
  const doc = (await findReadyDocument<{ domains?: Record<string, { id?: unknown }> }>(repo, holder)).doc()
  const first = Object.values(doc?.domains ?? {})[0]
  return typeof first?.id === 'string' ? first.id : undefined
}

/** The presence witness: rows the user's views read, counted
 * for the plan's ids only. A plan with no element and no view never reaches it: refused as `empty`. */
export async function projectedPresence(db: Queryable, workspace: WorkspaceKey, plan: ImportPlan): Promise<{ present: number; total: number }> {
  const ids = (list: Array<{ id: string }>) => list.map((entity) => entity.id)
  const { rows } = await db.query<{ objects: string; connections: string; diagrams: string; flows: string }>(
    `SELECT
       (SELECT count(*) FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[]))::text AS objects,
       (SELECT count(*) FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($4::text[]))::text AS connections,
       (SELECT count(*) FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($5::text[]))::text AS diagrams,
       (SELECT count(*) FROM ro_flows WHERE landscape_id = $1 AND version_id = $2 AND flow_id = ANY($6::text[]))::text AS flows`,
    [workspace.landscapeId, workspace.versionId, ids(plan.objects), ids(plan.connections), ids(plan.diagrams), ids(plan.flows)],
  )
  const row = rows[0]
  const present = Number(row.objects) + Number(row.connections) + Number(row.diagrams) + Number(row.flows)
  const counts = planCounts(plan)
  return { present, total: counts.objects + counts.connections + counts.diagrams + counts.flows }
}

const label = (claim: ModelImportClaim) => `${claim.workspace.landscapeId}/${claim.workspace.versionId} job ${claim.id}`

export function createModelImportQueue(deps: ModelImportQueueDeps): {
  tick(): Promise<ModelImportUnitResult[]>
  resume(): Promise<number>
  drain(): Promise<void>
} {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.() }))
  const renewMs = deps.renewMs ?? MODEL_IMPORT_RENEW_MS
  const retryMs = deps.retryMs ?? MODEL_IMPORT_RETRY_MS
  const maxAttempts = deps.maxAttempts ?? MODEL_IMPORT_MAX_ATTEMPTS
  const giveUpMs = deps.giveUpMs ?? MODEL_IMPORT_GIVE_UP_MS
  const projectionWaitMs = deps.projectionWaitMs ?? MODEL_IMPORT_PROJECTION_WAIT_MS
  const projectionPollMs = deps.projectionPollMs ?? MODEL_IMPORT_PROJECTION_POLL_MS
  const runPipeline = deps.runPipeline ?? runPipelineInWorker
  const write = deps.write ?? writeImport
  const openScope = deps.openScope ?? ((workspace: WorkspaceKey) => openBootstrapScope(workspace, { kind: 'forker', workspace }))
  const log = deps.log ?? ((line: string) => console.log(line))
  const warn = deps.warn ?? ((line: string) => console.warn(line))
  let inFlight: Promise<ModelImportUnitResult[]> | null = null
  // Shutdown: `drain()` aborts this, which
  // terminates a running pipeline worker and makes the projection wait yield.
  // The checkpoints of the write read `killSwitch` (`shuttingDown`) already.
  const stopping = new AbortController()
  const drainBoundMs = deps.drainBoundMs ?? MODEL_IMPORT_DRAIN_BOUND_MS

  const backoff = (attempts: number) => Math.min(MODEL_IMPORT_MAX_BACKOFF_MS, retryMs * 2 ** Math.min(attempts, 16))

  async function runUnit(claim: ModelImportClaim): Promise<ModelImportUnitResult> {
    const { workspace } = claim
    const startedAt = now()
    const sinceFirstClaim = () => claim.firstClaimAgeMs + (now() - startedAt)
    // Acquire/release: `settled` is "the row was handed back or
    // finished"; the `finally` hands it back otherwise. Every hand-back is
    // AWAITED inside the try, as in the birth queue.
    let settled = false
    let lost = false
    const heartbeat = setInterval(() => {
      void deps.store.renew(claim).then((held) => {
        if (!held && !lost) {
          lost = true
          warn(`[model-import] ${label(claim)}: this run no longer holds the row`)
        }
      }, (error: unknown) => warn(`[model-import] ${label(claim)}: lease renewal failed: ${String(error)}`))
    }, renewMs)
    heartbeat.unref?.()
    const release = async (reason: string, delayMs: number, counted: boolean): Promise<ModelImportUnitResult> => {
      await deps.store.release(claim, { reason, retryAfterMs: delayMs, counted })
      settled = true
      return { id: claim.id, result: 'retry', reason, counted }
    }
    const finish = async (state: 'applied' | 'failed', outcome: Record<string, unknown>, error?: string): Promise<ModelImportUnitResult> => {
      const recorded = await deps.store.finish(claim, { state, outcome, error })
      settled = true
      const line = `[model-import] ${label(claim)}: ${state} after ${claim.runs} run(s)`
      if (!recorded) warn(`${line} — NOT recorded: this run no longer holds the row`)
      else if (state === 'applied') log(line)
      else warn(`${line}: ${error ?? ''}`)
      return { id: claim.id, result: 'finished', state, recorded }
    }
    /** Before every publication: still ours, still owned, still there. */
    const checkpoint = async () => {
      if (lost || !(await deps.store.holds(claim))) throw new ModelImportYield('this run no longer holds the row')
      if (!deps.owns(workspace)) throw new ModelImportYield('ownership moved')
      if (stopping.signal.aborted || !deps.killSwitch()) throw new ModelImportYield('the queue is stopping')
      if (!(await workspaceRoot(deps.db, workspace))) throw new ModelImportYield('the workspace is gone')
    }
    // Several callers fire this without awaiting it (`void progress(...)`):
    // it must never reject, or a transient DB error becomes an unhandled
    // rejection that kills the process. Progress is advisory; the lease and
    // `checkpoint` are what fence the work.
    const progress = async (phase: Parameters<ModelImportStore['progress']>[1], value: Parameters<ModelImportStore['progress']>[2]) => {
      try {
        if (!(await deps.store.progress(claim, phase, value))) lost = true
      } catch (error) {
        warn(`[model-import] ${label(claim)}: progress not recorded: ${String(error)}`)
      }
    }

    let scope: BootstrapScope | null = null
    try {
      if (!deps.owns(workspace)) {
        // A cell owns only `status = 'active'` versions
        // (`OWNABLE_WORKSPACES_SQL`, syncCells/ownership.ts). A version in any
        // other status but `preparing` (a copy still being built, which ends
        // `active` or `copy-failed`, versionCopy.ts) is owned by no cell, ever:
        // this uncounted hand-back would repeat forever and hold the
        // workspace's one pending slot. Said, and ended.
        const version = await workspaceRoot(deps.db, workspace)
        if (version && !ownable(version.status)) {
          return await finish('failed', { reason: 'not-ownable', status: version.status }, notOwnableMessage(version.status))
        }
        await release('not owned by this cell', 0, false)
        return { id: claim.id, result: 'not-owned' }
      }
      const version = await workspaceRoot(deps.db, workspace)
      if (!version) return await finish('failed', { reason: 'workspace-gone' }, 'the workspace no longer exists')
      if (version.kind === 'draft') return await finish('failed', { reason: 'draft-unsupported' }, 'imports into a draft are not run by the server')
      // With SYNC_CELL_OWNERSHIP=off `owns` is always true,
      // so this branch must check the status itself. Reproduced on 16fcc6b59:
      // an import ran to `applied` INTO a summary copy still `preparing`,
      // beside the copy queue building it. A preparing copy is waited for; a
      // version that will never be active ends the job.
      if (version.status === VERSION_COPY_PREPARING_STATUS) {
        return await release('the version is a copy still being prepared', retryMs, false)
      }
      if (!ownable(version.status)) return await finish('failed', { reason: 'not-ownable', status: version.status }, notOwnableMessage(version.status))
      if (!version.root_url) throw new ModelImportYield('the workspace has no root yet')
      const repo = deps.repo()
      if (!repo) throw new ModelImportYield('automerge repo warming up')

      // 2. The plan: once, then frozen.
      let plan: ImportPlan
      if (claim.plan == null) {
        await progress('parsing', null)
        const domainId = await defaultDomainId(repo, version.root_url)
        let lastLayout = -1
        const computed = await runPipeline(claim.source, claim.id, domainId, {
          onPhase: (phase) => { void progress(phase, null) },
          onLayoutProgress: (done, total) => {
            // One row write per diagram, never more often.
            if (done === lastLayout) return
            lastLayout = done
            void progress('layout', { done, total })
          },
        }, { format: claim.format, known: claim.known ?? undefined, signal: stopping.signal })
        // The plan this run writes is the plan a resumed run reads back: its
        // JSON form. The worker's structured clone keeps `undefined` fields
        // (`icon: undefined`), which Automerge refuses and JSON drops —
        // measured on pret.dsl: the first run failed where a resume would
        // have succeeded.
        let frozen: unknown = JSON.parse(JSON.stringify(computed))
        assertImportPlan(frozen)
        if (claim.known) {
          const model = await materializeFullModel(repo, version.root_url, undefined, { diagrams: false })
          // Unread is not deleted.
          if (model.missing.length > 0) throw new Error(`${model.missing.length} documents of the model cannot be read`)
          frozen = withoutDeleted(frozen, claim.known, model)
        }
        assertImportPlan(frozen)
        // A source with nothing to import (no element, no view) would pass the
        // presence witness with 0 of 0: refused, not "applied" having done
        // nothing.
        const planned = planCounts(frozen)
        if (planned.objects + planned.diagrams === 0) {
          return await finish('failed', { reason: 'empty' }, 'the DSL declares no element and no view: nothing to import')
        }
        if (!(await deps.store.savePlan(claim, frozen))) throw new ModelImportYield('the plan was not saved: this run no longer holds the row')
        plan = frozen
      } else {
        assertImportPlan(claim.plan)
        plan = claim.plan
      }

      // 3. The write — once. A run that finds `written` set skips it: writing
      // the plan again would put its values back over what users edited since.
      // A run stopped DURING the write still
      // rewrites on resume; that window is a known limit.
      let result = claim.written
      if (!result) {
        await progress('writing', { done: 0, total: plan.objects.length + plan.connections.length + plan.diagrams.length })
        scope = openScope(workspace)
        let written = 0
        const steps: Record<string, number> = {}
        const residency = deps.residency?.() ?? undefined
        const done = await write({
          repo, db: deps.db, workspace, rootUrl: version.root_url, plan, jobId: claim.id, scope,
          residency,
          checkpoint,
          onStep: (step, count) => {
            steps[step] = count
            written = Object.values(steps).reduce((sum, n) => sum + n, 0)
            void progress('writing', { done: written, total: plan.objects.length + plan.connections.length + plan.diagrams.length, step })
          },
        })
        result = { mode: done.mode, documents: done.touchedDocumentIds.length }
        // `written` says the write is durable: never set by a run that crossed
        // the shutdown. The diagrams' tail has no
        // checkpoint of its own and may outlive the drain bound; a run past
        // the stop yields here and its resume rewrites, idempotently.
        await checkpoint()
        if (!(await deps.store.markWritten(claim, result))) throw new ModelImportYield('this run no longer holds the row')
      }

      // 4. Projecting: the presence witness. An ordinary (sharded or
      // monolith) workspace is projected by the fleet's projector, attached on a read; an import
      // resumed after a restart may have no reader, so it attaches it itself
      // (not awaited: a cold build is the read routes' background start too).
      // A summary workspace is projected by the static projector, enqueued
      // by the write.
      if (result.mode !== 'summary' && deps.ensureOrdinaryProjection) {
        void deps.ensureOrdinaryProjection(workspace).catch((error: unknown) => {
          warn(`[model-import] ${label(claim)}: the ordinary projector did not attach: ${String(error)}`)
        })
      }
      const deadline = now() + projectionWaitMs
      let presence = await projectedPresence(deps.db, workspace, plan)
      await progress('projecting', { done: presence.present, total: presence.total })
      while (presence.present < presence.total && now() < deadline) {
        await sleep(projectionPollMs)
        if (lost) throw new ModelImportYield('this run no longer holds the row')
        if (stopping.signal.aborted || !deps.killSwitch()) throw new ModelImportYield('the queue is stopping')
        presence = await projectedPresence(deps.db, workspace, plan)
        await progress('projecting', { done: presence.present, total: presence.total })
      }
      const projectionPending = presence.present < presence.total
      if (projectionPending) {
        warn(`[model-import] ${label(claim)}: applied with ${presence.total - presence.present} of ${presence.total} rows not projected after ${projectionWaitMs} ms (projectionPending)`)
      }
      return await finish('applied', {
        mode: result.mode,
        counts: planCounts(plan),
        entryDiagramId: plan.entryDiagramId,
        warnings: plan.warnings.length,
        layoutFallbacks: layoutFallbacks(plan),
        projectionPending,
        documents: result.documents,
      })
    } catch (error) {
      scope?.retire()
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof ImportPipelineError && error.code === 'aborted') return await release(message, 0, false)
      if (error instanceof ModelImportYield) return await release(message, error.message.includes('warming') ? retryMs : 0, false)
      if (error instanceof ImportPipelineError && (error.code === 'parse' || error.code === 'elk-unavailable' || error.code === 'pipeline')) {
        // Deterministic for this source (or this server's install): a retry
        // would only fail again. Said to the user, never retried.
        return await finish('failed', { reason: error.code }, message)
      }
      if (!deps.owns(workspace)) return await release(`ownership moved: ${message}`, 0, false)
      warn(`[model-import] ${label(claim)}: run ${claim.runs} failed: ${message}`)
      const attempts = claim.attempts + 1
      if (attempts >= maxAttempts && sinceFirstClaim() >= giveUpMs) {
        return await finish('failed', { reason: 'gave-up', attempts }, `gave up after ${attempts} failed run(s): ${message}`)
      }
      return await release(message, backoff(attempts), true)
    } finally {
      clearInterval(heartbeat)
      if (!settled) {
        await deps.store.release(claim, { reason: 'unit ended without handing the row back', retryAfterMs: retryMs, counted: false })
          .catch((error: unknown) => warn(`[model-import] ${label(claim)}: the hand-back failed (the lease returns the row): ${String(error)}`))
      }
    }
  }

  async function tickOnce(): Promise<ModelImportUnitResult[]> {
    const results: ModelImportUnitResult[] = []
    for (const candidate of await deps.store.candidates(32)) {
      if (stopping.signal.aborted || !deps.killSwitch()) break
      // A job of another cell's workspace is left to that cell — unless its
      // version is one no cell can ever own: then any cell claims it,
      // and `runUnit` re-reads the status and ends it.
      if (!deps.owns(candidate.workspace) && ownable(candidate.versionStatus)) continue
      const claim = await deps.store.claim(candidate.id)
      if (!claim) continue
      try {
        results.push(await runUnit(claim))
      } catch (error) {
        warn(`[model-import] job ${candidate.id}: unit failed outside its hand-back (the lease returns the row): ${String(error)}`)
      }
    }
    return results
  }

  return {
    tick: () => {
      // One tick at a time in this process: a nudge during a long import
      // waits for it instead of claiming beside it.
      if (inFlight) return inFlight
      inFlight = tickOnce().finally(() => { inFlight = null })
      return inFlight
    },
    resume: () => deps.store.releaseOwnClaims(),
    // Bounded below the 30 s forced exit: past the bound the shutdown goes on
    // (Automerge drain, ownership release) and the row comes back by its lease.
    drain: async () => {
      stopping.abort()
      const running = inFlight
      if (!running) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const bounded = await Promise.race([
        running.then(() => true, () => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), drainBoundMs) }),
      ])
      if (timer) clearTimeout(timer)
      if (!bounded) warn(`[model-import] the import in flight did not stop within ${drainBoundMs} ms; shutdown goes on, its row returns by lease`)
    },
  }
}
