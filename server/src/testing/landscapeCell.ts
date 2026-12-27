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

import { randomUUID } from 'node:crypto'
import type { Repo } from '@automerge/automerge-repo'
import pg from 'pg'
import { vi } from 'vitest'
import { guardIdleClientErrors } from '../db/poolErrorGuard.js'
import { buildModelMeta } from '../modelMeta.js'
import type { IsolatedSchemaDb } from './isolatedSchema.js'

/**
 * A cell that creates drafts and versions, with its own module instances
 * and its own connections to an isolated schema. A test can hold, fail or cut
 * it at any statement. Nothing here exists only in the code under test: the same
 * tests run on develop, to compare.
 */
export interface LandscapeCell {
  pool: pg.Pool
  /** Every statement sent, in order, on one line. */
  sent: string[]
  /** Called before each statement. What it returns is awaited: a rejection is
   *  the statement's answer, which is then not sent. */
  before: ((text: string) => Promise<void> | undefined) | null
  /** Cut the connections: nothing sent afterwards reaches PostgreSQL. */
  stop(): void
  /** The same cell, connected again. */
  start(): void
  landscapes: typeof import('../landscapes.js')
  createDraft(at: WorkspaceAt, input: Record<string, unknown>): Promise<Creation>
  createVersion(at: WorkspaceAt, input: Record<string, unknown>): Promise<Creation>
}

export interface WorkspaceAt { landscapeId: string; versionId: string }
/** What the two tools answer. */
export interface Creation { draft?: { id: string }; version?: { id: string }; replayed?: true; deletedSince?: unknown }

/** `db.ts` over one pool. No retry: a statement that a test fails, fails. */
const dbModule = (pool: pg.Pool) => ({
  pool, syncCellPool: pool, isTransientDbError: () => false, withDbRetry: <R>(fn: () => Promise<R>) => fn(),
})

/** The tables a creation writes. Returns the default organisation. */
export async function createLandscapeSchema(db: IsolatedSchemaDb): Promise<string> {
  vi.doMock('../db.js', () => dbModule(db.pool))
  vi.resetModules()
  const auth = await import('../auth/schema.js')
  await auth.ensureAuthSchema(db.pool)
  await (await import('../rbac/schema.js')).ensureRbacSchema(db.pool)
  await db.pool.query(`CREATE TABLE landscapes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, default_version_id TEXT, org_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
  await db.pool.query(`CREATE TABLE versions (
    id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL REFERENCES landscapes(id) ON DELETE CASCADE,
    label TEXT NOT NULL, root_url TEXT NOT NULL, parent_version_id TEXT,
    kind TEXT NOT NULL DEFAULT 'version', status TEXT NOT NULL DEFAULT 'active', base_manifest JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
  await (await import('../syncCells/ownership.js')).ensureSyncCellOwnershipSchema(db.pool)
  await (await import('../readModel/schema.js')).ensureReadModelSchema(db.pool)
  await (await import('../maintenance/schema.js')).ensureMaintenanceSchema(db.pool)
  await db.pool.query(`CREATE TABLE IF NOT EXISTS automerge_storage (
    key TEXT PRIMARY KEY, data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
  return auth.ensureDefaultOrg(db.pool)
}

/** `alsoLoad` imports, from the same module instances, what else the test needs of the cell. */
export async function openLandscapeCell<T = undefined>(
  db: IsolatedSchemaDb, repo: Repo, alsoLoad?: () => Promise<T>,
): Promise<LandscapeCell & { also: T }> {
  const pool = guardIdleClientErrors(new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL, max: 10, application_name: 'landscapeCell', options: `-c search_path=${db.schema}`,
  }), 'testing:landscapeCell')
  const clients = new Set<pg.PoolClient>()
  let stopped = false
  const sent: string[] = []
  const cell = { pool, sent, before: null } as unknown as LandscapeCell & { also: T }
  cell.stop = () => {
    stopped = true
    for (const client of clients) (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy()
    clients.clear()
  }
  cell.start = () => { stopped = false }
  pool.on('connect', (client) => {
    clients.add(client)
    client.on('error', () => {}) // cut while it was in use
    const query = client.query as unknown as (...args: unknown[]) => unknown
    client.query = ((...args: unknown[]) => {
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text
      const last = args.at(-1)
      const refuse = (error: unknown): unknown =>
        (typeof last === 'function' ? process.nextTick(last as (error: unknown) => void, error) : Promise.reject(error as Error))
      const send = (): unknown => {
        if (stopped) return refuse(new Error('the process stopped'))
        sent.push(text.replace(/\s+/g, ' ').trim())
        return query.apply(client, args)
      }
      const wait = cell.before?.(text)
      return wait ? wait.then(send, refuse) : send()
    }) as never
  })
  vi.doMock('../db.js', () => dbModule(pool))
  vi.resetModules()
  cell.landscapes = await import('../landscapes.js')
  const { WorkspaceDocIndex } = await import('../rbac/docScope.js')
  new WorkspaceDocIndex(repo, pool)
  const { aiToolRegistry } = await import('../ai/core/toolRegistry.js')
  const call = (tool: string) => async (workspace: WorkspaceAt, input: Record<string, unknown>) =>
    await aiToolRegistry().get(tool)!.execute({ repo, db: pool, workspace, userId: null } as never, input as never) as Creation
  cell.createDraft = call('create_draft')
  cell.createVersion = call('create_version')
  cell.also = await alsoLoad?.() as T
  return cell
}

/** A summary workspace: its drafts are light, with a list of their own documents. */
export async function summaryLandscape(
  db: IsolatedSchemaDb, repo: Repo, orgId: string, { onStaticPlane = false } = {},
): Promise<WorkspaceAt> {
  const [landscapeId, versionId] = [randomUUID(), randomUUID()]
  const objects = repo.create({ objects: {}, writeHeadVersion: 1 })
  const connections = repo.create({ connections: {}, writeHeadVersion: 1 })
  const meta = repo.create({
    ...buildModelMeta({ objectWriteHead: objects.url, connectionWriteHead: connections.url }), staticBaseline: true,
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({
    modelUrl: '', modelMetaUrl: meta.url, shardUrls: [registry.url], registryWriteUrl: registry.url,
    registrySummaryOnly: true, diagramCount: 0,
  })
  await Promise.all([objects, connections, meta, registry, root].map((handle) => handle.whenReady()))
  await db.pool.query('INSERT INTO landscapes (id, name, default_version_id, org_id) VALUES ($1, $1, $2, $3)', [landscapeId, versionId, orgId])
  await db.pool.query(`INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, 'Main', $3)`, [versionId, landscapeId, root.url])
  if (onStaticPlane) {
    const { markStaticReadModelWorkspace } = await import('../readModel/staticWorkspace.js')
    await markStaticReadModelWorkspace(db.pool, { landscapeId, versionId }, 'promoted', [{ documentId: root.documentId, kind: 'root' }])
  }
  return { landscapeId, versionId }
}
