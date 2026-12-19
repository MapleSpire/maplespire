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
 * Local MCP server (stdio) — for agents without remote-MCP support (or that
 * prefer a local process): Claude Code, codex, Gemini CLI, etc.
 *
 * A thin PROXY over the MapleSpire tool REST API: tools come from
 * `GET /api/ai/tools?format=mcp`, calls forward to `POST /api/ai/tools/:name`
 * with the configured bearer token. The one rule it holds itself is which
 * arguments name the workspace (`core/mcpArgs.ts`): a proxy older than its
 * server can split the arguments of a newer tool wrongly.
 *
 * Run:
 *   MAPLESPIRE_URL=http://localhost:3001 MAPLESPIRE_TOKEN=bvr_… \
 *     npx tsx server/src/ai/adapters/mcp/stdio.ts
 *
 * Claude Code:
 *   claude mcp add maplespire -e MAPLESPIRE_URL=… -e MAPLESPIRE_TOKEN=… \
 *     -- npx tsx server/src/ai/adapters/mcp/stdio.ts
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { splitMcpArgs } from '../../core/mcpArgs.js'

/** MAPLESPIRE_URL, parsed once: an http(s) origin plus an optional path prefix. */
const BASE = parseBaseUrl(process.env.MAPLESPIRE_URL ?? 'http://localhost:3001')

function parseBaseUrl(raw: string): URL {
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`MAPLESPIRE_URL must be an http(s) URL, got ${url.protocol}`)
  }
  return url
}

/** An API URL under BASE. `path` is a fixed route; callers encode any segment. */
function apiUrl(path: string, query: Record<string, string> = {}): URL {
  const url = new URL(BASE.href)
  url.pathname = `${url.pathname.replace(/\/$/, '')}${path}`
  url.search = ''
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  return url
}
const TOKEN = process.env.MAPLESPIRE_TOKEN

function headers(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
  }
}

interface RemoteTool {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
}

let toolCache: RemoteTool[] | null = null

async function fetchTools(): Promise<RemoteTool[]> {
  if (toolCache) return toolCache
  const res = await fetch(apiUrl('/api/ai/tools', { format: 'mcp' }), { headers: headers() })
  if (!res.ok) {
    throw new Error(`MapleSpire tool listing failed: HTTP ${res.status} — check MAPLESPIRE_URL/MAPLESPIRE_TOKEN`)
  }
  const body = (await res.json()) as { tools: RemoteTool[] }
  toolCache = body.tools
  return toolCache
}

const server = new Server({ name: 'maplespire-local', version: '1.0.0' }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: (await fetchTools()).map((t) => ({
    name: t.name,
    ...(t.title ? { title: t.title } : {}),
    description: t.description ?? '',
    inputSchema: t.inputSchema,
  })),
}))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name
  // `{ landscapeId?, versionId?, input }` IS the tool door's body.
  const body = splitMcpArgs(name, req.params.arguments)
  // Encoded into ONE path segment before it meets the URL: the tool name comes
  // from the MCP client and must never reach the host or add a path segment.
  const toolSegment = encodeURIComponent(name)
  const res = await fetch(apiUrl(`/api/ai/tools/${toolSegment}`), {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  })
  const answer = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string }
  if (!res.ok) {
    return {
      content: [{ type: 'text' as const, text: answer.error ?? `HTTP ${res.status}` }],
      isError: true,
    }
  }
  const text = typeof answer.result === 'string' ? answer.result : JSON.stringify(answer.result, null, 1)
  return { content: [{ type: 'text' as const, text }] }
})

const transport = new StdioServerTransport()
await server.connect(transport)
console.error(`[maplespire-mcp] connected to ${BASE} (${TOKEN ? 'bearer token set' : 'no token — open/dev mode'})`)
