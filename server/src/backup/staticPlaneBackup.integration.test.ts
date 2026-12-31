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
 * the static-plane backup fingerprint — a summary (static) workspace's read-model plane is AUTHORITATIVE
 * for the backup, and a restore that corrupts it must fail verification.
 *
 * Before the static-plane backup fingerprint every `ro_*` and `read_model_*` table was treated as derived:
 * schema and row count only (`isDerivedTable`). An allow-list row whose `kind`
 * changed, or ten `ro_objects` rows of a summary workspace renamed, restored
 * GREEN — and nothing in production rebuilds a summary workspace's rows (the
 * the static cold build cold build only compares, in a TEMP shadow), so the restored server
 * would have served the corruption for ever.
 *
 * Every arm restores the SAME bundle into a fresh empty database, and the
 * corruption is applied to the restored copy only, between `pg_restore` and the
 * verification — the window a faulty restore (or a wrong allow-list in a
 * hand-repaired dump) would occupy. The CONTROL arms run in the same file: the
 * untouched copy passes, and the same corruption on an ORDINARY workspace's
 * `ro_*` (rebuilt by its projector's cold build on attach) still passes —
 * which pins the classification, not just the detector.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import {
  collectStaticPlaneFingerprint,
  collectTableInventory,
  createDatabaseBackup,
  createTemporaryRestoreDatabase,
  DockerPgTools,
  NativePgTools,
  restoreAndVerifyDatabase,
  type BackupManifest,
  type PgTools,
} from './backupRestore.js'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { ensureReadModelSchema } from '../readModel/schema.js'
import { markStaticReadModelWorkspace } from '../readModel/staticWorkspace.js'
import { STATIC_COLD_BUILD_TABLES } from '../readModel/staticColdBuild.js'
import { runTeardownSteps } from '../runtime/teardownSteps.js'

const TEST_DATABASE_URL = process.env.BACKUP_RESTORE_TEST_DATABASE_URL
const TEST_CONTAINER = process.env.BACKUP_RESTORE_TEST_PG_CONTAINER

const SUMMARY = { landscapeId: 'ws-summary', versionId: 'main' }
/** A sparse static draft whose baseline is NOT itself a static workspace: the
 * baseline's rows are in the plane only through `base_version_id`. */
const SUMMARY_DRAFT = { landscapeId: 'ws-summary', versionId: 'draft' }
const DRAFT_BASELINE = { landscapeId: 'ws-summary', versionId: 'baseline' }
const ORDINARY = { landscapeId: 'ws-ordinary', versionId: 'main' }
const ORPHAN = { landscapeId: 'ws-orphan', versionId: 'main' }

type Database = Awaited<ReturnType<typeof createTemporaryRestoreDatabase>>

describe.skipIf(!TEST_DATABASE_URL)('the static plane in the backup', () => {
  let source: Database
  let sourcePool: Pool
  let tools: PgTools
  let directory: string
  let bundle: string
  let manifest: BackupManifest
  const targets: Database[] = []

  async function objects(pool: Pool, key: typeof SUMMARY, count: number, prefix: string): Promise<void> {
    await pool.query(
      `INSERT INTO ro_objects (landscape_id, version_id, id, type, name, data)
       SELECT $1, $2, $3 || '-o' || lpad(g::text, 3, '0'), 'system', $3 || ' object ' || g,
         jsonb_build_object('id', $3 || '-o' || g)
       FROM generate_series(1, $4::integer) AS g`,
      [key.landscapeId, key.versionId, prefix, count],
    )
  }

  beforeAll(async () => {
    source = await createTemporaryRestoreDatabase(TEST_DATABASE_URL!)
    sourcePool = guardIdleClientErrors(new Pool({ connectionString: source.url, max: 2 }), 'staticPlaneBackup:source')
    tools = TEST_CONTAINER ? new DockerPgTools(TEST_CONTAINER) : new NativePgTools()
    directory = await mkdtemp(join(tmpdir(), 'maplespire-static-backup-'))
    await sourcePool.query(`
      CREATE TABLE automerge_storage (key TEXT PRIMARY KEY, data BYTEA NOT NULL);
      CREATE TABLE automerge_document_workspace (
        document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL
      );
      CREATE TABLE landscapes (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE versions (
        id TEXT NOT NULL, landscape_id TEXT NOT NULL, root_url TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active',
        PRIMARY KEY (landscape_id, id)
      );
    `)
    await ensureReadModelSchema(sourcePool)
    // The summary workspace: its plane authority, an allow-list, a sparse
    // draft reading it one hop away, its projected rows, an overlay segment.
    await markStaticReadModelWorkspace(sourcePool, SUMMARY, 'static-backup-fixture', [
      { documentId: 'doc-meta', kind: 'model-meta' },
      { documentId: 'doc-base-1', kind: 'object-base' },
      { documentId: 'doc-base-2', kind: 'object-base' },
      { documentId: 'doc-overlay', kind: 'object-overlay' },
      { documentId: 'doc-registry', kind: 'registry' },
    ])
    await markStaticReadModelWorkspace(sourcePool, SUMMARY_DRAFT, 'static-backup-fixture', [], DRAFT_BASELINE.versionId)
    await objects(sourcePool, DRAFT_BASELINE, 12, 'baseline')
    await objects(sourcePool, SUMMARY, 30, 'summary')
    // Rows in a second ro_* table, so "every ro_* table is hashed per
    // workspace" is not proved by ro_objects alone.
    await sourcePool.query(
      `INSERT INTO ro_connections (landscape_id, version_id, id, from_id, to_id, data)
       VALUES ($1, $2, 'summary-c1', 'summary-o001', 'summary-o002', '{"id":"summary-c1"}'::jsonb)`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    )
    // A legacy ORPHAN: allow-list rows with no plane row (the NOT VALID foreign
    // key lets such rows survive; a new one needs the triggers off to exist).
    const orphan = await sourcePool.connect()
    try {
      await orphan.query('BEGIN')
      await orphan.query(`SET LOCAL session_replication_role = replica`)
      await orphan.query(
        `INSERT INTO read_model_static_documents (landscape_id, version_id, document_id, kind)
         VALUES ($1, $2, 'doc-orphan', 'object-base')`,
        [ORPHAN.landscapeId, ORPHAN.versionId],
      )
      await orphan.query('COMMIT')
    } finally {
      orphan.release()
    }
    await objects(sourcePool, ORPHAN, 4, 'orphan')
    await sourcePool.query(
      `INSERT INTO read_model_overlay_segments (landscape_id, version_id, collection, document_id, segment_url, is_current)
       VALUES ($1, $2, 'object', 'doc-overlay', 'automerge:doc-overlay', true)`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    )
    // The ordinary workspace: projected rows, rebuilt by its projector — and a
    // sealed-product cache entry, which its cold build serves WITHOUT checking
    // the values (`sealedProductCache.ts`), so the cache is not derived.
    await objects(sourcePool, ORDINARY, 20, 'ordinary')
    await sourcePool.query(
      `INSERT INTO read_model_sealed_product_extracts (landscape_id, version_id, collection, product_document_id,
         rows_digest, heads, max_arrival_seq, extraction_version, entity_count)
       VALUES ($1, $2, 'object', 'doc-product', 'digest', ARRAY['head'], 7, 1, 1)`,
      [ORDINARY.landscapeId, ORDINARY.versionId],
    )
    await sourcePool.query(
      `INSERT INTO read_model_sealed_product_entities (landscape_id, version_id, collection, product_document_id, entity_id, value)
       VALUES ($1, $2, 'object', 'doc-product', 'ordinary-o001', '{"name":"cached"}'::jsonb)`,
      [ORDINARY.landscapeId, ORDINARY.versionId],
    )
    // The source's TimeZone is NOT the target's: every timestamptz the
    // fingerprints hash is spelled in session time unless the sessions are pinned.
    await sourcePool.query(`ALTER DATABASE ${source.database} SET TimeZone = 'America/Toronto'`)
    bundle = join(directory, 'bundle')
    manifest = await createDatabaseBackup({
      databaseUrl: source.url, bundleDirectory: bundle, pgTools: tools, assetDirectory: join(directory, 'no-assets'),
    })
  }, 240_000)

  afterAll(async () => {
    await runTeardownSteps([
      { name: 'source', run: async () => { await sourcePool?.end(); await source?.drop() } },
      ...targets.map((target) => ({ name: target.database, run: () => target.drop() })),
      { name: 'directory', run: () => rm(directory, { recursive: true, force: true }) },
    ], { stepTimeoutMs: 90_000, label: 'static-backup teardown' })
  }, 240_000)

  /** Restore the bundle into a fresh database, running `corrupt` against the
   * RESTORED copy between `pg_restore` and the verification. */
  async function restore(corrupt?: (pool: Pool) => Promise<unknown>, bundleDirectory = bundle) {
    const target = await createTemporaryRestoreDatabase(TEST_DATABASE_URL!)
    targets.push(target)
    // And the TARGET is in a third zone, neither the source's nor UTC, so an
    // unpinned verifier session would spell every timestamptz differently.
    await sourcePool.query(`ALTER DATABASE ${target.database} SET TimeZone = 'Asia/Tokyo'`)
    const corrupting: PgTools = {
      ...tools,
      dump: (options) => tools.dump(options),
      restore: async (options) => {
        await tools.restore(options)
        if (!corrupt) return
        const pool = guardIdleClientErrors(new Pool({ connectionString: target.url, max: 1 }), 'staticPlaneBackup:corrupt')
        try { await corrupt(pool) } finally { await pool.end() }
      },
    }
    return restoreAndVerifyDatabase({
      sourceDatabaseUrl: source.url, targetDatabaseUrl: target.url, bundleDirectory, pgTools: corrupting,
    })
  }

  it('fingerprints the static plane per workspace, including the draft one hop away and a legacy orphan', async () => {
    expect(manifest.fingerprintVersion).toBe(2)
    const workspaces = manifest.staticPlane!.workspaces
    // The orphan is in the plane by its allow-list alone, and its ro_* rows
    // are hashed with it.
    expect(workspaces.map((workspace) => [`${workspace.landscapeId}/${workspace.versionId}`, workspace.roles])).toEqual([
      ['ws-orphan/main', ['allow-list']],
      ['ws-summary/baseline', ['base']],
      ['ws-summary/draft', ['static']],
      ['ws-summary/main', ['allow-list', 'static']],
    ])
    expect(workspaces[0]!.tables.ro_objects?.rows).toBe(4)
    expect(workspaces[1]!.tables.ro_objects?.rows).toBe(12)
    const main = workspaces.find((workspace) => workspace.landscapeId === 'ws-summary' && workspace.versionId === 'main')!
    expect(main.tables.ro_objects?.rows).toBe(30)
    expect(main.tables.ro_connections?.rows).toBe(1)
    // Every ro_* table the static cold build cold build rebuilds — an independent list —
    // and every read_model_* table but the migration ledger (no workspace
    // columns) is hashed per workspace.
    expect(STATIC_COLD_BUILD_TABLES.filter((table) => !manifest.staticPlane!.tables.includes(table))).toEqual([])
    const { rows: readModelTables } = await sourcePool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'read\\_model\\_%'`,
    )
    expect(readModelTables.map((row) => row.tablename)
      .filter((table) => table !== 'read_model_schema_migrations' && !manifest.staticPlane!.tables.includes(table))).toEqual([])
    expect(main.tables.read_model_static_documents?.rows).toBe(5)
    expect(main.tables.read_model_static_workspaces?.rows).toBe(1)
    expect(main.tables.read_model_overlay_segments?.rows).toBe(1)
    // The ordinary workspace is not part of the static plane.
    expect(workspaces.some((workspace) => workspace.landscapeId === ORDINARY.landscapeId)).toBe(false)
    // And the plane's authoritative tables are in the table-level set too.
    expect(manifest.authoritativeTables.read_model_static_documents?.rows).toBe(6)
    expect(manifest.authoritativeTables.read_model_static_workspaces?.rows).toBe(2)
    expect(manifest.authoritativeTables.read_model_overlay_segments?.rows).toBe(1)
    expect(manifest.authoritativeTables.ro_objects).toBeUndefined()
  })

  it('hashes EVERY read_model_* table at table level, and no ro_* table', async () => {
    const { rows } = await sourcePool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'
         AND (tablename LIKE 'read\\_model\\_%' OR tablename LIKE 'ro\\_%')`,
    )
    const readModel = rows.map((row) => row.tablename).filter((table) => table.startsWith('read_model_'))
    const projected = rows.map((row) => row.tablename).filter((table) => table.startsWith('ro_'))
    expect(readModel.length).toBeGreaterThan(30)
    expect(projected.length).toBeGreaterThan(20)
    expect(readModel.filter((table) => !(table in manifest.authoritativeTables))).toEqual([])
    expect(projected.filter((table) => table in manifest.authoritativeTables)).toEqual([])
  })

  it('CONTROL: the untouched copy verifies, and says how many static workspaces it checked', async () => {
    // Non-vacuous: a fresh session on the source really is in another zone.
    const probe = guardIdleClientErrors(new Pool({ connectionString: source.url, max: 1 }), 'staticPlaneBackup:timezone')
    try {
      expect((await probe.query<{ tz: string }>(`SELECT current_setting('TimeZone') AS tz`)).rows[0]?.tz).toBe('America/Toronto')
    } finally {
      await probe.end()
    }
    const verification = await restore()
    expect(verification.outcome).toBe('passed')
    expect(verification.staticWorkspaces).toBe(4)
  }, 120_000)

  it('CONTROL: a copy whose summary rows are physically REORDERED, content unchanged, still verifies', async () => {
    // A no-op UPDATE writes new tuple versions at the end of the heap, so a
    // sequential scan returns these rows in a different order. The fingerprint
    // must not depend on the order a restore happened to write.
    const verification = await restore(async (pool) => {
      const before = await pool.query<{ id: string }>(
        `SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2`, [SUMMARY.landscapeId, SUMMARY.versionId])
      await pool.query(
        `UPDATE ro_objects SET name = name
         WHERE landscape_id = $1 AND version_id = $2
           AND id IN (SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id LIMIT 5)`,
        [SUMMARY.landscapeId, SUMMARY.versionId],
      )
      const after = await pool.query<{ id: string }>(
        `SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2`, [SUMMARY.landscapeId, SUMMARY.versionId])
      // Non-vacuous: the physical order DID change.
      expect(after.rows.map((row) => row.id)).not.toEqual(before.rows.map((row) => row.id))
    })
    expect(verification.outcome).toBe('passed')
  }, 120_000)

  it('FAILS when the rows a static draft reads one hop away are corrupted — a baseline with no static row of its own', async () => {
    await expect(restore((pool) => pool.query(
      `DELETE FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'baseline-o001'`,
      [DRAFT_BASELINE.landscapeId, DRAFT_BASELINE.versionId],
    ))).rejects.toThrow(/static workspace ws-summary\/baseline: ro_objects rows differ: expected 12, got 11/)
  }, 120_000)

  it('refuses a manifest written under a fingerprint rule this build does not know', async () => {
    const newer = join(directory, 'newer-bundle')
    await cp(bundle, newer, { recursive: true })
    const path = join(newer, 'manifest.json')
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    written.fingerprintVersion = 3
    await writeFile(path, JSON.stringify(written))
    await expect(restore(undefined, newer)).rejects.toThrow(/Unsupported backup fingerprint version 3/)
    // And a version that was never WRITTEN (rule 1 is the field's absence).
    written.fingerprintVersion = 1
    await writeFile(path, JSON.stringify(written))
    await expect(restore(undefined, newer)).rejects.toThrow(/Unsupported backup fingerprint version 1/)
  }, 120_000)

  it('FAILS on a corrupted summary row in a SECOND ro_* table, and on an orphan\'s rows', async () => {
    await expect(restore((pool) => pool.query(
      `UPDATE ro_connections SET to_id = 'summary-o003' WHERE id = 'summary-c1'`,
    ))).rejects.toThrow(/static workspace ws-summary\/main: ro_connections content differs/)
    await expect(restore((pool) => pool.query(
      `UPDATE ro_objects SET name = 'renamed' WHERE landscape_id = $1 AND version_id = $2 AND id = 'orphan-o001'`,
      [ORPHAN.landscapeId, ORPHAN.versionId],
    ))).rejects.toThrow(/static workspace ws-orphan\/main: ro_objects content differs/)
  }, 240_000)

  it('the per-workspace hash moves for EVERY single-row change, not only for most of them', async () => {
    // Ten rows changed at once could move an aggregate that ignores most rows
    // (a max, a single slice) by chance. One row at a time, each of the 30,
    // in a transaction rolled back: the workspace's ro_objects hash must move
    // every time.
    const client = await sourcePool.connect()
    try {
      await client.query('BEGIN')
      const tables = await collectTableInventory(client)
      const hashOf = async () => (await collectStaticPlaneFingerprint(client, tables)).workspaces
        .find((workspace) => workspace.landscapeId === SUMMARY.landscapeId && workspace.versionId === SUMMARY.versionId)!
        .tables.ro_objects!.sha256
      const baseline = await hashOf()
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`,
        [SUMMARY.landscapeId, SUMMARY.versionId],
      )
      expect(rows).toHaveLength(30)
      const unchanged: string[] = []
      for (const { id } of rows) {
        await client.query('SAVEPOINT one_row')
        await client.query(
          `UPDATE ro_objects SET description = 'x' WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
          [SUMMARY.landscapeId, SUMMARY.versionId, id],
        )
        if (await hashOf() === baseline) unchanged.push(id)
        await client.query('ROLLBACK TO SAVEPOINT one_row')
      }
      expect(unchanged).toEqual([])
      expect(await hashOf()).toBe(baseline)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  }, 120_000)

  it('FAILS when 10 ro_objects rows of the summary workspace are corrupted in the copy', async () => {
    await expect(restore((pool) => pool.query(
      `UPDATE ro_objects SET name = name || ' (corrupted)'
       WHERE landscape_id = $1 AND version_id = $2
         AND id IN (SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id LIMIT 10)`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    ))).rejects.toThrow(/static workspace ws-summary\/main: ro_objects content differs/)
  }, 120_000)

  it('FAILS when one allow-list row is corrupted in the copy — per workspace AND table-level', async () => {
    const failure = await restore((pool) => pool.query(
      `UPDATE read_model_static_documents SET kind = 'object-overlay'
       WHERE landscape_id = $1 AND version_id = $2 AND document_id = 'doc-base-2'`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    )).then(() => null, (error: Error) => error.message)
    expect(failure).toMatch(/static workspace ws-summary\/main: read_model_static_documents content differs/)
    expect(failure).toMatch(/read_model_static_documents authoritative content differs/)
  }, 120_000)

  it('FAILS when one allow-list row is missing from the copy (row count AND content)', async () => {
    await expect(restore((pool) => pool.query(
      `DELETE FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND document_id = 'doc-meta'`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    ))).rejects.toThrow(/static workspace ws-summary\/main: read_model_static_documents rows differ: expected 5, got 4/)
  }, 120_000)

  it('FAILS when the plane authority row of the summary workspace is gone from the copy', async () => {
    // ON DELETE CASCADE takes the allow-list with it. The workspace must still
    // be fingerprinted from the MANIFEST's key list, not re-derived from the
    // copy's own (now shorter) static table.
    await expect(restore((pool) => pool.query(
      `DELETE FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2`,
      [SUMMARY.landscapeId, SUMMARY.versionId],
    ))).rejects.toThrow(/static workspace ws-summary\/main: read_model_static_workspaces rows differ: expected 1, got 0/)
  }, 120_000)

  it('FAILS on a corrupted overlay-protocol row, which no projector rebuilds', async () => {
    await expect(restore((pool) => pool.query(
      `UPDATE read_model_overlay_segments SET is_current = false WHERE document_id = 'doc-overlay'`,
    ))).rejects.toThrow(/read_model_overlay_segments authoritative content differs/)
  }, 120_000)

  it('FAILS when a sealed-product cache value is rewritten in the copy, count unchanged', async () => {
    await expect(restore((pool) => pool.query(
      `UPDATE read_model_sealed_product_entities SET value = '{"name":"forged"}'::jsonb WHERE entity_id = 'ordinary-o001'`,
    ))).rejects.toThrow(/read_model_sealed_product_entities authoritative content differs/)
  }, 120_000)

  it('CONTROL: the same corruption on an ORDINARY workspace\'s ro_objects still passes — rebuilt on attach', async () => {
    const verification = await restore((pool) => pool.query(
      `UPDATE ro_objects SET name = name || ' (corrupted)'
       WHERE landscape_id = $1 AND version_id = $2
         AND id IN (SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 ORDER BY id LIMIT 10)`,
      [ORDINARY.landscapeId, ORDINARY.versionId],
    ))
    expect(verification.outcome).toBe('passed')
  }, 120_000)

  it('a bundle written before the static-plane backup fingerprint still verifies, by ITS rule, and says the static plane was not recorded', async () => {
    const legacy = join(directory, 'legacy-bundle')
    await cp(bundle, legacy, { recursive: true })
    const path = join(legacy, 'manifest.json')
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & {
      authoritativeTables: Record<string, unknown>
    }
    delete written.fingerprintVersion
    delete written.staticPlane
    for (const table of Object.keys(written.authoritativeTables)) {
      if (table.startsWith('read_model_')) delete written.authoritativeTables[table]
    }
    await writeFile(path, JSON.stringify(written))
    const verification = await restore(undefined, legacy)
    expect(verification.outcome).toBe('passed')
    expect(verification.staticWorkspaces).toBeNull()
  }, 120_000)

  it('refuses a manifest that kept its static-plane section but lost its fingerprint version (a downgrade)', async () => {
    const downgraded = join(directory, 'downgraded-bundle')
    await cp(bundle, downgraded, { recursive: true })
    const path = join(downgraded, 'manifest.json')
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    delete written.fingerprintVersion
    await writeFile(path, JSON.stringify(written))
    await expect(restore(undefined, downgraded)).rejects.toThrow(/static plane section but no fingerprint version/)
  }, 120_000)

  it('a version-2 manifest that LOST its static-plane section fails rather than verifying the plane as empty', async () => {
    const stripped = join(directory, 'stripped-bundle')
    await cp(bundle, stripped, { recursive: true })
    const path = join(stripped, 'manifest.json')
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    delete written.staticPlane
    await writeFile(path, JSON.stringify(written))
    await expect(restore(undefined, stripped)).rejects.toThrow(/static plane/)
  }, 120_000)
})

