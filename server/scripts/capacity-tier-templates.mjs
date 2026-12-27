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
 * the capacity harness (1) — build the TIER TEMPLATES of one scenario: one database per
 * tier, seeded once, then copied per run by `CREATE DATABASE … TEMPLATE`
 * (`verify-capacity-tiers.mjs`), so every sample starts from the same bytes
 * and no sample inherits another's journal.
 *
 *   cd server && npm run build
 *   CAPACITY_PG_ADMIN_URL=postgres://user:pass@localhost:<own port>/postgres \
 *   CAPACITY_SCENARIO=S1 CAPACITY_TIERS=1000 \
 *     node scripts/capacity-tier-templates.mjs
 *
 * ORDER, each step a precondition of the next:
 *  1. CLEAN AT ENTRY: every `cap_run_*` and `cap_gen_*` a killed run left
 *     behind is dropped, and the drop is ASSERTED (`assertNoRunCopies`).
 *  2. THE DISK BOUND is asserted before anything is written and after every
 *     template: the sum of the `cap_*` databases under CAPACITY_DISK_BUDGET_BYTES,
 *     the host's free space above CAPACITY_MIN_FREE_BYTES. A template that
 *     breaks it is dropped and the build fails.
 *  3. THE BASE: an empty `cap_base_server`, booted once by the built server
 *     (schema, default org) with ORG_SEED off, and one dev login so the bench
 *     account is that org's administrator. Server stopped before any seed.
 *  4. PER TIER: `cap_gen_<scenario>_<tier>` copied from the base, seeded
 *     offline (ordinary seeder, or seed-performance --profile tier for the
 *     summary regime), its DECLARATION written INTO the database
 *     (`capacity_seed_declaration`), then renamed `cap_tpl_<scenario>_<tier>`.
 *     A copy therefore carries the declaration of the subject it is.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { CAPACITY_SCENARIOS } from '../qa/capacityTiersCore.mjs'
import {
  assertNoRunCopies,
  baseDatabaseName,
  entryCleanup,
  evaluateDiskBudget,
  generationDatabaseName,
  templateDatabaseName,
} from '../qa/capacitySeedCore.mjs'
import { databaseUrl, devLogin, freeBytes, openAdmin, runChild, startServer } from '../qa/capacityStack.mjs'
import { envNumber } from '../src/envNumber.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_DIR = dirname(HERE)

const GIB = 1024 ** 3
const ADMIN_URL = process.env.CAPACITY_PG_ADMIN_URL
const SCENARIO = process.env.CAPACITY_SCENARIO ?? ''
const REBUILD = process.env.CAPACITY_REBUILD === '1'
const BUDGET_BYTES = envNumber('CAPACITY_DISK_BUDGET_BYTES', { fallback: 40 * GIB, minimum: 1, maximum: 2_000 * GIB, integer: true })
const MIN_FREE_BYTES = envNumber('CAPACITY_MIN_FREE_BYTES', { fallback: 50 * GIB, minimum: 0, maximum: 2_000 * GIB, integer: true })
const FREE_PATH = process.env.CAPACITY_FREE_PATH ?? '/'
const SERVER_PORT = envNumber('CAPACITY_SERVER_PORT', { fallback: 3418, minimum: 1_024, maximum: 65_535, integer: true })
const LOGIN_EMAIL = process.env.DIAGRAM_PEER_LOGIN_EMAIL ?? 'capacity-bench@maplespire.local'
const WORK_DIR = process.env.CAPACITY_WORK_DIR ?? join(tmpdir(), 'maplespire-capacity')
const SEED_TIMEOUT_MS = envNumber('CAPACITY_SEED_TIMEOUT_MS', { fallback: 3_600_000, minimum: 10_000, maximum: 86_400_000 })

function tiersOf(definition) {
  const raw = process.env.CAPACITY_TIERS
  if (!raw) return definition.tiers
  const tiers = raw.split(',').map((t) => Number(t.trim()))
  for (const tier of tiers) {
    if (!definition.tiers.includes(tier)) throw new Error(`tier ${tier} is not a tier of ${SCENARIO} (${definition.tiers.join(', ')})`)
  }
  return tiers
}

async function assertDisk(admin, when) {
  const verdict = evaluateDiskBudget({ databases: await admin.sizes(), budgetBytes: BUDGET_BYTES, freeBytes: freeBytes(FREE_PATH), minFreeBytes: MIN_FREE_BYTES })
  console.log(`[templates] disk ${when}: ${verdict.usedBytes ?? '-'} bytes in cap_* (budget ${BUDGET_BYTES}), ${freeBytes(FREE_PATH)} bytes free (floor ${MIN_FREE_BYTES})`)
  if (!verdict.ok) throw new Error(`disk bound broken ${when}: ${verdict.reason}`)
  return verdict
}

async function withDatabase(url, fn) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

async function buildBase(admin, base) {
  const building = generationDatabaseName('base', 'server')
  await admin.create(building)
  const log = []
  const server = await startServer({
    cwd: SERVER_DIR,
    env: { DATABASE_URL: databaseUrl(ADMIN_URL, building), ORG_SEED: 'off', AUTH: 'on', AUTH_DEV_LOGIN: 'on' },
    port: SERVER_PORT,
    log: (chunk) => log.push(String(chunk)),
  }).catch((error) => { throw new Error(`base server did not start: ${error.message}\n${log.join('').slice(-2_000)}`) })
  try {
    await devLogin(`http://localhost:${SERVER_PORT}`, LOGIN_EMAIL)
  } finally {
    await server.stop()
  }
  if ((await admin.list()).includes(base)) await admin.drop(base)
  await admin.rename(building, base)
}

async function seedTier(definition, scenario, tier, generation) {
  const spec = definition.template(tier)
  const url = databaseUrl(ADMIN_URL, generation)
  const declarationPath = join(WORK_DIR, `${generation}.declaration.json`)
  const env = { DATABASE_URL: url, NODE_OPTIONS: '--max-old-space-size=8192' }
  let result
  if (spec.seeder === 'ordinary') {
    result = await runChild(process.execPath, ['--import', 'tsx', 'qa/capacity-ordinary-seed.mts'], {
      cwd: SERVER_DIR,
      timeoutMs: SEED_TIMEOUT_MS,
      env: {
        ...env,
        CAPACITY_SEED_OBJECTS: String(spec.objects),
        CAPACITY_SEED_CONNECTIONS: String(spec.connections),
        CAPACITY_SEED_DIAGRAMS: String(spec.diagrams),
        CAPACITY_SEED_SHAPES: String(spec.shapesPerDiagram),
        CAPACITY_SEED_VERSIONS: String(spec.versions),
        CAPACITY_SEED_DECLARATION: declarationPath,
      },
      log: (chunk) => process.stdout.write(chunk),
    })
  } else if (spec.seeder === 'performance') {
    const orgId = await withDatabase(url, async (client) => (await client.query(`SELECT id FROM orgs WHERE status = 'active' ORDER BY created_at, id LIMIT 1`)).rows[0]?.id)
    if (!orgId) throw new Error(`${generation} has no active organization`)
    result = await runChild(process.execPath, ['--import', 'tsx', 'scripts/seed-performance.ts', '--profile', 'tier', '--objects', String(spec.objects), '--connections', String(spec.connections), `--org-id=${orgId}`, '--declare', declarationPath], {
      cwd: SERVER_DIR,
      timeoutMs: SEED_TIMEOUT_MS,
      env: { ...env, PERFORMANCE_SEED: 'on' },
      log: (chunk) => process.stdout.write(chunk),
    })
  } else {
    throw new Error(`${scenario} names no known seeder (${spec.seeder})`)
  }
  if (result.code !== 0) throw new Error(`the ${spec.seeder} seeder failed for ${scenario} tier ${tier} (exit ${result.code}): ${result.stderr.slice(-1_000)}`)
  const declaration = JSON.parse(readFileSync(declarationPath, 'utf8'))
  const body = { scenario, tier, spec, seededAt: new Date().toISOString(), declaration }
  await withDatabase(url, async (client) => {
    await client.query('CREATE TABLE IF NOT EXISTS capacity_seed_declaration (body JSONB NOT NULL)')
    await client.query('DELETE FROM capacity_seed_declaration')
    await client.query('INSERT INTO capacity_seed_declaration (body) VALUES ($1)', [JSON.stringify(body)])
  })
  return body
}

async function main() {
  if (!ADMIN_URL) throw new Error('CAPACITY_PG_ADMIN_URL is required (the bench Postgres, maintenance database)')
  const definition = CAPACITY_SCENARIOS[SCENARIO]
  if (!definition) throw new Error(`CAPACITY_SCENARIO must be one of ${Object.keys(CAPACITY_SCENARIOS).join(', ')}`)
  if (definition.subject !== 'template') throw new Error(`${SCENARIO} runs on ${definition.subject}, not on a template`)
  if (!(BUDGET_BYTES > 0)) throw new Error('CAPACITY_DISK_BUDGET_BYTES must be positive')
  const tiers = tiersOf(definition)
  mkdirSync(WORK_DIR, { recursive: true })
  const admin = openAdmin(ADMIN_URL)
  const built = []
  try {
    // 1. clean at entry, asserted.
    const wanted = tiers.map((tier) => templateDatabaseName(SCENARIO, tier))
    const base = baseDatabaseName('server')
    const drops = entryCleanup(await admin.list(), { rebuild: REBUILD ? [...wanted, base] : [] })
    for (const name of drops) await admin.drop(name)
    const after = await admin.list()
    assertNoRunCopies(after)
    if (after.some((name) => name.startsWith('cap_gen_'))) throw new Error('a cap_gen_* database survived the entry cleanup')
    console.log(`[templates] entry cleanup: dropped ${drops.length} database(s)${drops.length ? ` (${drops.join(', ')})` : ''}`)
    // 2. the disk bound, before writing.
    await assertDisk(admin, 'at entry')
    // 3. the base.
    if (!after.includes(base) || REBUILD) {
      console.log(`[templates] building ${base} (one boot of the built server, ORG_SEED off, one dev login)`)
      await buildBase(admin, base)
    }
    // 4. one template per tier.
    for (const tier of tiers) {
      const template = templateDatabaseName(SCENARIO, tier)
      if ((await admin.list()).includes(template)) {
        console.log(`[templates] ${template} exists — kept (CAPACITY_REBUILD=1 rebuilds it)`)
        continue
      }
      const generation = generationDatabaseName(SCENARIO, tier)
      const copyMs = await admin.create(generation, { template: base })
      const started = Date.now()
      try {
        const body = await seedTier(definition, SCENARIO, tier, generation)
        await admin.rename(generation, template)
        built.push({ template, tier, seedMs: Date.now() - started, baseCopyMs: copyMs, declaration: body.declaration })
        console.log(`[templates] ${template} built in ${Date.now() - started} ms`)
      } catch (error) {
        await admin.drop(generation).catch(() => undefined)
        throw error
      }
      try {
        await assertDisk(admin, `after ${template}`)
      } catch (error) {
        await admin.drop(template).catch(() => undefined)
        throw error
      }
    }
    const summary = { scenario: SCENARIO, tiers, built, disk: await admin.sizes(), at: new Date().toISOString() }
    writeFileSync(join(WORK_DIR, `templates-${SCENARIO}.json`), `${JSON.stringify(summary, null, 2)}\n`)
  } finally {
    await admin.end()
  }
}

main().catch((error) => {
  console.error(`[templates] failed: ${error.stack ?? error.message}`)
  process.exitCode = 1
})
