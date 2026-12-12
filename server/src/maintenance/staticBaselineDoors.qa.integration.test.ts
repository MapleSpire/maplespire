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
 * the doors no test opened.
 *  - `scripts/seed-static-baseline.ts` run as the operator runs it (a
 *    subprocess, its flags, its output, its EXIT CODE);
 *  - the lines of `index.ts` whose loss left every suite green. Source text,
 *    because no test boots its `main()`: it says the line is there, not that
 *    it works;
 *  - the repair command fsck prints for a table that differs.
 * The subprocess half skips without TEST_DATABASE_URL.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { Repo } from '@automerge/automerge-repo'

import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { ensureReadModelSchema } from '../readModel/schema.js'

const CONNECTION = process.env.TEST_DATABASE_URL
const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const source = (...path: string[]) => readFileSync(join(SERVER, ...path), 'utf8')

describe('the doors of the static baseline, by their source (QA)', () => {
  it('index.ts: an inconclusive compaction report is retried, and the run is keyed by its workspace', () => {
    const index = source('src', 'index.ts')
    const at = index.indexOf('const staticBaselineCompactionQueue = createStaticBaselineCompactionQueue({')
    const lines = index.slice(at, index.indexOf('const staticBaselineCompactionTimer', at)).split('\n').map((line) => line.trim())
    expect(at).toBeGreaterThan(0)
    expect(lines).toContain("retry: report.outcome === 'inconclusive' || ['inconclusive', 'contended'].includes(applied.outcome),")
    // `report` mode finishes an interrupted fold first.
    expect(lines).toContain('recoverOnly: !apply,')
    expect(lines).toContain("retry: ['inconclusive', 'contended', 'plan-moved'].includes(applied.outcome),")
    expect(lines).toContain('{ workspace },')
    expect(lines).toContain("if (outcome.status !== 'completed') return { ran: false, reason: outcome.status }")
  })

  it('fsck names the command that repairs a table that DIFFERS: without --reseed it is a no-op', () => {
    const fsck = source('src', 'maintenance', 'workspaceFsck.ts')
    expect(fsck).toContain('npm run seed:static-baseline -- --landscape <id> --version <id>, check first, then --apply --reseed)')
    expect(fsck).toContain('npm run seed:static-baseline -- --landscape <id> --version <id> --apply)')
    expect(JSON.parse(source('package.json')).scripts['seed:static-baseline']).toBe('tsx scripts/seed-static-baseline.ts')
  })
})

describe.skipIf(!CONNECTION)('npm run seed:static-baseline, as a command (QA)', () => {
  let database: IsolatedSchemaDb

  beforeAll(async () => {
    const bootstrap = guardIdleClientErrors(new pg.Pool({ connectionString: CONNECTION, max: 1 }), 'baselineDoors:bootstrap')
    try {
      await bootstrap.query('CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
    } finally {
      await bootstrap.end().catch(() => undefined)
    }
    database = await createIsolatedSchemaDb(CONNECTION!, 'baseline_doors_qa')
    const { pool } = database
    await ensureReadModelSchema(pool)
    await pool.query(`CREATE TABLE IF NOT EXISTS versions (
      landscape_id TEXT NOT NULL, id TEXT NOT NULL, root_url TEXT NOT NULL,
      parent_version_id TEXT, kind TEXT DEFAULT 'version', status TEXT DEFAULT 'active',
      base_manifest JSONB, PRIMARY KEY (landscape_id, id))`)
    await pool.query(`CREATE SEQUENCE IF NOT EXISTS automerge_arrival_seq`)
    await pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await pool.query(`CREATE TABLE IF NOT EXISTS automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    const repo = new Repo({ storage: new PostgresStorageAdapter({ db: pool }), network: [], saveDebounceRate: 0 })
    try {
      const base = repo.create({ objects: { a: { id: 'a', name: 'A' }, b: { id: 'b', name: 'B' } } })
      const head = repo.create({ objects: {} })
      const meta = repo.create({ objectShardUrls: [base.url], editsObjectShardUrls: [head.url], editsObjectShardUrl: head.url })
      const root = repo.create({ modelMetaUrl: meta.url })
      await repo.flush()
      await pool.query(`INSERT INTO versions (landscape_id, id, root_url) VALUES ('l', 'v', $1)`, [root.url])
      await pool.query(`INSERT INTO read_model_static_workspaces (landscape_id, version_id, source) VALUES ('l', 'v', 'qa')`)
      await pool.query(`INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind) VALUES ('l', 'v', $1, 'object-base')`,
        [base.documentId])
    } finally {
      await repo.shutdown()
    }
  }, 120_000)
  afterAll(async () => { await database?.teardown() })

  function command(...args: string[]): { code: number | null; out: string; err: string } {
    const url = new URL(CONNECTION!)
    url.searchParams.set('options', `-c search_path=${database.schema}`)
    const tsx = createRequire(import.meta.url).resolve('tsx/cli')
    const result = spawnSync(process.execPath, [tsx, 'scripts/seed-static-baseline.ts', ...args], {
      cwd: SERVER, encoding: 'utf8', timeout: 60_000, env: { ...process.env, DATABASE_URL: url.toString() },
    })
    return { code: result.status, out: result.stdout, err: result.stderr }
  }
  const names = async () => (await database.pool.query<{ name: string }>(
    `SELECT data->>'name' AS name FROM read_model_static_baseline_entities ORDER BY entity_id`)).rows.map((row) => row.name)

  it('checks without writing, fills with --apply, repairs with --apply --reseed; exit 0 only when the table is complete', async () => {
    const on = ['--landscape', 'l', '--version', 'v']
    const dry = command(...on)
    expect(dry, dry.err).toMatchObject({ code: 1, out: expect.stringContaining('check: unseeded') })
    expect(dry.out).not.toContain('seed:')
    expect(await names()).toEqual([])

    expect(command(...on, '--apply')).toMatchObject({ code: 0, out: expect.stringMatching(/seed: seeded; 2 objects, 0 connections[\s\S]*check: complete/) })
    expect(await names()).toEqual(['A', 'B'])
    expect(command(...on).code, 'a clean check exits 0').toBe(0)

    await database.pool.query(`UPDATE read_model_static_baseline_entities SET data = data || '{"name":"tampered"}' WHERE entity_id = 'a'`)
    expect(command(...on)).toMatchObject({ code: 1, out: expect.stringContaining('check: differs') })
    expect(command(...on, '--apply'), 'sealed: left as it is, and said').toMatchObject({ code: 1, out: expect.stringMatching(/seed: already-seeded; nothing written/) })
    expect(await names()).toEqual(['tampered', 'B'])
    const json = command(...on, '--apply', '--reseed', '--json')
    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, seed: { outcome: 'seeded' }, check: { outcome: 'complete' } })
    expect(await names()).toEqual(['A', 'B'])
  }, 120_000)

  it('refuses a call it cannot honour (exit 2), and a workspace with no static baseline is not a success (exit 1)', () => {
    for (const args of [[], ['--landscape', 'l'], ['--version', 'v'], ['--landscape', '--version', 'v'],
      ['--landscape', 'l', '--version', 'v', '--reseed'], ['--landscape', 'l', '--version', 'v', '--aply'],
      ['--landscape', 'l', '--version', 'v', 'apply']]) {
      expect(command(...args), args.join(' ')).toMatchObject({ code: 2, err: expect.stringContaining('usage:') })
    }
    expect(command('--landscape', 'l', '--version', 'nope', '--apply')).toMatchObject({ code: 1, out: expect.stringContaining('not-applicable') })
  }, 120_000)
})
