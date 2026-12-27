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

import { splitMcpArgs } from '../ai/core/mcpArgs.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { bodyWorkspace, expressMatchablePath, extractFromChangesPath } from './workspaceRouteExtractors.js'

/**
 * THE ROUTES THAT NAME A WORKSPACE AND THAT NO CELL RELAYS (design §3.2).
 *
 * The router places them; a cell that receives one runs it, or refuses it, and
 * never sends it on:
 *  - `mixed` (`/api/ai/chat`, `/api/ai/run`, `/mcp`): one request may touch
 *    several workspaces, and each tool call is already relayed on its own.
 *    Relaying the request would move the conversation to another cell;
 *  - `draft-changes` (`GET …/drafts/:id/changes`): the relay's 5 s header
 *    deadline is below what a large diff takes. The cell checks it instead
 *    (`draftChangesPlacement.ts`).
 *
 * `workspace` is a HINT for the router, `null` when the request names none it
 * can use. It is never a refusal: the handler answers its own 400 or 404.
 */
export interface UnrelayedRoute {
  kind: 'unrelayed'
  route: 'mixed' | 'draft-changes'
  workspace: WorkspaceKey | null
}

const AI_LOOP_PATHS = new Set(['/api/ai/chat', '/api/ai/run'])

export function unrelayedRoute(pathname: string, upperMethod: string, body: unknown): UnrelayedRoute | null {
  const matchable = expressMatchablePath(pathname)
  if (matchable === '/mcp') return { kind: 'unrelayed', route: 'mixed', workspace: mcpWorkspace(body) }
  if (upperMethod === 'POST' && AI_LOOP_PATHS.has(matchable)) {
    return { kind: 'unrelayed', route: 'mixed', workspace: bodyWorkspace(body) }
  }
  if (upperMethod === 'GET' || upperMethod === 'HEAD') {
    const draft = extractFromChangesPath(pathname)
    if (draft) return { kind: 'unrelayed', route: 'draft-changes', workspace: draft }
  }
  return null
}

/** The one workspace the tool calls of this JSON-RPC message run in, or null
 *  when it calls no tool or its calls name several. */
function mcpWorkspace(body: unknown): WorkspaceKey | null {
  let found: WorkspaceKey | null = null
  for (const message of Array.isArray(body) ? body : [body]) {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } }
    if (method !== 'tools/call' || typeof params?.name !== 'string') continue
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {}
    const workspace = bodyWorkspace(splitMcpArgs(params.name, args))
    if (!workspace) return null
    if (found && (found.landscapeId !== workspace.landscapeId || found.versionId !== workspace.versionId)) return null
    found = workspace
  }
  return found
}
