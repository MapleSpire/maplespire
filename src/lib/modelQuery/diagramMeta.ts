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

import type { DiagramMeta } from '../automerge/types'
import type { Comment, Diagram, Flow } from '../../types'
import { workspaceApiFetch } from '../api/http'
import { withWorkspaceParams } from './workspaceParams'
import { currentWorkspaceRef, workspaceRefKey } from '../automerge/workspace'
import type { ModelReadCacheApi } from './modelReadCacheProtocol'
import { getModelReadCacheWorker } from './workerClient'

import { API_BASE } from '../api/base'

type Fetcher = (input: string) => Promise<Response>
let fetcher: Fetcher = (url) => workspaceApiFetch(url)

export function __setDiagramMetaFetchForTest(next: Fetcher | null): void {
  fetcher = next ?? ((url) => workspaceApiFetch(url))
}

function isDiagramMeta(value: unknown): value is DiagramMeta & Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<DiagramMeta>
  return typeof candidate.id === 'string'
    && typeof candidate.name === 'string'
    && (candidate.type === 'context' || candidate.type === 'container' || candidate.type === 'component')
    && typeof candidate.docUrl === 'string'
    && Array.isArray(candidate.objectIds)
    && Array.isArray(candidate.connectionIds)
    && Array.isArray(candidate.groupIds)
}

export interface DiagramBootstrap {
  meta: DiagramMeta
  diagram: Diagram
  comments: Comment[]
  flows: Flow[]
}

/** Resolve one server-materialized diagram stub without opening the full registry. */
export async function fetchDiagramMeta(diagramId: string): Promise<DiagramBootstrap | undefined> {
  const res = await fetcher(
    `${API_BASE}/api/model/diagram-meta?${withWorkspaceParams(`id=${encodeURIComponent(diagramId)}`)}`,
  )
  if (res.status === 404) return undefined
  if (!res.ok) throw new DiagramMetaHttpError(res.status, res.headers.get('Retry-After') !== null)
  const payload = await res.json() as { diagram?: unknown }
  if (!isDiagramMeta(payload.diagram)) throw new Error('diagram-meta API returned an invalid payload')
  const raw = payload.diagram as DiagramMeta & {
    comments?: Record<string, Comment>
    flows?: Record<string, Flow>
    checkpoints?: unknown
    shapeCount?: unknown
    [key: string]: unknown
  }
  const {
    docUrl: _docUrl,
    comments = {},
    flows = {},
    checkpoints: _checkpoints,
    shapeCount: _shapeCount,
    ...diagram
  } = raw
  return {
    meta: raw,
    diagram: diagram as unknown as Diagram,
    comments: Object.values(comments),
    flows: Object.values(flows),
  }
}

export class DiagramMetaHttpError extends Error {
  readonly status: number
  readonly retryable: boolean

  constructor(status: number, retryable: boolean) {
    super(`diagram-meta API -> HTTP ${status}`)
    this.name = 'DiagramMetaHttpError'
    this.status = status
    this.retryable = retryable
  }
}

/** The server did not respond to a diagram-meta request: no answer at all,
 * or a gateway's 502/503/504 for a dead backend. The ONLY failure an offline
 * open may answer from the local copy (`diagrams.ts`, same rule). */
export function isDiagramMetaServerUnreachable(error: unknown): boolean {
  if (error instanceof TypeError) return true
  return error instanceof DiagramMetaHttpError && !error.retryable
    && (error.status === 502 || error.status === 503 || error.status === 504)
}

type DiagramManifestCopy = Pick<ModelReadCacheApi, 'getDiagramManifest'>
let manifestCopy = (): DiagramManifestCopy => getModelReadCacheWorker()

export function __setDiagramManifestCopyForTest(copy: DiagramManifestCopy | null): void {
  manifestCopy = copy ? () => copy : () => getModelReadCacheWorker()
}

/**
 * open a diagram OUTSIDE the session's window with the
 * server down — its stub from the COMPLETE offline copy's manifest (name,
 * type, composition, DiagramDoc URL). Layouts, comments and flows are not
 * invented here: they come from the DiagramDoc itself, which the copy put in
 * the local Automerge store (`storeCopiedDocumentBytes`) and the open then
 * finds there. Undefined when the copy is not complete, does not hold the
 * diagram, or holds a manifest from before the complete offline copy (no name, no URL).
 */
export async function diagramBootstrapFromOfflineCopy(diagramId: string): Promise<DiagramBootstrap | undefined> {
  const answer = await manifestCopy().getDiagramManifest({
    workspaceKey: workspaceRefKey(currentWorkspaceRef()),
    diagramId,
  }, AbortSignal.timeout(10_000))
  const manifest = answer.coverage === 'full' ? answer.manifest : null
  if (!manifest || typeof manifest.name !== 'string' || !manifest.docUrl) return undefined
  const type: Diagram['type'] = manifest.type === 'container' || manifest.type === 'component' ? manifest.type : 'context'
  const meta: DiagramMeta = {
    id: diagramId,
    name: manifest.name,
    type,
    docUrl: manifest.docUrl,
    objectIds: [...manifest.objectIds],
    connectionIds: [...manifest.connectionIds],
    groupIds: [...manifest.groupIds],
    ...(manifest.parentObjectId ? { parentObjectId: manifest.parentObjectId } : {}),
  }
  const diagram = {
    id: diagramId,
    name: manifest.name,
    type,
    objectIds: [...manifest.objectIds],
    connectionIds: [...manifest.connectionIds],
    groupIds: [...manifest.groupIds],
    layouts: {},
    ...(manifest.domainId ? { domainId: manifest.domainId } : {}),
    ...(manifest.parentObjectId ? { parentObjectId: manifest.parentObjectId } : {}),
  } as unknown as Diagram
  return { meta, diagram, comments: [], flows: [] }
}
