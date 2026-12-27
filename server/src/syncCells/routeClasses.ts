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
 * EVERY HTTP ROUTE OF A CELL, ITS CLASS, AND WHETHER IT MAY BE REPLAYED.
 *
 * One table, read by two sides that must agree:
 *
 *  - the CELL, which refuses at registration any route the table does not name
 *    (`classifyRouteRegistrations`, installed in `index.ts` before the first
 *    route) — so an unclassified route cannot be served at all;
 *  - the ROUTER (`routerHttpPlan.ts`), which classifies a request it forwards with
 *    {@link classifyRequest}, and reads {@link RouteEntry.replayable} to decide
 *    what a lost answer means and whether a read waiting for its headers
 *    may be abandoned.
 *
 * The CLASS here does not place anything. Placement is
 * `parseWorkspaceHttpRoute`'s, and `routeClasses.test.ts` asserts the two
 * agree for every row, in both directions (no second
 * list). What this table adds is what that function cannot say: which routes
 * are GLOBAL rather than merely unplaced, which answer for the PROCESS that
 * runs them, and which may be run twice.
 *
 * No import but `node:http`’s list of methods, so the router process can
 * load it without the cell’s dependency graph.
 */

import { METHODS } from 'node:http'

/** One value per kind of route, plus the middleware
 *  mounted on a prefix (which answers no request of its own). */
export type RouteClass =
  /** Placed on the owner of the workspace named by `landscapeId`/`versionId`
   *  in the query (`default`/`current` when absent). */
  | 'workspace-query'
  /** Placed by a key in the PATH, finished by a database read (a landscape's
   *  default version, a draft's parent). */
  | 'workspace-path'
  /** Placed by a key in the JSON BODY. */
  | 'workspace-body'
  /** Names a workspace in its body, but a tool call inside may target another:
   *  placed without the routed marker so the tool relay still serves the rest.
   * The cells pass it through and never relay it. */
  | 'mixed'
  /** No workspace: PostgreSQL rows keyed by user, organisation or token, or
   *  nothing at all. Any healthy cell may answer. */
  | 'global'
  /** The answer describes THE process that answers. */
  | 'per-process'
  /** Liveness, readiness and metrics: not for the outside. */
  | 'internal'
  /** A prefix mount that answers nothing itself (authentication). */
  | 'middleware'

/** The registration verb, upper-cased. `ALL` is `app.all`, `USE` is `app.use`
 *  with a path (a prefix match). */
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'ALL' | 'USE'

export interface RouteEntry {
  readonly method: RouteMethod
  /** The path exactly as registered (an Express 5 pattern; `:name` only). */
  readonly path: string
  readonly class: RouteClass
  /**
   * TRUE ONLY when running the request twice, or abandoning it after it was
   * sent, has no effect beyond a single run: a read, or an effect that
   * converges (create-if-absent, an idempotent repair). It is a property of the
   * ROUTE, not of the method: two `GET`s consume a one-time token.
   * The safe side is `false` — the router then answers a lost response
   * `outcome: "unknown"` instead of `retryable` — so a row that is not sure says
   * `false`. {@link classifyRequest} answers `null` for an unknown request, and
   * {@link isReplayableRequest} reads that as `false`.
   */
  readonly replayable: boolean
  /** Why, when the row is not what its method suggests (a `GET` that writes, a
   *  `POST` that only reads) or its class is not obvious. */
  readonly why?: string
  /**
   * The state of the RUNNING PROCESS the effect or the answer depends on — its
   * Automerge Repo, its sockets, an in-memory lock — when it is not only
   * PostgreSQL or Redis. The defect this field
   * exists for: `PUT …/default-version` was called global while it drained the
   * sockets of the process that handled it. A `global` row that names one must
   * also say, in {@link acceptedLimit}, why sending it to any cell is accepted.
   */
  readonly processLocal?: string
  /** For a `global` row with a {@link processLocal} effect: the limit accepted,
   *  and where it is recorded. */
  readonly acceptedLimit?: string
}

type Extra = Pick<RouteEntry, 'why' | 'processLocal' | 'acceptedLimit'>

function row(key: string, routeClass: RouteClass, replayable: boolean, extra: Extra = {}): RouteEntry {
  const space = key.indexOf(' ')
  return {
    method: key.slice(0, space) as RouteMethod,
    path: key.slice(space + 1),
    class: routeClass,
    replayable,
    ...extra,
  }
}

/** A read, or a converging effect: may be replayed or abandoned. */
const read = (key: string, routeClass: RouteClass, extra?: Extra): RouteEntry => row(key, routeClass, true, extra)
/** Anything else. */
const write = (key: string, routeClass: RouteClass, extra?: Extra): RouteEntry => row(key, routeClass, false, extra)

const ONE_TIME_TOKEN = 'consumes a one-time token: run twice, the second run answers a failure for a success; '
  + 'nginx may still replay it, the effect does not double'
const TAG_QUOTA = 'every tag route consumes the per-org tag request quota (tags/operations.ts `consumeTagRateLimit`): '
  + 'a replay spends it twice'
const NO_FORKER = 'creates a NEW workspace’s documents in the Repo of the process that answers, before any cell can own '
  + 'it: the declared `unfenced / no-forker` population of `bootstrapScope.ts`, counted there; the documents are durable '
  + 'before their rows are published'
const LOCAL_OUTBOX = 'sends mail; with EMAIL_PROVIDER=local the message lands in THIS process’s outbox (email/local.ts: a memory buffer and OUTBOX_DIR, per container), which `GET /api/dev/outbox` reads on whichever cell answers it'
const LOCAL_OUTBOX_LIMIT = 'accepted: the local outbox is a development and bench provider, never production (productionGuardrails.ts); a bench with several cells must read every cell’s outbox'
const DRY_RUN = 'apply only is placed; the dry run is a report that runs where it lands'
const DRY_RUN_REPO = 'the dry run reads `mode.repo` / `mode.residency` of the process that answers (index.ts, beginSummaryMigration): on a non-owner it may report no connected peer'
const TOOL_REPO = 'runs its tools against the Repo of the process that answers (`resolveAiToolCtx`); a tool call aimed at a workspace this cell does not own is relayed to its owner, the rest read local documents'
const TOOL_CONTEXT = 'builds an AI tool context around this process’s Repo (`resolveAiToolCtx`) but opens no document on '
  + 'this route: it reads access and conversation rows from PostgreSQL (read in code)'

/**
 * THE TABLE. Ordered by class. `routeClasses.test.ts`
 * asserts it names every route the source registers and nothing else; the
 * cell refuses at registration anything it does not name.
 */
export const ROUTE_TABLE: readonly RouteEntry[] = [
  // ── workspace-query (E-requête) ───────────────────────────────────────
  read('GET /api/automerge/doc-heads', 'workspace-query'),
  read('POST /api/automerge/durable-heads', 'workspace-query', { why: 'answers durable heads; may flush, mark revives and start a forward pass — converging effects (durableHeads.ts); POST to carry the list' }),
  write('POST /api/automerge/gc', 'workspace-query'),
  read('GET /api/automerge/registry-diagram', 'workspace-query'),
  read('GET /api/automerge/root', 'workspace-query', {
    why: 'may repair the workspace root (`ensureCanonicalWorkspaceRoot`); the repair converges — CAS on `root_url`, an application lock, de-duplicated in the process (maintenance/workspaceRootGuard.ts) — so a replay or an abandon runs it at most once more, harmlessly',
  }),
  read('GET /api/model/cache/changes', 'workspace-query'),
  read('GET /api/model/cache/connections', 'workspace-query'),
  read('GET /api/model/cache/connections/by-endpoints', 'workspace-query'),
  read('GET /api/model/cache/connections/by-ids', 'workspace-query'),
  read('GET /api/model/cache/diagrams', 'workspace-query'),
  read('GET /api/model/cache/diagrams/by-ids', 'workspace-query'),
  read('GET /api/model/cache/estimate', 'workspace-query'),
  read('GET /api/model/cache/events', 'workspace-query', { why: 'an SSE stream; resumed by Last-Event-ID' }),
  read('GET /api/model/cache/objects', 'workspace-query'),
  read('GET /api/model/cache/objects/by-ids', 'workspace-query'),
  write('POST /api/model/compact', 'workspace-query'),
  read('GET /api/model/connection-count', 'workspace-query'),
  read('GET /api/model/connection/:id', 'workspace-query'),
  read('GET /api/model/connections/page', 'workspace-query'),
  read('GET /api/model/decision-records/:id', 'workspace-query'),
  read('GET /api/model/decision-records/page', 'workspace-query'),
  read('GET /api/model/dependencies', 'workspace-query'),
  read('GET /api/model/dependencies/page', 'workspace-query'),
  read('GET /api/model/descendants', 'workspace-query'),
  read('GET /api/model/diagram-meta', 'workspace-query', {
    why: '`view=stored-state` may record that the diagram document is incomplete; the record converges — one open incident per document — so a replay changes nothing (readModel/diagramStoredState.ts)',
  }),
  read('GET /api/model/diagram-render', 'workspace-query'),
  read('GET /api/model/diagrams/page', 'workspace-query'),
  read('POST /api/model/durability-witness', 'workspace-query', { why: 'reads the workspace’s durable heads; POST only to carry the list' }),
  read('GET /api/model/entity-diagrams', 'workspace-query'),
  read('GET /api/model/entity-flows', 'workspace-query'),
  read('GET /api/model/epoch-overrides', 'workspace-query'),
  read('GET /api/model/filter-objects', 'workspace-query'),
  read('GET /api/model/group/:id', 'workspace-query'),
  read('GET /api/model/lookup', 'workspace-query'),
  read('GET /api/model/object-facets', 'workspace-query'),
  read('GET /api/model/object/:id', 'workspace-query'),
  read('GET /api/model/objects/search', 'workspace-query'),
  read('GET /api/model/page-connections', 'workspace-query'),
  read('GET /api/model/page-objects', 'workspace-query'),
  read('POST /api/model/related-diagram-object-ids', 'workspace-query', { why: 'reads the read model; POST only to carry the ids' }),
  read('GET /api/model/related-diagrams', 'workspace-query'),
  read('GET /api/model/search', 'workspace-query'),
  read('POST /api/model/spotlight', 'workspace-query', { why: 'reads the read model; POST only to carry the client’s vocabulary' }),
  read('GET /api/model/tree/children', 'workspace-query'),
  read('GET /api/model/viewer/level', 'workspace-query'),

  // ── workspace-path (E-chemin) ─────────────────────────────────────────
  write('PUT /api/landscapes/:landscapeId/default-version', 'workspace-path', {
    why: 'placed on the owner of the default version being LEFT',
    processLocal: 'drains the sockets of the version being left, which live only in the process that owns it',
  }),
  write('POST /api/landscapes/:landscapeId/drafts', 'workspace-path', { why: 'forks the default version under its lease' }),
  write('GET /api/landscapes/:landscapeId/drafts/:draftId/changes', 'workspace-path', {
    why: 'placed on the draft by the router, never relayed by a cell, which refuses a placed request it does not own. It is not a pure read: it may repair the draft’s root. The repair converges as on `GET /api/automerge/root`, which stays replayable; `false` here is the stricter verdict, kept because the attribute is a boolean',
    processLocal: 'reads the draft and its parent from the Repo of the process that answers',
  }),
  write('POST /api/landscapes/:landscapeId/drafts/:draftId/merge', 'workspace-path', { why: 'writes the draft’s PARENT, placed by a lookup' }),
  write('POST /api/landscapes/:landscapeId/versions', 'workspace-path', { why: 'forks the default version under its lease' }),

  // ── workspace-body (E-corps) ──────────────────────────────────────────
  write('POST /api/ai/tools/:name', 'workspace-body', {
    why: 'one tool call, placed on its body’s key (four tools by a lookup); default/current when the body names none',
    processLocal: 'runs the tool against the Repo of the process that answers — the owner, since the call is always placed',
  }),
  write('POST /api/platform/reference-integrity/repair', 'workspace-body', {
    why: 'APPLY is placed; the dry run is a report that runs where it lands',
    processLocal: 'the dry run reads documents from the Repo of the process that answers',
  }),
  write('POST /api/platform/workspace/demote-summary', 'workspace-body', { why: DRY_RUN, processLocal: DRY_RUN_REPO }),
  write('POST /api/platform/workspace/promote-summary', 'workspace-body', { why: DRY_RUN, processLocal: DRY_RUN_REPO }),
  write('POST /api/platform/workspace/repair-summary-flag', 'workspace-body', { why: DRY_RUN, processLocal: DRY_RUN_REPO }),

  // ── mixed (Mixte) ─────────────────────────────────────────────────────
  write('POST /api/ai/chat', 'mixed', { why: 'an agent loop: tools may target several workspaces, each placed tool call is relayed', processLocal: TOOL_REPO }),
  write('POST /api/ai/run', 'mixed', { why: 'as /api/ai/chat', processLocal: TOOL_REPO }),
  write('ALL /mcp', 'mixed', { why: 'one JSON-RPC session names a workspace per tool call; reads and writes relayed', processLocal: TOOL_REPO }),

  // ── per-process (Par processus) ───────────────────────────────────────
  write('GET /api/automerge/stats', 'per-process', {
    why: '`?eventLoopWindow=consume` resets this process’s event-loop histogram: a second run reads another window',
    processLocal: 'this process’s Repo and event loop',
  }),
  read('GET /api/dev/outbox', 'per-process', { processLocal: 'the local mail outbox of this process (EMAIL_PROVIDER=local)' }),
  read('GET /api/dev/outbox/:id', 'per-process', { processLocal: 'the local mail outbox of this process' }),
  read('GET /api/platform/automerge-deny-ledger', 'per-process', { processLocal: 'this process’s deny ledger' }),
  read('GET /api/platform/automerge-residency', 'per-process', { processLocal: 'documents resident in this process’s Repo' }),
  write('POST /api/platform/automerge-residency/collect', 'per-process', { processLocal: 'collects this process’s residency census' }),
  read('GET /api/platform/automerge-runtime', 'per-process', { processLocal: 'this process’s Automerge runtime' }),
  read('GET /api/platform/distributed-runtime', 'per-process', { processLocal: 'this process’s view of the fleet' }),
  read('GET /api/platform/read-model/integrity', 'per-process', { processLocal: 'this process’s projector' }),
  read('GET /api/platform/read-model/projector-fleet', 'per-process', { processLocal: 'this process’s projector counters' }),
  read('GET /api/platform/read-model/render-cache', 'per-process', { processLocal: 'this process’s render cache' }),
  read('GET /api/platform/sync-cell', 'per-process', { processLocal: 'this process’s leases and partition' }),

  // ── internal (Interne) ────────────────────────────────────────────────
  read('GET /api/health', 'internal'),
  read('GET /api/health/pools', 'internal'),
  read('GET /api/ready', 'internal'),
  read('GET /metrics', 'internal'),

  // ── middleware ────────────────────────────────────────────────────────────
  read('USE /api', 'middleware', { why: 'the bearer bridge and the authentication gate: next(), or their own 401/403' }),

  // ── global (Globale) ──────────────────────────────────────────────────
  read('GET /.well-known/oauth-authorization-server', 'global'),
  read('GET /.well-known/oauth-authorization-server/mcp', 'global'),
  read('GET /.well-known/oauth-protected-resource', 'global'),
  read('GET /.well-known/oauth-protected-resource/mcp', 'global'),
  read('USE /assets/technologies', 'global', { why: 'static files of the technology catalogue, on a volume the cells share' }),
  read('GET /api/ai/conversations', 'global', { processLocal: TOOL_CONTEXT, acceptedLimit: 'no document is read' }),
  write('DELETE /api/ai/conversations/:id', 'global', { processLocal: TOOL_CONTEXT, acceptedLimit: 'no document is read' }),
  read('GET /api/ai/conversations/:id', 'global', { processLocal: TOOL_CONTEXT, acceptedLimit: 'no document is read' }),
  read('GET /api/ai/skill', 'global'),
  read('GET /api/ai/status', 'global', { processLocal: TOOL_CONTEXT, acceptedLimit: 'no document is read' }),
  read('GET /api/ai/tools', 'global'),
  write('POST /api/auth/bootstrap-platform-admin', 'global'),
  write('GET /api/auth/callback/:provider', 'global', {
    why: ONE_TIME_TOKEN,
    processLocal: `first login: ${NO_FORKER}`,
    acceptedLimit: 'no cell can own a workspace that does not exist yet',
  }),
  read('GET /api/auth/config', 'global'),
  write('POST /api/auth/dev-login', 'global', { processLocal: `first login: ${NO_FORKER}`, acceptedLimit: 'no cell can own a workspace that does not exist yet' }),
  write('POST /api/auth/impersonate/exit', 'global'),
  read('GET /api/auth/invite/:token', 'global'),
  write('POST /api/auth/invite/:token/accept', 'global'),
  read('GET /api/auth/login/:provider', 'global'),
  write('POST /api/auth/logout', 'global'),
  read('GET /api/auth/mcp/authorize', 'global'),
  write('POST /api/auth/mcp/authorize', 'global'),
  write('POST /api/auth/mcp/register', 'global'),
  write('POST /api/auth/mcp/token', 'global'),
  read('GET /api/auth/me', 'global'),
  write('POST /api/auth/password-login', 'global', { processLocal: `first login: ${NO_FORKER}`, acceptedLimit: 'no cell can own a workspace that does not exist yet' }),
  read('GET /api/auth/providers', 'global'),
  write('POST /api/auth/register', 'global', { processLocal: LOCAL_OUTBOX, acceptedLimit: LOCAL_OUTBOX_LIMIT }),
  write('POST /api/auth/resend-verification', 'global', { processLocal: LOCAL_OUTBOX, acceptedLimit: LOCAL_OUTBOX_LIMIT }),
  write('POST /api/auth/switch-org', 'global'),
  write('GET /api/auth/verify-email', 'global', { why: ONE_TIME_TOKEN }),
  write('POST /api/automerge/mint-document-ids', 'global', { why: 'mints ids before any document exists: nothing placed to route to' }),
  write('POST /api/automerge/reap-minted-orphans', 'global', {
    why: 'a fleet job under the coordinator’s job lease',
    processLocal: 'deletes server-minted orphans through the Repo of the process that answers',
    acceptedLimit: 'only documents bound to no existing workspace (mintedOrphanReaper.ts), under the job-name lease: no owner is bypassed',
  }),
  read('GET /api/icons', 'global'),
  read('GET /api/icons/packs', 'global'),
  read('GET /api/landscapes', 'global'),
  write('POST /api/landscapes', 'global', { processLocal: NO_FORKER, acceptedLimit: 'no cell can own a workspace that does not exist yet' }),
  write('DELETE /api/landscapes/:landscapeId', 'global'),
  write('PATCH /api/landscapes/:landscapeId', 'global'),
  read('GET /api/landscapes/:landscapeId/drafts', 'global'),
  write('PATCH /api/landscapes/:landscapeId/drafts/:draftId', 'global'),
  read('GET /api/landscapes/:landscapeId/snapshots', 'global'),
  write('POST /api/landscapes/:landscapeId/snapshots', 'global'),
  write('DELETE /api/landscapes/:landscapeId/snapshots/:id', 'global'),
  read('GET /api/landscapes/:landscapeId/snapshots/:id', 'global'),
  write('DELETE /api/landscapes/:landscapeId/versions/:versionId', 'global'),
  write('PATCH /api/landscapes/:landscapeId/versions/:versionId', 'global'),
  read('GET /api/landscapes/:landscapeId/versions/:versionId/git-links', 'global', { why: 'reads `git_links` rows' }),
  write('POST /api/landscapes/:landscapeId/versions/:versionId/git-links', 'global', {
    why: 'reads the repository, then inserts one `git_links` row per workspace. The sync runs on the owner cell, from the row: the nudge is a latency hint',
  }),
  write('POST /api/landscapes/:landscapeId/versions/:versionId/git-links/discover', 'global', { why: 'reads the files of the repository and keeps nothing, but a replay calls Bitbucket for each file again' }),
  write('PATCH /api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId', 'global', { why: 'updates the `git_links` rows of one repository' }),
  write('DELETE /api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId', 'global', { why: 'deletes one `git_links` row' }),
  write('POST /api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId/requests', 'global', { why: 'marks one `git_links` row; the owner cell does what is asked' }),
  write('POST /api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId/decisions', 'global', { why: 'marks one `git_links` row; the owner cell does what is decided' }),
  read('GET /api/landscapes/:landscapeId/versions/:versionId/imports', 'global', { why: 'reads `model_import_jobs` rows' }),
  read('POST /api/landscapes/:landscapeId/versions/:versionId/imports', 'global', {
    why: 'inserts ONE `model_import_jobs` row; a replay with the same `clientRequestId` answers the same job. '
      + 'The job runs on the owner cell, from the row: the nudge to this process’s tick is a latency hint, and the owner’s 2 s tick takes it anyway',
  }),
  read('GET /api/landscapes/:landscapeId/versions/:versionId/imports/:jobId', 'global', { why: 'reads one `model_import_jobs` row' }),
  write('POST /api/link-metadata', 'global', { why: 'an outbound fetch; writes nothing, but a replay fetches the third party again' }),
  write('PATCH /api/me', 'global'),
  read('GET /api/me/ai-tokens', 'global'),
  write('POST /api/me/ai-tokens', 'global'),
  write('DELETE /api/me/ai-tokens/:id', 'global'),
  read('GET /api/me/orgs', 'global'),
  read('GET /api/me/workspace-access', 'global'),
  write('POST /api/model/epoch-overrides/resolve', 'global', { why: 'marks override ROWS by batch id; SQL only' }),
  read('POST /api/model/overlay-batches/status', 'global', { why: 'reads batch status rows; POST only to carry the ids' }),
  write('POST /api/orgs', 'global', { processLocal: `its first landscape: ${NO_FORKER}`, acceptedLimit: 'no cell can own a workspace that does not exist yet' }),
  write('PATCH /api/orgs/:orgId', 'global'),
  read('GET /api/orgs/:orgId/access', 'global'),
  write('PUT /api/orgs/:orgId/access', 'global'),
  read('GET /api/orgs/:orgId/access/preview', 'global'),
  write('DELETE /api/orgs/:orgId/ai-config', 'global'),
  read('GET /api/orgs/:orgId/ai-config', 'global'),
  write('PUT /api/orgs/:orgId/ai-config', 'global'),
  write('POST /api/orgs/:orgId/ai-config/test', 'global', { why: 'calls the AI provider: a replay is a second paid call' }),
  write('PATCH /api/orgs/:orgId/idp-tenant-policy', 'global'),
  read('GET /api/orgs/:orgId/idp-tenants', 'global'),
  write('POST /api/orgs/:orgId/idp-tenants', 'global'),
  write('DELETE /api/orgs/:orgId/idp-tenants/:tenantId', 'global'),
  read('GET /api/orgs/:orgId/invites', 'global'),
  write('POST /api/orgs/:orgId/invites', 'global', { processLocal: LOCAL_OUTBOX, acceptedLimit: LOCAL_OUTBOX_LIMIT }),
  write('DELETE /api/orgs/:orgId/invites/:inviteId', 'global'),
  write('PATCH /api/orgs/:orgId/invites/:inviteId', 'global'),
  read('GET /api/orgs/:orgId/members', 'global'),
  write('DELETE /api/orgs/:orgId/members/:userId', 'global'),
  write('PATCH /api/orgs/:orgId/members/:userId', 'global'),
  read('GET /api/orgs/:orgId/overview', 'global'),
  read('GET /api/orgs/:orgId/read-model-health', 'global'),
  write('POST /api/orgs/:orgId/seed', 'global', {
    processLocal: 'two seeds are kept apart by an in-memory lock, so only within one process',
    acceptedLimit: 'closed in production (ORG_SEED); recorded, not fixed',
  }),
  write('GET /api/orgs/:orgId/tag-groups', 'global', { why: TAG_QUOTA }),
  write('POST /api/orgs/:orgId/tag-groups', 'global'),
  write('PATCH /api/orgs/:orgId/tag-groups/:groupId', 'global'),
  write('POST /api/orgs/:orgId/tag-groups/:groupId/archive', 'global'),
  write('POST /api/orgs/:orgId/tag-groups/:groupId/restore', 'global'),
  write('POST /api/orgs/:orgId/tag-groups/reconcile-local', 'global'),
  write('POST /api/orgs/:orgId/tag-groups/reorder', 'global'),
  write('POST /api/orgs/:orgId/tag-operations/events', 'global'),
  write('GET /api/orgs/:orgId/tag-operations/summary', 'global', { why: TAG_QUOTA }),
  write('GET /api/orgs/:orgId/tag-settings', 'global', { why: TAG_QUOTA }),
  write('PATCH /api/orgs/:orgId/tag-settings', 'global'),
  write('GET /api/orgs/:orgId/tags', 'global', { why: TAG_QUOTA }),
  write('POST /api/orgs/:orgId/tags', 'global'),
  write('PATCH /api/orgs/:orgId/tags/:tagId', 'global'),
  write('POST /api/orgs/:orgId/tags/:tagId/archive', 'global'),
  write('GET /api/orgs/:orgId/tags/:tagId/assignments', 'global', { why: TAG_QUOTA }),
  write('GET /api/orgs/:orgId/tags/:tagId/audit', 'global', { why: TAG_QUOTA }),
  write('POST /api/orgs/:orgId/tags/:tagId/merge', 'global'),
  write('POST /api/orgs/:orgId/tags/:tagId/restore', 'global'),
  write('POST /api/orgs/:orgId/tags/batch', 'global'),
  write('POST /api/orgs/:orgId/tags/reconcile-local', 'global'),
  write('POST /api/orgs/:orgId/tags/reorder', 'global'),
  write('POST /api/orgs/:orgId/tags/resolve', 'global'),
  write('POST /api/orgs/:orgId/tags/usage-summary', 'global'),
  read('GET /api/orgs/:orgId/teams', 'global'),
  write('POST /api/orgs/:orgId/teams', 'global'),
  read('GET /api/orgs/:orgId/teams/:teamId', 'global'),
  write('PATCH /api/orgs/:orgId/teams/:teamId', 'global'),
  write('DELETE /api/orgs/:orgId/teams/:teamId/members/:userId', 'global'),
  write('PUT /api/orgs/:orgId/teams/:teamId/members/:userId', 'global'),
  read('GET /api/orgs/:orgId/technologies', 'global'),
  read('GET /api/orgs/:orgId/technologies/:technologyId', 'global'),
  write('PATCH /api/orgs/:orgId/technologies/:technologyId/lifecycle', 'global'),
  write('POST /api/orgs/:orgId/technologies/:technologyId/merge', 'global'),
  write('POST /api/orgs/:orgId/technologies/:technologyId/revisions', 'global'),
  write('POST /api/orgs/:orgId/technologies/:technologyId/revisions/:revision/approve-private', 'global'),
  write('POST /api/orgs/:orgId/technologies/:technologyId/revisions/:revision/review-private', 'global'),
  write('POST /api/orgs/:orgId/technologies/:technologyId/revisions/:revision/submit-public', 'global'),
  write('POST /api/orgs/:orgId/technologies/ai/research', 'global'),
  write('POST /api/orgs/:orgId/technologies/drafts', 'global'),
  read('GET /api/orgs/:orgId/technologies/facets', 'global'),
  read('GET /api/orgs/:orgId/technologies/search', 'global'),
  write('POST /api/orgs/:orgId/technology-assets', 'global', { why: 'the one upload: a binary body, written to a volume the cells share' }),
  write('DELETE /api/orgs/:orgId/technology-overrides/:technologyId', 'global'),
  write('PUT /api/orgs/:orgId/technology-overrides/:technologyId', 'global'),
  read('GET /api/orgs/:orgId/technology-policy', 'global'),
  write('PATCH /api/orgs/:orgId/technology-policy', 'global'),
  read('GET /api/platform/access-debug', 'global'),
  read('GET /api/platform/audit', 'global'),
  write('POST /api/platform/impersonate', 'global'),
  read('GET /api/platform/impersonations', 'global'),
  write('DELETE /api/platform/impersonations/:id', 'global'),
  read('GET /api/platform/maintenance', 'global'),
  read('GET /api/platform/orgs', 'global'),
  write('POST /api/platform/orgs', 'global'),
  write('PATCH /api/platform/orgs/:orgId', 'global'),
  read('GET /api/platform/overview', 'global'),
  read('GET /api/platform/reference-integrity', 'global', {
    processLocal: 'with `documents=true` it reads documents from the Repo of the process that answers',
    acceptedLimit: 'to be placed when the request names a workspace; until then the answer may be stale',
  }),
  read('GET /api/platform/settings', 'global'),
  write('PATCH /api/platform/settings', 'global'),
  read('GET /api/platform/technologies', 'global'),
  read('GET /api/platform/technologies/:technologyId', 'global'),
  write('PATCH /api/platform/technologies/:technologyId/lifecycle', 'global'),
  write('POST /api/platform/technologies/:technologyId/merge', 'global'),
  write('POST /api/platform/technologies/:technologyId/revisions', 'global'),
  write('POST /api/platform/technologies/:technologyId/revisions/:revision/merge', 'global'),
  write('POST /api/platform/technologies/:technologyId/revisions/:revision/publish', 'global'),
  write('POST /api/platform/technologies/:technologyId/revisions/:revision/reject', 'global'),
  write('POST /api/platform/technologies/:technologyId/revisions/:revision/submit-review', 'global'),
  write('POST /api/platform/technologies/drafts', 'global'),
  read('GET /api/platform/technologies/reviews', 'global'),
  read('GET /api/platform/technologies/search', 'global'),
  read('GET /api/platform/users', 'global'),
  write('PATCH /api/platform/users/:userId', 'global'),
  write('PATCH /api/platform/users/:userId/platform-admin', 'global'),
  read('GET /api/platform/workspaces/regime', 'global'),
  read('GET /api/shares', 'global'),
  write('POST /api/shares', 'global'),
  write('DELETE /api/shares/:token', 'global'),
  write('GET /api/shares/:token', 'global', { why: 'counts a view (`bumpViewCount`) and spends the share rate quota: a replay counts twice' }),
  write('PATCH /api/shares/:token', 'global'),
  read('GET /api/themes', 'global'),
  write('POST /api/themes', 'global'),
  read('GET /api/themes/:id', 'global'),
  write('POST /api/themes/:id/install', 'global'),
  write('POST /api/themes/:id/report', 'global'),
]

/** `METHOD path`, as registered. */
export const routeKey = (method: string, path: string): string => `${method.toUpperCase()} ${path}`

const BY_KEY: ReadonlyMap<string, RouteEntry> = new Map(ROUTE_TABLE.map((entry) => [routeKey(entry.method, entry.path), entry]))

/** The row for a REGISTRATION (`app.<verb>(path)`), or `undefined`. */
export function routeEntryFor(method: string, path: string): RouteEntry | undefined {
  return BY_KEY.get(routeKey(method, path))
}

interface CompiledRoute {
  readonly entry: RouteEntry
  readonly pattern: RegExp
  /** Literal segments: the most specific match wins. */
  readonly literals: number
}

/**
 * The Express 5 pattern as a RegExp over a LOWER-CASED path without its
 * trailing slash — Express matches case-insensitively and tolerates one
 * trailing slash, and `index.ts` changes neither (see `expressMatchablePath`).
 * Only `:name` parameters are understood; any other pattern syntax throws, so a
 * row this function cannot match fails at load instead of matching nothing.
 */
export function compileRoutePattern(entry: Pick<RouteEntry, 'method' | 'path'>): RegExp {
  if (!entry.path.startsWith('/') || /[*{}()?+[\]\\]/.test(entry.path)) {
    throw new Error(`routeClasses: unsupported route pattern ${entry.method} ${entry.path}`)
  }
  const segments = entry.path.toLowerCase().split('/').slice(1).map((segment) => (
    /^:[a-z0-9_]+$/.test(segment) ? '[^/]+' : segment.replace(/[.$^|]/g, (c) => `\\${c}`)
  ))
  const body = `/${segments.join('/')}`
  return new RegExp(entry.method === 'USE' ? `^${body}(?:/.*)?$` : `^${body}$`)
}

const COMPILED: readonly CompiledRoute[] = ROUTE_TABLE
  .filter((entry) => entry.class !== 'middleware')
  .map((entry) => ({
    entry,
    pattern: compileRoutePattern(entry),
    literals: entry.path.split('/').filter((segment) => segment && !segment.startsWith(':')).length,
  }))

const methodMatches = (registered: RouteMethod, requested: string): boolean => (
  registered === 'ALL' || registered === 'USE' || registered === requested
  // Express answers HEAD with the GET handler.
  || (registered === 'GET' && requested === 'HEAD')
)

/**
 * The row a REQUEST lands on, or `null` when no route of the table matches.
 *
 * The path matched is the one EXPRESS matches: the request target cut at the
 * first `?` or `#`, as sent. No `..` resolution, no backslash folding, no
 * decoding: a WHATWG `URL` does all three, and the first version of this
 * function, which used one, answered `GET /api/health` (replayable) for
 * `GET /api/shares/x\..\..\..\api\health`, which Express runs as the share
 * route, which writes (measured by a check against a real
 * Express app; `routeClasses.test.ts` replays those requests against one).
 *
 * A request in ABSOLUTE form (`GET http://host/api/health`, RFC 9112 §3.2.2)
 * is `null` here although Express strips the origin and serves the row
 * (measured;`routeClasses.test.ts` pins the
 * divergence). It errs on the safe side — not replayable — and the router of
 * this one, which receives such requests, must strip the origin first.
 *
 * `null` is not "global": the caller must treat it as not replayable
 * ({@link isReplayableRequest}). A CORS preflight (`OPTIONS`, answered by the
 * `cors` middleware) and a 404 are `null` too. When two rows match, the one
 * with more literal segments wins (`/technologies/facets` over
 * `/technologies/:technologyId`); `routeClasses.test.ts` fails if two rows can
 * match one request and disagree on anything this table says.
 */
export function classifyRequest(method: string, requestUrl: string): RouteEntry | null {
  const end = requestUrl.search(/[?#]/)
  const pathname = end === -1 ? requestUrl : requestUrl.slice(0, end)
  if (!pathname.startsWith('/')) return null
  const lowered = pathname.toLowerCase()
  const normalised = lowered.length > 1 && lowered.endsWith('/') ? lowered.slice(0, -1) : lowered
  const upper = method.toUpperCase()
  let best: CompiledRoute | null = null
  for (const candidate of COMPILED) {
    if (!methodMatches(candidate.entry.method, upper) || !candidate.pattern.test(normalised)) continue
    if (!best || candidate.literals > best.literals) best = candidate
  }
  return best?.entry ?? null
}

/** The replay rules for one request; an unknown request is NOT replayable. */
export function isReplayableRequest(method: string, requestUrl: string): boolean {
  return classifyRequest(method, requestUrl)?.replayable ?? false
}

/** A registration the table does not name. Thrown at registration, or by
 *  {@link assertRouteStackClassified} at the end of boot, so the cell refuses
 *  to start rather than serve a route nobody classified. */
export class UnclassifiedRouteError extends Error {
  constructor(readonly method: string, readonly path: string, readonly registeredAt: string) {
    super(
      `${method} ${path} (registered at ${registeredAt}) is not in ROUTE_TABLE `
      + '(server/src/syncCells/routeClasses.ts). Every route a cell serves must say which class it is (where '
      + 'the router sends it) and whether it may be replayed: a route sent to the wrong cell does not fail, '
      + 'it answers from the wrong place',
    )
    this.name = 'UnclassifiedRouteError'
  }
}

/** The first stack frame outside this module: the file and line that called
 *  the registration, for the refusal's message. */
function callerFrame(): string {
  const frames = (new Error().stack ?? '').split('\n').slice(1).map((line) => line.trim())
  const outside = frames.find((line) => line.startsWith('at ') && !/routeClasses\.[jt]s:/.test(line))
  const match = outside?.match(/\(?((?:file:\/\/)?[^()\s]+:\d+:\d+)\)?$/)
  return match?.[1] ?? 'an unknown caller'
}

/**
 * The verbs that register a route on an Express app: one per HTTP method Node
 * knows (Express 5 defines `app.search`, `app.propfind`… from the same list),
 * plus `all` and `use`. The first version gated nine and a later
 * check registered `app.search('/x')` past it.
 *
 * NOT `route()`: Express's own `app.get`/`app.post`… call `this.route(path)`
 * internally, so gating it would refuse every route twice over (measured: the
 * first version of this gate did). What `app.route('/x').get(h)` and
 * `app.router.get('/x', h)` register is caught at the end of boot by
 * {@link assertRouteStackClassified}, which reads the router itself.
 */
const REGISTRATION_VERBS: readonly string[] = [
  ...new Set([...METHODS.map((method) => method.toLowerCase()), 'all', 'use']),
]

type Registrar = (...args: unknown[]) => unknown

/** An Express router or sub-application: it carries routes of its own, which
 *  a registration on the parent does not name. */
function mountsRoutes(handler: unknown): boolean {
  if (typeof handler !== 'function') return false
  const candidate = handler as { stack?: unknown; handle?: unknown; set?: unknown }
  return Array.isArray(candidate.stack) || (typeof candidate.handle === 'function' && typeof candidate.set === 'function')
}

/** The handler functions of one `use()` call, as Express flattens them. */
const handlersOf = (args: readonly unknown[]): unknown[] => args.flat(Infinity).filter((arg) => typeof arg === 'function')

interface GateRecord {
  /** Every registration the gate accepted, `METHOD path`, in order. */
  readonly keys: string[]
  /** How many router layers the accepted `use()` calls created. */
  useLayers: number
}

const REGISTERED = new WeakMap<object, GateRecord>()

/**
 * THE GATE: every route registered on `app` from now on must be a row
 * of {@link ROUTE_TABLE}, or the registration throws
 * {@link UnclassifiedRouteError}. Called in `index.ts` before the first route,
 * like `holdMutatingRoutes`; `routeClasses.test.ts` pins that order.
 *
 *  - `app.get(name)` with ONE argument reads a setting and is passed through;
 *  - `app.use(fn)` without a path is middleware for every request and is not a
 *    route — unless `fn` is a router or a sub-application, whose routes no
 *    row names: refused. A plain function mounted so can still answer
 *    requests by itself (dispatch by hand, or call a router it holds): neither
 *    this gate nor the end-of-boot read can see that, and the source scan
 *    sees only receivers it can name (such a route was served
 *    from a real boot);
 *  - a path that is not a string (an array, a RegExp) cannot be classified and
 *    throws.
 */
export function classifyRouteRegistrations<App extends object>(app: App): App {
  const target = app as unknown as Record<string, Registrar>
  // Middleware mounted BEFORE the gate (index.ts mounts the in-flight counter
  // first, measured: the first read of index.ts counted one layer too many) is
  // counted here, so the end-of-boot read balances; a ROUTE mounted before the
  // gate is still read and checked there.
  const before = (app as { router?: { stack?: unknown } }).router?.stack
  const premounted = Array.isArray(before) ? (before as RouterLayer[]).filter((layer) => !layer.route).length : 0
  const record: GateRecord = { keys: [], useLayers: premounted }
  REGISTERED.set(app, record)
  for (const verb of REGISTRATION_VERBS) {
    const original = target[verb]
    if (typeof original !== 'function') continue
    const register = original.bind(app)
    target[verb] = (...args: unknown[]) => {
      if (verb === 'get' && args.length === 1) return register(...args)
      const [first] = args
      const method = verb === 'use' ? 'USE' : verb.toUpperCase()
      if (verb === 'use') {
        // Express's own test: the first argument is a PATH unless its first
        // leaf (arrays flattened) is a function. `use(['/a', '/b'], fn)` has a
        // path, and is refused below because it is not a string.
        const hasPath = typeof [first].flat(Infinity)[0] !== 'function'
        const handlers = handlersOf(hasPath ? args.slice(1) : args)
        if (handlers.some(mountsRoutes)) {
          throw new UnclassifiedRouteError('USE', `${typeof first === 'string' ? `${first} ` : ''}<a router or sub-application>`, callerFrame())
        }
        if (!hasPath) {
          const result = register(...args)
          record.useLayers += handlers.length
          return result
        }
      }
      if (typeof first !== 'string') throw new UnclassifiedRouteError(method, String(first), callerFrame())
      if (!routeEntryFor(method, first)) throw new UnclassifiedRouteError(method, first, callerFrame())
      const result = register(...args)
      record.keys.push(routeKey(method, first))
      if (verb === 'use') record.useLayers += handlersOf(args.slice(1)).length
      return result
    }
  }
  return app
}

/** What the gate let through on `app`, in registration order (empty when the
 *  gate was never installed on it). */
export function registeredRoutes(app: object): readonly string[] {
  return REGISTERED.get(app)?.keys ?? []
}

/** The rows of the table this app did NOT register — the routes its
 *  configuration leaves off (MCP, the dev outbox…), sorted. */
export function unregisteredRows(app: object): string[] {
  const registered = new Set(registeredRoutes(app))
  return [...BY_KEY.keys()].filter((key) => !registered.has(key)).sort()
}

/**
 * The router does not have the shape {@link assertRouteStackClassified} reads
 * (Express 5 with `router` 2: `app.router.stack`, `layer.route.methods`, one
 * middleware layer per function given to `use()`). Fatal like a refusal — an
 * audit that cannot read the router has checked nothing — but it says what it
 * is, rather than accusing a route nobody registered (see the
 * reader above). A dependency upgrade is the expected cause.
 */
export class RouteStackShapeError extends Error {
  constructor(detail: string) {
    super(`routeClasses: the Express router does not have the shape the end-of-boot route audit reads (${detail}). `
      + 'Express 5 / router 2 are assumed; check an upgrade of either against routeClasses.test.ts')
    this.name = 'RouteStackShapeError'
  }
}

interface RouterLayer {
  route?: { path?: unknown; methods?: Record<string, boolean> }
  handle?: unknown
}

/**
 * THE SECOND HALF OF THE GATE, run at the end of boot: reads what the app's
 * router actually holds — the source that serves requests, whatever spelling
 * put a route there — and throws {@link UnclassifiedRouteError} on
 *
 *  - a route layer (`app.route('/x').get`, `app.router.get`, a verb the
 *    wrapper did not know) whose method and path are not a row;
 *  - a mounted router or sub-application;
 *  - a middleware layer the gate did not account for (`app.router.use('/x', fn)`
 *    — a prefix mount nobody classified). Express 5's router keeps no path on a
 *    middleware layer, so these are COUNTED against the `use()` calls the gate
 *    accepted.
 *
 * Returns the routes it read, `METHOD path`, plus the prefix mounts the gate
 * accepted, for the boot census.
 */
export function assertRouteStackClassified(app: object): string[] {
  const record = REGISTERED.get(app)
  if (!record) throw new Error('routeClasses: assertRouteStackClassified on an app the gate was never installed on')
  const stack = (app as { router?: { stack?: unknown } }).router?.stack
  if (!Array.isArray(stack)) throw new RouteStackShapeError('app.router.stack is not an array')
  const where = 'app.router.stack, read at the end of boot'
  const routes: string[] = []
  let middleware = 0
  for (const layer of stack as RouterLayer[]) {
    if (layer.route) {
      const { path, methods } = layer.route
      if (!methods || typeof methods !== 'object') throw new RouteStackShapeError('a route layer has no `methods` object')
      // `app.all(path)` does NOT call `route.all`: Express 5 calls the route's
      // method for EVERY http method, so the route holds them all, one by one
      // (measured: the first read of index.ts refused `ACL /mcp`). A route that
      // holds every method, or `_all` (`app.route(p).all`), is the ALL row.
      const isAll = methods._all === true || METHODS.every((name) => methods[name.toLowerCase()] === true)
      const names = isAll ? ['_all'] : Object.keys(methods).filter((key) => methods[key])
      for (const name of names) {
        const method = name === '_all' ? 'ALL' : name.toUpperCase()
        if (typeof path !== 'string') throw new UnclassifiedRouteError(method, String(path), where)
        if (!routeEntryFor(method, path)) throw new UnclassifiedRouteError(method, path, where)
        routes.push(routeKey(method, path))
      }
      continue
    }
    if (mountsRoutes(layer.handle)) throw new UnclassifiedRouteError('USE', '<a router or sub-application>', where)
    middleware += 1
  }
  // FEWER layers than the gate accepted cannot be a smuggled mount — only a
  // router that stores `use()` differently. MORE is a mount past the gate.
  if (middleware < record.useLayers) {
    throw new RouteStackShapeError(`${middleware} middleware layers for ${record.useLayers} accepted use() handlers`)
  }
  if (middleware > record.useLayers) {
    throw new UnclassifiedRouteError(
      'USE',
      `<${middleware - record.useLayers} middleware layer(s) mounted past the gate, e.g. app.router.use()>`,
      where,
    )
  }
  // Prefix mounts keep no path in the router: the gate's own record names them.
  return [...routes, ...record.keys.filter((key) => key.startsWith('USE '))]
}
