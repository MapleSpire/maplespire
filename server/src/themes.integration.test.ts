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

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './testing/isolatedSchema.js'
import { ensureAuthSchema } from './auth/schema.js'
import { ensureThemeSchema } from './db/themeSchema.js'

const url = process.env.TEST_DATABASE_URL
const theme = {
  id: 'community:studio:lake', name: 'Lake', author: 'studio', code: 'export default {}',
  sdkVersion: '1.0.0', version: '1.0.0', price: 2, baseConfig: { canvas: { bg: '#333' } },
}
const assets = { pin: { kind: 'gltf', dataUri: 'data:model/gltf-binary;base64,AAAA' } }

describe.skipIf(!url)('gallery publication and moderation on PostgreSQL', () => {
  let db: IsolatedSchemaDb
  let gallery: typeof import('./themes.js')

  async function migrate() {
    const client = await db.pool.connect()
    try { await ensureThemeSchema(client) } finally { client.release() }
  }

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(url!, 'theme_gallery')
    // Exercise the production migration entry point, redirecting only its
    // connection to our isolated schema. A helper-only test misses lost wiring.
    const { initSchema, pool } = await import('./db.js')
    const connect = vi.spyOn(pool, 'connect').mockImplementation(db.pool.connect.bind(db.pool))
    try { await initSchema() } finally { connect.mockRestore() }
    expect((await db.pool.query("SELECT to_regclass('theme_revisions') AS revisions")).rows[0].revisions)
      .toBe('theme_revisions')
    await ensureAuthSchema(db.pool)
    await db.pool.query(`
      INSERT INTO users (id, issuer, subject, email, is_platform_admin, status)
      VALUES ('editor', 'dev', 'editor', 'editor@example.test', true, 'active'),
             ('other', 'dev', 'other', 'other@example.test', true, 'active'),
             ('suspended', 'dev', 'suspended', 'suspended@example.test', true, 'deactivated'),
             ('pending-editor', 'dev', 'pending-editor', 'pending-editor@example.test', true, 'active'),
             ('pending-reader', 'dev', 'pending-reader', 'pending-reader@example.test', false, 'active'),
             ('member', 'dev', 'member', 'member@example.test', false, 'active')
    `)
    await db.pool.query(`INSERT INTO users (id, issuer, subject, email, status)
      SELECT id, 'dev', id, id || '@example.test', 'active'
      FROM unnest($1::text[]) AS actors(id)`, [['reader', 'reader2', 'late', 'two', 'three', 'four', 'five', 'six']])
    vi.doMock('./db.js', () => ({ pool: db.pool }))
    gallery = await import('./themes.js')
  })
  afterAll(async () => {
    vi.doUnmock('./db.js')
    await db?.teardown()
  })
  beforeEach(async () => {
    await db.pool.query('TRUNCATE theme_activity, theme_revisions, theme_plugins')
  })

  it('keeps legacy data in storage but distributes it only after review and republication', async () => {
    await db.pool.query('ALTER TABLE theme_plugins DROP COLUMN revision')
    await db.pool.query(`
      INSERT INTO theme_plugins (id, name, author, version, sdk_version, code, base_config, reports, installs)
      VALUES ($1, 'Legacy', 'old', '1.0.0', '1.0.0', 'legacy', '{}', 4, 9)`, [theme.id])
    await migrate()
    await migrate()
    expect(await gallery.getTheme(theme.id)).toBeNull()
    expect(await gallery.listThemes()).toEqual([])
    expect((await db.pool.query('SELECT code FROM theme_plugins')).rows[0].code).toBe('legacy')
    expect(await gallery.publishTheme(theme, 'editor')).toMatchObject({ revision: 1, installs: 0 })
    expect(await gallery.listThemes()).toHaveLength(1)
  })

  it('records the real publisher and the exact content, including assets, for every concurrent revision', async () => {
    const first = await gallery.publishTheme({ ...theme, assets, publisher: 'forged', userId: 'member' }, 'editor')
    expect(first).toMatchObject({ ...theme, revision: 1, assets })
    expect(first?.publisher).toMatch(/^[a-f0-9]{12}$/)
    expect(first).not.toHaveProperty('publisher_user_id')
    expect(await gallery.listThemes()).toEqual([expect.objectContaining({ hasAssets: true, publisher: first?.publisher })])
    expect((await gallery.listThemes())[0]).not.toHaveProperty('assets')
    const updates = await Promise.all(['editor', 'other'].map((user, i) =>
      gallery.publishTheme({ ...theme, name: 'Revision ' + i }, user)))
    expect(updates.map(t => t?.revision).sort()).toEqual([2, 3])
    expect(updates[0]?.publisher).toEqual(first?.publisher)
    expect(updates[1]?.publisher).not.toEqual(first?.publisher)
    const { rows } = await db.pool.query(`
      SELECT r.revision, r.payload, r.publisher_user_id, a.actor_user_id,
             r.content_sha256 = encode(sha256(convert_to(r.payload::text, 'UTF8')), 'hex')
                AND a.detail->>'sha256' = r.content_sha256 AS verified
      FROM theme_revisions r JOIN audit_log a ON a.target_id = r.theme_id
       AND a.action = 'theme.published' AND (a.detail->>'revision')::int = r.revision
       AND a.at = r.published_at
      ORDER BY r.revision`)
    expect(rows).toHaveLength(3)
    expect(rows[0].payload).toEqual({ ...theme, assets })
    expect(rows[0].actor_user_id).toBe('editor')
    for (const row of rows) {
      expect(row.verified).toBe(true)
      expect(row.publisher_user_id).toBe(row.actor_user_id)
    }
    expect((await gallery.getTheme(theme.id))?.revision).toBe(3)
  })

  it('serves only the archived contents if an older server still writes to the legacy columns', async () => {
    const published = await gallery.publishTheme({ ...theme, assets }, 'editor')
    await db.pool.query(`UPDATE theme_plugins SET code = 'old', author = 'legacy', base_config = '{}',
                         price = 100, updated_at = NOW() WHERE id = $1`, [theme.id])
    expect(await gallery.getTheme(theme.id)).toEqual(published)
    const list = await gallery.listThemes()
    expect(list).toEqual([expect.objectContaining({ ...theme, hasAssets: true, publisher: published?.publisher })])
    expect(list[0]).not.toHaveProperty('assets')
  })

  it('preserves the recorded revision against in-place edits and deletion', async () => {
    const first = await gallery.publishTheme(theme, 'editor')
    await expect(db.pool.query("UPDATE theme_revisions SET payload = '{}'")).rejects.toThrow('append-only')
    await expect(db.pool.query('DELETE FROM theme_revisions')).rejects.toThrow('append-only')
    expect(await gallery.getTheme(theme.id)).toEqual(first)
  })

  it('refuses a revoked publisher and rolls back a publication if its audit event cannot be saved', async () => {
    const first = await gallery.publishTheme(theme, 'editor')
    for (const actor of ['member', 'suspended', 'unknown']) {
      expect(await gallery.publishTheme({ ...theme, price: 101 }, actor)).toBeNull()
    }
    await db.pool.query("ALTER TABLE audit_log ADD CONSTRAINT test_no_publish CHECK (action <> 'theme.published') NOT VALID")
    try {
      await expect(gallery.publishTheme({ ...theme, price: 102 }, 'editor')).rejects.toMatchObject({ code: '23514' })
      expect(await gallery.getTheme(theme.id)).toEqual(first)
      expect((await db.pool.query('SELECT revision FROM theme_revisions')).rows).toEqual([{ revision: 1 }])
    } finally {
      await db.pool.query('ALTER TABLE audit_log DROP CONSTRAINT test_no_publish')
    }
  })

  it.each(['publisher revoked', 'reporter disabled', 'theme hidden'])(
    'rechecks authorization and visibility after a concurrent change (%s)', async (change) => {
      await gallery.publishTheme(theme, 'editor')
      const writer = await db.pool.connect()
      let pending: Promise<unknown> | undefined
      try {
        await writer.query('BEGIN')
        const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid')
        if (change === 'publisher revoked') {
          await writer.query("UPDATE users SET is_platform_admin = false WHERE id = 'pending-editor'")
        } else if (change === 'reporter disabled') {
          await writer.query("UPDATE users SET status = 'deactivated' WHERE id = 'pending-reader'")
        } else {
          await writer.query('UPDATE theme_plugins SET hidden = true WHERE id = $1', [theme.id])
        }

        const publishing = change === 'publisher revoked'
        pending = publishing
          ? gallery.publishTheme({ ...theme, price: 101 }, 'pending-editor')
          : gallery.recordThemeActivity('report', theme.id, change === 'theme hidden' ? 'member' : 'pending-reader', 1)
        let completed = false
        const done = () => { completed = true }
        void pending.then(done, done)
        // Wait for actual contention before letting the other transaction commit.
        await vi.waitFor(async () => {
          const { rows } = await db.pool.query(
            'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])
          expect(completed || rows.length > 0).toBe(true)
        }, { timeout: 5000 })
        expect(completed).toBe(false)
        await writer.query('COMMIT')
        expect(await pending).toBe(publishing ? null : false)
      } finally {
        writer.release(true) // also abort an open transaction if an assertion failed
        await pending
      }
      expect((await db.pool.query('SELECT revision, reports FROM theme_plugins')).rows)
        .toEqual([{ revision: 1, reports: 0 }])
      expect((await db.pool.query('SELECT 1 FROM theme_activity')).rows).toHaveLength(0)
    },
  )

  it('counts distinct accounts, ignores retries, and hides both the listing and individual record', async () => {
    await gallery.publishTheme(theme, 'editor')
    const record = (kind: 'report' | 'install', userId: string, revision = 1) =>
      gallery.recordThemeActivity(kind, theme.id, userId, revision)
    expect(await record('report', 'suspended')).toBe(false)
    expect(await record('install', 'unknown')).toBe(false)
    await Promise.all(Array.from({ length: 8 }, () => record('report', 'reader')))
    await Promise.all(Array.from({ length: 8 }, () => record('install', 'reader')))
    expect((await db.pool.query('SELECT reports, installs, hidden FROM theme_plugins')).rows[0])
      .toEqual({ reports: 1, installs: 1, hidden: false })
    await gallery.publishTheme({ ...theme, version: '1.0.1' }, 'editor')
    expect(await record('report', 'late')).toBe(false)
    await record('install', 'reader', 2)
    await record('install', 'reader2', 2)
    await Promise.all(['reader', 'two', 'three', 'four'].map(user => record('report', user, 2)))
    expect((await gallery.getTheme(theme.id))?.installs).toBe(2)
    expect(await record('report', 'five', 2)).toBe(true)
    expect(await gallery.listThemes()).toEqual([])
    expect(await gallery.getTheme(theme.id)).toBeNull()
    expect(await record('install', 'six', 2)).toBe(false)
    expect(await record('report', 'six', 2)).toBe(false)
    expect(await gallery.publishTheme(theme, 'editor')).toBeNull()
    expect((await db.pool.query('SELECT reports, installs, hidden FROM theme_plugins')).rows[0])
      .toEqual({ reports: 5, installs: 2, hidden: true })
  })
})
