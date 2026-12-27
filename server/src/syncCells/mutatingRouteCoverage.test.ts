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
 * WHAT A PLACED ROUTE DOES ON A CELL THAT DOES NOT OWN ITS WORKSPACE, AND THE AI
 * TOOL DOOR TOOL BY TOOL.
 *
 * The route-level classification that used to live here (a table of the
 * mutating routes under risky prefixes, the rest waved through by prefix) is
 * now `ROUTE_TABLE` in `routeClasses.ts`: every route, reads
 * included, one row each, refused at registration when absent, and checked
 * against `parseWorkspaceHttpRoute` in `routeClasses.test.ts`. This file
 * keeps what that table cannot say: which TOOL behind the one tool door is
 * placed and on which key, which doors install the relay, and the
 * end-to-end arm where a placed row meets a non-owner.
 */
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceHttpRouting, parseWorkspaceHttpRoute } from './workspaceHttpRoute.js'
import { isRoutedWritePath } from './httpProxy.js'
import { AI_TOOL_DOORS } from './workspaceRouteExtractors.js'
import type { SyncCellOwnership } from './ownership.js'
import { listAiTools } from '../ai/core/toolRegistry.js'
import { ROUTE_TABLE, routeKey } from './routeClasses.js'

/** How the end-to-end arm below asks a placed row: `routed` from its query
 *  string, `routed-write` from its body or path. Derived from the shared table,
 *  never listed here. */
type Classification = 'routed' | 'routed-write'

/** The router's OWN predicate, not a re-derivation of it. A rule rebuilt from
 *  `ROUTED_WRITE_PATHS` and the patterns would miss the AI tool doors (which
 *  are neither) and disagree with the router. */
const isRoutedWrite = isRoutedWritePath

/** `POST /api/landscapes/:landscapeId/drafts/:draftId/merge` → a real path. */
const concrete = (pathname: string): string => pathname.replace(/:[A-Za-z]+/g, 'x')

/**
 * THE TOOL-LEVEL TABLE: every WRITE tool the registry serves
 * through `POST /api/ai/tools/:name`, and whether the router places it.
 *
 * The route scan above sees ONE registration for the whole door, so the
 * per-route gate cannot say which tools are placed. This table can, and it is
 * asserted against the REGISTRY in both directions — a write tool added to
 * `workflowTools.ts` that mints documents before a `versions` row exists (the
 * bootstrap family) would otherwise ship placed by nobody, exactly the
 * "new route, green tree" hazard this file exists for, one level down.
 *
 * `placed` is checked against `parseWorkspaceHttpRoute` with a body shaped
 * like the door's (`{ landscapeId, input }`), never trusted from the table.
 */
type ToolClassification = 'fork-key' | 'left-key' | 'body-key'
const AI_WRITE_TOOLS: ReadonlyArray<readonly [string, ToolClassification, string]> = [
  ['create_draft', 'fork-key', 'B2-10a; forks the landscape default under its lease — needs-landscape-default on the body’s landscape'],
  ['create_version', 'fork-key', 'B2-10a; same key, whatever forkFromVersionId says (a merged draft is not lease-able)'],
  ['merge_draft', 'fork-key', 'B2-10a; writes the draft’s PARENT — needs-lookup on the body’s landscape and input.draftId'],
  ['set_default_version', 'left-key', 'like PUT /default-version: placed on the version being LEFT, whose sockets the handling cell drains'],
  // The model family (writeTools, architectTools, catalogTools): every document
  // these touch is CLAIMED, so the storage fence refuses a save on a non-owner
  // by its durable row (`sync-cell-not-owner`) — a REFUSAL that fires after
  // the in-memory mutation, which is why the door is placed on the body's key
  // so the call runs on the owner. New documents they mint go through
  // `createClaimedDocument`.
  ['create_model_object', 'body-key', 'model family: fenced by durable rows; known residual'],
  ['update_model_object', 'body-key', 'model family'],
  ['delete_model_object', 'body-key', 'model family'],
  ['create_connection', 'body-key', 'model family'],
  ['update_connection', 'body-key', 'model family'],
  ['delete_connection', 'body-key', 'model family'],
  ['create_group', 'body-key', 'model family'],
  ['update_group', 'body-key', 'model family'],
  ['delete_group', 'body-key', 'model family'],
  ['create_domain', 'body-key', 'model family'],
  ['update_domain', 'body-key', 'model family'],
  ['create_decision_record', 'body-key', 'model family'],
  ['update_decision_record', 'body-key', 'model family'],
  ['delete_decision_record', 'body-key', 'model family'],
  ['create_diagram', 'body-key', 'model family'],
  ['update_diagram', 'body-key', 'model family'],
  ['set_object_scope_on_diagram', 'body-key', 'model family (writes an existing DiagramDoc, like update_diagram)'],
  ['delete_diagram', 'body-key', 'model family'],
  ['resolve_comment', 'body-key', 'model family'],
  ['reply_to_comment', 'body-key', 'model family'],
  ['create_architecture', 'body-key', 'model family (architectTools)'],
  ['assign_tags', 'body-key', 'model family (catalogTools)'],
  ['remove_tags', 'body-key', 'model family (catalogTools)'],
  ['assign_technology', 'body-key', 'model family (catalogTools)'],
  ['remove_technology', 'body-key', 'model family (catalogTools)'],
]

describe('B2-10a — the AI tool door, tool by tool', () => {
  const aiToolMode = (name: string) => listAiTools().find((tool) => tool.name === name)?.mode
const door = (name: string): string => `/api/ai/tools/${name}`
  // A body shaped like the door's, carrying every field any of the three keys
  // read — so a tool that IS placed is placed here, whatever it keys on.
  const body = { landscapeId: 'L1', versionId: 'V1', input: { label: 'x', draftId: 'D1', forkFromVersionId: 'V0' } }
  const placedKinds = new Set(['workspace', 'needs-lookup', 'needs-landscape-default'])

  it('the table names every WRITE tool the registry serves, and nothing else', () => {
    // BOTH DIRECTIONS, against the registry rather than a list typed from
    // memory: a write tool added to `workflowTools.ts` lands here unclassified
    // and goes red; a tool deleted from the registry rots out of the table.
    const registry = listAiTools().filter((tool) => tool.mode === 'write').map((tool) => tool.name).sort()
    expect(registry.length, 'the registry has no write tools — the scan is broken, not the tree').toBeGreaterThan(20)
    const table = AI_WRITE_TOOLS.map(([name]) => name).sort()
    expect(
      table,
      'a WRITE tool the door serves is in no bucket. If it mints documents before a `versions` row '
      + 'exists (the bootstrap family) it must be placed — add it to AI_TOOL_DOORS with its key; '
      + 'otherwise say why it may run where it lands',
    ).toEqual(registry)
  })

  it('EVERY write tool is placed, and each on the key its row names', () => {
    // THREE KEYS, ONE DOOR. `left-key` is the change of default version, on the
    // default it leaves. `fork-key` is the bootstrap family:
    // the workspace is the landscape's DEFAULT (or the draft's parent), which
    // only a database read can produce, because the lease the storage fence
    // keys a fork on is the default's — never `current`, never the source the
    // body names. `body-key` is everyone else: the workspace the body names,
    // resolved like any other. Getting these two backwards is not a routing
    // nicety — a fork sent on `{landscape, current}` reaches a cell that does
    // not hold the lease it needs and is refused there.
    const wrong: string[] = []
    for (const [name, kind] of AI_WRITE_TOOLS) {
      const parsed = parseWorkspaceHttpRoute(door(name), 'POST', body)
      if (!placedKinds.has(parsed.kind)) {
        wrong.push(`${name}: not placed at all — parseWorkspaceHttpRoute says ${parsed.kind}`)
        continue
      }
      // Only the change of default may run where it lands when no cell can own
      // the default: a creation there must be refused.
      const actual: ToolClassification = parsed.kind === 'workspace' ? 'body-key'
        : parsed.kind === 'needs-landscape-default' && parsed.unownableDefault === 'local' ? 'left-key' : 'fork-key'
      if (kind !== actual) wrong.push(`${name}: table says ${kind}, router says ${actual}`)
      // …and the proxy's own predicate agrees, because that is what decides the
      // body rebuild and the 45 s deadline once the request IS placed. EVERY
      // tool door is a routed write now: a body-placed call proxied bodyless
      // reaches the owner with nothing to apply.
      if (!isRoutedWrite(door(name))) wrong.push(`${name}: placed, but isRoutedWritePath says false — its body would be dropped`)
    }
    expect(wrong).toEqual([])
  })

  it('the FORK-keyed set IS the bootstrap family, and the extractor table agrees with this one', () => {
    const forked = AI_WRITE_TOOLS.filter(([, kind]) => kind === 'fork-key').map(([name]) => name).sort()
    expect(forked).toEqual([...AI_TOOL_DOORS].filter(([, key]) => key !== 'version-being-left' && key !== 'draft').map(([name]) => name).sort())
    expect(forked).toEqual(['create_draft', 'create_version', 'merge_draft'])
  })

  it('READS are placed too, and it is the LOOP that keeps them local', () => {
    // The generic entry places every name the door serves, reads included,
    // because filtering to `mode: 'write'` inside `syncCells/` would import the
    // AI registry and close a dependency cycle. A relayed read is a hop, not a
    // wrong answer.
    const reads = listAiTools().filter((tool) => tool.mode === 'read').map((tool) => tool.name)
    expect(reads.length, 'vacuity: the registry has read tools').toBeGreaterThan(10)
    const unplaced = reads.filter((name) => !placedKinds.has(parseWorkspaceHttpRoute(door(name), 'POST', body).kind))
    expect(unplaced, 'the generic entry places every name the door serves').toEqual([])
    // A read is never fork-keyed: it has no lease to acquire.
    const forkKeyed = reads.filter((name) => parseWorkspaceHttpRoute(door(name), 'POST', body).kind !== 'workspace')
    expect(forkKeyed).toEqual([])
  })

  it('the agent LOOP relays write tools, and one read — the multiplier a read hop would sit in', async () => {
    // A SOURCE PIN, because nothing else can see it: the loop asks the SAME
    // extractor, so without this filter a conversation making forty read calls
    // would make forty cross-cell hops (measured in
    // `aiToolLoopRelay.integration.test.ts`). The direct door still places
    // reads; this is only the loop.
    const registry = await readFile(new URL('../ai/core/toolRegistry.ts', import.meta.url), 'utf8')
    expect(registry).toContain("if (ctx.relay && (def.mode === 'write' || ctx.relay.calls === 'all'\n    || (AI_TOOL_DOORS.has(def.name) && placesDrafts(ctx.relay.ownership())))) {")
    // The one read that hops: one per review, not one per question.
    expect([...AI_TOOL_DOORS.keys()].filter((name) => aiToolMode(name) === 'read')).toEqual(['get_draft_changes'])
    const routes = await readFile(new URL('../ai/adapters/httpRoutes.ts', import.meta.url), 'utf8')
    expect(routes).toContain("calls: 'writes',")
    expect(routes).not.toContain("calls: 'all'")
  })
})

describe('B2-10b — which AI doors install the tool-call relay, and which must not', () => {
  // A SOURCE PIN, because the difference is invisible to every route scan:
  // the same `resolveAiToolCtx` call sits in four handlers, and every one whose
  // workspace the router could not read must hand it a `relay`: the two loops
  // and `/mcp`. The direct door is what the relay CALLS — a relay there would
  // hop again from the owner. A handler added later that copies the chat
  // door's call without deciding this lands here. `/mcp` is proven end to end
  // by `mcpToolRelay.integration.test.ts`.
  it('the two agent-loop doors and /mcp install it; the direct tool door does not', async () => {
    const routes = await readFile(new URL('../ai/adapters/httpRoutes.ts', import.meta.url), 'utf8')
    const handler = (path: string): string => {
      const start = routes.indexOf(`app.post('${path}'`)
      expect(start, `${path} is registered in httpRoutes.ts`).toBeGreaterThan(-1)
      const end = routes.indexOf('\n  }))', start)
      return routes.slice(start, end)
    }
    expect(handler('/api/ai/chat')).toContain('relay: relayInstallFor(deps, req)')
    expect(handler('/api/ai/run')).toContain('relay: relayInstallFor(deps, req)')
    expect(handler('/api/ai/tools/:name')).not.toContain('relay')
    const mcp = await readFile(new URL('../ai/adapters/mcp/buildServer.ts', import.meta.url), 'utf8')
    expect(mcp).toMatch(/versionId,\s+relay,\s+\}\)/)
    // And the credentials the relay forwards are exactly the two the owner's
    // auth reads — nothing more crosses a cell.
    expect(routes).toContain("const FORWARDED_CREDENTIAL_HEADERS = ['cookie', 'authorization'] as const")
  })

  it('index.ts hands the AI feature the SAME coordinator getter and required-predicate as the router and the bootstrap scope', async () => {
    // THE WIRE ABOVE THE WIRE. `registerAiFeature` accepts the absence of the
    // getter, and without it `relayInstallFor` returns undefined on every
    // loop request: the relay is silently off, every non-owner conversation
    // gets a 503 `sync-cell-not-owner` as a tool error, and the integration
    // suite stays green because it hands `registerAiHttpRoutes` its own
    // getter. index.ts boots a server on import, so the pin is on its source,
    // as in `mergeHandlerWiring.test.ts`.
    const source = await readFile(new URL('../index.ts', import.meta.url), 'utf8')
    const block = (opener: string, closer: string): string => {
      const start = source.indexOf(opener)
      expect(start, `${opener} is in index.ts`).toBeGreaterThan(-1)
      const end = source.indexOf(closer, start)
      expect(end, `${opener} closes with ${closer}`).toBeGreaterThan(start)
      return source.slice(start, end)
    }
    expect(source.match(/const syncCellOwnershipRequired = \(\): boolean => process\.env\.SYNC_CELL_OWNERSHIP === 'on'/g), 'one spelling of the predicate').toHaveLength(1)
    const ai = block('await registerAiFeature(app, {', '})')
    expect(ai).toContain('ownership: () => syncCellOwnership')
    expect(ai).toContain('ownershipRequired: syncCellOwnershipRequired')
    const router = block('app.use(createWorkspaceHttpRouting({', '}))')
    expect(router).toContain('ownership: () => syncCellOwnership')
    expect(router).toContain('ownershipRequired: syncCellOwnershipRequired')
    const scope = block('installBootstrapOwnership({', '})')
    expect(scope).toContain('current: () => syncCellOwnership')
    expect(scope).toContain('required: syncCellOwnershipRequired')
  })
})

/**
 * THE OTHER HALF OF THE GATE: the table says these rows are routed; this drives
 * every one of them through a real middleware and watches what the NON-OWNER
 * does with it.
 *
 * ## What is asserted, and why not a 503 per row
 *
 *  - a non-owner does not REFUSE a routed write, it PROXIES it
 *    (`proxyWorkspaceHttpRequest`) — a 503 on every row would be the defect,
 *    not the proof. 503 is what the router answers when the owner cannot be
 *    RESOLVED, which `workspaceHttpRoute.test.ts` covers on its own;
 *  - `requireWriteAuthority` is not per route (its call sites are
 *    `bootstrapScope.ts` and `mergePlacement.ts`), so there is no per-row line
 *    to delete.
 *
 * So the property asserted below is: A ROUTED ROW MUST NOT EXECUTE ON A CELL
 * THAT DOES NOT OWN ITS WORKSPACE.
 *
 * ## What the local-handler count proves, and what it does not
 *
 * An unchanged `quarantinedMutationCount` and claim count are consequences of a
 * stronger fact, so this measures the fact: the landing cell's handler is never
 * entered. A route that
 * never runs cannot claim a document or quarantine a mutation — there is no
 * code between the middleware and the handler that touches either. Counting the
 * two afterwards would be weaker, not stronger: it would pass for a row that
 * ran and merely happened to write nothing on this input.
 *
 * ## The control that keeps it honest
 *
 * A middleware that proxied EVERYTHING would pass the arm above and be broken.
 * So the same rows are replayed against `owns() = true`, where every one of
 * them must reach the local handler instead. Both directions, same table.
 */
describe('B2-7 — no routed row EXECUTES on a cell that does not own it', () => {
  const servers: Server[] = []
  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop()!
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  async function listen(server: Server): Promise<number> {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test server has no TCP port')
    return address.port
  }

  interface LandingCell {
    port: number
    /** Paths the LOCAL handler served — must stay empty on a non-owner. */
    local: string[]
    /** What the OWNER received — the other side of the same request. The BODY
     *  is kept, not just the path: a body-placed row forwarded bodyless is
     *  proxied, is not local, and is still a lost write. */
    received: Array<{ url: string; body: unknown }>
  }

  /** A cell that is asked about a workspace it does or does not own, with an
   *  owner it can always resolve, so the only variable is `owns()`. */
  async function landingCell(owns: boolean): Promise<LandingCell> {
    const received: Array<{ url: string; body: unknown }> = []
    const ownerApp = express()
    ownerApp.use(express.json())
    ownerApp.all('*splat', (request, response) => {
      received.push({ url: request.originalUrl, body: request.body })
      response.json({ servedBy: 'owner' })
    })
    const ownerServer = createServer(ownerApp)
    servers.push(ownerServer)
    const ownerPort = await listen(ownerServer)

    const local: string[] = []
    const app = express()
    app.use(express.json())
    app.use(createWorkspaceHttpRouting({
      db: {} as never,
      ownership: (): SyncCellOwnership => ({
        enabled: true,
        partitionFor: () => 1,
        ownsPartition: () => owns,
        owns: () => owns,
        fencingToken: () => '9',
        resolveOwner: async () => ({
          cellId: 'owner-cell', token: '9', partition: 1,
          advertiseUrl: `http://127.0.0.1:${ownerPort}`,
        }),
        onOwnershipLost: () => () => undefined,
        snapshot: () => ({ cellId: 'landing-cell', partitionIndex: 0 } as never),
        readSnapshot: () => ({ cellId: 'landing-cell', partitionIndex: 0 } as never),
      } as SyncCellOwnership),
      ownershipRequired: () => true,
      resolveWorkspace: async (_db, requested) => requested,
      authorize: async () => true,
      // The two body-placed families finish in the database on a real cell; the
      // seam exists so this arm can drive them without one. What the statements
      // themselves do is `mergeParentRoute.integration.test.ts` and
      // `landscapeDefaultRoute.integration.test.ts`.
      // A PLACEMENT, not a key: returning the key itself would make
      // `placement.workspace` undefined and every lookup-placed row 404.
      resolveMergeParent: async () => ({ kind: 'workspace', workspace: { landscapeId: 'L-7', versionId: 'V-parent' } }),
      resolveLandscapeDefault: async () => ({ kind: 'workspace', workspace: { landscapeId: 'L-7', versionId: 'V-default' } }),
    }))
    app.all('*splat', (request, response) => {
      local.push(request.originalUrl)
      response.json({ servedBy: 'landing' })
    })
    const landing = createServer(app)
    servers.push(landing)
    return { port: await listen(landing), local, received }
  }

  /** Every row the table calls routed, asked the way ITS family is placed: a
   *  `routed` row from the query string, a `routed-write` row from its body.
   *  Asking a body-placed row with a query string would prove nothing about it
   *  — the same trap the static arm above names. */
  const ROUTED_ROWS: ReadonlyArray<readonly [string, Classification]> = ROUTE_TABLE
    .filter((entry) => entry.method !== 'GET' && entry.class.startsWith('workspace-'))
    .map((entry) => [routeKey(entry.method, entry.path), entry.class === 'workspace-query' ? 'routed' : 'routed-write'] as const)

  const BODY = { landscapeId: 'L-7', versionId: 'V-7', apply: true }

  const ask = (port: number, route: string, kind: Classification): Promise<Response> => {
    const [method, spelling] = route.split(' ') as [string, string]
    const pathname = concrete(spelling)
    const query = kind === 'routed' ? '?landscapeId=L-7&versionId=V-7' : ''
    const body = kind === 'routed' ? {} : BODY
    return fetch(`http://127.0.0.1:${port}${pathname}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it('there are rows to drive at all', () => {
    // VACUITY. Every assertion below iterates this list; an empty one passes
    // them all.
    expect(ROUTED_ROWS.length).toBeGreaterThanOrEqual(10)
  })

  it('NOT ONE routed row reaches the local handler on a non-owner — each is proxied to the owner, WITH its body', async () => {
    const cell = await landingCell(false)
    const executedLocally: string[] = []
    const notProxied: string[] = []
    const lostBody: string[] = []

    for (const [route, kind] of ROUTED_ROWS) {
      const before = cell.local.length
      const answer = await ask(cell.port, route, kind)
      if (cell.local.length > before) executedLocally.push(route)
      if (answer.headers.get('x-maplespire-sync-route') !== 'proxied') {
        notProxied.push(`${route} → ${answer.status} ${answer.headers.get('x-maplespire-sync-route') ?? 'no route header'}`)
      }
      // A body-placed row forwarded bodyless is a LOST WRITE that every status
      // assertion above reads as a success: the owner is reached, answers, and
      // has nothing to apply. So the row is asked for its body back.
      if (kind !== 'routed-write') continue
      const arrived = cell.received.at(-1)?.body
      if (JSON.stringify(arrived) !== JSON.stringify(BODY)) {
        lostBody.push(`${route} → owner received ${JSON.stringify(arrived)}`)
      }
    }

    expect(
      executedLocally,
      'these routed rows RAN on a cell that does not own the workspace. That write does not '
      + 'fail — it succeeds against the wrong cell\'s repo and nothing reports it',
    ).toEqual([])
    expect(notProxied, 'these routed rows were not handed to the owner').toEqual([])
    expect(
      lostBody,
      'these rows are placed FROM THEIR BODY and reached the owner without one. `rebuildsJsonBody` '
      + 'must cover every path the router admits — the invariant its docblock calls "admitted ⇒ body decided"',
    ).toEqual([])
    expect(cell.received, 'the owner received one request per row').toHaveLength(ROUTED_ROWS.length)
  })

  it('CONTROL — the SAME rows all execute locally when the cell DOES own the workspace', async () => {
    // Without this, a middleware that proxied every request in the tree would
    // pass the arm above with full marks.
    const cell = await landingCell(true)
    const proxiedAway: string[] = []
    for (const [route, kind] of ROUTED_ROWS) {
      const before = cell.local.length
      await ask(cell.port, route, kind)
      if (cell.local.length === before) proxiedAway.push(route)
    }
    expect(proxiedAway, 'the owner sent these away instead of serving them').toEqual([])
    expect(cell.received, 'the owner-side server was contacted at all — it must not be').toEqual([])
  })
})
