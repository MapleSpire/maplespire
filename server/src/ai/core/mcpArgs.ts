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
 * The arguments of an MCP tool call carry two things in one flat object: the
 * workspace the call runs in (`landscapeId` / `versionId`, added to every
 * tool) and the tool's own input. This module says which is which.
 *
 * No imports: the stdio proxy, a separate process without the registry or a
 * database, splits its arguments with the same code as `/mcp`.
 */

export const MCP_WORKSPACE_ARGS = ['landscapeId', 'versionId'] as const
export type McpWorkspaceArg = (typeof MCP_WORKSPACE_ARGS)[number]

/**
 * What a workspace name means on a tool whose OWN schema declares it:
 *  - `input` — the tool's argument only. The call runs as if the client had
 *    not named that half of the workspace.
 *  - `input-and-workspace` — the tool's argument, and the call runs there, so
 *    the caller needs access to what it names.
 */
export type McpOwnArgMeaning = 'input' | 'input-and-workspace'

/**
 * Every collision between a tool's own schema and the two workspace names.
 * The registry refuses to build (toolRegistry.ts) when a tool collides without an
 * entry here, when an entry matches no collision, or when it names no tool.
 *
 * `set_default_version` runs in the landscape's current default: its
 * `versionId` is the version to promote, and it must not pick the workspace the
 * caller is authorised on. `switch_workspace` runs in the workspace it names:
 * opening the target is the right the caller needs, and a draft-only grant has
 * no access to the landscape's default.
 */
export const MCP_OWN_ARGS: Readonly<Record<string, Readonly<Partial<Record<McpWorkspaceArg, McpOwnArgMeaning>>>>> = {
  set_default_version: { versionId: 'input' },
  switch_workspace: { landscapeId: 'input-and-workspace', versionId: 'input-and-workspace' },
}

export function mcpOwnArgsOf(toolName: string): Readonly<Partial<Record<McpWorkspaceArg, McpOwnArgMeaning>>> {
  return Object.hasOwn(MCP_OWN_ARGS, toolName) ? MCP_OWN_ARGS[toolName]! : {}
}

/** Split MCP call args into the workspace override + the tool's own input. */
export function splitMcpArgs(toolName: string, args: Record<string, unknown> | undefined): {
  landscapeId?: string
  versionId?: string
  input: Record<string, unknown>
} {
  const own = mcpOwnArgsOf(toolName)
  const input = { ...args }
  const workspace: Partial<Record<McpWorkspaceArg, string>> = {}
  for (const name of MCP_WORKSPACE_ARGS) {
    const value = input[name]
    if (own[name] !== 'input' && typeof value === 'string' && value) workspace[name] = value
    if (!own[name]) delete input[name]
  }
  return { ...workspace, input }
}
