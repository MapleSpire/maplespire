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
 * how far behind PostgreSQL the PRODUCT directory (`WorkspaceDirectory`)
 * is, with the product's triggers. `baseline.ts` measures the cost of an
 * upgrade; this measures freshness, the half-open bound and memory.
 *
 *   publication  a repoint commits on another connection; time from the moment
 *                the writer sees its COMMIT until `resolve('current')` answers
 *                the new default from memory.
 *   birth        a landscape and its version commit, then are asked for at once.
 *                A null is a 404 for a workspace that exists: must be 0.
 *   halfOpen     the LISTEN connection stops delivering, its socket still open;
 *                time until the new default is answered. The control is the same
 *                change with the connection left alone.
 *   memory       heap held by the loaded directory, after a forced collection.
 *
 *   PROBE_DATABASE_URL=... node --expose-gc --import tsx qa/routerDirectory/product-probe.ts
 *
 * It works in a schema of its own and drops only that one.
 */

import os from 'node:os'
import { performance } from 'node:perf_hooks'
import pg from 'pg'
import { ensureSyncCellOwnershipSchema } from '../../src/syncCells/ownership.js'
import { DIRECTORY_CURRENT_MAX_AGE_MS, WorkspaceDirectory } from '../../src/syncCells/workspaceDirectory.js'
import { createIsolatedSchemaDb } from '../../src/testing/isolatedSchema.js'
import { createTcpProxy } from '../../src/testing/tcpProxy.js'

const url = process.env.PROBE_DATABASE_URL
if (!url) throw new Error('PROBE_DATABASE_URL is required')
const collect = (globalThis as { gc?: () => void }).gc
if (!collect) throw new Error('run with --expose-gc: without it the memory figure is noise')

const LANDSCAPES = 10_000
const REPOINTS = 2_000
const BIRTHS = 500
const HALF_OPEN = 10
const key = (landscapeId: string, versionId = 'current') => ({ landscapeId, versionId })
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const round = (value: number) => Math.round(value * 1_000) / 1_000
function summary(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right)
  const at = (q: number) => round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!)
  return { samples: sorted.length, p50: at(0.5), p99: at(0.99), max: round(sorted.at(-1)!) }
}

const startedAt = new Date().toISOString()
const loadBefore = os.loadavg()
const db = await createIsolatedSchemaDb(url, 'rc2_product_probe')
const proxy = await createTcpProxy(url)
const pool = new pg.Pool({ connectionString: proxy.url, max: 4, options: `-c search_path=${db.schema}` })
const errors: string[] = []
pool.on('error', (error) => errors.push(error.message))
const directory = new WorkspaceDirectory({ db: pool, onError: (error) => errors.push(String(error)) })
try {
  await db.pool.query(`
    CREATE TABLE landscapes (id TEXT PRIMARY KEY, default_version_id TEXT, name TEXT);
    CREATE TABLE versions (id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
      parent_version_id TEXT, kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB);
    CREATE INDEX versions_landscape_idx ON versions(landscape_id);`)
  await db.pool.query(`INSERT INTO landscapes(id, default_version_id) SELECT 'landscape-' || n, 'version-' || n || '-a' FROM generate_series(0, ${LANDSCAPES - 1}) n`)
  await db.pool.query(`INSERT INTO versions(id, landscape_id) SELECT 'version-' || n || '-' || v, 'landscape-' || n
    FROM generate_series(0, ${LANDSCAPES - 1}) n, unnest(ARRAY['a', 'b', 'c']) v`)
  await ensureSyncCellOwnershipSchema(db.pool)
  const version = (await db.pool.query<{ version: string }>('SELECT version()')).rows[0]!.version

  collect(); collect()
  const heapBefore = process.memoryUsage().heapUsed
  const loadAt = performance.now()
  await directory.start()
  const fullLoadMs = round(performance.now() - loadAt)
  collect(); collect()
  const heapBytes = process.memoryUsage().heapUsed - heapBefore
  const loaded = directory.snapshot()

  const publication: number[] = []
  for (let index = 0; index < REPOINTS; index += 1) {
    const landscape = `landscape-${index % LANDSCAPES}`
    const next = `version-${index % LANDSCAPES}-b`
    let generation = directory.snapshot().generation
    await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [landscape, next])
    const committed = performance.now()
    for (;;) {
      // Asked only once something was published: asking for an evicted entry
      // would queue a read of the probe's own.
      if (directory.snapshot().generation === generation) {
        if (performance.now() - committed > 10_000) throw new Error(`${landscape} was never published`)
        await tick()
        continue
      }
      generation = directory.snapshot().generation
      const answer = directory.resolve(key(landscape))
      if (!(answer instanceof Promise) && answer?.versionId === next) break
    }
    publication.push(performance.now() - committed)
  }

  let absent = 0
  for (let index = 0; index < BIRTHS; index += 1) {
    await db.pool.query('INSERT INTO landscapes(id, default_version_id) VALUES ($1, $2)', [`born-${index}`, `born-version-${index}`])
    await db.pool.query('INSERT INTO versions(id, landscape_id) VALUES ($1, $2)', [`born-version-${index}`, `born-${index}`])
    if (!await directory.resolve(key(`born-${index}`))) absent += 1
  }

  const follow = async (round: number, silent: boolean) => {
    await sleep(1_500)
    if (directory.snapshot().state !== 'confirmed') throw new Error('the directory must be confirmed before a round')
    if (silent && proxy.silence('LISTEN workspace_route_changed') < 1) throw new Error('no LISTEN connection to silence')
    const landscape = `landscape-${LANDSCAPES - 1}`
    const next = `version-${LANDSCAPES - 1}-${round % 2 ? 'a' : 'b'}`
    await db.pool.query('UPDATE landscapes SET default_version_id = $2 WHERE id = $1', [landscape, next])
    const committed = performance.now()
    while ((await directory.resolve(key(landscape)))?.versionId !== next) {
      if (performance.now() - committed > 30_000) throw new Error('never followed')
      await sleep(1)
    }
    const followed = performance.now() - committed
    while (directory.snapshot().state !== 'confirmed') await sleep(5)
    return followed
  }
  const control: number[] = []
  const halfOpen: number[] = []
  let step = 0
  for (let index = 0; index < HALF_OPEN; index += 1) {
    control.push(await follow(step++, false))
    halfOpen.push(await follow(step++, true))
  }
  const final = directory.snapshot()
  const instrumentValid = final.listenerLosses === HALF_OPEN && Math.max(...control) < 1_000 && loaded.landscapes === LANDSCAPES
  console.log(JSON.stringify({
    measure: 'router product directory', startedAt, finishedAt: new Date().toISOString(), version,
    host: { cpus: os.cpus().length, loadBefore, loadAfter: os.loadavg() },
    fullLoad: { landscapes: loaded.landscapes, activeVersions: loaded.activeVersions, ms: fullLoadMs },
    memory: { heapBytes, bytesPerLandscape: Math.round(heapBytes / loaded.landscapes) },
    publicationMs: summary(publication),
    birth: { samples: BIRTHS, absent },
    halfOpen: { boundMs: DIRECTORY_CURRENT_MAX_AGE_MS, controlMs: summary(control), ms: summary(halfOpen) },
    instrumentValid, errors, final,
  }, null, 2))
  // 150 ms over the bound: the read that answers, and this loop's own turn.
  if (!instrumentValid || absent > 0 || Math.max(...halfOpen) > DIRECTORY_CURRENT_MAX_AGE_MS + 150) process.exitCode = 1
} finally {
  await directory.stop()
  await pool.end()
  await proxy.stop()
  await db.teardown()
}
