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
 * EVERY ROUTE IS CLASSIFIED, OR THIS GOES RED.
 *
 * Replaces an earlier census,
 * a regular expression over `app.<verb>('…')` and saw nothing else.
 * Three nets, because each sees what the others cannot:
 *
 *  1. THE GATE IN THE CELL (`classifyRouteRegistrations`): a registration the
 *     table does not name throws, whatever spelling registered it. It sees only
 *     the routes a given configuration registers; the arms below drive it on a
 *     real Express app, and `routeClasses.process.integration.test.ts` boots
 *     the real `index.ts` through it.
 *  2. THE SOURCE SCAN below (TypeScript AST, every non-test file, any receiver):
 *     sees the routes a configuration does NOT register (MCP, the dev outbox,
 *     dev login), and refuses a registration on `app` whose path it cannot read.
 *  3. THE AGREEMENT with `parseWorkspaceHttpRoute`: the class of every row is
 *     checked against the function that actually places, in both directions,
 *     so the table cannot become a second placement list.
 */
import { readdir, readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, METHODS, request, type Server } from 'node:http'
import path from 'node:path'
import express from 'express'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyRequest,
  assertRouteStackClassified,
  classifyRouteRegistrations,
  compileRoutePattern,
  isReplayableRequest,
  registeredRoutes,
  ROUTE_TABLE,
  routeKey,
  RouteStackShapeError,
  UnclassifiedRouteError,
  type RouteEntry,
} from './routeClasses.js'
import { parseWorkspaceHttpRoute } from './workspaceHttpRoute.js'
import { isRoutedWritePath } from './httpProxy.js'
import { TECHNOLOGY_ASSET_PUBLIC_PREFIX } from '../technologies/assets.js'

const SRC = path.resolve(import.meta.dirname, '..')
// Every verb Express 5 defines (one per `http.METHODS`), plus `all`, `use`, `route`.
const VERBS = new Set([...METHODS.map((method) => method.toLowerCase()), 'all', 'use', 'route'])

async function* sources(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      yield* sources(full)
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      yield full
    }
  }
}

interface SourceScan {
  /** `METHOD path` → where. */
  routes: Map<string, string>
  /** Registrations on `app` whose path the scan cannot read. */
  unreadable: string[]
  /** Where the source creates an Express Router. */
  routers: string[]
}

/**
 * Every call `<anything>.<verb>(<path>, …)` — or `<anything>['<verb>'](…)` —
 * whose path is a string literal starting with `/`, or an UPPER_CASE constant
 * exported with a literal value somewhere in the tree. Any receiver, so a
 * Router or an alias of `app` is seen. A call on `app`, `app.router` or a
 * Router whose first argument is neither (and is not the middleware form
 * `use(fn)` nor the setting read `app.get(name)`) is UNREADABLE and fails,
 * rather than being skipped; an ARRAY there is unreadable too (Express reads
 * it as paths). Every `Router()` the source creates is listed.
 */
function scanFiles(files: ReadonlyArray<{ file: string; text: string }>): SourceScan {
  const parsedFiles = files.map(({ file, text }) => ({ file, source: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true) }))
  const constants = new Map<string, string>()
  for (const { source } of parsedFiles) {
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && /^[A-Z][A-Z0-9_]*$/.test(declaration.name.text)
          && declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) {
          constants.set(declaration.name.text, declaration.initializer.text)
        }
      }
    }
  }
  const routes = new Map<string, string>()
  const unreadable: string[] = []
  const routers: string[] = []
  for (const { file, source } of parsedFiles) {
    const where = (node: ts.Node) => `${path.relative(SRC, file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`
    const routerNames = new Set<string>()
    const isRouterCall = (node: ts.Node): boolean => (ts.isCallExpression(node) || ts.isNewExpression(node))
      && /(^|\.)Router$|\[['"`]Router['"`]\]$/.test(node.expression.getText(source))
    const visit = (node: ts.Node) => {
      if (isRouterCall(node)) {
        routers.push(where(node))
        const parent = node.parent
        if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) routerNames.add(parent.name.text)
      }
      const callee = ts.isCallExpression(node) ? node.expression : null
      const verb = callee && ts.isPropertyAccessExpression(callee) ? callee.name.text
        : callee && ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text
          : null
      if (ts.isCallExpression(node) && verb !== null && VERBS.has(verb)) {
        const receiver = (callee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression.getText(source)
        const [first] = node.arguments
        const method = verb === 'use' ? 'USE' : verb.toUpperCase()
        let pathname: string | null = null
        if (first && ts.isStringLiteralLike(first) && first.text.startsWith('/')) pathname = first.text
        else if (first && ts.isIdentifier(first) && constants.has(first.text) && constants.get(first.text)!.startsWith('/')) {
          pathname = constants.get(first.text)!
        }
        if (pathname !== null) routes.set(routeKey(method, pathname), where(node))
        else if (receiver === 'app' || receiver === 'app.router' || routerNames.has(receiver)) {
          const settingRead = verb === 'get' && node.arguments.length === 1 && receiver === 'app'
          const middleware = verb === 'use' && first !== undefined && !ts.isArrayLiteralExpression(first) && (
            (!ts.isStringLiteralLike(first) && !ts.isIdentifier(first))
            || (ts.isIdentifier(first) && !/^[A-Z]/.test(first.text))
          )
          if (!settingRead && !middleware) unreadable.push(`${method} ${first?.getText(source) ?? '<none>'}  (${where(node)})`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { routes, unreadable, routers }
}

async function scanSources(): Promise<SourceScan> {
  const files: Array<{ file: string; text: string }> = []
  for await (const file of sources(SRC)) files.push({ file, text: await readFile(file, 'utf8') })
  return scanFiles(files)
}

const KEYS = ROUTE_TABLE.map((entry) => routeKey(entry.method, entry.path))

/** `/api/x/:id/y` → a request path for it. The parameter value is not a word
 *  any literal segment uses, so it never matches a more specific row. */
const concrete = (template: string): string => template.replace(/:[A-Za-z]+/g, 'P9q')
const requestMethod = (entry: RouteEntry): string => (entry.method === 'ALL' || entry.method === 'USE' ? 'GET' : entry.method)

describe('the table names every route of the source, and nothing else', () => {
  it('the scan finds the routes at all (vacuity)', async () => {
    const { routes } = await scanSources()
    expect(routes.size, 'the source scan found almost nothing — it is broken, not the tree').toBeGreaterThan(200)
  })

  it('NO registered route is missing from the table', async () => {
    const { routes } = await scanSources()
    const table = new Set(KEYS)
    const unclassified = [...routes].filter(([key]) => !table.has(key)).map(([key, where]) => `${key}  (${where})`)
    expect(
      unclassified,
      'these routes are in no class. Add each to ROUTE_TABLE (syncCells/routeClasses.ts) with its class and '
      + 'whether it may be replayed — the cell refuses to register them until then',
    ).toEqual([])
  })

  it('NO registration on `app` has a path the scan cannot read', async () => {
    const { unreadable } = await scanSources()
    expect(unreadable, 'register with a literal path, or an exported UPPER_CASE string constant').toEqual([])
  })

  it('the source creates no Express Router: its routes would carry paths relative to a mount', async () => {
    const { routers } = await scanSources()
    expect(routers, 'the gate refuses to mount one; register on `app` with the full path').toEqual([])
  })

  it('WITNESS of the scan itself: each shape it must see or refuse, on a synthetic source', () => {
    const file = path.join(SRC, '__rc34_virtual__', 'scan.ts')
    const scan = scanFiles([{ file, text: [
      "export const RC34_PATH = '/api/rc34-const'",
      "app.get('/api/rc34-literal', h)",
      "app['post']('/api/rc34-element', h)",
      'app.patch(RC34_PATH, h)',
      'app.get(somePath, h)',
      "app.use(['/api/rc34-array'], h)",
      'app.router.delete(other, h)',
      'const r = express.Router()',
      "const r2 = express['Router']()",
      'const r3 = new express.Router()',
      'r.get(dynamic, h)',
      'app.use((req, res, next) => next())',
      'app.use(cors())',
      'app.use(middlewareFn)',
      "app.get('etag')",
    ].join('\n') }])
    expect([...scan.routes.keys()].sort()).toEqual([
      'GET /api/rc34-literal',
      'PATCH /api/rc34-const',
      'POST /api/rc34-element',
    ])
    expect(scan.unreadable.map((line) => line.split('  (')[0])).toEqual([
      'GET somePath',
      "USE ['/api/rc34-array']",
      'DELETE other',
      'GET dynamic',
    ])
    expect(scan.routers).toHaveLength(3)
  })

  it('the table names no route the source no longer registers', async () => {
    const { routes } = await scanSources()
    expect(KEYS.filter((key) => !routes.has(key)), 'stale rows').toEqual([])
  })

  it('no route is named twice', () => {
    expect(KEYS.length).toBe(new Set(KEYS).size)
  })

  it('the static mount is the constant the technology routes use', () => {
    expect(ROUTE_TABLE.some((entry) => entry.method === 'USE' && entry.path === TECHNOLOGY_ASSET_PUBLIC_PREFIX)).toBe(true)
  })

  it('the module imports nothing but node:http’s method list, so the router process can load it alone', async () => {
    const text = await readFile(new URL('./routeClasses.ts', import.meta.url), 'utf8')
    const imports = text.match(/^\s*import\b.*$/gm) ?? []
    expect(imports.map((line) => line.trim())).toEqual(["import { METHODS } from 'node:http'"])
    // A re-export pulls a module in just the same.
    expect(text).not.toMatch(/^\s*export\b[^\n]*\bfrom\s*['"]/m)
  })
})

describe('each class agrees with parseWorkspaceHttpRoute, both ways', () => {
  const PLACED = new Set(['workspace', 'needs-lookup', 'needs-landscape-default'])
  /** The one workspace-path route a cell checks itself instead of relaying. */
  const UNRELAYED_PATH = new Set(['GET /api/landscapes/:landscapeId/drafts/:draftId/changes'])
  const BODY = { landscapeId: 'L1', versionId: 'V1', apply: true, input: { label: 'x', draftId: 'D1', forkFromVersionId: 'V0' } }

  /** What the cells' placement answers for this row, asked the way its class
   *  is placed — a query, a path, or a body. */
  const parsed = (entry: RouteEntry) => parseWorkspaceHttpRoute(
    `${concrete(entry.path)}?landscapeId=L1&versionId=V1`,
    requestMethod(entry),
    BODY,
  ).kind

  it('a workspace-query row is placed from its query, and only from it', () => {
    const wrong: string[] = []
    for (const entry of ROUTE_TABLE.filter((row) => row.class === 'workspace-query')) {
      const fromQuery = parseWorkspaceHttpRoute(`${concrete(entry.path)}?landscapeId=L1&versionId=V1`, entry.method).kind
      if (fromQuery !== 'workspace') wrong.push(`${entry.method} ${entry.path} → ${fromQuery}`)
    }
    expect(wrong).toEqual([])
  })

  it('a workspace-path or workspace-body row is placed, with its body kept by the proxy', () => {
    const wrong: string[] = []
    for (const entry of ROUTE_TABLE.filter((row) => row.class === 'workspace-path' || row.class === 'workspace-body')) {
      if (UNRELAYED_PATH.has(routeKey(entry.method, entry.path))) continue
      const kind = parsed(entry)
      if (!PLACED.has(kind)) wrong.push(`${entry.method} ${entry.path} → ${kind}`)
      if (!isRoutedWritePath(concrete(entry.path))) wrong.push(`${entry.method} ${entry.path}: not a routed write, its body would be dropped`)
    }
    expect(wrong).toEqual([])
  })

  it('a workspace-PATH row is placed WITHOUT any body: its key is in the path', () => {
    const wrong: string[] = []
    let checked = 0
    for (const entry of ROUTE_TABLE.filter((row) => row.class === 'workspace-path' && !UNRELAYED_PATH.has(routeKey(row.method, row.path)))) {
      checked += 1
      const kind = parseWorkspaceHttpRoute(concrete(entry.path), entry.method).kind
      if (!PLACED.has(kind)) wrong.push(`${entry.method} ${entry.path} → ${kind}`)
    }
    expect(checked, 'vacuity').toBeGreaterThanOrEqual(4)
    expect(wrong).toEqual([])
  })

  it('a workspace-body row is NOT placed without its body (absent passes through to the handler’s 400)', () => {
    // One exception, and it is the handler's own rule: the AI tool door
    // defaults an absent key to `default`/`current` exactly as
    // `resolveAiToolCtx` does, so a bodyless call IS for that workspace.
    const DEFAULTED = new Set(['POST /api/ai/tools/:name'])
    const wrong = ROUTE_TABLE
      .filter((row) => row.class === 'workspace-body')
      .filter((entry) => {
        const kind = parseWorkspaceHttpRoute(concrete(entry.path), entry.method).kind
        return DEFAULTED.has(routeKey(entry.method, entry.path)) ? kind !== 'workspace' : kind !== 'not-workspace'
      })
      .map((entry) => `${entry.method} ${entry.path}`)
    expect(wrong).toEqual([])
  })

  it('a global, per-process, internal or static row is never placed, whatever it carries', () => {
    const wrong: string[] = []
    let checked = 0
    for (const entry of ROUTE_TABLE) {
      if (entry.class.startsWith('workspace-') || entry.class === 'middleware' || entry.class === 'mixed') continue
      checked += 1
      const kind = parsed(entry)
      if (kind !== 'not-workspace') wrong.push(`${entry.class} ${entry.method} ${entry.path} → ${kind}`)
    }
    expect(checked, 'vacuity').toBeGreaterThan(150)
    expect(wrong, 'the table calls these unplaced; the cells place them').toEqual([])
  })

  it('the class apart is exactly the mixed rows and the draft diff: named for the router, never relayed', () => {
    const unrelayed = ROUTE_TABLE.filter((entry) => parsed(entry) === 'unrelayed').map((entry) => routeKey(entry.method, entry.path))
    const mixed = ROUTE_TABLE.filter((entry) => entry.class === 'mixed').map((entry) => routeKey(entry.method, entry.path))
    expect(mixed.length, 'vacuity').toBe(3)
    expect(unrelayed.sort()).toEqual([...mixed, ...UNRELAYED_PATH].sort())
  })
})

describe('the replay attribute and process-local effects', () => {
  const methodDefault = (entry: RouteEntry) => entry.method === 'GET' || entry.method === 'USE'

  it('a row that is not what its method suggests says why', () => {
    const silent = ROUTE_TABLE
      .filter((entry) => entry.replayable !== methodDefault(entry) && !entry.why)
      .map((entry) => `${entry.method} ${entry.path}`)
    expect(silent).toEqual([])
  })

  it('the two one-time-token GETs and the draft diff are not replayable', () => {
    for (const key of [
      'GET /api/auth/callback/:provider',
      'GET /api/auth/verify-email',
      'GET /api/landscapes/:landscapeId/drafts/:draftId/changes',
    ]) {
      expect(ROUTE_TABLE.find((entry) => routeKey(entry.method, entry.path) === key)?.replayable, key).toBe(false)
    }
    expect(isReplayableRequest('GET', '/api/auth/verify-email?token=t')).toBe(false)
    expect(isReplayableRequest('GET', '/api/auth/callback/github?code=c&state=s')).toBe(false)
  })

  it('EVERY row whose replay verdict differs from its method’s is pinned here, by name', () => {
    // `why` explains a difference; it does not pin one. Without this list a GET
    // that writes (a view counter, a quota, a one-time token) turned replayable,
    // and a POST that writes turned replayable, left every arm green
    // A change here is a change of what the router may replay.
    const differing = ROUTE_TABLE.filter((entry) => entry.replayable !== methodDefault(entry))
      .map((entry) => routeKey(entry.method, entry.path)).sort()
    expect(differing).toEqual([
      'GET /api/auth/callback/:provider',
      'GET /api/auth/verify-email',
      'GET /api/automerge/stats',
      'GET /api/landscapes/:landscapeId/drafts/:draftId/changes',
      'GET /api/orgs/:orgId/tag-groups',
      'GET /api/orgs/:orgId/tag-operations/summary',
      'GET /api/orgs/:orgId/tag-settings',
      'GET /api/orgs/:orgId/tags',
      'GET /api/orgs/:orgId/tags/:tagId/assignments',
      'GET /api/orgs/:orgId/tags/:tagId/audit',
      'GET /api/shares/:token',
      'POST /api/automerge/durable-heads',
      'POST /api/landscapes/:landscapeId/versions/:versionId/imports',
      'POST /api/model/durability-witness',
      'POST /api/model/overlay-batches/status',
      'POST /api/model/related-diagram-object-ids',
      'POST /api/model/spotlight',
    ])
  })

  it('the INTERNAL and PER-PROCESS sets are pinned: the router refuses the first from outside, and must not spread the second', () => {
    // A row moved to internal, or a per-process row made
    // global with an acceptedLimit (the default-version defect's shape), was green.
    const of = (routeClass: string) => ROUTE_TABLE.filter((entry) => entry.class === routeClass)
      .map((entry) => routeKey(entry.method, entry.path)).sort()
    expect(of('internal')).toEqual([
      'GET /api/health',
      'GET /api/health/pools',
      'GET /api/ready',
      'GET /metrics',
    ])
    expect(of('per-process')).toEqual([
      'GET /api/automerge/stats',
      'GET /api/dev/outbox',
      'GET /api/dev/outbox/:id',
      'GET /api/platform/automerge-deny-ledger',
      'GET /api/platform/automerge-residency',
      'GET /api/platform/automerge-runtime',
      'GET /api/platform/distributed-runtime',
      'GET /api/platform/read-model/integrity',
      'GET /api/platform/read-model/projector-fleet',
      'GET /api/platform/read-model/render-cache',
      'GET /api/platform/sync-cell',
      'POST /api/platform/automerge-residency/collect',
    ])
  })

  it('every mixed row is not replayable — a tool call inside may write', () => {
    expect(ROUTE_TABLE.filter((entry) => entry.class === 'mixed' && entry.replayable)).toEqual([])
  })

  it('a per-process row names the process state it reports', () => {
    expect(ROUTE_TABLE.filter((entry) => entry.class === 'per-process' && !entry.processLocal)).toEqual([])
  })

  it('a GLOBAL row with a process-local effect states the limit accepted', () => {
    // `PUT …/default-version` was global while its effect stayed in
    // the process that handled it. A global row may only say so with the limit.
    const silent = ROUTE_TABLE
      .filter((entry) => entry.class === 'global' && entry.processLocal && !entry.acceptedLimit)
      .map((entry) => `${entry.method} ${entry.path}`)
    expect(silent).toEqual([])
    expect(ROUTE_TABLE.filter((entry) => entry.acceptedLimit && !entry.processLocal)).toEqual([])
  })

  it('the change of default version is placed, not global', () => {
    const row = ROUTE_TABLE.find((entry) => entry.path === '/api/landscapes/:landscapeId/default-version')
    expect(row?.class).toBe('workspace-path')
    expect(row?.processLocal).toBeTruthy()
  })
})

describe('classifyRequest, what the router will ask', () => {
  it('every row classifies its own request as itself', () => {
    const wrong: string[] = []
    for (const entry of ROUTE_TABLE) {
      if (entry.class === 'middleware') continue
      const url = entry.method === 'USE' ? `${entry.path}/file.svg` : concrete(entry.path)
      const found = classifyRequest(requestMethod(entry), url)
      if (found !== entry) wrong.push(`${entry.method} ${entry.path} → ${found ? `${found.method} ${found.path}` : 'null'}`)
    }
    expect(wrong).toEqual([])
  })

  it('Express’s spellings: HEAD is GET, case and one trailing slash are ignored, a query is not a path', () => {
    expect(classifyRequest('HEAD', '/api/health')?.path).toBe('/api/health')
    expect(classifyRequest('GET', '/API/Model/Search/?q=x')?.path).toBe('/api/model/search')
    expect(classifyRequest('post', '/mcp')?.class).toBe('mixed')
    expect(classifyRequest('DELETE', '/mcp')?.class).toBe('mixed')
    expect(classifyRequest('GET', '/api/orgs/o1/technologies/facets')?.path).toBe('/api/orgs/:orgId/technologies/facets')
    expect(classifyRequest('GET', '/api/orgs/o1/technologies/t1')?.path).toBe('/api/orgs/:orgId/technologies/:technologyId')
  })

  it('an unknown request is null, and null is not replayable', () => {
    for (const [method, url] of [
      ['GET', '/api/nothing-here'],
      ['POST', '/api/model/search'],
      ['GET', '/api/model/object/a/b'],
      ['GET', '/api//health'],
      ['GET', '/apix/health'],
      // A literal dot is a dot (an unescaped `.` matched this).
      ['GET', '/xwell-known/oauth-authorization-server'],
    ] as const) {
      expect(classifyRequest(method, url), `${method} ${url}`).toBeNull()
      expect(isReplayableRequest(method, url)).toBe(false)
    }
  })

  it('it matches the path EXPRESS matches: no `..` resolution, no backslash folding (against a real Express)', async () => {
    // Every row registered on a real app, each answering with its own key;
    // the most literal first, as index.ts registers them.
    const app = express()
    const rows = ROUTE_TABLE.filter((entry) => entry.class !== 'middleware')
      .map((entry) => ({ entry, literals: entry.path.split('/').filter((s) => s && !s.startsWith(':')).length }))
      .sort((a, b) => b.literals - a.literals)
    for (const { entry } of rows) {
      const key = routeKey(entry.method, entry.path)
      const answer: express.RequestHandler = (_req, res) => { res.set('x-row', key).end() }
      const verb = entry.method === 'USE' ? 'use' : entry.method.toLowerCase() as 'get'
      ;(app as unknown as Record<string, (p: string, h: express.RequestHandler) => void>)[verb](entry.path, answer)
    }
    const server = createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    // `fetch` normalises the path; `http.request` sends it as written.
    const expressRow = (method: string, rawPath: string) => new Promise<string | null>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path: rawPath }, (res) => {
        res.resume()
        resolve(typeof res.headers['x-row'] === 'string' ? res.headers['x-row'] : null)
      })
      req.on('error', reject)
      req.end()
    })
    try {
      const probes: Array<[string, string]> = [
        // Divergences (each answered `replayable` before).
        ['POST', '/api/ai/tools/x\\..\\..\\..\\model\\spotlight'],
        ['GET', '/api/shares/x\\..\\..\\..\\api\\health'],
        ['GET', '/api/auth/callback/x\\..\\..\\..\\health'],
        ['GET', '//api/api/health'],
        ['GET', '/api/shares/%2e%2e'],
        ['GET', '/api/shares/x/../../health'],
        ['GET', '/API/Health/?x=1'],
        ['HEAD', '/api/shares/t'],
        ['GET', '/api/health#frag'],
        ['GET', '/api/shares/t#/api/health'],
        // and every row's own request.
        ...rows.map(({ entry }): [string, string] => [
          entry.method === 'ALL' || entry.method === 'USE' ? 'GET' : entry.method,
          entry.method === 'USE' ? `${entry.path}/file.svg` : concrete(entry.path),
        ]),
      ]
      const disagreements: string[] = []
      for (const [method, rawPath] of probes) {
        const served = await expressRow(method, rawPath)
        const found = classifyRequest(method, rawPath)
        const said = found ? routeKey(found.method, found.path) : null
        if (served !== said) disagreements.push(`${method} ${rawPath}: Express ran ${served}, classifyRequest said ${said}`)
      }
      expect(probes.length).toBeGreaterThan(200)
      expect(disagreements).toEqual([])
      // THE KNOWN DIVERGENCE, on the safe side: Express strips the origin of an
      // absolute-form target and runs the row; classifyRequest answers null,
      // which is not replayable. The router strips the origin first.
      for (const [method, absolute, row] of [
        ['GET', 'http://cell.example/api/health', 'GET /api/health'],
        ['GET', 'http://cell.example/api/shares/t', 'GET /api/shares/:token'],
      ] as const) {
        expect(await expressRow(method, absolute), absolute).toBe(row)
        expect(classifyRequest(method, absolute), absolute).toBeNull()
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('a prefix mount matches below itself only', () => {
    expect(classifyRequest('GET', '/assets/technologies/a/b.svg')?.class).toBe('global')
    expect(classifyRequest('GET', '/assets/technologies')?.class).toBe('global')
    expect(classifyRequest('GET', '/assets/technologiesX/a.svg')).toBeNull()
  })

  it('two rows that can match one request agree on everything the table says', () => {
    // The most literal row wins in classifyRequest; Express takes the first
    // registered. Where those could differ, they must not disagree.
    const rows = ROUTE_TABLE.filter((entry) => entry.class !== 'middleware')
    const conflicts: string[] = []
    for (const a of rows) {
      const url = a.method === 'USE' ? `${a.path}/x` : concrete(a.path)
      for (const b of rows) {
        if (a === b) continue
        const sameMethod = a.method === b.method || b.method === 'ALL' || b.method === 'USE'
        if (!sameMethod || !compileRoutePattern(b).test(url.toLowerCase())) continue
        if (a.class !== b.class || a.replayable !== b.replayable || Boolean(a.processLocal) !== Boolean(b.processLocal)) {
          conflicts.push(`${a.method} ${a.path} / ${b.method} ${b.path}`)
        }
      }
    }
    expect(conflicts).toEqual([])
  })

  it('a pattern this module cannot match throws at compile, rather than matching nothing', () => {
    for (const bad of ['/api/x/*rest', '/api/x{/:y}', 'api/x', '/api/(x)']) {
      expect(() => compileRoutePattern({ method: 'GET', path: bad }), bad).toThrow(/unsupported route pattern/)
    }
  })
})

describe('the gate on a real Express app', () => {
  const servers: Server[] = []
  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('a classified route registers and is SERVED; an unclassified one throws at registration', async () => {
    const app = classifyRouteRegistrations(express())
    app.get('/api/health', (_req, res) => { res.json({ ok: true }) })
    expect(() => app.get('/api/not-in-the-table', (_req, res) => { res.end() })).toThrow(UnclassifiedRouteError)
    expect(() => app.post('/api/health', (_req, res) => { res.end() })).toThrow(UnclassifiedRouteError)
    expect(() => app.all('/api/health', (_req, res) => { res.end() })).toThrow(UnclassifiedRouteError)
    expect(() => app.use('/api/not-in-the-table', (_req, _res, next) => next())).toThrow(UnclassifiedRouteError)
    expect(registeredRoutes(app)).toEqual(['GET /api/health'])
    // The refusal names the route AND where it was registered.
    let refusal: unknown
    try { app.patch('/api/rc34-unclassified', (_req, res) => { res.end() }) } catch (error) { refusal = error }
    expect(refusal).toBeInstanceOf(UnclassifiedRouteError)
    expect((refusal as Error).message).toContain('PATCH /api/rc34-unclassified')
    expect((refusal as UnclassifiedRouteError).registeredAt).toMatch(/routeClasses\.test\.ts:\d+:\d+$/)

    const server = createServer(app)
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(200)
    // The refused registration really is absent: Express's own 404.
    expect((await fetch(`http://127.0.0.1:${port}/api/not-in-the-table`)).status).toBe(404)
  })

  it('EVERY verb Express defines is gated — one per http.METHODS, `search` and `propfind` included — and the unreadable forms throw', () => {
    const app = classifyRouteRegistrations(express())
    const handler: express.RequestHandler = (_req, res) => { res.end() }
    const verbs = [...METHODS.map((method) => method.toLowerCase()), 'all']
      .filter((verb) => typeof (app as unknown as Record<string, unknown>)[verb] === 'function')
    expect(verbs, 'Express defines them (vacuity)').toEqual(expect.arrayContaining(['search', 'propfind', 'query', 'put', 'options']))
    for (const verb of verbs) {
      const register = (app as unknown as Record<string, (p: string, h: express.RequestHandler) => unknown>)[verb]
      expect(() => register('/api/x', handler), verb).toThrow(UnclassifiedRouteError)
    }
    expect(() => app.get(['/api/health'], handler)).toThrow(UnclassifiedRouteError)
    expect(() => app.get(/\/api\/health/, handler)).toThrow(UnclassifiedRouteError)
    expect(() => app.use(['/api/health'], handler)).toThrow(UnclassifiedRouteError)
    expect(registeredRoutes(app)).toEqual([])
  })

  it('a router or a sub-application cannot be mounted: its routes are in no row', () => {
    const app = classifyRouteRegistrations(express())
    const router = express.Router()
    router.get('/anything', (_req, res) => { res.end() })
    const subApp = express()
    expect(() => app.use(router)).toThrow(/<a router or sub-application>/)
    expect(() => app.use(subApp)).toThrow(/<a router or sub-application>/)
    // `USE /api` IS a row (authentication): a router under it would hide its routes.
    expect(() => app.use('/api', router)).toThrow(/USE \/api <a router or sub-application>/)
    expect(() => app.use([(_req: unknown, _res: unknown, next: () => void) => next(), router])).toThrow(UnclassifiedRouteError)
    expect(registeredRoutes(app)).toEqual([])
  })

  it('THE END-OF-BOOT READ: what the router holds, whatever spelling put it there', () => {
    const handler: express.RequestHandler = (_req, res) => { res.end() }
    const clean = () => {
      // As index.ts: one middleware mounted BEFORE the gate, then `app.all`,
      // which Express 5 stores as every method of one route.
      const app = express()
      app.use((_req, _res, next) => next())
      classifyRouteRegistrations(app)
      app.all('/mcp', handler)
      app.use((_req, _res, next) => next())
      app.use('/api', (_req, _res, next) => next(), (_req, _res, next) => next())
      app.get('/api/health', handler)
      app.route('/api/ready').get(handler)
      return app
    }
    // CONTROL: a classified app passes, and the census names what it holds.
    expect(assertRouteStackClassified(clean())).toEqual(['ALL /mcp', 'GET /api/health', 'GET /api/ready', 'USE /api'])
    // Each spelling the registration wrapper cannot see, caught here.
    for (const [label, smuggle] of [
      ['app.route().get', (app: express.Express) => { app.route('/api/rc34-route').get(handler) }],
      ['app.router.get', (app: express.Express) => { app.router.get('/api/rc34-router', handler) }],
      ['app.router.use with a path', (app: express.Express) => { app.router.use('/api/rc34-prefix', handler) }],
      ['app.router.use without one', (app: express.Express) => { app.router.use(handler) }],
      ['a router mounted on the router', (app: express.Express) => { app.router.use(express.Router()) }],
      ['a classified path, an unclassified method', (app: express.Express) => { app.route('/api/health').post(handler) }],
      ['a classified path as an ARRAY', (app: express.Express) => { app.route(['/api/health'] as unknown as string).get(handler) }],
    ] as const) {
      const app = clean()
      smuggle(app)
      expect(() => assertRouteStackClassified(app), label).toThrow(UnclassifiedRouteError)
    }
    // An app the gate never saw is an error, not an empty census.
    expect(() => assertRouteStackClassified(express())).toThrow(/never installed/)
  })

  it('a router whose SHAPE the audit cannot read is fatal, and says so instead of accusing a route', () => {
    // This arm runs without a database: it is the one that turns an Express or
    // `router` upgrade red in every CI job, not only the DB-gated boot test.
    const handler: express.RequestHandler = (_req, res) => { res.end() }
    const gated = () => {
      const app = classifyRouteRegistrations(express())
      app.use((_req, _res, next) => next())
      app.get('/api/health', handler)
      return app
    }
    // Fewer middleware layers than accepted use() handlers: storage changed.
    const fewer = gated()
    fewer.router.stack.splice(fewer.router.stack.findIndex((layer) => !layer.route), 1)
    expect(() => assertRouteStackClassified(fewer)).toThrow(RouteStackShapeError)
    // A route layer without a methods object.
    const noMethods = gated()
    const route = noMethods.router.stack.find((layer) => layer.route)!.route as unknown as { methods?: unknown }
    delete route.methods
    expect(() => assertRouteStackClassified(noMethods)).toThrow(RouteStackShapeError)
    // No stack at all.
    const noStack = gated()
    Object.defineProperty(noStack, 'router', { value: {} })
    expect(() => assertRouteStackClassified(noStack)).toThrow(RouteStackShapeError)
    // and a shape error is not a refusal of some route.
    expect(new RouteStackShapeError('x')).not.toBeInstanceOf(UnclassifiedRouteError)
  })

  it('a setting read and a path-less middleware pass through untouched', () => {
    const app = classifyRouteRegistrations(express())
    app.set('etag', false)
    expect(app.get('etag')).toBe(false)
    app.use((_req, _res, next) => next())
    app.use('/api', (_req, _res, next) => next())
    expect(registeredRoutes(app)).toEqual(['USE /api'])
  })

  it('index.ts installs the gate right after holdMutatingRoutes, before any route', async () => {
    // THE WIRE. Without the call the gate is a module nobody runs, and every
    // arm above stays green. The process test reads the census it keeps.
    const source = await readFile(path.join(SRC, 'index.ts'), 'utf8')
    const gate = source.indexOf('\nclassifyRouteRegistrations(app)\n')
    const hold = source.indexOf('\nholdMutatingRoutes(app, inFlightHandlers)\n')
    expect(gate, 'the gate is installed at top level in index.ts').toBeGreaterThan(-1)
    expect(hold).toBeGreaterThan(-1)
    expect(gate).toBeGreaterThan(hold)
    const firstRegistration = source.search(/\napp\.(get|post|put|patch|delete|all|route)\(|\napp\.use\(['A-Z]|\nregister[A-Z]\w*\(app/)
    expect(firstRegistration).toBeGreaterThan(gate)
    expect(source.match(/classifyRouteRegistrations\(app\)/g)).toHaveLength(1)
    // …and reads the router back as the LAST thing main() does, before it
    // says ready; a refusal releases the sync-cell leases on its way out.
    const terminal = source.indexOf('\n  app.use(terminalErrorHandler())\n')
    const readBack = source.indexOf('\n  const routes = assertRouteStackClassified(app)\n  readiness.routes = true\n')
    expect(terminal).toBeGreaterThan(-1)
    expect(readBack).toBeGreaterThan(terminal)
    expect(source.match(/assertRouteStackClassified\(app\)/g)).toHaveLength(1)
    expect(source.match(/readiness\.routes = true/g)).toHaveLength(1)
    // …and it starts false: a cell is not ready before the read-back.
    expect(source).toMatch(/\nconst readiness = \{[^}]*\n {2}routes: false,\n/)
    // …and nothing writes it in the shapes named here: the read-back's
    // assignment and the probe's read are its only two mentions (an
    // Object.assign after the object passed the pin above). A SOURCE
    // pin: an alias, Reflect.set, Object.defineProperty or a duplicated key
    // passes it; no boot polls /api/ready before the
    // census.
    expect(source.match(/readiness\.routes\b/g)).toHaveLength(2)
    expect(source).not.toMatch(/Object\.assign\(\s*readiness\b|\breadiness\[|\.\.\.readiness\b/)
    const fatal = source.slice(source.indexOf('\nmain().catch('))
    expect(fatal).toMatch(/if \(err instanceof UnclassifiedRouteError \|\| err instanceof RouteStackShapeError\) \{/)
    // Bounded: a stalled Redis must not keep a refused cell alive and unready
    // (the ceiling itself is executed in boundedRelease.test.ts).
    expect(fatal).toMatch(/await releaseWithin\(/)
    expect(fatal).toMatch(/readiness\.shuttingDown = true\n[\s\S]*releaseWithin\(/)
  })
})
