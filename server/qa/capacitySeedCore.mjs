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
 * the capacity harness (1) — the pure half of the TIER SEED: what an ordinary workspace at a
 * tier contains, how its templates and per-run copies are named, what is
 * cleaned at entry and the disk bound that is asserted.
 *
 * THE SHAPE is the one `m7-compaction-scale.mts` and the model-epoch design template
 * already use: base object shards of 512 (`o-<shard>-<i>`) spliced IN FRONT of
 * the write head, which stays last; connections in base shards of the same
 * size; registry shards of 200 diagrams (the client's `SHARD_SIZE`). The
 * difference is that the count is a parameter, so a tier goes past 12 000
 * objects with the same shape it has below — the one thing a sweep needs.
 *
 * DETERMINISTIC: every id, every endpoint and every diagram composition is a
 * function of the plan's integers. Two builds of one tier hold the same model;
 * only the Automerge document ids differ (they are minted), which is why the
 * template is COPIED per run rather than rebuilt.
 */

export const BASE_SHARD_SIZE = 512
export const REGISTRY_SHARD_SIZE = 200
/** Every capacity database carries this prefix; nothing else is ever dropped. */
export const CAPACITY_DB_PREFIX = 'cap_'
const NAME_PATTERN = /^cap_(tpl|run|gen|base)_[a-z0-9_]{1,50}$/

function integer(name, value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer in [${minimum}, ${maximum}], got ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * The plan of one ordinary tier. `connections` default 1.6 x objects. A diagram shows `shapesPerDiagram` CONSECUTIVE model objects (wrapping),
 * starting at `i x shapesPerDiagram`, and the connections among them, so a
 * diagram's composition is real model content, not synthetic ids.
 *
 * @param {{ objects: number, connections?: number, diagrams?: number, shapesPerDiagram?: number, versions?: number, prefix?: string }} request
 */
export function ordinaryTierPlan({
  objects, connections = Math.round(objects * 1.6), diagrams = 10, shapesPerDiagram = 100, versions = 1, prefix = 'cap',
}) {
  integer('objects', objects, 2, 2_000_000)
  integer('connections', connections, 0, objects * 8)
  integer('diagrams', diagrams, 1, 100_000)
  integer('shapesPerDiagram', shapesPerDiagram, 1, Math.min(objects, 5_000))
  integer('versions', versions, 1, 50)
  if (typeof prefix !== 'string' || !/^[a-z0-9-]{1,32}$/.test(prefix)) throw new Error(`prefix must match [a-z0-9-]{1,32}, got ${JSON.stringify(prefix)}`)
  return {
    objects,
    connections,
    diagrams,
    shapesPerDiagram,
    versions,
    prefix,
    objectShards: Math.ceil(objects / BASE_SHARD_SIZE),
    connectionShards: Math.ceil(connections / BASE_SHARD_SIZE),
    registryShards: Math.ceil(diagrams / REGISTRY_SHARD_SIZE),
  }
}

/** Object `index` (0-based over the whole model) -> its id. */
export function objectIdAt(index) {
  return `o-${Math.floor(index / BASE_SHARD_SIZE)}-${index % BASE_SHARD_SIZE}`
}

/** Ids held by object shard `shard`. */
export function objectShardIds(plan, shard) {
  const start = shard * BASE_SHARD_SIZE
  const end = Math.min(plan.objects, start + BASE_SHARD_SIZE)
  return Array.from({ length: Math.max(0, end - start) }, (_, i) => objectIdAt(start + i))
}

/**
 * Connection `k`: layer `floor(k / objects)` links object `j = k mod objects`
 * to `j + 1 + layer` (mod objects). Never a self-loop: the layer wraps at
 * `objects - 1`, so the offset `1 + layer` stays in [1, objects - 1].
 */
export function connectionAt(plan, k) {
  const j = k % plan.objects
  const layer = Math.floor(k / plan.objects) % Math.max(1, plan.objects - 1)
  return { id: `c-${k}`, fromIndex: j, toIndex: (j + 1 + layer) % plan.objects }
}

export function connectionShardRange(plan, shard) {
  const start = shard * BASE_SHARD_SIZE
  return { start, end: Math.min(plan.connections, start + BASE_SHARD_SIZE) }
}

/** Diagram `i`: its name, its model objects, and the layer-0 connections inside it. */
export function diagramComposition(plan, i) {
  const start = (i * plan.shapesPerDiagram) % plan.objects
  const indexes = Array.from({ length: plan.shapesPerDiagram }, (_, n) => (start + n) % plan.objects)
  const inside = new Set(indexes)
  const connectionIds = []
  // Layer 0 links j -> j + 1: the consecutive pairs of the window.
  for (const j of indexes) {
    if (j < plan.connections && inside.has((j + 1) % plan.objects) && connectionIds.length < plan.shapesPerDiagram * 2) {
      connectionIds.push(`c-${j}`)
    }
  }
  return {
    id: `${plan.prefix}-${i}`,
    name: `${plan.prefix}-${i}`,
    objectIds: indexes.map(objectIdAt),
    connectionIds,
  }
}

/**
 * The declaration the seeder writes beside the template: what it holds and how it was built.
 *
 * @param {ReturnType<typeof ordinaryTierPlan>} plan
 * @param {{ workspaces?: object[], elapsedMs?: number | null, database?: string | null }} [context]
 */
export function seedDeclaration(plan, { workspaces = [], elapsedMs = null, database = null } = {}) {
  return {
    seeder: 'capacity-ordinary-seed',
    shape: 'm7 / g416f: base shards of 512 in front of the write head; registry shards of 200 diagrams',
    deterministic: 'every id, endpoint and diagram composition is a function of the plan; only Automerge document ids are minted',
    plan,
    database,
    workspaces,
    elapsedMs,
  }
}

// ── templates, per-run copies, cleanup and the disk bound ──

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
}

export function isCapacityDatabase(name) {
  return typeof name === 'string' && NAME_PATTERN.test(name)
}

function named(kind, parts) {
  const name = `${CAPACITY_DB_PREFIX}${kind}_${parts.map(slug).join('_')}`
  if (!isCapacityDatabase(name)) throw new Error(`capacity database name ${JSON.stringify(name)} is not a valid identifier`)
  return name
}

export const templateDatabaseName = (scenario, tier) => named('tpl', [scenario, tier])
export const runDatabaseName = (scenario, tier, tag) => named('run', [scenario, tier, tag])
export const generationDatabaseName = (scenario, tier) => named('gen', [scenario, tier])
export const baseDatabaseName = (tag = 'server') => named('base', [tag])

/**
 * What is dropped at ENTRY: every per-run copy and every half-built generation
 * database a killed run left behind — always; the templates and the base only
 * when asked (`rebuild`). A name outside the capacity pattern is never in the
 * list, whatever the caller passes: the cleanup cannot reach another bench's
 * database.
 */
export function entryCleanup(existing, { rebuild = [] } = {}) {
  const rebuildSet = new Set(rebuild)
  return (existing ?? []).filter((name) => isCapacityDatabase(name) && (
    name.startsWith(`${CAPACITY_DB_PREFIX}run_`) || name.startsWith(`${CAPACITY_DB_PREFIX}gen_`) || rebuildSet.has(name)
  ))
}

/**
 * The disk bound. `databases` are `{ name, bytes }` for every capacity
 * database present; the bound is on their SUM, and on the host's free space
 * staying above a floor. Asserted after every build and every copy: a template
 * set that grows past its budget is a run that would fill the disk of a
 * machine shared with other stacks.
 */
export function evaluateDiskBudget({ databases, budgetBytes, freeBytes = null, minFreeBytes = 0 }) {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) return { ok: false, usedBytes: null, reason: 'VOID: no disk budget was set' }
  if (!Array.isArray(databases)) return { ok: false, usedBytes: null, reason: 'VOID: the capacity databases were not measured' }
  const foreign = databases.filter((entry) => !isCapacityDatabase(entry?.name))
  if (foreign.length > 0) return { ok: false, usedBytes: null, reason: `VOID: ${foreign.length} non-capacity database(s) were passed to the budget (first: ${foreign[0]?.name})` }
  // A size that is not a number is UNMEASURED, never 0: NaN compares false
  // against the budget and would let any total through.
  const unmeasured = databases.filter((entry) => !Number.isFinite(Number(entry?.bytes)) || entry?.bytes === null || entry?.bytes === undefined)
  if (unmeasured.length > 0) return { ok: false, usedBytes: null, reason: `VOID: ${unmeasured.length} capacity database(s) have no measured size (first: ${unmeasured[0]?.name})` }
  const usedBytes = databases.reduce((sum, entry) => sum + Number(entry.bytes), 0)
  if (usedBytes > budgetBytes) return { ok: false, usedBytes, reason: `capacity databases hold ${usedBytes} bytes, over the ${budgetBytes}-byte budget` }
  if (freeBytes !== null && !Number.isFinite(freeBytes)) return { ok: false, usedBytes, reason: 'VOID: the host free space was not measured' }
  if (freeBytes !== null && Number.isFinite(minFreeBytes) && freeBytes < minFreeBytes) {
    return { ok: false, usedBytes, reason: `the host has ${freeBytes} bytes free, under the ${minFreeBytes}-byte floor` }
  }
  return { ok: true, usedBytes, reason: null }
}

/** After a sample: no per-run copy may remain. */
export function assertNoRunCopies(existing) {
  const left = (existing ?? []).filter((name) => isCapacityDatabase(name) && name.startsWith(`${CAPACITY_DB_PREFIX}run_`))
  if (left.length > 0) throw new Error(`${left.length} per-run database(s) survived their sample (first: ${left[0]})`)
  return true
}
