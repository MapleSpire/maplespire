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

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  assertNoRunCopies,
  BASE_SHARD_SIZE,
  connectionAt,
  connectionShardRange,
  diagramComposition,
  entryCleanup,
  evaluateDiskBudget,
  generationDatabaseName,
  isCapacityDatabase,
  objectIdAt,
  objectShardIds,
  ordinaryTierPlan,
  runDatabaseName,
  seedDeclaration,
  templateDatabaseName,
} from './capacitySeedCore.mjs'

test('the plan goes past 12 000 objects with the m7 shape: shards of 512, registry shards of 200', () => {
  const plan = ordinaryTierPlan({ objects: 24_000, diagrams: 1_000 })
  assert.equal(plan.connections, 38_400)
  assert.equal(plan.objectShards, Math.ceil(24_000 / BASE_SHARD_SIZE))
  assert.equal(plan.registryShards, 5)
  // every object id is in exactly one shard, and the shards cover the model
  const ids = []
  for (let shard = 0; shard < plan.objectShards; shard += 1) ids.push(...objectShardIds(plan, shard))
  assert.equal(ids.length, 24_000)
  assert.equal(new Set(ids).size, 24_000)
  assert.equal(ids[0], 'o-0-0')
  assert.equal(ids.at(-1), objectIdAt(23_999))
  const ranges = Array.from({ length: plan.connectionShards }, (_, shard) => connectionShardRange(plan, shard))
  assert.equal(ranges.reduce((sum, range) => sum + range.end - range.start, 0), 38_400)
})

test('connections never loop on themselves and are deterministic', () => {
  for (const objects of [2, 3, 10, 1_000]) {
    const plan = ordinaryTierPlan({ objects, connections: objects * 8, shapesPerDiagram: 1 })
    for (let k = 0; k < plan.connections; k += 1) {
      const c = connectionAt(plan, k)
      assert.notEqual(c.fromIndex, c.toIndex, `${objects} objects, connection ${k}`)
      assert.deepEqual(connectionAt(plan, k), c)
    }
  }
})

test('a diagram shows consecutive real model objects and the connections among them', () => {
  const plan = ordinaryTierPlan({ objects: 1_000, diagrams: 20, shapesPerDiagram: 100 })
  const d3 = diagramComposition(plan, 3)
  assert.equal(d3.id, 'cap-3')
  assert.equal(d3.objectIds.length, 100)
  assert.equal(d3.objectIds[0], objectIdAt(300))
  // 99 consecutive pairs inside a window of 100
  assert.equal(d3.connectionIds.length, 99)
  for (const id of d3.connectionIds) {
    const c = connectionAt(plan, Number(id.slice(2)))
    assert.ok(d3.objectIds.includes(objectIdAt(c.fromIndex)) && d3.objectIds.includes(objectIdAt(c.toIndex)))
  }
  // wraps past the end of the model
  assert.equal(diagramComposition(plan, 15).objectIds[0], objectIdAt(500))
  assert.equal(diagramComposition(plan, 12).objectIds.length, 100)
  assert.deepEqual(diagramComposition(plan, 3), d3)
})

test('the plan refuses what it cannot build exactly', () => {
  assert.throws(() => ordinaryTierPlan({ objects: 1 }), /objects/)
  assert.throws(() => ordinaryTierPlan({ objects: 100, shapesPerDiagram: 101 }), /shapesPerDiagram/)
  assert.throws(() => ordinaryTierPlan({ objects: 100, versions: 0 }), /versions/)
  assert.throws(() => ordinaryTierPlan({ objects: 100, prefix: 'Bad Prefix' }), /prefix/)
  assert.throws(() => ordinaryTierPlan({ objects: 100.5 }), /objects/)
})

test('the declaration carries the plan it was built from', () => {
  const plan = ordinaryTierPlan({ objects: 500, diagrams: 2, shapesPerDiagram: 10 })
  const declaration = seedDeclaration(plan, { database: 'cap_tpl_s1_500', workspaces: [{ versionId: 'v' }], elapsedMs: 12 })
  assert.deepEqual(declaration.plan, plan)
  assert.equal(declaration.database, 'cap_tpl_s1_500')
  assert.match(declaration.shape, /512/)
})

test('database names: capacity-prefixed identifiers only', () => {
  assert.equal(templateDatabaseName('S1', 12_000), 'cap_tpl_s1_12000')
  assert.equal(runDatabaseName('S1', 12_000, 'r1-ab'), 'cap_run_s1_12000_r1_ab')
  assert.equal(generationDatabaseName('S4', 100), 'cap_gen_s4_100')
  assert.equal(isCapacityDatabase('cap_tpl_s1_1000'), true)
  for (const foreign of ['maplespire', 'snapshot_day_0', 'other_qa', 'cap_tpl_x; DROP', 'cap_other_x', 'CAP_TPL_S1', '']) {
    assert.equal(isCapacityDatabase(foreign), false, foreign)
  }
})

test('entry cleanup drops every run copy and half-built generation, templates only on rebuild, never a foreign database', () => {
  const existing = ['postgres', 'maplespire', 'snapshot_day_0', 'cap_tpl_s1_1000', 'cap_tpl_s1_3000', 'cap_run_s1_1000_a', 'cap_gen_s1_3000', 'cap_base_server']
  assert.deepEqual(entryCleanup(existing), ['cap_run_s1_1000_a', 'cap_gen_s1_3000'])
  assert.deepEqual(entryCleanup(existing, { rebuild: ['cap_tpl_s1_3000', 'maplespire'] }), ['cap_tpl_s1_3000', 'cap_run_s1_1000_a', 'cap_gen_s1_3000'])
})

test('the disk bound: over budget fails, under the free floor fails, a foreign database voids, no budget voids', () => {
  const databases = [{ name: 'cap_tpl_s1_1000', bytes: 400 }, { name: 'cap_run_s1_1000_a', bytes: 500 }]
  assert.deepEqual(evaluateDiskBudget({ databases, budgetBytes: 900 }), { ok: true, usedBytes: 900, reason: null })
  assert.equal(evaluateDiskBudget({ databases, budgetBytes: 899 }).ok, false)
  assert.equal(evaluateDiskBudget({ databases, budgetBytes: 900, freeBytes: 99, minFreeBytes: 100 }).ok, false)
  assert.equal(evaluateDiskBudget({ databases, budgetBytes: 900, freeBytes: 100, minFreeBytes: 100 }).ok, true)
  assert.match(evaluateDiskBudget({ databases: [...databases, { name: 'maplespire', bytes: 1 }], budgetBytes: 1e9 }).reason, /non-capacity/)
  assert.match(evaluateDiskBudget({ databases, budgetBytes: 0 }).reason, /no disk budget/)
  assert.match(evaluateDiskBudget({ databases: null, budgetBytes: 10 }).reason, /not measured/)
  // an unmeasured size or free space is a VOID, never a pass (lens finding)
  assert.match(evaluateDiskBudget({ databases: [...databases, { name: 'cap_run_x', bytes: Number.NaN }], budgetBytes: 1e9 }).reason, /no measured size/)
  assert.match(evaluateDiskBudget({ databases: [...databases, { name: 'cap_run_x', bytes: null }], budgetBytes: 1e9 }).reason, /no measured size/)
  assert.match(evaluateDiskBudget({ databases, budgetBytes: 900, freeBytes: Number.NaN, minFreeBytes: 100 }).reason, /free space was not measured/)
})

test('no per-run copy may survive its sample', () => {
  assert.equal(assertNoRunCopies(['cap_tpl_s1_1000', 'maplespire']), true)
  assert.throws(() => assertNoRunCopies(['cap_run_s1_1000_x']), /survived/)
})
