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

import type { Pool, PoolClient } from 'pg'

/**
 * AI Assist substrate tables (org model-key config, API tokens for MCP/agents,
 * OAuth clients+codes for the remote MCP server). Idempotent, same
 * CREATE-IF-NOT-EXISTS + additive-ALTER convention as db.ts / auth/schema.ts.
 */
export async function ensureAiSchema(pool: Pool): Promise<void> {
  const client = await pool.connect()
  try {
    // One AI provider config per org. The key is stored ONLY encrypted
    // (ai/crypto.ts AES-256-GCM blob); `key_hint` is the masked display tail.
    await client.query(`
      CREATE TABLE IF NOT EXISTS org_ai_config (
        org_id      TEXT PRIMARY KEY,
        provider    TEXT NOT NULL,
        model       TEXT NOT NULL,
        base_url    TEXT,
        api_key_enc TEXT,
        key_hint    TEXT,
        enabled     BOOLEAN NOT NULL DEFAULT true,
        updated_by  TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    // Bearer tokens for the MCP server + tool REST API. `kind='pat'` rows are
    // user-minted personal access tokens; `kind='oauth'` rows are minted by the
    // OAuth token endpoint (with a rotating refresh token). Only sha256 hashes
    // are stored; `token_prefix` is the display handle ("bvr_ab12…").
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_api_tokens (
        id                 TEXT PRIMARY KEY,
        kind               TEXT NOT NULL DEFAULT 'pat',
        user_id            TEXT NOT NULL,
        org_id             TEXT,
        name               TEXT NOT NULL,
        token_hash         TEXT NOT NULL UNIQUE,
        token_prefix       TEXT NOT NULL,
        scopes             TEXT[] NOT NULL DEFAULT '{mcp}',
        client_id          TEXT,
        refresh_token_hash TEXT UNIQUE,
        last_used_at       TIMESTAMPTZ,
        expires_at         TIMESTAMPTZ,
        revoked_at         TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_tokens_user ON ai_api_tokens(user_id, created_at DESC)`)
    // Authorization epochs pinned at mint, exactly like a session's
    // epoch/uepoch/gepoch claims (auth/sessionEpoch.ts): a token is refused
    // once the org's / the user's-in-org / the user's global epoch no longer
    // equals the pin.
    //
    // Rows that exist when the columns are first added are pinned to the
    // CURRENT epochs, once: reading them as epoch 1 would silently revoke every
    // legacy token whose user/org epoch had long since moved past 1. The repo
    // does have a migration ledger (db/schemaMigrations.ts), but the AI tables
    // are created here, at AI boot, outside it: a ledger entry could run before
    // `ai_api_tokens` exists, or race this function's own ADD COLUMN. So the
    // once-only guard is the column itself: the ADD and the
    // backfill share one transaction, serialized by a transaction-level
    // advisory lock, and the backfill runs only if `pin_global_epoch` is absent
    // from information_schema. The column therefore exists only once it is
    // backfilled (a crash rolls both back), and a later boot finds the column
    // and skips the backfill, so a legacy token revoked by a bump in between is
    // not resurrected. Org-less tokens keep NULL org/user pins (never checked).
    try {
      await client.query('BEGIN')
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('ai_api_tokens_epoch_pins'))`)
      const { rows: have } = await client.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'ai_api_tokens' AND column_name = 'pin_global_epoch'`
      )
      if (have.length === 0) {
        await client.query(
          `ALTER TABLE ai_api_tokens
             ADD COLUMN pin_org_epoch BIGINT, ADD COLUMN pin_user_epoch BIGINT, ADD COLUMN pin_global_epoch BIGINT`
        )
        // The epoch tables belong to auth/schema.ts. A fresh database may run
        // this before it (config.integration.test.ts does), but then the table
        // has no rows and there is nothing to pin, so the UPDATE is skipped; a
        // non-empty table that predates the auth tables would fail loudly here.
        const { rows: existing } = await client.query(`SELECT 1 FROM ai_api_tokens LIMIT 1`)
        if (existing.length > 0) await client.query(
          `UPDATE ai_api_tokens t SET
             pin_global_epoch = COALESCE((SELECT g.epoch FROM auth_global_epochs g WHERE g.user_id = t.user_id), 1),
             pin_org_epoch = CASE WHEN t.org_id IS NULL THEN NULL
               ELSE COALESCE((SELECT e.epoch FROM auth_epochs e WHERE e.org_id = t.org_id), 1) END,
             pin_user_epoch = CASE WHEN t.org_id IS NULL THEN NULL
               ELSE COALESCE((SELECT ue.epoch FROM auth_user_epochs ue WHERE ue.org_id = t.org_id AND ue.user_id = t.user_id), 1) END`
        )
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    }

    // Dynamically-registered OAuth clients (RFC 7591) for the remote MCP server.
    // `token_endpoint_auth_method='none'` (public client + PKCE) is the norm for
    // MCP hosts (Claude Code, codex, …).
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_oauth_clients (
        client_id                  TEXT PRIMARY KEY,
        client_secret_hash         TEXT,
        client_name                TEXT,
        redirect_uris              JSONB NOT NULL DEFAULT '[]',
        token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
        created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    // Short-lived authorization codes (10 min, single-use) with PKCE.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_oauth_codes (
        code                  TEXT PRIMARY KEY,
        client_id             TEXT NOT NULL,
        user_id               TEXT NOT NULL,
        org_id                TEXT,
        redirect_uri          TEXT NOT NULL,
        code_challenge        TEXT,
        code_challenge_method TEXT,
        scope                 TEXT,
        expires_at            TIMESTAMPTZ NOT NULL,
        used_at               TIMESTAMPTZ,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    // AI Assist chat conversations — the panel's history. The full UIMessage
    // array is stored as JSONB (the AI SDK's message parts round-trip
    // verbatim); scoped per workspace + user (`user_id` NULL below auth = the
    // shared anonymous history of an open dev stack).
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_conversations (
        id           TEXT PRIMARY KEY,
        org_id       TEXT,
        user_id      TEXT,
        landscape_id TEXT NOT NULL,
        version_id   TEXT NOT NULL,
        title        TEXT NOT NULL DEFAULT 'New conversation',
        messages     JSONB NOT NULL DEFAULT '[]',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_ai_conversations_scope
       ON ai_conversations(landscape_id, version_id, user_id, updated_at DESC)`
    )
  } finally {
    client.release()
  }
}

/**
 * One row per creation a caller named with `operationId`
 * (`operations.ts`), dropped after seven days. Migration 0012: additive, an
 * older build neither reads nor writes it.
 *
 * `outcome` is NULL until everything is stored. `calls` counts the calls that
 * took the operation up, and `created_at` is the start of the last one.
 * `made_version_id` is the draft or version it published: set once, in the
 * statement that writes that row (`landscapes.ts`, insertVersion).
 *
 * `user_id` is '' below auth, hence `account_id`, by which the rows leave with
 * their account. The workspace has no foreign key: `landscapes.ts` deletes the rows after it, and the pruning
 * those it missed.
 */
export async function ensureAiOperationsSchema(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ai_operations (
      landscape_id     TEXT NOT NULL,
      version_id       TEXT NOT NULL,
      user_id          TEXT NOT NULL,
      operation_digest TEXT NOT NULL,
      fingerprint      TEXT NOT NULL,
      outcome          BYTEA,
      calls            INTEGER NOT NULL DEFAULT 1,
      made_version_id  TEXT,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      account_id       TEXT GENERATED ALWAYS AS (NULLIF(user_id, '')) STORED REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (landscape_id, version_id, user_id, operation_digest)
    )
  `)
  await client.query('CREATE INDEX IF NOT EXISTS idx_ai_operations_created ON ai_operations(created_at)')
  await client.query('CREATE INDEX IF NOT EXISTS idx_ai_operations_account ON ai_operations(account_id)')
}

/** The primary key of one operation: landscape, version, user, digest of its name. */
export type OperationKey = readonly [landscapeId: string, versionId: string, userId: string, digest: string]

/** The operation has published its draft or version already, or its row is gone. Nothing was published now. */
export class OperationAlreadyPublishedError extends Error {
  constructor() {
    super('this operation has already published its draft or version')
    this.name = 'OperationAlreadyPublishedError'
  }
}

export async function deleteAiOperationsOfWorkspace(
  db: Pick<Pool, 'query'>, landscapeId: string, versionId?: string,
): Promise<void> {
  await db.query(
    'DELETE FROM ai_operations WHERE landscape_id = $1 AND ($2::text IS NULL OR version_id = $2)',
    [landscapeId, versionId ?? null],
  )
}
