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

import { createHash } from 'node:crypto'
import { pool } from './db.js'

/**
 * Community theme gallery storage + validation.
 *
 * SECURITY: the server never executes theme `code`. It only stores/serves it;
 * execution happens exclusively in the client's worker sandbox. We still
 * validate structure, sizes and basic shape so junk can't be published.
 */

export interface ThemeRecord {
  id: string
  name: string
  /** Editorial credit, independent of the account that published the revision. */
  author: string
  publisher: string
  revision: number
  version: string
  sdkVersion: string
  code: string
  baseConfig: unknown
  assets?: Record<string, { kind: 'gltf' | 'texture'; dataUri: string }>
  hasAssets?: boolean
  price: number
  installs: number
  createdAt: string
  updatedAt: string
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const MAX_CODE = 200_000
const MAX_CONFIG = 200_000
// Persist manifest and look atomically in the existing JSONB column. Old rows
// contain the look alone. Keep the heavy bytes off the 200-item gallery list.
const ASSET_KEY = '__maplespireThemeAssets'

function assetProblem(value: unknown): string | null {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid asset manifest'
  if (JSON.stringify(value).length > 1_500_000) return 'asset manifest too large'
  let total = 0
  for (const [key, item] of Object.entries(value)) {
    if (!/^[\w.-]{1,64}$/.test(key) || !item || typeof item !== 'object') return 'invalid asset'
    const { kind, dataUri } = item
    if (kind !== 'gltf' && kind !== 'texture') return 'invalid asset kind'
    if (typeof dataUri !== 'string' || !dataUri.startsWith('data:')) return 'embedded asset required'
    const comma = dataUri.indexOf(',')
    if (comma < 5 || comma === dataUri.length - 1) return 'invalid asset data'
    const length = dataUri.length - comma - 1
    const bytes = dataUri.slice(0, comma).includes(';base64') ? Math.floor(length * 3 / 4) : length
    if (bytes > 512 * 1024) return 'asset too large'
    total += bytes
  }
  return total > 1024 * 1024 ? 'asset manifest too large' : null
}

/** Returns an error string, or null if the payload is acceptable to publish. */
export function validateThemePayload(body: unknown): string | null {
  if (!body || typeof body !== 'object') return 'invalid body'
  const b = body as Record<string, unknown>
  if (typeof b.id !== 'string' || b.id.length > 200 || !/^community:[\w:-]+$/.test(b.id)) return 'id must look like "community:<author>:<slug>"'
  if (typeof b.name !== 'string' || b.name.length === 0 || b.name.length > 80) return 'name required (<= 80 chars)'
  if (typeof b.author !== 'string' || b.author.length === 0 || b.author.length > 80) return 'author required (<= 80 chars)'
  if (typeof b.version !== 'string' || !SEMVER.test(b.version)) return 'version must be semver'
  if (typeof b.sdkVersion !== 'string' || !SEMVER.test(b.sdkVersion)) return 'sdkVersion must be semver'
  if (typeof b.code !== 'string' || b.code.length === 0 || b.code.length > MAX_CODE) return `code required (<= ${MAX_CODE} chars)`
  if (!b.baseConfig || typeof b.baseConfig !== 'object') return 'baseConfig required'
  if (Array.isArray(b.baseConfig) || Object.hasOwn(b.baseConfig, ASSET_KEY)) return 'invalid baseConfig'
  const problem = assetProblem(b.assets)
  if (problem) return problem
  if (JSON.stringify(b.baseConfig).length > MAX_CONFIG) return 'baseConfig too large'
  if (b.price !== undefined && (typeof b.price !== 'number' || !Number.isInteger(b.price) || b.price < 0 || b.price > 100000)) {
    return 'price must be an integer between 0 and 100000'
  }
  return null
}

function mapRow(r: Record<string, unknown>): ThemeRecord {
  const { [ASSET_KEY]: embedded, ...baseConfig } = r.base_config as Record<string, unknown>
  const assets = r.assets ?? embedded
  return {
    id: r.id as string,
    name: r.name as string,
    author: r.author as string,
    // Distinguish publishers without exposing a global user id or email.
    publisher: createHash('sha256').update('gallery:' + r.publisher_user_id).digest('hex').slice(0, 12),
    revision: Number(r.revision),
    version: r.version as string,
    sdkVersion: r.sdk_version as string,
    code: r.code as string,
    baseConfig,
    ...(assets ? { assets: assets as ThemeRecord['assets'] } : {}),
    ...(r.has_assets ? { hasAssets: true } : {}),
    price: Number(r.price ?? 0),
    installs: Number(r.installs ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }
}

/** Number of reports after which a theme is auto-hidden from the gallery. */
const REPORT_HIDE_THRESHOLD = 5

// Only a recorded publication is distributable. In particular, a legacy
// theme needs a platform admin to review and republish it first.
const VISIBLE_THEMES = `
  FROM theme_plugins p
  JOIN theme_revisions r ON r.theme_id = p.id AND r.revision = p.revision
  WHERE NOT p.hidden`
// Serve exactly what was archived, even if an older instance writes to the
// legacy columns during a rolling upgrade.
const FIELDS = `p.id, r.payload->>'name' AS name, r.payload->>'author' AS author,
  r.payload->>'version' AS version, r.payload->>'sdkVersion' AS sdk_version,
  r.payload->>'code' AS code, r.payload->>'price' AS price, r.payload->'baseConfig' AS base_config,
  p.installs, p.created_at, r.published_at AS updated_at, p.revision, r.publisher_user_id`

export async function listThemes(): Promise<ThemeRecord[]> {
  const { rows } = await pool.query(
    `SELECT ${FIELDS}, r.payload ? 'assets' AS has_assets
     ${VISIBLE_THEMES} ORDER BY r.published_at DESC LIMIT 200`,
  )
  return rows.map(mapRow)
}

export async function getTheme(id: string): Promise<ThemeRecord | null> {
  const { rows } = await pool.query(
    `SELECT ${FIELDS}, r.payload->'assets' AS assets ${VISIBLE_THEMES} AND p.id = $1`,
    [id],
  )
  return rows[0] ? mapRow(rows[0]) : null
}

/** The authenticated actor comes from the session. The role read, upsert,
 * restorable snapshot and platform audit event commit in one SQL statement. */
export async function publishTheme(body: Record<string, unknown>, userId: string): Promise<ThemeRecord | null> {
  const config = body.assets === undefined ? body.baseConfig
    : { ...(body.baseConfig as Record<string, unknown>), [ASSET_KEY]: body.assets }
  const { rows } = await pool.query(
    `WITH publisher AS (
       SELECT id FROM users WHERE id = $9 AND status = 'active' AND is_platform_admin FOR SHARE
     ), saved AS (
       INSERT INTO theme_plugins (id, name, author, version, sdk_version, code, base_config, price, revision)
       SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, 1 FROM publisher
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, author = EXCLUDED.author, version = EXCLUDED.version,
         sdk_version = EXCLUDED.sdk_version, code = EXCLUDED.code,
         base_config = EXCLUDED.base_config, price = EXCLUDED.price, updated_at = NOW(),
         revision = theme_plugins.revision + 1, reports = 0,
         installs = CASE WHEN theme_plugins.revision = 0 THEN 0 ELSE theme_plugins.installs END
       WHERE NOT theme_plugins.hidden
       RETURNING *
     ), snapshot AS (
       SELECT s.*, jsonb_build_object(
         'id', id, 'name', name, 'author', author, 'version', version, 'sdkVersion', sdk_version,
         'code', code, 'baseConfig', base_config - '${ASSET_KEY}', 'price', price
       ) || CASE WHEN base_config ? '${ASSET_KEY}' THEN jsonb_build_object('assets', base_config -> '${ASSET_KEY}')
                 ELSE '{}'::jsonb END AS payload
       FROM saved s
     ), archived AS (
       INSERT INTO theme_revisions (theme_id, revision, publisher_user_id, published_at, content_sha256, payload)
       SELECT id, revision, $9, updated_at, encode(sha256(convert_to(payload::text, 'UTF8')), 'hex'), payload
       FROM snapshot
       RETURNING theme_id, revision, publisher_user_id, content_sha256
     ), logged AS (
       INSERT INTO audit_log (actor_user_id, action, target_kind, target_id, detail)
       SELECT publisher_user_id, 'theme.published', 'theme', theme_id,
              jsonb_build_object('revision', revision, 'sha256', content_sha256)
       FROM archived
     )
     SELECT s.*, a.publisher_user_id FROM saved s JOIN archived a ON a.theme_id = s.id`,
    [body.id, body.name, body.author, body.version, body.sdkVersion, body.code, JSON.stringify(config), Number(body.price ?? 0), userId],
  )
  return rows[0] ? mapRow(rows[0]) : null
}

/** Serialize with publication/moderation before recording an action. The
 * unique key decides whether to count it, including simultaneous retries. */
export async function recordThemeActivity(
  kind: 'install' | 'report', id: string, userId: string, revision: number,
): Promise<boolean> {
  const { rows } = await pool.query<{ visible: boolean }>(
    `WITH actor AS (
       SELECT id FROM users WHERE id = $3 AND status = 'active' FOR SHARE
     ), visible AS (
       SELECT p.id, p.revision ${VISIBLE_THEMES} AND p.id = $1 AND p.revision = $2
       AND EXISTS (SELECT 1 FROM actor)
       FOR UPDATE OF p
     ), counted AS (
       INSERT INTO theme_activity (theme_id, user_id, kind, revision)
       SELECT id, $3, $4, CASE WHEN $4 = 'report' THEN revision ELSE 0 END FROM visible
       ON CONFLICT DO NOTHING RETURNING theme_id, kind
     ), applied AS (
       UPDATE theme_plugins p
       SET installs = p.installs + CASE WHEN c.kind = 'install' THEN 1 ELSE 0 END,
           reports = p.reports + CASE WHEN c.kind = 'report' THEN 1 ELSE 0 END,
           hidden = p.hidden OR (c.kind = 'report' AND p.reports + 1 >= $5)
       FROM counted c WHERE p.id = c.theme_id
     )
     SELECT EXISTS(SELECT 1 FROM visible) AS visible`,
    [id, revision, userId, kind, REPORT_HIDE_THRESHOLD],
  )
  return rows[0].visible
}
