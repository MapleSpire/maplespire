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

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Repo } from '@automerge/automerge-repo'
import type { z } from 'zod'
import { listAiTools, mcpToolSchema, executeAiTool } from '../../core/toolRegistry.js'
import { splitMcpArgs } from '../../core/mcpArgs.js'
import { resolveAiToolCtx, type AiToolRelayInstall } from '../../core/toolContext.js'
import { toolResultText, normalizeToolError } from '../../core/serialize.js'
import type { AiIdentity } from '../../core/identity.js'
import type { SyncCellOwnership } from '../../../syncCells/ownership.js'

/**
 * Registry → MCP server. Built PER REQUEST (stateless Streamable HTTP), bound
 * to the verified caller identity. Every tool gains optional
 * `landscapeId`/`versionId` params (MCP calls are stateless — no per-session
 * workspace), resolved + access-checked per call via the shared core. Two tools
 * own a `versionId` with another meaning: `mcpArgs.ts`.
 */

export interface McpDeps {
  repo: Repo
  rootUrl: string
  /** The cell's ownership coordinator: same getter and predicate as the HTTP
   *  routing. Absent on a process that never constructs one, where every tool
   *  executes where it lands. */
  ownership?: () => SyncCellOwnership | null
  ownershipRequired?: () => boolean
}

/** Runs one tool call. The HTTP adapter counts the calls with it, so that a
 *  shutdown waits for a tool whose client is gone (`handleMcp`). */
export type McpToolRunner = <T>(work: () => Promise<T>) => Promise<T>

const DESTRUCTIVE = /^(delete_|merge_draft$|set_default_version$)/

export function buildMcpServer(
  deps: McpDeps,
  identity: AiIdentity | null,
  /** The tool-call relay of this HTTP request (`mcpRelayInstallFor`). Not
   *  optional: forgetting it would bring back silently lost writes. */
  relay: AiToolRelayInstall | undefined,
  runTool: McpToolRunner,
): McpServer {
  const server = new McpServer({ name: 'maplespire', version: '1.0.0' })
  for (const def of listAiTools({ scopes: identity?.scopes })) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: mcpToolSchema(def) as z.ZodTypeAny,
        annotations: {
          readOnlyHint: def.mode === 'read',
          destructiveHint: DESTRUCTIVE.test(def.name),
        },
      },
      async (args: unknown, extra: { signal?: AbortSignal }) => {
        try {
          const { landscapeId, versionId, input } = splitMcpArgs(def.name, (args ?? {}) as Record<string, unknown>)
          const result = await runTool(async () => {
            const ctx = await resolveAiToolCtx({
              repo: deps.repo,
              fallbackRootUrl: deps.rootUrl,
              identity,
              landscapeId,
              versionId,
              relay,
            })
            return executeAiTool(ctx, def.name, input, { signal: extra.signal })
          })
          return { content: [{ type: 'text' as const, text: toolResultText(result) }] }
        } catch (err) {
          return {
            content: [{ type: 'text' as const, text: normalizeToolError(err).error }],
            isError: true,
          }
        }
      }
    )
  }
  return server
}
