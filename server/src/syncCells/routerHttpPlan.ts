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

import type { IncomingHttpHeaders } from 'node:http'
import { SYNC_HTTP_ROUTED_HEADER } from './httpProxy.js'
import { classifyRequest, type RouteEntry } from './routeClasses.js'
import { expressMatchablePath } from './workspaceRouteExtractors.js'
import { parseWorkspaceHttpRoute, type ParsedWorkspaceHttpRoute } from './workspaceHttpRoute.js'

/**
 * WHAT THE ROUTER DOES WITH A REQUEST, decided without I/O (design §3.2). No
 * list of routes here: the class comes from `ROUTE_TABLE`, the workspace from
 * the function the cells use.
 */

/** The target in origin form (RFC 9112 §3.2.2), otherwise byte for byte: a
 * WHATWG `URL` folds `..` and `\`, and would name another route than the one
 * Express runs (see `classifyRequest`). */
export function originForm(target: string): string {
  const origin = /^https?:\/\/[^/?#]*/i.exec(target)
  if (!origin) return target
  const rest = target.slice(origin[0].length)
  return rest.startsWith('/') ? rest : `/${rest}`
}

const isAutomergePath = (target: string): boolean => expressMatchablePath(target.split(/[?#]/, 1)[0]!) === '/automerge'

export interface RouterHttpPlan {
  target: string
  /** Null for a request no row names: a cell answers it, and it is not replayable. */
  entry: RouteEntry | null
  /** Answered 404 here: the cells' probes and metrics, and a plain request on
   * the WebSocket path. */
  closed: boolean
  /** The workspace is in the JSON body. */
  readsBody: boolean
  /** One request, possibly several workspaces: never marked as routed. */
  mixed: boolean
  /** The answer describes the process that gives it (design §3.5). */
  perProcess: boolean
}

export function planRequest(method: string, rawTarget: string): RouterHttpPlan {
  const target = originForm(rawTarget)
  const entry = classifyRequest(method, target)
  return {
    target,
    entry,
    closed: entry ? entry.class === 'internal' && entry.path !== '/api/health' : isAutomergePath(target),
    readsBody: entry?.class === 'workspace-body' || entry?.class === 'mixed',
    mixed: entry?.class === 'mixed',
    perProcess: entry?.class === 'per-process',
  }
}

/** The cell a per-process request names by `?cell=`; undefined when it names
 * none. Given twice it is no cell's name, and is refused as such. */
export function requestedCell(plan: RouterHttpPlan): string | undefined {
  const query = plan.target.indexOf('?')
  if (!plan.perProcess || query < 0) return undefined
  const named = new URLSearchParams(plan.target.slice(query + 1)).getAll('cell')
  return named.length === 0 ? undefined : named.join(',')
}

/** Where the request says it goes. Only a class that names a workspace is
 * parsed; everything else, `null` included, goes to the pool. */
export function requestedWorkspace(plan: RouterHttpPlan, method: string, body: unknown): ParsedWorkspaceHttpRoute {
  const { entry } = plan
  if (!entry || !(entry.class.startsWith('workspace-') || entry.class === 'mixed')) return { kind: 'not-workspace' }
  return parseWorkspaceHttpRoute(plan.target, method, body)
}

/** The header deadline differs for `/mcp` alone: its headers come when the tool ends. */
export const isMcpRequest = (plan: RouterHttpPlan): boolean => (
  plan.entry !== null && expressMatchablePath(plan.entry.path) === '/mcp'
)

// ------------------------------------------------------------------- bodies

export type InboundBody = 'none' | 'length' | 'chunked' | 'unsupported'

export function inboundBody(headers: IncomingHttpHeaders): InboundBody {
  const coding = headers['transfer-encoding']
  if (coding !== undefined) return coding.trim().toLowerCase() === 'chunked' ? 'chunked' : 'unsupported'
  return Number(headers['content-length'] ?? 0) > 0 ? 'length' : 'none'
}

/** Can the router read this body as the cell's `express.json` will? If not, it
 * is not read at all: the cell answers for it. */
export function isReadableJson(headers: IncomingHttpHeaders): boolean {
  const encoding = headers['content-encoding']?.trim().toLowerCase()
  if (encoding && encoding !== 'identity') return false
  const [type, ...parameters] = (headers['content-type'] ?? '').toLowerCase().split(';').map((part) => part.trim())
  if (type !== 'application/json') return false
  const charset = parameters.find((parameter) => parameter.startsWith('charset='))?.slice('charset='.length).replaceAll('"', '')
  return !charset || charset === 'utf-8' || charset === 'utf8'
}

/** `undefined` when it is not JSON: the cell says so itself. */
export function parseJsonBody(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) as unknown
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ headers

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade'])
/** What `Connection` may not take away: it would unframe the body, or hide from
 * the cell who is asking. */
const NOT_NOMINATED = new Set(['content-length', 'content-type', 'content-encoding', 'set-cookie', 'host', 'cookie',
  'authorization', 'cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip'])
const INTERNAL_PREFIX = 'x-maplespire-sync-'

function endToEnd(raw: readonly string[], drop: (name: string) => boolean): string[] {
  const nominated = new Set<string>()
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() !== 'connection') continue
    for (const name of raw[index + 1]!.toLowerCase().split(',')) nominated.add(name.trim())
  }
  const kept: string[] = []
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase()
    if (HOP_BY_HOP.has(name) || (nominated.has(name) && !NOT_NOMINATED.has(name)) || drop(name)) continue
    kept.push(raw[index]!, raw[index + 1]!)
  }
  return kept
}

/** Methods for which node:http frames nothing by itself. For the others it adds
 * `Transfer-Encoding: chunked` to a request without a body. */
const UNFRAMED_METHODS = new Set(['GET', 'HEAD', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT'])

/**
 * The headers sent to the cell. The body's framing is ALWAYS written here: a
 * chunked `DELETE` whose `Transfer-Encoding` was dropped as hop-by-hop would
 * be sent unframed, and the cell would read its body as a second request.
 * `routed` marks a PLACED request, whatever the client sent under that name.
 */
export function requestHeaders(input: {
  raw: readonly string[]
  method: string
  body: InboundBody
  /** Set when the router holds the body. */
  bufferedLength: number | null
  routed: string | null
}): string[] {
  const { body, bufferedLength } = input
  const headers = endToEnd(input.raw, (name) => name === 'expect' || name.startsWith(INTERNAL_PREFIX)
    || (name === 'content-length' && (bufferedLength !== null || body !== 'length')))
  if (bufferedLength !== null) headers.push('Content-Length', String(bufferedLength))
  else if (body === 'chunked') headers.push('Transfer-Encoding', 'chunked')
  else if (body === 'none' && !UNFRAMED_METHODS.has(input.method)) headers.push('Content-Length', '0')
  // One connection per request all the same: the relay ends it. Asked to close, a
  // cell that answers before the end of an upload resets it, answer included.
  headers.push('Connection', 'keep-alive')
  if (input.routed !== null) headers.push(SYNC_HTTP_ROUTED_HEADER, input.routed)
  return headers
}

/** The headers sent to the client. node:http frames the response again. */
export const responseHeaders = (raw: readonly string[]): string[] => endToEnd(raw, () => false)
