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
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { pool } from '../../../db.js'
import { authStage } from '../../../auth/middleware.js'
import { verifyBearerIdentity, type AiIdentity } from '../../core/identity.js'
import { buildMcpServer, type McpDeps, type McpToolRunner } from './buildServer.js'
import { AiToolError } from '../../core/toolContext.js'
import { requestPublicBaseUrl } from '../publicBaseUrl.js'
import { relayInstallFor } from '../httpRoutes.js'
import type { AiToolRelayInstall } from '../../core/toolContext.js'

/**
 * Remote MCP server — Streamable HTTP at `/mcp`, STATELESS mode: one
 * McpServer + transport per request, no session ids. Auth is a Bearer token
 * (`bvr_` PAT or an OAuth-minted token) verified on EVERY request; 401s carry
 * the RFC 9728 `WWW-Authenticate` pointer at our protected-resource metadata
 * so OAuth-capable hosts (Claude Code, claude.ai…) auto-discover the flow
 * (adapters/mcp/oauth.ts).
 *
 * Auth staging: when the platform runs AUTH=off (open local dev), an
 * UNAUTHENTICATED /mcp call is allowed — byte-consistent with every other
 * API surface at that stage. A presented-but-invalid token is still 401'd.
 */

function unauthorized(req: Request, res: Response, detail: string): void {
  res
    .status(401)
    .setHeader(
      'WWW-Authenticate',
      `Bearer resource_metadata="${requestPublicBaseUrl(req)}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="${detail}"`
    )
  res.json({ error: 'unauthorized', detail })
}

export function registerMcpHttpRoutes(app: Express, deps: McpDeps): void {
  // RFC 9728 protected-resource metadata (both the bare and /mcp-suffixed
  // paths — clients derive either from the resource URL).
  const prMetadata = (req: Request, res: Response) => {
    res.json({
      resource: `${requestPublicBaseUrl(req)}/mcp`,
      authorization_servers: [requestPublicBaseUrl(req)],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp'],
    })
  }
  app.get('/.well-known/oauth-protected-resource', prMetadata)
  app.get('/.well-known/oauth-protected-resource/mcp', prMetadata)

  // RETURNED, not `void`: the app holds a mutating handler's promise until it
  // settles (`holdMutatingRoutes`) — an MCP tool
  // call writes workspace documents.
  app.all('/mcp', (req, res) => {
    return handleMcp(req, res, deps).catch((err) => {
      console.error('[mcp] request failed:', err)
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'internal server error' },
          id: null,
        })
      }
    })
  })
}

/**
 * The tool-call relay of one `/mcp` request. Two differences with the agent
 * loops': reads hop too (`AiToolRelayCalls`), and only the bearer crosses.
 * `/mcp` never authenticates a cookie, so forwarding one would let the owner
 * run the tool as a user this door did not recognise.
 */
export function mcpRelayInstallFor(deps: McpDeps, req: Request): AiToolRelayInstall | undefined {
  const install = relayInstallFor(deps, req)
  if (!install) return undefined
  const { authorization } = install.credentials
  return { ...install, calls: 'all', credentials: authorization ? { authorization } : {} }
}

async function handleMcp(req: Request, res: Response, deps: McpDeps): Promise<void> {
  // Listened to BEFORE the first await: `close` is not replayed, and a client
  // that leaves while its token is verified would never be seen to have left.
  let left = false
  const clientLeft = new Promise<void>((resolve) => {
    res.once('close', () => { left = true; resolve() })
  })
  const header = req.headers.authorization
  let identity: AiIdentity | null = null
  if (header?.startsWith('Bearer ')) {
    identity = await verifyBearerIdentity(pool, header.slice('Bearer '.length).trim())
    if (!identity) {
      unauthorized(req, res, 'invalid or revoked token')
      return
    }
  } else if (authStage() !== 'off') {
    unauthorized(req, res, 'missing bearer token')
    return
  }

  // No stream for a server that never speaks first: stateless, it would
  // stay silent and open, and hold the shutdown of this process. The MCP
  // specification has clients take 405 as "no stream here". After the 401
  // above, which is what starts a client's sign-in.
  if (req.method === 'GET') {
    res.status(405).setHeader('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: this server opens no event stream' },
      id: null,
    })
    return
  }

  // A CLIENT THAT LEAVES MUST NOT HOLD THE SHUTDOWN. Once its transport is
  // closed the SDK never settles `handleRequest` (the JSON answer it waits for
  // is dropped), and this handler's promise is what the shutdown waits on. So
  // wait for the answer OR the close — then for the tools that are still
  // running, which may be writing.
  if (left) return
  const running = new Set<Promise<unknown>>()
  const runTool: McpToolRunner = (work) => {
    if (left) return Promise.reject(new AiToolError('the client disconnected before the tool started', 499))
    const tool = work()
    running.add(tool)
    const done = () => { running.delete(tool) }
    tool.then(done, done)
    return tool
  }
  const server = buildMcpServer(deps, identity, mcpRelayInstallFor(deps, req), runTool)
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless — no session tracking
    enableJsonResponse: true,
  })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  // The SDK reads `req.auth` as ITS AuthInfo (our express augmentation types
  // the same property as SessionClaims — hence the cast). Populate it so
  // handler `extra.authInfo` is truthful for any future tool that wants it.
  const sdkReq = req as unknown as import('node:http').IncomingMessage & {
    auth?: { token: string; clientId: string; scopes: string[] }
  }
  sdkReq.auth = identity
    ? { token: 'verified', clientId: identity.tokenId ?? identity.userId, scopes: identity.scopes }
    : undefined
  try {
    await Promise.race([transport.handleRequest(sdkReq, res, req.body), clientLeft])
  } finally {
    while (running.size) await Promise.allSettled(running)
  }
}
