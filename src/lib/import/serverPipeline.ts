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
 * The Structurizr DSL import pipeline as the SERVER runs it.
 *
 * This file is the entry point of `server/src/import/structurizrPipeline.gen.js`,
 * a bundle built by `scripts/build-server-import-bundle.mjs` and compared byte
 * for byte by `src/lib/import/serverImportBundle.test.ts`: the server image is built
 * from `server/` alone and cannot import client source.
 *
 * It is `structurizrSource.run` with three differences, each one a server need:
 * - ELK is loaded FIRST and a failure throws `ElkUnavailableError`. Without it
 *   every diagram silently falls back to the custom engine
 *   — the browser accepts that, a job that
 *   writes the result for every collaborator does not.
 * - Ids come from the caller's `idFactory`, so the job can derive them from its
 *   own id.
 * - Layout progress is reported per diagram.
 */

import { parseWorkspace } from '../structurizr/parser'
import { mapWorkspace } from '../structurizr/mapper'
import { parseWorkspaceJson } from '../structurizr/json/parse'
import { mapWorkspace as mapJsonWorkspace } from '../structurizr/json/mapWorkspace'
import { applyAutoLayout } from '../layout'
import { getElk } from '../layout/elk/elkClient'
import { diagramToDiagramDoc } from '../automerge/projection'
import { withObjectScopesAtBirth } from '../automerge/diagramViewWrite'
import { stripUndefined } from '../automerge/docSafe'
import { isLowerConnectionId } from '../diagrams/lowerRouting'
import type { DiagramDoc } from '../automerge/types'
import { layOutWorkspace } from './structurizrJsonSource'
import type { ImportResult } from './types'

export class ElkUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`elkjs could not be loaded: ${String(cause)}`)
    this.name = 'ElkUnavailableError'
  }
}

export type ServerPipelineFormat = 'structurizr-dsl' | 'structurizr-json'

export interface ServerPipelineOptions {
  /** `structurizr-json`: what the official parser reads in a repository (Git sync). */
  format?: ServerPipelineFormat
  idFactory: () => string
  /** `structurizr-json`: what the workspace already has, by id in the file. The views show it, and it is not in the result. */
  known?: Readonly<Record<string, string>>
  /** The workspace's first domain (`Object.values(ModelMeta.domains)[0].id`,
   * the client store's `domains[0]`), stamped as `importModel` stamps it. */
  defaultDomainId?: string
  onPhase?: (phase: 'parsing' | 'layout') => void
  onLayoutProgress?: (done: number, total: number) => void
}

export interface ServerPipelineResult extends ImportResult {
  /** Per diagram, the candidate the portfolio chose (`custom` = fallback engine). */
  layoutChosen: Record<string, string>
  /** Per diagram, the DiagramDoc content at birth, built as the client's
   * `ensureDiagramDoc` builds it (objectScopes map at birth, derived
   * connections left out, the diagram's flows, no comments, no checkpoints),
   * with every `undefined` dropped (Automerge throws on one). */
  diagramDocs: Record<string, DiagramDoc>
}

/** `importModel`'s rule (modelStore.ts): the default domain on every copy that
 * has none. */
function stampDomain<T extends { domainId?: string }>(item: T, domainId: string | undefined): T {
  return item.domainId || !domainId ? item : { ...item, domainId }
}

export async function runStructurizrPipeline(
  source: string,
  options: ServerPipelineOptions,
): Promise<ServerPipelineResult> {
  try {
    await getElk()
  } catch (error) {
    throw new ElkUnavailableError(error)
  }
  options.onPhase?.('parsing')
  const { mapped, layOut } = options.format === 'structurizr-json' ? mapJson(source, options) : mapDsl(source, options)
  options.onPhase?.('layout')
  const { diagrams, report } = await layOut()
  const layoutChosen: Record<string, string> = {}
  for (const [id, entry] of Object.entries(report.perDiagram)) layoutChosen[id] = entry.chosen
  const domainId = options.defaultDomainId
  const there = new Set(Object.values(options.known ?? {}))
  const stampedDiagrams = diagrams.map((d) => stampDomain(d, domainId))
  const stampedFlows = mapped.flows.map((f) => stampDomain(f, domainId))
  const lowerIds = new Set(mapped.connections.filter((c) => c.kind === 'lower').map((c) => c.id))
  const diagramDocs: Record<string, DiagramDoc> = {}
  for (const diagram of stampedDiagrams) {
    const connectionIds = diagram.connectionIds.filter((id) => !lowerIds.has(id) && !isLowerConnectionId(id))
    diagramDocs[diagram.id] = stripUndefined(diagramToDiagramDoc(
      withObjectScopesAtBirth({ ...diagram, connectionIds }),
      [],
      stampedFlows.filter((f) => f.diagramId === diagram.id),
      [],
    ))
  }
  return {
    objects: mapped.objects.filter(({ id }) => !there.has(id)).map((o) => stampDomain(o, domainId)),
    connections: mapped.connections.filter(({ id }) => !there.has(id)),
    groups: mapped.groups.map((g) => stampDomain(g, domainId)),
    tags: mapped.tags,
    diagrams: stampedDiagrams,
    flows: stampedFlows,
    entryDiagramId: mapped.entryDiagramId,
    warnings: mapped.warnings,
    stats: mapped.stats,
    layoutChosen,
    diagramDocs,
  }
}

function mapDsl(source: string, { idFactory, onLayoutProgress }: ServerPipelineOptions) {
  const mapped = mapWorkspace(parseWorkspace(source), { idFactory })
  return {
    mapped,
    layOut: () => applyAutoLayout(
      mapped.diagrams,
      { objects: mapped.objects, connections: mapped.connections, groups: mapped.groups },
      mapped.layoutHints,
      { onDiagramLaidOut: onLayoutProgress },
    ),
  }
}

function mapJson(source: string, { idFactory, known = {}, onLayoutProgress }: ServerPipelineOptions) {
  const mapped = mapJsonWorkspace(parseWorkspaceJson(source), {
    idFactory: (sourceId) => (sourceId !== undefined && Object.hasOwn(known, sourceId) ? known[sourceId] : idFactory()),
  })
  return { mapped, layOut: () => layOutWorkspace(mapped, { onDiagramLaidOut: onLayoutProgress }) }
}
