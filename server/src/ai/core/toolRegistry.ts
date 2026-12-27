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

import { z } from 'zod'
import type { AiToolCtx } from './toolContext.js'
import { AiToolError, assertLandscapeWrite } from './toolContext.js'
import { MCP_OWN_ARGS, MCP_WORKSPACE_ARGS, mcpOwnArgsOf } from './mcpArgs.js'
import { installedWriteAuthority } from '../../bootstrapScope.js'
import { runConfirmed, type BeforeChange } from '../../durableWrites.js'
import { WriteAuthorityLostError, type WriteAuthority } from '../../syncCells/writeAuthority.js'
import { relayPlacedAiToolCall, type AiToolRelayOutcome } from '../../syncCells/aiToolCallRelay.js'
import { placesDrafts } from '../../syncCells/workspaceHttpRoute.js'
import { AI_TOOL_DOORS } from '../../syncCells/workspaceRouteExtractors.js'
import { readTools } from './tools/readTools.js'
import { writeTools } from './tools/writeTools.js'
import { workflowTools } from './tools/workflowTools.js'
import { validateTools } from './tools/validateTools.js'
import { architectTools } from './tools/architectTools.js'
import { scopesNeededForTool, toolDecisionForScopes } from './tokenScopes.js'
import { catalogTools } from './tools/catalogTools.js'

/**
 * The shared AI tool registry — the "shared core" every adapter consumes:
 *
 *  - web chat agent  (core/agent.ts → AI SDK `tool()`s)
 *  - tool REST API   (POST /api/ai/tools/:name — single function calls)
 *  - /api/ai/run     (complete server-side function-call sequences)
 *  - remote MCP      (adapters/mcp — Streamable HTTP, Bearer/OAuth)
 *  - local MCP stdio (proxies the tool REST API)
 *  - skill generator (GET /api/ai/skill — agent instructions)
 *
 * A tool = name + description + zod input schema + execute(ctx, input).
 * `mode: 'write'` tools are (a) hidden from the chat/run model when the caller
 * lacks write access — on the workspace, or on the landscape for those that
 * declare `writes: 'landscape'` — and (b) HARD-gated at execution regardless of what any adapter
 * shows — the RBAC decision lives here, not in adapters.
 */
export interface AiToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string
  title: string
  description: string
  mode: 'read' | 'write'
  /** `'landscape'`: the tool changes the whole landscape, so write on the
   *  call's own version or draft is not enough. `executeAiTool` then asks the
   *  REST routes' landscape gates too. */
  writes?: 'landscape'
  schema: S
  execute: (ctx: AiToolCtx, input: z.infer<S>) => Promise<unknown>
}

/** Preserves each tool's input inference (`z.output<S>`) while the registry
 * stores the erased `AiToolDef` — without this, an `AiToolDef[]` annotation
 * contextually types every `execute(ctx, input)` param as `unknown`. */
export function defineAiTool<S extends z.ZodType>(def: {
  name: string
  title: string
  description: string
  mode: 'read' | 'write'
  writes?: 'landscape'
  schema: S
  execute: (ctx: AiToolCtx, input: z.output<S>) => Promise<unknown>
}): AiToolDef {
  return def as unknown as AiToolDef
}

/** MCP tool-name constraint (also a sane guard for LLM tool surfaces). */
const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

/**
 * A tool whose schema declares `landscapeId` or `versionId` gives a second
 * meaning to a name every MCP call already uses for its workspace. Undeclared,
 * the argument would be taken as the workspace and never reach the tool.
 */
export function assertMcpArgsDeclared(def: Pick<AiToolDef, 'name' | 'schema'>): void {
  if (!(def.schema instanceof z.ZodObject)) {
    throw new Error(`AI tool ${def.name}: the input schema must be a plain object schema`)
  }
  const own = mcpOwnArgsOf(def.name)
  for (const arg of MCP_WORKSPACE_ARGS) {
    if (Object.hasOwn(def.schema.shape, arg) === Object.hasOwn(own, arg)) continue
    throw new Error(`AI tool ${def.name}: its own "${arg}" and MCP_OWN_ARGS (mcpArgs.ts) disagree — `
      + 'an MCP call already names its workspace with it, so declare what it means for this tool')
  }
}

function assemble(): Map<string, AiToolDef> {
  const map = new Map<string, AiToolDef>()
  for (const def of [...readTools, ...writeTools, ...catalogTools, ...workflowTools, ...validateTools, ...architectTools]) {
    if (!NAME_RE.test(def.name)) throw new Error(`invalid AI tool name: ${def.name}`)
    if (map.has(def.name)) throw new Error(`duplicate AI tool name: ${def.name}`)
    assertMcpArgsDeclared(def)
    map.set(def.name, def as AiToolDef)
  }
  for (const name of Object.keys(MCP_OWN_ARGS)) {
    if (!map.has(name)) throw new Error(`MCP_OWN_ARGS (mcpArgs.ts) names an unknown AI tool: ${name}`)
  }
  return map
}

let registry: Map<string, AiToolDef> | null = null

export function aiToolRegistry(): Map<string, AiToolDef> {
  if (!registry) registry = assemble()
  return registry
}

export function listAiTools(opts?: {
  includeWrite?: boolean
  includeLandscapeWrite?: boolean
  scopes?: readonly string[]
}): AiToolDef[] {
  let all = [...aiToolRegistry().values()]
  if (opts?.includeWrite === false) all = all.filter((t) => t.mode === 'read')
  if (opts?.includeLandscapeWrite === false) all = all.filter((t) => t.writes !== 'landscape')
  // Hide what the token can never call; `allow-in-draft` stays visible because
  // the workspace can change per call (MCP `versionId`). Execution is still
  // gated by `assertToolInScope` — this only spares the model dead tools.
  const scopes = opts?.scopes
  if (scopes) all = all.filter((t) => toolDecisionForScopes(t, scopes) !== 'deny')
  return all
}

/**
 * The bearer-scope gate (catalog: `tokenScopes.ts`). Scopes come from the
 * caller's identity; a session identity carries `['mcp']` (every tool), and
 * a null identity (no auth, `AUTH=off`) has no token to scope. Runs before
 * the RBAC write gate, so a scope refusal reads as one regardless of role.
 */
async function assertToolInScope(ctx: AiToolCtx, def: AiToolDef): Promise<void> {
  const scopes = ctx.identity?.scopes
  if (!scopes) return
  const decision = toolDecisionForScopes(def, scopes)
  if (decision === 'allow') return
  if (decision === 'allow-in-draft') {
    const { rows } = await ctx.db.query<{ kind: string }>(
      `SELECT kind FROM versions WHERE id = $1 AND landscape_id = $2`,
      [ctx.workspace.versionId, ctx.workspace.landscapeId]
    )
    if (rows[0]?.kind === 'draft') return
  }
  throw new AiToolError(
    `insufficient_scope: this token's scopes do not cover the "${def.name}" tool here (needs ${scopesNeededForTool(def)})`,
    403
  )
}

/**
 * Validate input + enforce the write gate + execute. All adapters call THIS —
 * never `def.execute` directly — so RBAC and validation can't be bypassed by
 * a new adapter forgetting a check.
 */
export interface ExecuteAiToolOptions {
  /** The loop's abort (round watchdog, client disconnect): a relayed call is
   *  destroyed when it fires, so the owner's answer is not awaited for a
   *  caller that is gone. */
  signal?: AbortSignal
}

export async function executeAiTool(
  ctx: AiToolCtx,
  name: string,
  rawInput: unknown,
  options: ExecuteAiToolOptions = {},
): Promise<unknown> {
  // Before any wait: what a call of the same step is shown or told meanwhile,
  // the AI had not seen when it made this one.
  const begunAt = ctx.session.clock
  const def = aiToolRegistry().get(name)
  if (!def) throw new AiToolError(`unknown tool "${name}"`, 404)
  await assertToolInScope(ctx, def)
  if (def.mode === 'write' && !ctx.canWrite) {
    throw new AiToolError('you have read-only access to this workspace — write tools are unavailable', 403)
  }
  // Before the relay, so nothing hops that the REST route would refuse; the
  // owner asks again when it runs the call through its own door.
  if (def.writes === 'landscape') await assertLandscapeWrite(ctx)
  const parsed = def.schema.safeParse(rawInput ?? {})
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new AiToolError(`invalid input for ${name}: ${issues}`, 400)
  }
  // THE RELAY, asked AFTER the gate and the parse and BEFORE the
  // execute: a View user and a malformed input are answered here, locally,
  // with the text the direct door answers — nothing hops that the door would
  // refuse — and a placed tool whose key belongs to a neighbour hops before
  // any bootstrap scope is opened on this cell. The RAW input crosses, not
  // the parsed one: the owner validates exactly what the model produced, as
  // the direct door does.
  // WRITES ALWAYS, READS ONLY WHEN THE INSTALLER ASKS (`AiToolRelayCalls`).
  // The cost of a relayed READ inside a loop is not measured. The generic
  // extractor entry places every name the door serves, so without this line a
  // conversation that makes forty read calls would make forty cross-cell hops.
  // The door itself still places reads (a hop, not a wrong answer), and so
  // does `/mcp`, where each tool call is one message; the multiplier lives in the LOOP.
  // The registry is already loaded here, which is why the filter is on this
  // side and not in the extractor (that import would close a cycle —
  // an internal measurement record, finding A6).
  // Above one partition, a read with a key of its own hops from the loop too
  // (`get_draft_changes`): it names a workspace this conversation may not be on.
  if (ctx.relay && (def.mode === 'write' || ctx.relay.calls === 'all'
    || (AI_TOOL_DOORS.has(def.name) && placesDrafts(ctx.relay.ownership())))) {
    const outcome = await relayPlacedAiToolCall({
      db: ctx.db,
      relay: ctx.relay,
      tool: def.name,
      mode: def.mode,
      workspace: ctx.workspace,
      rawInput: rawInput ?? {},
      signal: options.signal,
    })
    if (outcome.kind !== 'local') return answerFromRelay(ctx, def, outcome)
  }
  if (def.mode === 'read') {
    const { epoch } = ctx.session
    const answer = await def.execute(ctx, parsed.data)
    await ctx.session.noteShown(epoch, answer)
    return answer
  }
  // A write is answered once stored. `merge_draft` changes the draft's
  // PARENT, whose lease it asks about itself (`applyMerge.ts`).
  try {
    return await runConfirmed(ctx.repo, () => def.execute({ ...ctx, begunAt }, parsed.data),
      def.name === 'merge_draft' ? {} : { beforeChange: whileOwned(ctx.workspace) })
  } catch (error) {
    // Refused or half done, the documents are not what the cached snapshot
    // says: told to read again, the AI must not get that snapshot.
    ctx.session.invalidate()
    throw error
  }
}

/** The lease is asked when the first change comes, then again at each one: the
 * tool reads in between, and a tool that changes no document needs none. */
function whileOwned(workspace: AiToolCtx['workspace']): BeforeChange {
  let authority: WriteAuthority | undefined
  return () => {
    authority ??= installedWriteAuthority(workspace)
    if (!authority.stillHeld()) throw new WriteAuthorityLostError(workspace)
  }
}

/**
 * The owner's answer, as the direct door's caller would read it. A 2xx is the
 * door's `result`; anything else is the door's `{ error }` at the door's
 * status — a View user refused by the owner reads the exact text the local
 * gate produces, a merge of a merged draft reads the owner's 404, a lease that
 * moved between the decision and the hop reads the route-loop 503. The two
 * transport failures read the proxy's own wordings, plus `TRY_AGAIN`, or `MAYBE_APPLIED` on a
 * write whose request reached the owner: a model or an MCP agent told only
 * "unavailable" repeats the call, and a repeated creation is a duplicate.
 */
function answerFromRelay(ctx: AiToolCtx, def: AiToolDef, outcome: Exclude<AiToolRelayOutcome, { kind: 'local' }>): unknown {
  switch (outcome.kind) {
    case 'relayed': {
      const body = outcome.body && typeof outcome.body === 'object' ? (outcome.body as Record<string, unknown>) : null
      if (outcome.status >= 200 && outcome.status < 300) {
        // The door answers `{ result }` and nothing else; a 2xx shaped
        // otherwise is not a result the model should be handed as one.
        if (!body || !('result' in body)) {
          if (def.mode === 'write') ctx.session.invalidate()
          throw new AiToolError('workspace owner answered malformed' + (def.mode === 'write' ? MAYBE_APPLIED : ''), 502)
        }
        // A relayed write changed what this cell's session may have cached —
        // the same invalidation the local execute performs after its write.
        if (def.mode === 'write') ctx.session.invalidate()
        return body.result
      }
      if (body && typeof body.error === 'string' && body.error) {
        throw new AiToolError(body.error + (body.retryable === true ? TRY_AGAIN : ''), outcome.status)
      }
      // Not the door's answer: something between the cells spoke instead, and
      // the owner may have applied the call behind it (a gateway's 504).
      if (def.mode === 'write') ctx.session.invalidate()
      throw new AiToolError(`workspace owner answered ${outcome.status}` + (def.mode === 'write' ? MAYBE_APPLIED : ''), outcome.status)
    }
    case 'refused':
      throw new AiToolError(outcome.error + (outcome.retryable ? TRY_AGAIN : ''), outcome.status)
    case 'owner-unavailable':
    case 'malformed':
      // The hop may have been SENT and applied by the owner before it timed
      // out, was cut, or answered nonsense — so a write's local cache is not
      // trusted either. A connect refusal never sent anything and invalidates
      // for nothing, which costs one re-materialisation and hides no state.
      if (def.mode === 'write') ctx.session.invalidate()
      throw new AiToolError(
        (outcome.kind === 'owner-unavailable' ? 'workspace owner unavailable' : 'workspace owner answered malformed')
          + (def.mode === 'write' && reachedTheOwner(outcome) ? MAYBE_APPLIED : passesByItself(outcome) ? TRY_AGAIN : ''),
        outcome.kind === 'owner-unavailable' ? 503 : 502,
      )
  }
}

/** Right after `create_draft`, or while a lease moves, no cell owns the
 * workspace yet. The refusal is the correct answer and it passes by itself. */
const TRY_AGAIN = ' — try again in a few seconds'

const MAYBE_APPLIED = ' — this write may already have been applied: read the workspace before trying again'

/** Was the request handed to a connected owner? Then its outcome is unknown. */
function reachedTheOwner(outcome: Extract<AiToolRelayOutcome, { kind: 'owner-unavailable' | 'malformed' }>): boolean {
  return outcome.kind === 'malformed' || outcome.reason === 'answer-timeout' || outcome.reason === 'answer-cut'
}

/** An answer too large or not JSON, and a bad configured address, are the same
 * on the next attempt. */
function passesByItself(outcome: Extract<AiToolRelayOutcome, { kind: 'owner-unavailable' | 'malformed' }>): boolean {
  return outcome.kind === 'owner-unavailable' && outcome.reason !== 'bad-advertise-url'
}

// ---------------------------------------------------------------------------
// Schema export surface — one derivation point for every function-call shape
// ---------------------------------------------------------------------------

const jsonSchemaCache = new Map<string, Record<string, unknown>>()

/** JSON Schema for a tool's input (cached; zod v4 native converter). */
export function toolInputJsonSchema(def: AiToolDef, variant: 'plain' | 'mcp' = 'plain'): Record<string, unknown> {
  const key = `${def.name}:${variant}`
  const hit = jsonSchemaCache.get(key)
  if (hit) return hit
  const schema = variant === 'mcp' ? mcpToolSchema(def) : def.schema
  const json = z.toJSONSchema(schema as z.ZodType, { target: 'draft-7', io: 'input' }) as Record<string, unknown>
  delete json.$schema
  jsonSchemaCache.set(key, json)
  return json
}

/** Optional per-call workspace override — added to every MCP tool schema
 * because MCP tool calls are stateless (no per-session workspace). */
const MCP_WORKSPACE_PARAMS = {
  landscapeId: z.string().optional().describe('Landscape to operate on (default: the default landscape)'),
  versionId: z
    .string()
    .optional()
    .describe(
      "Version/draft to operate on (default: the landscape's default version). Pass a draft id to work inside a draft."
    ),
}

/** The tool's schema plus the workspace params it does not declare itself: a
 * tool's own `versionId` keeps its description and stays required
 * (`splitMcpArgs`, mcpArgs.ts, hands it over the same way). */
export function mcpToolSchema(def: AiToolDef): z.ZodTypeAny {
  const obj = def.schema as unknown as z.ZodObject<z.ZodRawShape>
  // Only the missing ones: zod refuses to overwrite a key of a refined object.
  const missing = Object.entries(MCP_WORKSPACE_PARAMS).filter(([name]) => !Object.hasOwn(obj.shape, name))
  return obj.extend(Object.fromEntries(missing))
}

export type ToolSpecFormat = 'json' | 'openai' | 'anthropic' | 'mcp'

/**
 * Export the registry as function/tool specs for external callers:
 *  - `json`      — {name, title, description, mode, inputSchema}
 *  - `openai`    — OpenAI `tools` array entries
 *  - `anthropic` — Anthropic `tools` array entries
 *  - `mcp`       — like `json` but with the workspace-override params added
 */
export function exportToolSpecs(format: ToolSpecFormat, opts?: { includeWrite?: boolean }): unknown[] {
  const tools = listAiTools(opts)
  switch (format) {
    case 'openai':
      return tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: toolInputJsonSchema(t) },
      }))
    case 'anthropic':
      return tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: toolInputJsonSchema(t),
      }))
    case 'mcp':
      return tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        mode: t.mode,
        inputSchema: toolInputJsonSchema(t, 'mcp'),
      }))
    case 'json':
      return tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        mode: t.mode,
        inputSchema: toolInputJsonSchema(t),
      }))
  }
}
