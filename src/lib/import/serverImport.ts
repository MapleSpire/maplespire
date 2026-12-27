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
 * The client of the server-side DSL import.
 *
 * The client sends the SOURCE only; the server parses, lays out and writes,
 * and the diagrams arrive through the ordinary sync. Nothing here touches the
 * store: no local intent, so the save badge has nothing to wait for.
 */

import { API_BASE } from '../api/base'
import { apiFetch } from '../api/http'
import type { WorkspaceRef } from '../automerge/workspace'

export type ServerImportPhase = 'queued' | 'parsing' | 'layout' | 'writing' | 'projecting' | 'done'

export interface ServerImportJob {
  id: string
  landscapeId: string
  versionId: string
  state: 'pending' | 'applied' | 'failed'
  phase: ServerImportPhase
  progress: { done: number; total: number; step?: string } | null
  requestedBy: string
  requestedAt: string
  completedAt: string | null
  lastError: string | null
  attempts: number
  outcome: {
    mode?: string
    entryDiagramId?: string | null
    counts?: { diagrams?: number; flows?: number; objects?: number; connections?: number }
    layoutFallbacks?: number
    projectionPending?: boolean
    reason?: string
  } | null
}

export type StartServerImport =
  /** 202 (a new job) or 200 (the same request again). */
  | { kind: 'started'; job: ServerImportJob }
  /** Another import is running on this workspace: follow it. */
  | { kind: 'active'; job: ServerImportJob }
  /** A draft: the server does not import into drafts. */
  | { kind: 'draft-unsupported' }
  /** The version is not active — a copy still being prepared, or one
   * whose copy failed. Nothing was queued. */
  | { kind: 'version-not-active'; status: string }
  /** The queue is stopped on the server (`MODEL_IMPORT_QUEUE=off`). */
  | { kind: 'queue-off' }
  | { kind: 'error'; status: number; message: string }

const base = (ref: WorkspaceRef) =>
  `${API_BASE}/api/landscapes/${encodeURIComponent(ref.landscapeId)}/versions/${encodeURIComponent(ref.versionId)}/imports`

/** A fresh idempotency key for one click on "Generate". */
export function newClientRequestId(): string {
  return crypto.randomUUID().replace(/-/g, '')
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown }
    if (typeof body.error === 'string') return body.error
  } catch {
    /* not JSON */
  }
  return `HTTP ${response.status}`
}

/** POST the source. Throws only on a network failure (offline): the caller
 * says so, and does NOT fall back silently to the local import. */
export async function startServerImport(ref: WorkspaceRef, source: string, clientRequestId: string): Promise<StartServerImport> {
  const response = await apiFetch(base(ref), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'structurizr-dsl', source, clientRequestId }),
  })
  if (response.status === 202 || response.status === 200) {
    return { kind: 'started', job: ((await response.json()) as { job: ServerImportJob }).job }
  }
  if (response.status === 409) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; job?: ServerImportJob; status?: string }
    if (body.error === 'draft-unsupported') return { kind: 'draft-unsupported' }
    if (body.error === 'version-not-active') return { kind: 'version-not-active', status: body.status ?? 'unknown' }
    if (body.error === 'import-active' && body.job) return { kind: 'active', job: body.job }
    return { kind: 'error', status: 409, message: body.error ?? 'HTTP 409' }
  }
  if (response.status === 503) {
    const message = await errorMessage(response)
    if (message === 'import-queue-off') return { kind: 'queue-off' }
    return { kind: 'error', status: 503, message }
  }
  return { kind: 'error', status: response.status, message: await errorMessage(response) }
}

export async function getServerImport(ref: WorkspaceRef, jobId: string, signal?: AbortSignal): Promise<ServerImportJob | null> {
  const response = await apiFetch(`${base(ref)}/${encodeURIComponent(jobId)}`, { signal })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(await errorMessage(response))
  return ((await response.json()) as { job: ServerImportJob }).job
}

/** The pending import of the workspace, if any (at most one). */
export async function getActiveServerImport(ref: WorkspaceRef, signal?: AbortSignal): Promise<ServerImportJob | null> {
  const response = await apiFetch(`${base(ref)}?active=1`, { signal })
  if (!response.ok) return null
  const { jobs } = (await response.json()) as { jobs: ServerImportJob[] }
  return jobs[0] ?? null
}

/** Done = the job ended, whichever way. */
export const serverImportEnded = (job: ServerImportJob) => job.state !== 'pending'

/**
 * Follow a job until it ends: polls every `intervalMs`, hands each read to
 * `onJob`, resolves with the last read. A failed read is retried at the next
 * beat (the server keeps going without us). Stops on `signal`.
 */
export async function followServerImport(
  ref: WorkspaceRef,
  jobId: string,
  onJob: (job: ServerImportJob) => void,
  options: { intervalMs?: number; signal?: AbortSignal } = {},
): Promise<ServerImportJob | null> {
  const intervalMs = options.intervalMs ?? 1_000
  for (;;) {
    if (options.signal?.aborted) return null
    try {
      const job = await getServerImport(ref, jobId, options.signal)
      if (!job) return null
      onJob(job)
      if (serverImportEnded(job)) return job
    } catch (error) {
      if (options.signal?.aborted) return null
      console.warn('[import] progress read failed; retrying', error)
    }
    await new Promise<void>((resolve) => {
      const onAbort = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => { options.signal?.removeEventListener('abort', onAbort); resolve() }, intervalMs)
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}
