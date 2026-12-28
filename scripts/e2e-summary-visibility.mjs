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
 * "Paul's diagram" END TO END, on a stack of its own — a named
 * harness of `npm run ci:local` and of `ci.yml` (`npm run e2e:summary-visibility`).
 *
 * `e2e/boot/summary-workspace-diagram-visible.spec.ts` skips without
 * `E2E_SUMMARY_LANDSCAPE`, and until this harness nothing ever set it: the #41
 * fix (`staticDeltaProjector.ts`, the `registry-shard` branch →
 * `projectRegistryShard`) was guarded by no executed test. This script gives
 * the spec a stack, seeded summary workspaces and two users, runs it, and
 * REFUSES a run that skipped: each arm's Playwright JSON report must say
 * exactly the expected number of passed tests and zero skipped, flaky or
 * failed, or the harness exits non-zero (`judgeReport`).
 *
 *  1. A FRESH database `maplespire_summary_e2e` on the Postgres server named by
 *     `SUMMARY_E2E_ADMIN_DATABASE_URL` (default `TEST_DATABASE_URL`: the
 *     ci:local container, or the ci.yml service). No URL → exit 2, VOID.
 *  2. This checkout's sync server (`tsx src/index.ts`): AUTH=on with the dev
 *     login, READ_MODEL=on, AM_SELECTIVE_SYNC=on, ORG_SEED=on. Paul is the
 *     bootstrap platform admin (by `(issuer, subject)`, never by email); Marie
 *     is a second dev-login user made an admin of Paul's organisation, so her
 *     cold profile reads what that org reads and nothing else.
 *  3. ARMS of the visibility suite (`--arm=fixture|promoted|both`, default both):
 *     - `fixture`: `seed:performance --profile smoke` (1 000 objects, 40
 *       diagrams) into Paul's org, with the server DOWN as the seeder requires;
 *     - `promoted`: an ORDINARY org-demo landscape (`POST /api/orgs/:id/seed`:
 *       sharded, base shards, overlays, diagrams), opened once by a real
 *       browser, then promoted through `POST /api/platform/workspace/
 *       promote-summary` by the spec itself — the route an operator is told to
 *       use.
 *  4. The client BUILT with the production flags (`compose.maplespire.yml`:
 *     boot-from-server, sharding, server read model), `--mode development` so
 *     the DEV probes the specs read exist, and served by `vite preview` (no
 *     HMR, so no page reload a spec did not ask for — `e2e-epochs.mjs`).
 *  5. Per arm: Paul (cold profile) creates a diagram and finds its card; Marie
 *     (a SECOND cold profile, another user) finds the same card through the
 *     server-answered search and opens it. Then Paul renames an
 *     object and Marie must see the new name in the Model Objects page; the
 *     post-check judges the `ro_objects` row against the overlay heads read
 *     from storage (`judgeObjectFacts`).
 *
 * `--suite=offline` (NOT in CI, for its cost) runs
 * `summary-promotion-offline.spec.ts` instead, against TWO client builds —
 * production flags and a classic one (boot-from-server off) — with four fresh
 * ordinary workspaces each.
 *
 * Ports: four free ones picked at each run (`scripts/free-ports.mjs`), so two
 * runs on one machine do not share a server. `SUMMARY_E2E_SERVER_PORT`,
 * `SUMMARY_E2E_VITE_PORT` (the offline suite's second client takes the next
 * one) and `SUMMARY_E2E_CONTROL_PORT` fix them. A port already in use is
 * refused before anything starts (exit 2), and so is a server that answers
 * without being the one this run started. Two runs still need two Postgres
 * servers: the database name is fixed, and a second run is refused (exit 2).
 *
 * `--suite=replay` (NOT in CI either — the arrival-watermark work) runs
 * `summary-replay-after-crash.spec.ts` on the fixture arm, with the server
 * rotating its overlay heads after eight batches (`AM_OVERLAY_SEGMENT_SIZE=8`,
 * a 500 ms quiet window) so a crashed writer's batch leaves its sight. A
 * qualification: it is green without the arrival-watermark work fix too (the spec's header
 * says why).
 *
 * `--suite=resurrection` (NOT in CI — the arrival-watermark work) runs
 * `replay-resurrection.spec.ts` on TWO workspaces: the summary fixture and an
 * ordinary org-demo landscape, the server restarted after the seed with that
 * landscape alone in `COMPACTION_WORKSPACE_ALLOWLIST` (the spec folds its
 * overlay through the operator route) and the same rotation settings as
 * `replay` for the summary plane.
 *
 * `--suite=switch-down` (NOT in CI — the diagram-definition fixes)
 * runs `workspace-switch-server-down.spec.ts` on the summary fixture and an
 * ordinary org-demo landscape. The spec STOPS and RESTARTS this stack's server
 * (one SIGTERM to its process group, then the same command and environment —
 * the same `AUTH_SECRET`, so the browser's session survives the restart)
 * through a control endpoint only this suite opens, on 127.0.0.1
 * (`SUMMARY_E2E_CONTROL_PORT`): `POST /server/stop`,
 * `POST /server/start`.
 *
 * `--suite=registry-concurrency` (NOT in CI — the server-owned registry exit (6)) runs
 * `summary-registry-concurrency.spec.ts` on the summary fixture AND an
 * ordinary org-demo landscape the spec promotes: Paul and Marie create 50
 * diagrams each, 10 of them with this stack's server STOPPED (the same
 * control endpoint as `switch-down`), against a server whose registry head
 * ceiling is 25 (`AM_REGISTRY_HEAD_CEILING`), so the head rotates while they
 * write; a cold profile must then see exactly the 100 cards.
 *
 * `--suite=ordinary-concurrency` (NOT in CI — the concurrent-creation fix) runs `ordinary-registry-concurrency.spec.ts`
 * on an ordinary org-demo landscape that stays ORDINARY: Paul and Marie each
 * create and rename 20 diagrams concurrently, and every one must reach both
 * writers' stores, the registry the workspace root names, `ro_diagrams`, and
 * a cold profile.
 *
 * `--suite=doc-fields-concurrency` (NOT in CI — the DiagramDoc field-level writes) runs `doc-fields-concurrency.spec.ts` on an
 * ordinary org-demo landscape AND the summary fixture: Paul and Marie edit the
 * same open diagram at once (comments, replies, flow steps, composition,
 * layouts, view settings), and every edit must reach the stored DiagramDoc,
 * both writers' stores and a cold profile.
 *
 * `--suite=rotated-ordinary` runs
 * the same spec and seed with no promotion: Paul's late write is carried by
 * the ORDINARY plane's forwarder.
 *
 * `--suite=rotated-promotion`
 * runs `summary-rotated-promotion.spec.ts` on TWO ordinary org-demo
 * landscapes, the server restarted after the seed with ordinary write-head
 * ROTATION on for those two (`AM_ORDINARY_HEAD_ROTATION=on`, a change
 * threshold of `ROTATION_MAX_CHANGES`): Paul edits an object offline, Marie
 * makes the head rotate five times, the spec promotes, Paul comes back, and
 * the edit must be in `ro_objects` and on Marie's cold profile. After the
 * spec, the static cold build (`server/scripts/static-cold-build-witness.ts`)
 * of each workspace must be conclusive with no difference on `ro_objects` or
 * `ro_connections`: the entity rows the plane serves are the ones durable
 * Automerge composes (every table's diff is recorded).
 *
 * `--suite=version-copy` runs
 * `summary-version-copy.spec.ts` on the summary fixture: Paul duplicates the
 * version (answered `preparing` at once, no switch), renames an object of the
 * source meanwhile, waits for the copy to be published by the queued job,
 * opens it (the object as it was at the request, a diagram on the canvas),
 * then makes a DEEP draft from the Drafts page and opens it once prepared.
 *
 * `--suite=deep-draft-merge`
 * runs `summary-deep-draft-merge.spec.ts` on the summary fixture: Marie makes
 * 500+ changes in a deep draft, Paul renames the same object in the parent,
 * Marie resolves the conflict in the merge dialog and merges while Paul keeps
 * editing; a cold profile sees the merge, the pre-merge snapshot opens. The
 * harness then judges the server half (`judgeDeepMerge`): the parent's rows,
 * the draft merged, the snapshot active, and the parent's BASELINE documents
 * byte-identical across the run.
 *
 * `--suite=born` runs
 * `summary-born-workspace.spec.ts` on two ordinary org-demo landscapes: a
 * HOME Paul starts from, and a BIG one whose `ro_workspace_stats` row this
 * harness sets past both recommendation thresholds (12 000 objects, 3 000
 * diagrams — the dashboard's input, set because seeding 12 000 objects
 * measures nothing the recommendation needs). Paul, the operator, creates an
 * « espace entreprise » from the workspace menu and works in it online and
 * offline; Marie, a cold profile, sees his work; Marie (org admin) is not
 * offered the choice and the server refuses her; the dashboard recommends
 * BIG and applies nothing. The harness then judges the server half
 * (`judgeBornFacts`): the static row, exactly one audit line by Paul, the
 * writes in `ro_*`, nothing left by Marie's refusal, BIG still ordinary.
 *
 * `--suite=offline-copy` runs
 * `summary-offline-copy.spec.ts` on a summary fixture of exactly 10 000
 * diagrams (`seed:performance --profile offline`): Marie makes it available
 * offline, the spec STOPS this stack's server (the same control endpoint as
 * `switch-down`), and she must see the 10 000 cards under a "complete"
 * banner, open five diagrams outside her window drawn and editable, read
 * Model Objects and Model Connections, create a diagram and reload; Paul,
 * without a copy, must see "partial"; once the server is back, Paul on a cold
 * profile must find her creation.
 *
 * `--suite=ledger-ref`
 * runs `ledger-ref-namespace.spec.ts` on two ordinary landscapes, with the
 * same server control as `switch-down`: a diagram created while the server
 * is stopped, in a session entered by a deep link (the concrete version) or
 * from the menu (`current`), must reach the server once it is back from a
 * session entered the OTHER way, and the badge must not say Synced before.
 *
 * `--suite=seed-written` (NOT in CI)
 * runs `seed-written-fields.spec.ts`
 * on two ordinary org-demo landscapes, one per entity kind, each with entities
 * made and a version forked BEFORE the restart that names all four versions in
 * `COMPACTION_WORKSPACE_ALLOWLIST` (read at boot). `SUMMARY_E2E_CLIENT_ROOT`
 * builds the client from another checkout: the negative control.
 *
 * `--suite=members-before-attach` (NOT in CI) runs
 * `members-before-attach.spec.ts` on an ordinary org-demo landscape AND the
 * summary fixture: « Expand », a drop, a paste, an object deleted elsewhere.
 * `SUMMARY_E2E_CLIENT_ROOT` as above.
 *
 * Usage:
 *   node scripts/e2e-summary-visibility.mjs [--suite=visibility|offline|replay|resurrection|switch-down|registry-concurrency|ordinary-concurrency|doc-fields-concurrency|members-before-attach|rotated-promotion|rotated-ordinary|version-copy|deep-draft-merge|seed-written|born|offline-copy|ledger-ref] [--arm=fixture|promoted|both] [--stack-only] [-- <playwright args>]
 *
 * Exit: 0 GREEN, 1 RED (a test failed, or a report is not what a full run
 * produces), 2 VOID (no database to run against, the database or a port in use,
 * or bad arguments).
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { findFreePorts, isPortFree } from './free-ports.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_DIR = path.join(ROOT, 'server')
const SUITES = ['visibility', 'offline', 'replay', 'resurrection', 'switch-down', 'registry-concurrency', 'ordinary-concurrency', 'doc-fields-concurrency', 'members-before-attach', 'rotated-promotion', 'rotated-ordinary', 'version-copy', 'deep-draft-merge', 'seed-written', 'born', 'offline-copy', 'ledger-ref']
const DB_NAME = 'maplespire_summary_e2e'
const PAUL = 'paul@summary.e2e.test'
const MARIE = 'marie@summary.e2e.test'
const FIXTURE_NAME = 'Summary e2e fixture (smoke)'
/** Both set by `main` before anything uses them: see {@link choosePorts}. */
let PORTS = { server: '', vite: '', vite2: '', control: '' }
let SERVER = ''
const OFFLINE_CELLS = 4
/** The suites that stop and restart the server (`startServerControl`). */
const CONTROL_SUITES = ['switch-down', 'registry-concurrency', 'version-copy', 'offline-copy', 'ledger-ref']

export const USAGE = `Usage:
  node scripts/e2e-summary-visibility.mjs [--suite=visibility|offline|replay|resurrection|switch-down|registry-concurrency|ordinary-concurrency|doc-fields-concurrency|members-before-attach|rotated-promotion|rotated-ordinary|version-copy|deep-draft-merge|seed-written|born|offline-copy|ledger-ref] [--arm=fixture|promoted|both] [--client=bfs|classic|both] [--stack-only] [-- <playwright args>]`

export function parseArgs(argv) {
  const dash = argv.indexOf('--')
  const own = dash >= 0 ? argv.slice(0, dash) : argv
  const parsed = { suite: 'visibility', arm: 'both', client: 'both', stackOnly: false, help: false, playwright: dash >= 0 ? argv.slice(dash + 1) : [] }
  for (const arg of own) {
    if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg === '--stack-only') parsed.stackOnly = true
    else if (arg.startsWith('--arm=')) {
      const value = arg.slice('--arm='.length)
      if (!['fixture', 'promoted', 'both'].includes(value)) return { error: `--arm must be fixture, promoted or both (got ${value})` }
      parsed.arm = value
    } else if (arg.startsWith('--client=')) {
      const value = arg.slice('--client='.length)
      if (!['bfs', 'classic', 'both'].includes(value)) return { error: `--client must be bfs, classic or both (got ${value})` }
      parsed.client = value
    } else if (arg.startsWith('--suite=')) {
      const value = arg.slice('--suite='.length)
      if (!SUITES.includes(value)) return { error: `--suite must be ${SUITES.slice(0, -1).join(', ')} or ${SUITES.at(-1)} (got ${value})` }
      parsed.suite = value
    } else return { error: `Unknown argument: ${arg}` }
  }
  return parsed
}

/**
 * This run's ports: the ones the environment names, and free ones for the
 * rest. `{ error }` names every named port that is already in use (or is not
 * a port), so a run never starts beside another one's server. Only the ports
 * this suite opens are judged.
 */
export async function choosePorts(env, { suite, client }, { findFree = findFreePorts, isFree = isPortFree } = {}) {
  const [server, vite, vite2, control] = (await findFree(4)).map(String)
  const named = {
    server: env.SUMMARY_E2E_SERVER_PORT || null,
    vite: env.SUMMARY_E2E_VITE_PORT || null,
    vite2: env.SUMMARY_E2E_VITE_PORT ? String(Number(env.SUMMARY_E2E_VITE_PORT) + 1) : null,
    control: env.SUMMARY_E2E_CONTROL_PORT || null,
  }
  const used = ['server', 'vite']
  if (suite === 'offline' && client !== 'bfs') used.push('vite2')
  if (CONTROL_SUITES.includes(suite)) used.push('control')
  const problems = []
  for (const role of used) {
    const port = named[role]
    if (port === null) continue
    const number = Number(port)
    if (!Number.isInteger(number) || number < 1 || number > 65_535) problems.push(`the ${role} port ${JSON.stringify(port)} is not a port number`)
    else if (!await isFree(number)) problems.push(`port ${port} (${role}) is already in use`)
  }
  if (problems.length > 0) return { error: `${problems.join('; ')}. Another run or a dev stack holds it: free it, or unset SUMMARY_E2E_*_PORT to let this run pick free ports.` }
  const chosen = { server: named.server ?? server, vite: named.vite ?? vite, vite2: named.vite2 ?? vite2, control: named.control ?? control }
  if (new Set(used.map((role) => Number(chosen[role]))).size < used.length) return { error: `two roles share one port: ${JSON.stringify(chosen)}` }
  return chosen
}

/** What answers on our port is not what we started. Never retried. */
export class ForeignServerError extends Error {}

/** True once `/api/ready` is 200 FROM the server announcing `cellId`; throws
 * when another one answers. */
export function readyAnswer(status, body, cellId, url) {
  if (typeof body?.cellId !== 'string' && body?.cellId !== null) return false
  if (body.cellId !== cellId) {
    throw new ForeignServerError(`another server answers on ${url} (cell ${JSON.stringify(body.cellId)}, expected ${JSON.stringify(cellId)}): two runs share this port`)
  }
  return status === 200
}

/**
 * The verdict on ONE run's Playwright JSON report. A run that skipped, ran
 * nothing, retried, or ran another number of tests than declared is never
 * GREEN — the point of this harness is that the spec can no longer skip into
 * a pass.
 */
export function judgeReport(report, expectedTests = 1, expectedSpec = null) {
  const stats = report?.stats
  if (!stats || typeof stats.expected !== 'number') return { ok: false, reason: 'the report has no stats: Playwright did not reach its reporter' }
  if (expectedSpec) {
    // The config takes its spec from the environment: a stray
    // E2E_SUMMARY_SPEC would otherwise run ANOTHER file and be judged here.
    const files = (report.suites ?? []).map((suite) => String(suite.file ?? '').split(/[\\/]/).pop())
    if (files.length === 0 || files.some((file) => file !== expectedSpec)) {
      return { ok: false, reason: `the report is for ${JSON.stringify(files)}, not ${expectedSpec}` }
    }
  }
  if (stats.skipped > 0) return { ok: false, reason: `${stats.skipped} test(s) SKIPPED — a skip is not a pass here` }
  if (stats.unexpected > 0) return { ok: false, reason: `${stats.unexpected} test(s) failed` }
  if (stats.flaky > 0) return { ok: false, reason: `${stats.flaky} test(s) flaky — retries are 0, so this cannot happen silently` }
  if (stats.expected !== expectedTests) return { ok: false, reason: `${stats.expected} test(s) passed, exactly ${expectedTests} expected` }
  return { ok: true, reason: `${stats.expected} passed, 0 skipped` }
}

/** Paul's organisation, once he has signed in (the post-check's `org_id`). */
let paulOrgId = null

/** Read one Automerge document straight from `automerge_storage` (snapshot
 * and incremental chunks; sync-state is protocol bookkeeping) — a witness the
 * projector does not write. Null when the document has no content row. */
export async function loadStoredDocument(db, automerge, documentId) {
  const { rows } = await db.query(
    `SELECT data FROM automerge_storage
      WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental')
      ORDER BY split_part(key, '/', 2) DESC, key`,
    [documentId],
  )
  if (rows.length === 0) return null
  let doc = automerge.init()
  for (const row of rows) doc = automerge.loadIncremental(doc, row.data)
  return doc
}

/** Every fact `judgeServerFacts` needs, for one created diagram. */
export async function gatherServerFacts(db, automerge, target, diagramId) {
  const key = [target.landscapeId, target.versionId]
  const { rows: roRows } = await db.query(
    `SELECT org_id, data->>'docUrl' AS doc_url, data->>'name' AS name, data->>'type' AS type
       FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
    [...key, diagramId],
  )
  // The registry documents that CARRY the id, read from Automerge itself.
  const { rows: registryDocs } = await db.query(
    `SELECT document_id, kind FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind IN ('registry-shard', 'registry')`,
    key,
  )
  const carriers = []
  for (const { document_id: documentId, kind } of registryDocs) {
    const doc = await loadStoredDocument(db, automerge, documentId)
    const meta = doc?.diagrams?.[diagramId]
    if (meta) carriers.push({ documentId, kind, meta: { name: meta.name ?? null, type: meta.type ?? null, docUrl: meta.docUrl ?? null } })
  }
  let queue = null
  if (carriers.length === 1) {
    const { rows } = await db.query(
      `SELECT revision::int AS revision, projected_revision::int AS projected_revision, projected_at
         FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [...key, carriers[0].documentId],
    )
    queue = rows[0] ?? null
  }
  const docUrl = roRows[0]?.doc_url ?? null
  const diagramDocumentId = docUrl ? docUrl.replace(/^automerge:/, '').split('?')[0] : null
  let diagramDoc = { stored: false, admittedAs: null }
  if (diagramDocumentId) {
    const stored = await loadStoredDocument(db, automerge, diagramDocumentId)
    const { rows } = await db.query(
      `SELECT kind, entity_id FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [...key, diagramDocumentId],
    )
    diagramDoc = { stored: stored !== null, admittedAs: rows[0] ? { kind: rows[0].kind, entityId: rows[0].entity_id } : null }
  }
  return { rows: roRows, carriers, queue, diagramDoc }
}

/**
 * The server verdict, pure so its rules are unit-tested. Each rule closes a
 * mutation a weaker check let through: the row must exist
 * ONCE, belong to Paul's org, name the DiagramDoc the registry names (and
 * that document must exist and be admitted as this diagram), carry the name
 * and type of the gesture, and the queue row judged must be the CARRIER's,
 * projected after the creation started.
 */
export function judgeServerFacts(facts, created, expectedOrgId, { clockSlackMs = 5_000 } = {}) {
  const fail = (reason) => ({ ok: false, reason })
  if (facts.rows.length !== 1) return fail(`${facts.rows.length} ro_diagrams row(s) for ${created.diagramId}, exactly 1 expected`)
  const row = facts.rows[0]
  if (!expectedOrgId || row.org_id !== expectedOrgId) return fail(`ro_diagrams.org_id is ${JSON.stringify(row.org_id)}, not Paul's org`)
  if (facts.carriers.length !== 1) return fail(`${facts.carriers.length} registry document(s) carry ${created.diagramId} in Automerge, exactly 1 expected`)
  const carrier = facts.carriers[0]
  if (carrier.kind !== 'registry-shard') return fail(`the carrier is a ${carrier.kind}, not the registry write head`)
  if (!row.doc_url) return fail('ro_diagrams.data.docUrl is empty')
  if (row.doc_url !== carrier.meta.docUrl) return fail(`ro_diagrams docUrl ${row.doc_url} is not the registry's ${carrier.meta.docUrl}`)
  if (!facts.diagramDoc.stored) return fail(`the docUrl ${row.doc_url} resolves to no stored Automerge document`)
  if (facts.diagramDoc.admittedAs?.kind !== 'diagram' || facts.diagramDoc.admittedAs?.entityId !== created.diagramId) {
    return fail(`the DiagramDoc is admitted as ${JSON.stringify(facts.diagramDoc.admittedAs)}, not as diagram ${created.diagramId}`)
  }
  if (row.name !== created.name || carrier.meta.name !== created.name) {
    return fail(`name: row ${JSON.stringify(row.name)}, registry ${JSON.stringify(carrier.meta.name)}, gesture ${JSON.stringify(created.name)}`)
  }
  if (row.type !== created.type) return fail(`type: row ${JSON.stringify(row.type)}, gesture ${JSON.stringify(created.type)}`)
  const queue = facts.queue
  if (!queue) return fail(`the carrier ${carrier.documentId} has no projection queue row`)
  if (!(queue.revision > 0) || queue.projected_revision < queue.revision) {
    return fail(`the carrier's queue row is at ${queue.projected_revision}/${queue.revision}`)
  }
  const startedAt = Date.parse(created.creationStartedAt ?? '')
  const projectedAt = queue.projected_at ? new Date(queue.projected_at).getTime() : NaN
  if (!Number.isFinite(startedAt) || !Number.isFinite(projectedAt) || projectedAt < startedAt - clockSlackMs) {
    return fail(`the carrier was last projected at ${queue.projected_at}, before the creation started (${created.creationStartedAt})`)
  }
  return { ok: true, reason: `ro_diagrams row of ${created.diagramId} matches the registry write head ${carrier.documentId} `
    + `(org, docUrl → stored DiagramDoc, name, type); its queue row ${queue.projected_revision}/${queue.revision}, projected after the creation` }
}

/**
 * every fact `judgeObjectFacts` needs about Paul's object rename.
 * The witnesses the projector does not write are the object-overlay
 * documents admitted for the workspace, read straight from
 * `automerge_storage`: the one that holds the new name is the head the
 * rename was written to, and its queue row is the one judged.
 */
export async function gatherObjectFacts(db, automerge, target, renamed) {
  const key = [target.landscapeId, target.versionId]
  const { rows } = await db.query(
    `SELECT org_id, name, data->>'name' AS data_name
       FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
    [...key, renamed.id],
  )
  const { rows: overlays } = await db.query(
    `SELECT document_id FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = 'object-overlay'`,
    key,
  )
  const carriers = []
  for (const { document_id: documentId } of overlays) {
    const doc = await loadStoredDocument(db, automerge, documentId)
    const object = doc?.objects?.[renamed.id]
    if (object) carriers.push({ documentId, name: object.name === undefined ? null : String(object.name) })
  }
  const holders = carriers.filter((carrier) => carrier.name === renamed.name)
  let queue = null
  if (holders.length === 1) {
    const { rows: queueRows } = await db.query(
      `SELECT revision::int AS revision, projected_revision::int AS projected_revision, projected_at
         FROM read_model_static_document_queue WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3`,
      [...key, holders[0].documentId],
    )
    queue = queueRows[0] ?? null
  }
  const { rows: rotations } = await db.query(
    `SELECT old_document_id, new_document_id, status, published_at
       FROM read_model_overlay_rotations
      WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' ORDER BY created_at`,
    key,
  )
  return { rows, carriers, holders, queue, rotations }
}

/**
 * The server verdict on the rename, pure so its rules are unit-tested: ONE
 * `ro_objects` row, Paul's org, carrying the NEW name (column and JSON), the
 * new name durable in exactly one admitted overlay head (else the write never
 * reached the server, which is another defect), and that head's queue row
 * projected after the rename started — the row the summary-workspace boot work stack left at
 * `projected_revision 0`.
 */
export function judgeObjectFacts(facts, renamed, expectedOrgId, { clockSlackMs = 5_000 } = {}) {
  const fail = (reason) => ({ ok: false, reason })
  if (!renamed?.id || !renamed?.name) return fail('the spec never wrote the renamed object')
  if (facts.rows.length !== 1) return fail(`${facts.rows.length} ro_objects row(s) for ${renamed.id}, exactly 1 expected`)
  const row = facts.rows[0]
  if (!expectedOrgId || row.org_id !== expectedOrgId) return fail(`ro_objects.org_id is ${JSON.stringify(row.org_id)}, not Paul's org`)
  if (facts.holders.length !== 1) {
    return fail(`${facts.holders.length} admitted object-overlay document(s) hold "${renamed.name}" in Automerge, exactly 1 expected `
      + `(carriers of ${renamed.id}: ${JSON.stringify(facts.carriers)})`)
  }
  const holder = facts.holders[0]
  if (row.name !== renamed.name || row.data_name !== renamed.name) {
    return fail(`ro_objects name is ${JSON.stringify(row.name)} (data ${JSON.stringify(row.data_name)}), but the head `
      + `${holder.documentId} holds "${renamed.name}" (was "${renamed.previousName}"): the rename was never projected`)
  }
  const queue = facts.queue
  if (!queue) return fail(`the head ${holder.documentId} has no projection queue row`)
  if (!(queue.revision > 0) || queue.projected_revision < queue.revision) {
    return fail(`the head ${holder.documentId}'s queue row is at ${queue.projected_revision}/${queue.revision}`)
  }
  const startedAt = Date.parse(renamed.renameStartedAt ?? '')
  const projectedAt = queue.projected_at ? new Date(queue.projected_at).getTime() : NaN
  if (!Number.isFinite(startedAt) || !Number.isFinite(projectedAt) || projectedAt < startedAt - clockSlackMs) {
    return fail(`the head ${holder.documentId} was last projected at ${queue.projected_at}, before the rename started (${renamed.renameStartedAt})`)
  }
  // The defect lived in the head a rotation published at the entry into the
  // static plane, so a rename written anywhere else exercises nothing: a run
  // where the head was not such a child cannot tell fixed from broken.
  const rotatedBefore = facts.rotations.some((rotation) => rotation.status === 'published'
    && rotation.new_document_id === holder.documentId
    && new Date(rotation.published_at).getTime() <= startedAt)
  if (!rotatedBefore) {
    return fail(`the head ${holder.documentId} holding the rename is not a head a rotation published before the rename `
      + `(rotations: ${JSON.stringify(facts.rotations)}): this run does not exercise the rotated write head`)
  }
  return { ok: true, reason: `ro_objects row of ${renamed.id} carries "${renamed.name}" (Paul's org) as the head ${holder.documentId} does; `
    + `its queue row ${queue.projected_revision}/${queue.revision}, projected after the rename; that head was published by a rotation before it` }
}

const children = new Set()

/**
 * every CONTENT chunk of `target`'s baseline documents — its base
 * object/connection/decision shards and every registry shard it allow-lists —
 * as `key=md5`. A merge that wrote into the baseline changes this set.
 */
export async function baselineChunks(db, target) {
  const { rows } = await db.query(
    `SELECT document.document_id, document.kind, stored.key, md5(stored.data) AS digest
       FROM read_model_static_documents document
       JOIN automerge_storage stored ON split_part(stored.key, '/', 1) = document.document_id
      WHERE document.landscape_id = $1 AND document.version_id = $2
        AND document.kind IN ('object-base', 'connection-base', 'decision-record-base', 'registry-shard')
        AND split_part(stored.key, '/', 2) IN ('snapshot', 'incremental')
      ORDER BY stored.key`,
    [target.landscapeId, target.versionId],
  )
  const documents = {}
  for (const row of rows) documents[row.kind] = (documents[row.kind] ?? 0) + 1
  return { chunks: rows.map((row) => ({ documentId: row.document_id, kind: row.kind, chunk: `${row.key}=${row.digest}` })), documents }
}

/** The server facts the deep-draft merge's exit (3) is judged on. */
export async function gatherDeepMergeFacts(db, target, result) {
  const names = async (versionId, ids) => {
    if (!ids.length) return {}
    const { rows } = await db.query(
      'SELECT id, name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])',
      [target.landscapeId, versionId, ids])
    return Object.fromEntries(rows.map((row) => [row.id, row.name]))
  }
  const status = async (versionId) => (await db.query('SELECT kind, status, parent_version_id FROM versions WHERE id = $1', [versionId])).rows[0] ?? null
  const { rows: heads } = await db.query(
    'SELECT DISTINCT head_document_id FROM read_model_registry_folds WHERE landscape_id = $1 AND version_id = $2',
    [target.landscapeId, target.versionId])
  const { rows: diagram } = await db.query(
    `SELECT diagram.data->>'docUrl' AS doc_url, claim.version_id AS owner
       FROM ro_diagrams diagram
       LEFT JOIN automerge_document_workspace claim ON claim.document_id = split_part(diagram.data->>'docUrl', ':', 2)
      WHERE diagram.landscape_id = $1 AND diagram.version_id = $2 AND diagram.id = $3`,
    [target.landscapeId, target.versionId, result.marieDiagramId])
  return {
    parentNames: await names(target.versionId, [
      result.conflict.id, ...Object.keys(result.marieRenames), ...result.marieCreated, ...Object.keys(result.paulFinals),
    ]),
    snapshotNames: await names(result.snapshotId, [result.conflict.id, ...result.marieCreated.slice(0, 5)]),
    draft: await status(result.draftId),
    snapshot: await status(result.snapshotId),
    foldHeads: heads.map((row) => row.head_document_id),
    diagram: diagram[0] ?? null,
  }
}

/** Pure: the verdict on those facts and on the baseline before/after. */
export function judgeDeepMerge(facts, result, before, after) {
  const fail = (reason) => ({ ok: false, reason })
  if (facts.draft?.status !== 'merged') return fail(`the draft is ${facts.draft?.status ?? 'missing'}, not merged`)
  if (facts.snapshot?.kind !== 'version' || facts.snapshot?.status !== 'active') return fail(`the snapshot is ${JSON.stringify(facts.snapshot)}`)
  if (facts.parentNames[result.conflict.id] !== result.conflict.marie) return fail('the conflict does not carry Marie\'s choice')
  for (const [id, name] of Object.entries(result.marieRenames)) {
    if (facts.parentNames[id] !== name) return fail(`Marie's rename of ${id} is not in the parent`)
  }
  const missing = result.marieCreated.filter((id) => !facts.parentNames[id])
  if (missing.length) return fail(`${missing.length} of Marie's ${result.marieCreated.length} objects are not in the parent`)
  const lost = Object.entries(result.paulFinals).filter(([id, name]) => facts.parentNames[id] !== name)
  if (lost.length) return fail(`${lost.length} of Paul's edits were lost (first: ${lost[0][0]})`)
  if (!Object.keys(result.paulFinals).length) return fail('Paul edited nothing during the merge')
  if (facts.snapshotNames[result.conflict.id] !== result.conflict.paul) return fail('the snapshot does not hold Paul\'s pre-merge name')
  if (Object.keys(facts.snapshotNames).some((id) => result.marieCreated.includes(id))) return fail('the snapshot holds Marie\'s merged objects')
  if (!facts.diagram || facts.diagram.owner !== result.parentVersionId) return fail(`Marie's diagram is not the parent's (${JSON.stringify(facts.diagram)})`)
  if (!before.chunks.some((chunk) => chunk.kind.endsWith('-base'))) return fail('the fixture has no base shard: the baseline check would prove nothing')
  const afterSet = new Set(after.chunks.map((chunk) => chunk.chunk))
  const heads = new Set(facts.foldHeads)
  const moved = before.chunks.filter((chunk) => !afterSet.has(chunk.chunk))
  const baselineMoved = moved.filter((chunk) => chunk.kind.endsWith('-base') || !heads.has(chunk.documentId))
  if (baselineMoved.length) return fail(`${baselineMoved.length} baseline chunk(s) changed (first: ${baselineMoved[0].kind} ${baselineMoved[0].chunk})`)
  return {
    ok: true,
    reason: `merged; ${result.marieCreated.length} created + ${Object.keys(result.marieRenames).length} renamed in the parent; `
      + `${Object.keys(result.paulFinals).length} of Paul's concurrent edits kept; snapshot pre-merge; `
      + `${before.chunks.length} baseline chunk(s), ${moved.length} moved (fold heads only)`,
  }
}

/** the server facts a born-summary run is judged on — read from the
 * tables the creation route writes (`read_model_static_workspaces`,
 * `audit_log`), never from what the spec saw. */
export async function gatherBornFacts(db, result, paulUserId) {
  const born = result.born
  const { rows: staticRows } = await db.query(
    'SELECT source FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', [born.landscapeId, born.versionId])
  const { rows: births } = await db.query(
    `SELECT actor_user_id, target_id, detail, at FROM audit_log
      WHERE action = 'platform.create-summary-workspace' ORDER BY id`)
  const { rows: doors } = await db.query(
    `SELECT action, actor_user_id, detail FROM audit_log
      WHERE action IN ('platform.promote-summary', 'platform.demote-summary', 'platform.repair-summary-flag')
        AND target_id = $1 ORDER BY id`,
    [`${born.landscapeId}/${born.versionId}`])
  const { rows: refusedLandscapes } = await db.query('SELECT id FROM landscapes WHERE name = $1', [result.refusedName])
  // the owed promotion's row, finished by the owner's queue.
  const { rows: birthRequests } = await db.query(
    'SELECT state, runs FROM summary_birth_requests WHERE landscape_id = $1 AND version_id = $2', [born.landscapeId, born.versionId])
  const { rows: bigStatic } = await db.query(
    'SELECT source FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2', [result.big.landscapeId, result.big.versionId])
  const { rows: diagrams } = await db.query(
    'SELECT id FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])',
    [born.landscapeId, born.versionId, result.diagramIds])
  const { rows: objects } = await db.query(
    'SELECT id, name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])',
    [born.landscapeId, born.versionId, Object.keys(result.objects)])
  return {
    staticSource: staticRows[0]?.source ?? null,
    births: births.map((row) => ({ actor: row.actor_user_id, target: row.target_id, detail: row.detail, at: row.at })),
    doors: doors.map((row) => ({ action: row.action, actor: row.actor_user_id, via: row.detail?.via ?? null })),
    paulUserId,
    refusedLandscapes: refusedLandscapes.length,
    birthRequest: birthRequests[0] ? { state: birthRequests[0].state, runs: Number(birthRequests[0].runs) } : null,
    bigStaticSource: bigStatic[0]?.source ?? null,
    diagramIds: diagrams.map((row) => row.id),
    objectNames: Object.fromEntries(objects.map((row) => [row.id, row.name])),
  }
}

/** Pure: the verdict on {@link gatherBornFacts}. */
export function judgeBornFacts(facts, result) {
  const fail = (reason) => ({ ok: false, reason })
  const target = `${result.born.landscapeId}/${result.born.versionId}`
  if (facts.staticSource !== 'promoted') return fail(`the born workspace has static source ${facts.staticSource ?? 'none'}, not promoted`)
  const lines = facts.births.filter((row) => row.target === target)
  if (lines.length !== 1) return fail(`${lines.length} audit line(s) for the birth of ${target}, exactly 1 expected`)
  const [line] = lines
  if (!facts.paulUserId || line.actor !== facts.paulUserId) return fail(`the birth is attributed to ${line.actor}, not Paul (${facts.paulUserId})`)
  if (line.detail?.outcome !== 'applied') return fail(`the audit line says ${line.detail?.outcome ?? 'nothing'}, not applied`)
  // written by the owner's queue when it finished the row, once.
  if (line.detail?.queued !== true) return fail('the audit line was not written by the queued (owner) promotion')
  if (facts.birthRequest?.state !== 'applied') return fail(`the birth request is ${facts.birthRequest?.state ?? 'missing'}, not applied`)
  if (!line.at) return fail('the audit line has no time')
  if (facts.births.length !== 1) return fail(`${facts.births.length} birth audit lines in all: Marie's refused request must write none (it is refused before anything exists)`)
  if (facts.refusedLandscapes !== 0) return fail(`Marie's refused request created ${facts.refusedLandscapes} landscape(s)`)
  if (facts.bigStaticSource !== null) return fail(`the RECOMMENDED workspace became summary (${facts.bigStaticSource}): a recommendation was applied`)
  const missingDiagrams = result.diagramIds.filter((id) => !facts.diagramIds.includes(id))
  if (missingDiagrams.length) return fail(`${missingDiagrams.length} diagram(s) Paul created are not in ro_diagrams (first ${missingDiagrams[0]})`)
  const wrongObjects = Object.entries(result.objects).filter(([id, name]) => facts.objectNames[id] !== name)
  if (wrongObjects.length) return fail(`${wrongObjects.length} object(s) not in ro_objects under Paul's name (first ${wrongObjects[0][0]})`)
  if (!Object.keys(result.objects).length || !result.diagramIds.length) return fail('the spec recorded no write to judge')
  // The doors of test 4: exactly a demotion then a promotion, through the
  // ROUTE, by Paul — and nothing for the report in between.
  const doors = (facts.doors ?? []).map((row) => `${row.action}|${row.actor}|${row.via}`)
  const expectedDoors = [`platform.demote-summary|${facts.paulUserId}|route`, `platform.promote-summary|${facts.paulUserId}|route`]
  if (JSON.stringify(doors) !== JSON.stringify(expectedDoors)) {
    return fail(`the operator doors left ${JSON.stringify(doors)}, expected ${JSON.stringify(expectedDoors)}`)
  }
  return {
    ok: true,
    reason: `born promoted by the owner's queue; one audit line by Paul (${line.detail.runs} run(s), ${line.detail.elapsedMs} ms from the request); `
      + `${result.diagramIds.length} diagram(s) and ${Object.keys(result.objects).length} object(s) in the read model; `
      + 'Marie\'s refusal left nothing; the recommended workspace is still ordinary; '
      + 'demotion and re-promotion audited through the route, the report left no line',
  }
}

function startChild(name, command, args, { cwd, env, logDir }) {
  const log = createWriteStream(path.join(logDir, `${name}.log`), { flags: 'a' })
  // Its own process group, so teardown reaches tsx's children too.
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  child.stdout.pipe(log)
  child.stderr.pipe(log)
  child.on('exit', (code, signal) => log.write(`\n[${name}] exited code=${code} signal=${signal}\n`))
  children.add(child)
  return child
}

/** `spawnSync`'s `{ status }`, without blocking the event loop. In its own
 * process group and in `children` while it runs, so the signal teardown —
 * which can now run DURING the spec — stops Playwright and its browsers too. */
function spawnAndWait(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, detached: true })
    children.add(child)
    child.on('error', () => { children.delete(child); resolve({ status: null }) })
    child.on('exit', (code) => { children.delete(child); resolve({ status: code }) })
  })
}

/** {@link spawnAndWait}, with the child's stdout and stderr collected. */
function spawnAndCapture(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    children.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', () => { children.delete(child); resolve({ status: null, stdout, stderr }) })
    child.on('close', (code) => { children.delete(child); resolve({ status: code, stdout, stderr }) })
  })
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  // Windows has no process group to signal: the tree is ended, not asked to stop.
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ }
}

async function waitFor(label, probe, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`${label}: the process exited (${child.exitCode}) before it was ready`)
    const answered = await probe().catch((error) => {
      if (error instanceof ForeignServerError) throw error
      return false
    })
    if (answered) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`${label} not ready after ${timeoutMs / 1000} s`)
}

const httpOkAs = (url, headers) => async () => (await fetch(url, { headers })).ok

/** The tests `workspace-switch-server-down.spec.ts` declares (judged exactly). */
const SWITCH_DOWN_TESTS = 4
/** deep link → menu, menu → deep link. */
const LEDGER_REF_TESTS = 2
/** The tests `seed-written-fields.spec.ts` declares: six cases, two kinds. */
const SEED_WRITTEN_TESTS = 12
/** Its carried case uses one forked entity per trial (the spec's maximum). */
const SEED_WRITTEN_ENTITIES = 5
/** The tests `summary-registry-concurrency.spec.ts` declares: one per arm. */
const REGISTRY_CONCURRENCY_TESTS = 2
/** The registry head ceiling of that suite's server: its 100 creations fill
 * exactly four heads, so the last one's own pass rotates to an EMPTY head —
 * the one head only the rotation's enrolment puts in the projection queue. */
const REGISTRY_CONCURRENCY_CEILING = '25'
/** the rotated-promotion suite's cells (one fresh workspace each),
 * and the change count that makes an ordinary object head due — a handful of
 * Marie's edits per rotation instead of the default 512. */
const ROTATED_PROMOTION_CELLS = 2
const ROTATION_MAX_CHANGES = '6'
/** The tests `summary-born-workspace.spec.ts` declares. */
const BORN_TESTS = 4
/** The switch-down suite's server control (`startServerControl`), closed at teardown. */
let control = null

/**
 * `POST /server/stop` and `POST /server/start` on 127.0.0.1 only,
 * one at a time (a request while another runs is refused with 409). Each
 * answers JSON: `{ ok, ms, ... }`, or `{ ok: false, error }` with 500.
 */
function startServerControl(port, actions) {
  let busy = false
  const server = http.createServer((request, response) => {
    const action = request.method === 'POST' ? { '/server/stop': actions.stop, '/server/start': actions.start }[request.url ?? ''] : undefined
    const answer = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (!action) return answer(404, { ok: false, error: 'POST /server/stop or /server/start' })
    if (busy) return answer(409, { ok: false, error: 'another control request is running' })
    busy = true
    action().then(
      (result) => answer(200, { ok: true, ...result }),
      (error) => answer(500, { ok: false, error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => { busy = false })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(port), '127.0.0.1', () => resolve(server))
  })
}

/** Wait until THIS child serves: another run's server on the same port
 * announces another cell id. */
function serverReady(label, child) {
  const url = `${SERVER}/api/ready`
  return waitFor(label, async () => {
    const response = await fetch(url)
    return readyAnswer(response.status, await response.json().catch(() => null), child.cellId, url)
  }, 180_000, child)
}

async function stopAndWait(child, label) {
  stopChild(child)
  await waitFor(`${label} stop`, async () => child.exitCode !== null || child.signalCode !== null, 30_000)
}

/** The admin URL with its database swapped for ours. */
function databaseUrl(adminUrl, name) {
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  return url.toString()
}

/** Held until this process exits: the connection that keeps every other run
 * off this server's `DB_NAME`. */
let databaseLock = null

/** The connection holding the lock, or null when another run holds it. */
async function lockDatabase(pg, adminUrl) {
  // An advisory lock belongs to one DATABASE: always the same one, whichever
  // the admin URL names, or two runs would each hold their own.
  const client = new pg.Client({ connectionString: databaseUrl(adminUrl, 'postgres') })
  // Losing it mid-run only reopens the door to a second run: say so, go on.
  client.on('error', (error) => console.error(`[summary-e2e] the database lock is lost: ${error.message}`))
  try {
    await client.connect()
    const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS held', [DB_NAME])
    if (rows[0].held) return client
  } catch (error) {
    await client.end().catch(() => {})
    throw error
  }
  await client.end()
  return null
}

async function freshDatabase(pg, adminUrl) {
  const client = new pg.Client({ connectionString: adminUrl })
  await client.connect()
  try {
    await client.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
    await client.query(`CREATE DATABASE ${DB_NAME}`)
  } finally {
    await client.end()
  }
}

/** The ONE dev-login failure that is a boot race, not a defect: the LAST
 * `dev-login error` the server logged is the provisioning-repo refusal.
 * Any other 500 is reported as it is. */
export function isProvisioningBootRefusal(serverLogText) {
  const errors = serverLogText.split('\n').filter((line) => line.includes('POST /api/auth/dev-login error'))
  const last = errors.at(-1) ?? ''
  return last.includes('provisioning unavailable: Automerge repo not ready (booting)')
}

/** Sign in through the dev login and keep the session cookie. */
async function devLogin(email, serverLog) {
  let response = null
  // `/api/health` and even `/api/ready` can answer before the provisioning
  // repo is attached (`readiness.automerge` is set before
  // `setProvisioningRepo` in index.ts); a first login then fails with 500 and
  // the server logs `provisioning unavailable: Automerge repo not ready
  // (booting)` — measured twice in seven runs. Retry
  // THAT failure, bounded, and nothing else.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    response = await fetch(`${SERVER}/api/auth/dev-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    })
    if (response.ok) break
    // The 500 can reach us before its log line does (the server's stdout is
    // piped): give the line a moment before judging it.
    await new Promise((resolve) => setTimeout(resolve, 300))
    const bootRefusal = response.status === 500 && isProvisioningBootRefusal(serverLog ? readFileSync(serverLog, 'utf8') : '')
    if (!bootRefusal) break
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  if (!response.ok) throw new Error(`dev-login ${email}: ${response.status} ${await response.text()}`)
  const cookie = response.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
  return { cookie, body: await response.json() }
}

/** One ORDINARY org-demo landscape (sharded, base shards, overlays), as Paul. */
async function seedOrdinaryLandscape(db, paul) {
  const response = await fetch(`${SERVER}/api/orgs/${encodeURIComponent(paul.body.orgId)}/seed`, {
    method: 'POST', headers: { cookie: paul.cookie, 'content-type': 'application/json' }, body: '{}',
  })
  if (response.status !== 201) throw new Error(`org seed: ${response.status} ${await response.text()}`)
  const { result } = await response.json()
  const { rows } = await db.query('SELECT default_version_id FROM landscapes WHERE id = $1', [result.landscapeId])
  if (!rows[0]) throw new Error(`org seed answered ${result.landscapeId}, which has no landscapes row`)
  return { landscapeId: result.landscapeId, versionId: rows[0].default_version_id }
}

/** `count` entities of `kind` made by Paul through the AI tools, on the
 * read model, then the version forked: both versions hold them. */
async function seedForkedEntities(db, paul, kind, count) {
  const ws = await seedOrdinaryLandscape(db, paul)
  const headers = { cookie: paul.cookie, 'content-type': 'application/json', origin: `http://localhost:${PORTS.vite}` }
  const post = async (url, body) => {
    const response = await fetch(`${SERVER}${url}`, { method: 'POST', headers, body: JSON.stringify(body) })
    if (!response.ok) throw new Error(`POST ${url}: ${response.status} ${(await response.text()).slice(0, 300)}`)
    return response.json()
  }
  const create = async (tool, input) => (await post(`/api/ai/tools/${tool}`, { ...ws, input })).result.created.id
  const entities = []
  for (let n = 0; n < count; n += 1) {
    const token = `rc18${kind}${Date.now().toString(36)}${n}`
    let id
    if (kind === 'object') id = await create('create_model_object', { type: 'system', name: `${token} made`, description: 'made by Paul' })
    else {
      const fromId = await create('create_model_object', { type: 'system', name: `${token} from` })
      const toId = await create('create_model_object', { type: 'system', name: `${token} to` })
      id = await create('create_connection', { fromId, toId, label: `${token} made`, description: 'made by Paul' })
    }
    entities.push({ id, token })
  }
  for (const { id } of entities) {
    await waitFor(`${kind} ${id} on the read model`, httpOkAs(`${SERVER}/api/model/${kind}/${encodeURIComponent(id)}?${new URLSearchParams(ws)}`, headers), 60_000)
  }
  const forked = await post(`/api/landscapes/${encodeURIComponent(ws.landscapeId)}/versions`, { label: 'rc18-next', forkFromVersionId: ws.versionId })
  return { ...ws, nextVersionId: forked.version.id, entities }
}

function buildClient(name, flags, logDir, viteBin) {
  const outDir = path.join(logDir, `client-${name}`)
  return new Promise((resolve) => {
    const build = spawn(process.execPath, [viteBin, 'build', '--mode', 'development', '--outDir', outDir, '--emptyOutDir'], {
      cwd: process.env.SUMMARY_E2E_CLIENT_ROOT ?? ROOT, env: { ...process.env, ...flags, NODE_ENV: 'development' }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.add(build)
    const log = createWriteStream(path.join(logDir, `vite-build-${name}.log`))
    build.stdout.pipe(log)
    build.stderr.pipe(log)
    build.on('close', (code) => resolve({ code, outDir, flags }))
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if ('error' in args) {
    console.error(`${args.error}\n\n${USAGE}`)
    return 2
  }
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const adminUrl = process.env.SUMMARY_E2E_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL
  if (!adminUrl) {
    console.error('[summary-e2e] VOID: neither SUMMARY_E2E_ADMIN_DATABASE_URL nor TEST_DATABASE_URL is set — '
      + 'this harness needs a Postgres server it may create a database on. It never skips.')
    return 2
  }
  const started = Date.now()
  const timings = {}
  const ports = await choosePorts(process.env, args)
  if ('error' in ports) {
    console.error(`[summary-e2e] VOID: ${ports.error}`)
    return 2
  }
  PORTS = ports
  SERVER = `http://localhost:${PORTS.server}`
  const runId = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${process.pid}`
  const logDir = path.join(ROOT, 'reports', 'e2e-summary-visibility', runId)
  mkdirSync(logDir, { recursive: true })
  const serverRequire = createRequire(path.join(SERVER_DIR, 'package.json'))
  const pg = serverRequire('pg')
  const DATABASE_URL = databaseUrl(adminUrl, DB_NAME)
  const tsx = path.join(SERVER_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')

  const teardown = () => {
    control?.close()
    control = null
    for (const child of children) stopChild(child)
  }
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, () => { teardown(); process.exit(code) })
  }
  try {
    let phase = Date.now()
    databaseLock = await lockDatabase(pg, adminUrl)
    if (!databaseLock) {
      console.error(`[summary-e2e] VOID: another run is using the database ${DB_NAME} on this Postgres server, and this one would drop it. `
        + 'Wait for it, or point SUMMARY_E2E_ADMIN_DATABASE_URL at another server.')
      return 2
    }
    await freshDatabase(pg, adminUrl)
    const serverEnv = {
      PORT: PORTS.server,
      DATABASE_URL,
      NODE_ENV: 'development',
      APP_URL: `http://localhost:${PORTS.vite}`,
      AUTH: 'on',
      AUTH_DEV_LOGIN: 'on',
      // This run's own secret, never printed.
      AUTH_SECRET: randomBytes(32).toString('hex'),
      AUTH_COOKIE_NAME: `maplespire_session_${PORTS.server}`,
      PLATFORM_ADMIN_BOOTSTRAP_ISSUER: 'dev',
      PLATFORM_ADMIN_BOOTSTRAP_SUBJECT: PAUL,
      EMAIL_PROVIDER: 'local',
      READ_MODEL: 'on',
      AM_SELECTIVE_SYNC: 'on',
      ORG_SEED: 'on',
      // The replay suite needs a head the server ROTATES within the run.
      ...(args.suite === 'replay' || args.suite === 'resurrection'
        ? { AM_OVERLAY_SEGMENT_SIZE: '8', AM_OVERLAY_ROTATION_QUIET_MS: '500' }
        : {}),
      // a REGISTRY head the server rotates within the run
      // (100 creations against a ceiling of 25).
      ...(args.suite === 'registry-concurrency' ? { AM_REGISTRY_HEAD_CEILING: REGISTRY_CONCURRENCY_CEILING } : {}),
    }
    // A new id per start, as a server without SYNC_CELL_ID generates one.
    const startServer = () => {
      const cellId = `summary-e2e-${randomBytes(8).toString('hex')}`
      return Object.assign(
        startChild('server', process.execPath, [tsx, 'src/index.ts'], { cwd: SERVER_DIR, logDir, env: { ...serverEnv, SYNC_CELL_ID: cellId } }),
        { cellId },
      )
    }

    // The client builds run WHILE the server creates its schema: neither
    // depends on the other, and a build is the longest single step.
    const common = {
      VITE_SYNC_API_URL: SERVER,
      VITE_AUTOMERGE_URL: `ws://localhost:${PORTS.server}/automerge`,
      VITE_MODEL_SHARDING: 'true',
    }
    const production = { ...common, VITE_BOOT_FROM_SERVER: 'true', VITE_SERVER_READ_MODEL: 'true' }
    const classic = { ...common, VITE_BOOT_FROM_SERVER: 'false', VITE_SERVER_READ_MODEL: 'false' }
    const clientSpecs = args.suite === 'offline'
      ? [['bfs', production, PORTS.vite], ['classic', classic, PORTS.vite2]]
        .filter(([name]) => args.client === 'both' || args.client === name)
      : [['bfs', production, PORTS.vite]]
    const builds = Promise.all(clientSpecs.map(([name, flags, port]) =>
      buildClient(name, { ...flags, VITE_DEV_PORT: port }, logDir, viteBin).then((built) => ({ ...built, name, port }))))

    let server = startServer()
    // `/api/ready`, not `/api/health`: liveness answers while the Automerge
    // repo and the read model are still warming. Still not sufficient for the
    // dev login (see `devLogin`).
    await serverReady('server', server)
    timings.schemaMs = Date.now() - phase
    phase = Date.now()

    const serverLog = path.join(logDir, 'server.log')
    const paul = await devLogin(PAUL, serverLog)
    if (!paul.body.user?.isPlatformAdmin) throw new Error(`${PAUL} is not the bootstrap platform admin`)
    const marie = await devLogin(MARIE, serverLog)
    const db = new pg.Client({ connectionString: DATABASE_URL })
    await db.connect()
    let fixture = null
    let ordinary = null
    const offlineWorkspaces = {}
    paulOrgId = paul.body.orgId
    try {
      const paulOrg = paul.body.orgId
      // Marie joins Paul's organisation as an admin and lands there on her
      // next login. An org MEMBER without team grants reads nothing
      // (`rbac/access.ts`), so a member would test the grant matrix, not the
      // projection.
      await db.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'admin') ON CONFLICT DO NOTHING`, [paulOrg, marie.body.user.id])
      await db.query('UPDATE users SET last_org_id = $1 WHERE id = $2', [paulOrg, marie.body.user.id])

      if ((args.suite === 'visibility' && args.arm !== 'promoted') || args.suite === 'replay' || args.suite === 'resurrection' || args.suite === 'switch-down' || args.suite === 'registry-concurrency' || args.suite === 'doc-fields-concurrency' || args.suite === 'version-copy' || args.suite === 'deep-draft-merge' || args.suite === 'offline-copy' || args.suite === 'members-before-attach') {
        // The seeder refuses a live server (storage-fence races), so it runs
        // between two boots. the complete offline copy: the offline-copy suite needs the
        // 10 000-diagram profile.
        await stopAndWait(server, 'server')
        const profileName = args.suite === 'offline-copy' ? 'offline' : 'smoke'
        const seed = spawnSync(process.execPath, [tsx, 'scripts/seed-performance.ts', '--profile', profileName, `--org-id=${paulOrg}`, '--name', FIXTURE_NAME], {
          cwd: SERVER_DIR, env: { ...process.env, DATABASE_URL, PERFORMANCE_SEED: 'on' }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
        })
        writeFileSync(path.join(logDir, 'seed-performance.log'), `${seed.stdout}\n${seed.stderr}`)
        if (seed.status !== 0) throw new Error(`seed:performance failed (see ${path.relative(ROOT, logDir)}/seed-performance.log)`)
        const { rows } = await db.query('SELECT id, default_version_id FROM landscapes WHERE name = $1', [FIXTURE_NAME])
        if (rows.length !== 1) throw new Error(`expected one landscape named ${FIXTURE_NAME}, found ${rows.length}`)
        fixture = { landscapeId: rows[0].id, versionId: rows[0].default_version_id }
        server = startServer()
        await serverReady('server (after seed)', server)
      }
      if ((args.suite === 'visibility' && args.arm !== 'fixture') || args.suite === 'switch-down' || args.suite === 'registry-concurrency' || args.suite === 'ordinary-concurrency' || args.suite === 'doc-fields-concurrency' || args.suite === 'version-copy' || args.suite === 'members-before-attach') ordinary = await seedOrdinaryLandscape(db, paul)
      if (args.suite === 'resurrection') {
        ordinary = await seedOrdinaryLandscape(db, paul)
        // The compaction allow-list is read at boot: restart with this
        // landscape named, so the spec can fold its overlay
        // (`POST /api/model/compact`) and a crashed writer's batch leaves the
        // head a new session loads on the ordinary plane too.
        await stopAndWait(server, 'server')
        Object.assign(serverEnv, { COMPACTION_WORKSPACE_ALLOWLIST: `${ordinary.landscapeId}/${ordinary.versionId}` })
        server = startServer()
        await serverReady('server (compaction allow-list)', server)
      }
      if (args.suite === 'seed-written') {
        offlineWorkspaces.seedWritten = {
          object: await seedForkedEntities(db, paul, 'object', SEED_WRITTEN_ENTITIES),
          connection: await seedForkedEntities(db, paul, 'connection', SEED_WRITTEN_ENTITIES),
        }
        await stopAndWait(server, 'server')
        Object.assign(serverEnv, {
          COMPACTION_WORKSPACE_ALLOWLIST: Object.values(offlineWorkspaces.seedWritten)
            .flatMap((ws) => [`${ws.landscapeId}/${ws.versionId}`, `${ws.landscapeId}/${ws.nextVersionId}`]).join(','),
        })
        server = startServer()
        await serverReady('server (compaction allow-list)', server)
      }
      if (args.suite === 'rotated-promotion' || args.suite === 'rotated-ordinary') {
        const rotated = []
        for (let cell = 0; cell < ROTATED_PROMOTION_CELLS; cell += 1) rotated.push(await seedOrdinaryLandscape(db, paul))
        offlineWorkspaces.rotated = rotated
        // Rotation's allow-list and thresholds are read at boot: restart with
        // these landscapes named.
        await stopAndWait(server, 'server')
        Object.assign(serverEnv, {
          AM_ORDINARY_HEAD_ROTATION: 'on',
          AM_ORDINARY_HEAD_ROTATION_WORKSPACE_ALLOWLIST: rotated.map((ws) => `${ws.landscapeId}/${ws.versionId}`).join(','),
          AM_ORDINARY_HEAD_ROTATION_MAX_CHANGES: ROTATION_MAX_CHANGES,
        })
        server = startServer()
        await serverReady('server (ordinary head rotation on)', server)
      }
      if (args.suite === 'ledger-ref') {
        // the landscape the debt is left in, and the one a
        // menu session is switched FROM.
        offlineWorkspaces.target = await seedOrdinaryLandscape(db, paul)
        offlineWorkspaces.other = await seedOrdinaryLandscape(db, paul)
      }
      if (args.suite === 'born') {
        offlineWorkspaces.home = await seedOrdinaryLandscape(db, paul)
        offlineWorkspaces.big = await seedOrdinaryLandscape(db, paul)
        // The dashboard's INPUT, past both thresholds (see the header). Never
        // opened, so no projector rewrites the row before the spec reads it.
        await db.query(
          `INSERT INTO ro_workspace_stats (landscape_id, version_id, org_id, object_count, diagram_count)
           VALUES ($1, $2, $3, 12000, 3000)
           ON CONFLICT (landscape_id, version_id) DO UPDATE SET object_count = 12000, diagram_count = 3000, updated_at = now()`,
          [offlineWorkspaces.big.landscapeId, offlineWorkspaces.big.versionId, paul.body.orgId],
        )
      }
      if (args.suite === 'offline') {
        for (const [name] of clientSpecs) {
          offlineWorkspaces[name] = []
          for (let cell = 0; cell < OFFLINE_CELLS; cell += 1) offlineWorkspaces[name].push(await seedOrdinaryLandscape(db, paul))
        }
      }
    } finally {
      await db.end()
    }
    timings.seedMs = Date.now() - phase
    phase = Date.now()

    const clients = await builds
    for (const built of clients) {
      if (built.code !== 0) throw new Error(`vite build (${built.name}) failed (see ${path.relative(ROOT, logDir)}/vite-build-${built.name}.log)`)
      const preview = startChild(`vite-${built.name}`, process.execPath, [viteBin, 'preview', '--outDir', built.outDir, '--port', built.port, '--strictPort'], {
        cwd: ROOT, logDir, env: { ...built.flags, NODE_ENV: 'development' },
      })
      // Our build's page, byte for byte: every build names its own ports, so
      // another run's client has other asset names.
      const page = readFileSync(path.join(built.outDir, 'index.html'), 'utf8')
      await waitFor(`vite preview (${built.name})`, async () => {
        const url = `http://localhost:${built.port}/`
        const response = await fetch(url)
        if (await response.text() !== page) throw new ForeignServerError(`another client answers on ${url}: two runs share this port`)
        return response.ok
      }, 120_000, preview)
    }
    timings.clientMs = Date.now() - phase
    console.log(`[summary-e2e] stack up; logs in ${path.relative(ROOT, logDir)}/`)

    // the switch-down suite stops and restarts THIS server.
    let controlUrl = null
    if (CONTROL_SUITES.includes(args.suite)) {
      const running = () => server.exitCode === null && server.signalCode === null
      control = await startServerControl(PORTS.control, {
        // Idempotent both ways: a stop of a stopped server, or a start of a
        // running one, changes nothing (a second server would die on the port
        // and leave this handle naming a dead process).
        stop: async () => {
          if (!running()) return { ms: 0, alreadyStopped: true }
          const at = Date.now()
          await stopAndWait(server, 'server')
          return { ms: Date.now() - at, code: server.exitCode, signal: server.signalCode }
        },
        start: async () => {
          if (running()) return { ms: 0, alreadyRunning: true }
          const at = Date.now()
          server = startServer()
          await serverReady('server (restart)', server)
          return { ms: Date.now() - at }
        },
      })
      controlUrl = `http://127.0.0.1:${PORTS.control}`
    }

    const baseEnv = {
      E2E_BOOT_API: SERVER,
      E2E_DEV_EMAIL: PAUL,
      E2E_COLD_EMAIL: MARIE,
      E2E_SUMMARY_REQUIRED: '1',
    }
    if (args.stackOnly) {
      for (const [key, value] of Object.entries({
        ...baseEnv, DATABASE_URL, clients: clients.map((c) => `${c.name}=http://localhost:${c.port}`).join(' '),
        fixture: JSON.stringify(fixture), ordinary: JSON.stringify(ordinary), offline: JSON.stringify(offlineWorkspaces),
        ...(controlUrl ? { E2E_SERVER_CONTROL: controlUrl } : {}),
      })) console.log(`  ${key}=${value}`)
      console.log('[summary-e2e] --stack-only: Ctrl+C to tear down.')
      await new Promise(() => {})
    }

    const playwright = path.join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')
    const VISIBILITY_SPEC = 'summary-workspace-diagram-visible.spec.ts'
    // ASYNC, not `spawnSync`: a synchronous child blocks this
    // process's event loop for the whole spec, so the server's and vite's
    // output pipes are not drained into their logs while it runs — measured,
    // `server.log` of a resurrection run held only the boot lines, nothing the
    // server said during the spec.
    const runSpec = async (label, extra, expectedTests) => {
      const spec = extra.E2E_SUMMARY_SPEC ?? VISIBILITY_SPEC
      const reportFile = path.join(logDir, `playwright-${label}.json`)
      const armStarted = Date.now()
      const result = await spawnAndWait(process.execPath, [playwright, 'test', '-c', 'playwright.summary-visibility.config.ts', ...args.playwright], {
        cwd: ROOT,
        stdio: 'inherit',
        env: {
          ...process.env,
          ...baseEnv,
          ...extra,
          E2E_SUMMARY_SPEC: spec,
          PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
          E2E_SUMMARY_OUTPUT_DIR: path.join(logDir, `results-${label}`),
        },
      })
      timings[`${label}SpecMs`] = Date.now() - armStarted
      let report = null
      try { report = JSON.parse(readFileSync(reportFile, 'utf8')) } catch { /* judged below */ }
      const verdict = judgeReport(report, expectedTests, spec)
      const ok = verdict.ok && result.status === 0
      console.log(`[summary-e2e] ${label}: ${ok ? 'GREEN' : 'RED'} — ${verdict.reason}; playwright exit ${result.status}`)
      return ok
    }

    /**
     * The SERVER half of the verdict, which no browser assertion can give
     * (with the projection neutralised and the list on its local window,
     * both arms stayed green). The ROW's CONTENT is
     * judged against witnesses the projector does not write — the Automerge
     * registry document read straight from storage, and the DiagramDoc's own
     * storage rows — and the queue row judged is the one of the registry
     * document that CARRIES the id (`judgeServerFacts`; an existence-only
     * check let an empty `docUrl` and a NULL `org_id` through).
     */
    const automerge = serverRequire('@automerge/automerge')
    /** True once a rotation of `target`'s object overlay is published. */
    const waitForObjectRotation = async (target, timeoutMs) => {
      const check = new pg.Client({ connectionString: DATABASE_URL })
      await check.connect()
      try {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          const { rows } = await check.query(
            `SELECT 1 FROM read_model_overlay_rotations
              WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object' AND status = 'published'
              LIMIT 1`,
            [target.landscapeId, target.versionId],
          )
          if (rows.length > 0) return true
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        return false
      } finally {
        await check.end()
      }
    }
    const postCheck = async (label, target, createdFile) => {
      let created = null
      try { created = JSON.parse(readFileSync(createdFile, 'utf8')) } catch { /* judged below */ }
      if (!created?.diagramId) {
        console.log(`[summary-e2e] ${label} post-check: RED — the spec never wrote the created id`)
        return false
      }
      const check = new pg.Client({ connectionString: DATABASE_URL })
      await check.connect()
      try {
        let verdict = null
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const facts = await gatherServerFacts(check, automerge, target, created.diagramId)
          verdict = judgeServerFacts(facts, created, paulOrgId)
          if (verdict.ok) break
          await new Promise((resolve) => setTimeout(resolve, 1_000))
        }
        console.log(`[summary-e2e] ${label} post-check: ${verdict.ok ? 'GREEN' : 'RED'} — ${verdict.reason}`)
        // the object rename, judged on its own, whatever the
        // diagram's verdict was.
        let objectVerdict = { ok: false, reason: 'the spec never wrote the renamed object' }
        for (let attempt = 0; created.object && attempt < 30; attempt += 1) {
          const facts = await gatherObjectFacts(check, automerge, target, created.object)
          objectVerdict = judgeObjectFacts(facts, created.object, paulOrgId)
          if (objectVerdict.ok) break
          await new Promise((resolve) => setTimeout(resolve, 1_000))
        }
        console.log(`[summary-e2e] ${label} object post-check: ${objectVerdict.ok ? 'GREEN' : 'RED'} — ${objectVerdict.reason}`)
        return verdict.ok && objectVerdict.ok
      } finally {
        await check.end()
      }
    }

    const verdicts = []
    const bfsUrl = `http://localhost:${PORTS.vite}`
    if (args.suite === 'visibility') {
      const arm = (label, target, extra = {}) => ({
        E2E_BOOT_URL: bfsUrl, E2E_SUMMARY_LANDSCAPE: target.landscapeId, E2E_SUMMARY_VERSION: target.versionId,
        E2E_SUMMARY_CREATED_FILE: path.join(logDir, `created-${label}.json`), ...extra,
      })
      const both = async (label, target, extra) => {
        const env = arm(label, target, extra)
        const browserOk = await runSpec(label, env, 1)
        const serverOk = await postCheck(label, target, env.E2E_SUMMARY_CREATED_FILE)
        return browserOk && serverOk
      }
      if (fixture) {
        // The object post-check requires the rename to land in a head that a
        // rotation published BEFORE it (the head the static plane enters
        // with). The server publishes that rotation on its own once the
        // seeded, over-full object overlay has been quiet for
        // AM_OVERLAY_ROTATION_QUIET_MS after boot; nothing ordered it before
        // the spec, so the run only passed while the client build outlasted
        // that window (18 s builds green, 1 s builds red every time). Wait
        // for the fact instead of the build.
        const rotated = await waitForObjectRotation(fixture, 90_000)
        if (!rotated) {
          console.log('[summary-e2e] fixture: RED — no object overlay rotation was published within 90 s of boot; '
            + 'the object post-check could not exercise the rotated write head')
          verdicts.push(false)
        } else {
          verdicts.push(await both('fixture', fixture))
        }
      }
      // The spec opens the ordinary workspace in a real browser first, then
      // promotes it through the route with Paul's session (it fails loudly).
      if (ordinary) verdicts.push(await both('promoted', ordinary, { E2E_SUMMARY_PROMOTE: '1' }))
    } else if (args.suite === 'replay') {
      verdicts.push(await runSpec('replay', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-replay-after-crash.spec.ts',
        E2E_SUMMARY_LANDSCAPE: fixture.landscapeId,
        E2E_SUMMARY_VERSION: fixture.versionId,
        DATABASE_URL,
        E2E_REPLAY_OBSERVATIONS: path.join(logDir, 'replay-observations.jsonl'),
      }, 1))
    } else if (args.suite === 'switch-down') {
      verdicts.push(await runSpec('switch-down', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'workspace-switch-server-down.spec.ts',
        E2E_SWITCH_DOWN_WORKSPACES: JSON.stringify({ ordinary, summary: fixture }),
        E2E_SERVER_CONTROL: controlUrl,
        DATABASE_URL,
        E2E_SWITCH_DOWN_OBSERVATIONS: path.join(logDir, 'switch-down-observations.jsonl'),
      }, SWITCH_DOWN_TESTS))
    } else if (args.suite === 'registry-concurrency') {
      verdicts.push(await runSpec('registry-concurrency', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-registry-concurrency.spec.ts',
        E2E_CONCURRENCY_WORKSPACES: JSON.stringify({ fixture, ordinary }),
        E2E_REGISTRY_HEAD_CEILING: REGISTRY_CONCURRENCY_CEILING,
        E2E_SERVER_CONTROL: controlUrl,
        DATABASE_URL,
        E2E_CONCURRENCY_OBSERVATIONS: path.join(logDir, 'registry-concurrency-observations.jsonl'),
      }, REGISTRY_CONCURRENCY_TESTS))
    } else if (args.suite === 'ordinary-concurrency') {
      verdicts.push(await runSpec('ordinary-concurrency', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'ordinary-registry-concurrency.spec.ts',
        E2E_ORDINARY_WORKSPACE: JSON.stringify(ordinary),
        DATABASE_URL,
        E2E_ORDINARY_OBSERVATIONS: path.join(logDir, 'ordinary-concurrency-observations.jsonl'),
      }, 1))
    } else if (args.suite === 'doc-fields-concurrency') {
      verdicts.push(await runSpec('doc-fields-concurrency', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'doc-fields-concurrency.spec.ts',
        E2E_DOCFIELDS_WORKSPACES: JSON.stringify({ ordinary, fixture }),
        DATABASE_URL,
        E2E_DOCFIELDS_OBSERVATIONS: path.join(logDir, 'doc-fields-concurrency-observations.jsonl'),
      }, 2))
    } else if (args.suite === 'members-before-attach') {
      verdicts.push(await runSpec('members-before-attach', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'members-before-attach.spec.ts',
        E2E_MEMBERS_WORKSPACES: JSON.stringify({ ordinary, fixture }),
        E2E_MEMBERS_OBSERVATIONS: path.join(logDir, 'members-before-attach-observations.jsonl'),
      }, 30))
    } else if (args.suite === 'rotated-ordinary') {
      // the same spec, no promotion: the ordinary forwarder carries
      // Paul's late write. No static cold build witness (nothing was promoted).
      verdicts.push(await runSpec('rotated-ordinary', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-rotated-promotion.spec.ts',
        E2E_ROTATED_WORKSPACES: JSON.stringify(offlineWorkspaces.rotated),
        E2E_ROTATED_PLANE: 'ordinary',
        DATABASE_URL,
        E2E_ROTATED_OBSERVATIONS: path.join(logDir, 'rotated-ordinary-observations.jsonl'),
      }, ROTATED_PROMOTION_CELLS))
    } else if (args.suite === 'rotated-promotion') {
      const workspaces = offlineWorkspaces.rotated
      verdicts.push(await runSpec('rotated-promotion', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-rotated-promotion.spec.ts',
        E2E_ROTATED_WORKSPACES: JSON.stringify(workspaces),
        DATABASE_URL,
        E2E_ROTATED_OBSERVATIONS: path.join(logDir, 'rotated-promotion-observations.jsonl'),
      }, ROTATED_PROMOTION_CELLS))
      // The independent witness: the static cold build of each workspace.
      for (const ws of workspaces) {
        const witness = await spawnAndCapture(process.execPath, [tsx, 'scripts/static-cold-build-witness.ts', ws.landscapeId, ws.versionId, '--tables=ro_objects,ro_connections'], {
          cwd: SERVER_DIR, env: { ...process.env, DATABASE_URL },
        })
        const line = witness.stdout.trim().split('\n').at(-1) ?? ''
        appendFileSync(path.join(logDir, 'rotated-promotion-cold-build.jsonl'), `${line || JSON.stringify({ workspace: ws, stderr: witness.stderr })}\n`)
        console.log(`[summary-e2e] rotated-promotion cold build ${ws.landscapeId}: ${witness.status === 0 ? 'GREEN' : 'RED'} — ${line.slice(0, 400)}`)
        verdicts.push(witness.status === 0)
      }
    } else if (args.suite === 'version-copy') {
      const createdFile = path.join(logDir, 'version-copy-promoted.json')
      verdicts.push(await runSpec('version-copy', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-version-copy.spec.ts',
        E2E_SUMMARY_LANDSCAPE: fixture.landscapeId,
        E2E_SUMMARY_VERSION: fixture.versionId,
        E2E_DEV_EMAIL: PAUL,
        E2E_SERVER_CONTROL: controlUrl,
        E2E_VERSION_COPY_PROMOTED: JSON.stringify(ordinary),
        E2E_VERSION_COPY_CREATED_FILE: createdFile,
        E2E_VERSION_COPY_OBSERVATIONS: path.join(logDir, 'version-copy-observations.json'),
      }, 3))
      // fsck of the PROMOTED source and of its COPY, by the operator's own
      // script: both must be `clean` (exit 0).
      let created = null
      try { created = JSON.parse(readFileSync(createdFile, 'utf8')) } catch { /* judged below */ }
      if (!created?.copy) {
        console.log('[summary-e2e] version-copy fsck: RED — the spec never wrote the promoted copy')
        verdicts.push(false)
      } else {
        for (const [label, ws] of [['promoted source', created.source], ['promoted copy', created.copy]]) {
          const fsck = await spawnAndCapture(process.execPath, [tsx, 'scripts/fsck-workspaces.ts', '--landscape-id', ws.landscapeId, '--version-id', ws.versionId, '--json'], {
            cwd: SERVER_DIR, env: { ...process.env, DATABASE_URL },
          })
          appendFileSync(path.join(logDir, 'version-copy-fsck.jsonl'), `${JSON.stringify({ label, workspace: ws, status: fsck.status, stdout: fsck.stdout.slice(-20_000), stderr: fsck.stderr.slice(-4_000) })}\n`)
          console.log(`[summary-e2e] version-copy fsck ${label}: ${fsck.status === 0 ? 'GREEN (clean)' : 'RED'} — exit ${fsck.status}`)
          verdicts.push(fsck.status === 0)
        }
      }
    } else if (args.suite === 'deep-draft-merge') {
      const check = new pg.Client({ connectionString: DATABASE_URL })
      await check.connect()
      try {
        const before = await baselineChunks(check, fixture)
        const resultFile = path.join(logDir, 'deep-draft-merge-result.json')
        verdicts.push(await runSpec('deep-draft-merge', {
          E2E_BOOT_URL: bfsUrl,
          E2E_SUMMARY_SPEC: 'summary-deep-draft-merge.spec.ts',
          E2E_SUMMARY_LANDSCAPE: fixture.landscapeId,
          E2E_SUMMARY_VERSION: fixture.versionId,
          E2E_DEV_EMAIL: PAUL,
          E2E_COLD_EMAIL: MARIE,
          E2E_DEEP_MERGE_RESULT_FILE: resultFile,
          E2E_DEEP_MERGE_OBSERVATIONS: path.join(logDir, 'deep-draft-merge-observations.json'),
        }, 1))
        let result = null
        try { result = JSON.parse(readFileSync(resultFile, 'utf8')) } catch { /* judged below */ }
        const after = await baselineChunks(check, fixture)
        const verdict = result
          ? judgeDeepMerge(await gatherDeepMergeFacts(check, fixture, result), result, before, after)
          : { ok: false, reason: 'the spec never wrote its result' }
        writeFileSync(path.join(logDir, 'deep-draft-merge-server.json'), `${JSON.stringify({ verdict, baselineDocuments: before.documents, baselineChunks: before.chunks.length }, null, 2)}\n`)
        console.log(`[summary-e2e] deep-draft-merge server check: ${verdict.ok ? 'GREEN' : 'RED'} — ${verdict.reason}`)
        verdicts.push(verdict.ok)
      } finally {
        await check.end()
      }
    } else if (args.suite === 'born') {
      const resultFile = path.join(logDir, 'born-result.json')
      verdicts.push(await runSpec('born', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-born-workspace.spec.ts',
        E2E_BORN_HOME: JSON.stringify(offlineWorkspaces.home),
        E2E_BORN_BIG: JSON.stringify(offlineWorkspaces.big),
        E2E_BORN_RESULT_FILE: resultFile,
      }, BORN_TESTS))
      let result = null
      try { result = JSON.parse(readFileSync(resultFile, 'utf8')) } catch { /* judged below */ }
      const check = new pg.Client({ connectionString: DATABASE_URL })
      await check.connect()
      try {
        const verdict = result?.born && result?.big && result?.refusedName
          ? judgeBornFacts(await gatherBornFacts(check, result, paul.body.user.id), result)
          : { ok: false, reason: `the spec never wrote a complete result (${JSON.stringify(result)})` }
        writeFileSync(path.join(logDir, 'born-server.json'), `${JSON.stringify({ verdict, result }, null, 2)}\n`)
        console.log(`[summary-e2e] born server check: ${verdict.ok ? 'GREEN' : 'RED'} — ${verdict.reason}`)
        verdicts.push(verdict.ok)
      } finally {
        await check.end()
      }
    } else if (args.suite === 'offline-copy') {
      // The complete offline copy. The browser half is the whole verdict here: every
      // server fact the spec relies on (the fixture's 10 000 rows, the
      // creation reaching `ro_diagrams`) is read by the spec from this
      // stack's database, and a spec that skipped is RED (`judgeReport`).
      verdicts.push(await runSpec('offline-copy', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'summary-offline-copy.spec.ts',
        E2E_SUMMARY_LANDSCAPE: fixture.landscapeId,
        E2E_SUMMARY_VERSION: fixture.versionId,
        E2E_DEV_EMAIL: PAUL,
        E2E_COLD_EMAIL: MARIE,
        E2E_SERVER_CONTROL: controlUrl,
        DATABASE_URL,
        E2E_OFFLINE_COPY_OBSERVATIONS: path.join(logDir, 'offline-copy-observations.jsonl'),
      }, 1))
    } else if (args.suite === 'ledger-ref') {
      verdicts.push(await runSpec('ledger-ref', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'ledger-ref-namespace.spec.ts',
        E2E_LEDGER_REF_WORKSPACES: JSON.stringify({ target: offlineWorkspaces.target, other: offlineWorkspaces.other }),
        E2E_SERVER_CONTROL: controlUrl,
        DATABASE_URL,
        E2E_LEDGER_REF_OBSERVATIONS: path.join(logDir, 'ledger-ref-observations.jsonl'),
      }, LEDGER_REF_TESTS))
    } else if (args.suite === 'seed-written') {
      verdicts.push(await runSpec('seed-written', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'seed-written-fields.spec.ts',
        E2E_SEED_WRITTEN_WORKSPACES: JSON.stringify(offlineWorkspaces.seedWritten),
        E2E_SEED_WRITTEN_OBSERVATIONS: path.join(logDir, 'seed-written-observations.jsonl'),
        E2E_SEED_WRITTEN_IMAGE: process.env.SUMMARY_E2E_CLIENT_ROOT ? 'before' : 'after',
      }, SEED_WRITTEN_TESTS))
    } else if (args.suite === 'resurrection') {
      verdicts.push(await runSpec('resurrection', {
        E2E_BOOT_URL: bfsUrl,
        E2E_SUMMARY_SPEC: 'replay-resurrection.spec.ts',
        E2E_REPLAY_WORKSPACES: JSON.stringify([
          { plane: 'ordinary', ...ordinary },
          { plane: 'summary', ...fixture },
        ]),
        DATABASE_URL,
        E2E_REPLAY_OBSERVATIONS: path.join(logDir, 'resurrection-observations.jsonl'),
      }, 11))
    } else {
      for (const built of clients) {
        verdicts.push(await runSpec(`offline-${built.name}`, {
          E2E_BOOT_URL: `http://localhost:${built.port}`,
          E2E_SUMMARY_SPEC: 'summary-promotion-offline.spec.ts',
          E2E_OFFLINE_CLIENT: built.name,
          E2E_OFFLINE_WORKSPACES: JSON.stringify(offlineWorkspaces[built.name]),
          E2E_OFFLINE_OBSERVATIONS: path.join(logDir, 'offline-observations.jsonl'),
        }, OFFLINE_CELLS))
      }
    }
    const green = verdicts.length > 0 && verdicts.every(Boolean)
    timings.totalMs = Date.now() - started
    writeFileSync(path.join(logDir, 'timings.json'), `${JSON.stringify(timings, null, 2)}\n`)
    console.log(`[summary-e2e] ${green ? 'GREEN' : 'RED'}; cost ${JSON.stringify(Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, `${Math.round(v / 1000)} s`])))}`)
    return green ? 0 : 1
  } finally {
    teardown()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((status) => process.exit(status), (error) => {
    console.error(`[summary-e2e] ${error instanceof Error ? error.message : String(error)}`)
    for (const child of children) stopChild(child)
    process.exit(1)
  })
}
