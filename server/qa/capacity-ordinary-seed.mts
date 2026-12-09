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
 * the capacity harness (1) — the ORDINARY seeder at a capacity tier. Writes, into the
 * database named by DATABASE_URL (a generation copy of a booted server's
 * base, never a live stack), ONE landscape with `versions` ordinary
 * workspaces, each holding the plan of `capacitySeedCore.ordinaryTierPlan`.
 *
 *   cd server
 *   DATABASE_URL=postgres://.../cap_gen_s1_12000 \
 *   CAPACITY_SEED_OBJECTS=12000 CAPACITY_SEED_DIAGRAMS=10 CAPACITY_SEED_SHAPES=100 \
 *   CAPACITY_SEED_VERSIONS=1 CAPACITY_SEED_DECLARATION=/path/seed.json \
 *     npx tsx qa/capacity-ordinary-seed.mts
 *
 * THE PUBLICATION ORDER is the product's (`createLandscape`): every document
 * is minted through the bootstrap scope of its workspace and flushed BEFORE the
 * versions row that publishes the root is inserted; the claims and the
 * coverage marker commit with that row, in one transaction
 * (`performanceSeed/provision.ts`); the RBAC scope comes after. The server
 * must be STOPPED (`seed-performance.ts`'s guard, reused).
 *
 * The seeder DECLARES ITSELF: the plan, the database, each workspace's ids and
 * document count, and the elapsed time go to CAPACITY_SEED_DECLARATION, which
 * the template builder keeps beside the template.
 */

import 'dotenv/config'
import { writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import * as A from '@automerge/automerge'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../src/automergeStorage.js'
import { createEmptyRoot } from '../src/automergeServer.js'
import { findReadyDocument } from '../src/automergeRepoCompat.js'
import { openBootstrapScope } from '../src/bootstrapScope.js'
import { initSchema, pool } from '../src/db.js'
import { ensureAuthSchema } from '../src/auth/schema.js'
import { ensureRbacSchema, upsertVersionScope } from '../src/rbac/schema.js'
import { claimWorkspaceDocuments } from '../src/rbac/documentClaims.js'
import { coverWorkspace } from '../src/rbac/claimCoverage.js'
import { readMetaUrls, writeMetaUrls } from '../src/modelMetaUrls.js'
import { envNumber } from '../src/envNumber.js'
import { buildDiagramMeta } from './diagramSeed.mjs'
import { makeConnection, makeObject } from './lib.mjs'
import {
  connectionAt,
  connectionShardRange,
  diagramComposition,
  objectIdAt,
  objectShardIds,
  ordinaryTierPlan,
  REGISTRY_SHARD_SIZE,
  seedDeclaration,
} from './capacitySeedCore.mjs'

type Plan = ReturnType<typeof ordinaryTierPlan>
type AnyDoc = Record<string, unknown>

function envInteger(name: string, fallback?: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') {
    if (fallback === undefined) throw new Error(`${name} is required`)
    return fallback
  }
  // A tier is exact or it is not a tier: a malformed count throws here rather
  // than falling back to a default and seeding a different subject.
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`)
  return envNumber(name, { fallback: 0, minimum: 0, maximum: 10_000_000, integer: true })
}

const newId = () => randomBytes(12).toString('base64url')

async function seedWorkspace(repo: Repo, plan: Plan, landscapeId: string, versionId: string) {
  const scope = openBootstrapScope({ landscapeId, versionId }, { kind: 'unfenced', reason: 'no-forker' })
  const { rootUrl } = await createEmptyRoot(repo, scope)
  const create = <T extends object>(value: T): DocHandle<T> => scope.create(repo, value)
  const root = await findReadyDocument<AnyDoc>(repo, rootUrl)
  const metaUrl = root.doc()?.modelMetaUrl
  if (typeof metaUrl !== 'string') throw new Error('createEmptyRoot produced no modelMetaUrl')
  const meta = await findReadyDocument<AnyDoc>(repo, metaUrl)

  // Base object and connection shards, in FRONT of the write heads.
  const objectUrls: string[] = []
  for (let shard = 0; shard < plan.objectShards; shard += 1) {
    const objects: AnyDoc = {}
    for (const id of objectShardIds(plan, shard)) objects[id] = makeObject(id, { name: `Object ${id}` })
    const handle = create({ objects })
    await handle.whenReady()
    objectUrls.push(handle.url)
  }
  const connectionUrls: string[] = []
  for (let shard = 0; shard < plan.connectionShards; shard += 1) {
    const { start, end } = connectionShardRange(plan, shard)
    const connections: AnyDoc = {}
    for (let k = start; k < end; k += 1) {
      const c = connectionAt(plan, k)
      connections[c.id] = makeConnection(c.id, objectIdAt(c.fromIndex), objectIdAt(c.toIndex))
    }
    const handle = create({ connections })
    await handle.whenReady()
    connectionUrls.push(handle.url)
  }
  meta.change((m) => {
    writeMetaUrls(m, 'objectShardUrls', [...objectUrls, ...(readMetaUrls(m, 'objectShardUrls') ?? [])])
    writeMetaUrls(m, 'connectionShardUrls', [...connectionUrls, ...(readMetaUrls(m, 'connectionShardUrls') ?? [])])
  })

  // Diagrams, then their registry: the root's first (empty) shard takes the
  // first 200, later shards are minted and appended.
  const shardUrls = (root.doc()?.shardUrls as string[] | undefined) ?? []
  if (shardUrls.length !== 1) throw new Error(`a fresh root should carry one registry shard, found ${shardUrls.length}`)
  let registry = await findReadyDocument<AnyDoc>(repo, shardUrls[0]!)
  let inShard = 0
  // The journal a fresh copy of each diagram carries: what the fleet's
  // freshness gate compares against (DIAGRAM_PEER_EXPECTED_JOURNAL).
  let diagramChanges = 0
  const appended: string[] = []
  for (let i = 0; i < plan.diagrams; i += 1) {
    if (inShard === REGISTRY_SHARD_SIZE) {
      registry = create<AnyDoc>({ diagrams: {} })
      await registry.whenReady()
      appended.push(registry.url)
      inShard = 0
    }
    const composition = diagramComposition(plan, i)
    const layouts: AnyDoc = {}
    composition.objectIds.forEach((id, n) => {
      layouts[id] = { position: { x: (n % 10) * 220, y: Math.floor(n / 10) * 140 }, size: { width: 180, height: 100 } }
    })
    const doc = {
      name: composition.name, type: 'container', description: 'G4-18a capacity tier diagram — synthetic',
      objectIds: composition.objectIds, connectionIds: composition.connectionIds, groupIds: [],
      layouts, comments: {}, flows: {}, checkpoints: [],
    }
    const handle = create(doc)
    await handle.whenReady()
    diagramChanges = Math.max(diagramChanges, A.getAllChanges(handle.doc() as A.Doc<unknown>).length)
    registry.change((shard) => {
      if (!shard.diagrams) shard.diagrams = {}
      const diagrams = shard.diagrams as AnyDoc
      diagrams[composition.id] = buildDiagramMeta(composition.id, handle.url, doc)
    })
    inShard += 1
  }
  if (appended.length > 0) {
    root.change((r) => { (r.shardUrls as string[]).push(...appended) })
  }
  // Durable BEFORE the versions row can publish the root.
  await repo.flush()
  return { rootUrl, documentIds: [...scope.createdDocumentIds], diagramChanges }
}

async function main(): Promise<void> {
  const plan = ordinaryTierPlan({
    objects: envInteger('CAPACITY_SEED_OBJECTS'),
    ...(process.env.CAPACITY_SEED_CONNECTIONS ? { connections: envInteger('CAPACITY_SEED_CONNECTIONS') } : {}),
    diagrams: envInteger('CAPACITY_SEED_DIAGRAMS', 10),
    shapesPerDiagram: envInteger('CAPACITY_SEED_SHAPES', 100),
    versions: envInteger('CAPACITY_SEED_VERSIONS', 1),
    prefix: process.env.CAPACITY_SEED_PREFIX ?? 'cap',
  })
  const declarationPath = process.env.CAPACITY_SEED_DECLARATION
  if (!declarationPath) throw new Error('CAPACITY_SEED_DECLARATION is required: a seed that does not declare itself is not a tier')
  const database = new URL(process.env.DATABASE_URL ?? '').pathname.slice(1)
  if (!database.startsWith('cap_gen_')) throw new Error(`refusing to seed ${JSON.stringify(database)}: only a cap_gen_* generation database is written`)

  await initSchema()
  await ensureAuthSchema(pool)
  await ensureRbacSchema(pool)
  const { rows: live } = await pool.query<{ active: string }>(
    `SELECT count(*)::text AS active FROM sync_workspace_ownership WHERE released_at IS NULL AND updated_at > now() - interval '1 minute'`,
  ).catch(() => ({ rows: [{ active: '0' }] }))
  if (Number(live[0]?.active ?? 0) > 0) throw new Error('a sync/API server appears active on this database; stop it first')
  const { rows: orgs } = await pool.query<{ id: string }>(
    `SELECT o.id FROM orgs o WHERE o.status = 'active' AND EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.id AND m.role = 'admin') ORDER BY o.created_at, o.id LIMIT 1`,
  )
  const orgId = orgs[0]?.id
  if (!orgId) throw new Error('no active organization with an administrator: boot the server once on the base database and log in')

  const startedAt = Date.now()
  const repo = new Repo({ storage: new PostgresStorageAdapter({ db: pool }), network: [] })
  const landscapeId = newId()
  const workspaces: Array<{ landscapeId: string; versionId: string; rootUrl: string; documents: number; diagramChanges: number }> = []
  try {
    for (let v = 0; v < plan.versions; v += 1) {
      const versionId = newId()
      const { rootUrl, documentIds, diagramChanges } = await seedWorkspace(repo, plan, landscapeId, versionId)
      const client = await pool.connect()
      let failure: Error | undefined
      try {
        await client.query('BEGIN')
        if (v === 0) {
          await client.query(`INSERT INTO landscapes (id, name, default_version_id, org_id) VALUES ($1, $2, $3, $4)`,
            [landscapeId, `Capacity tier ${plan.objects} objects`, versionId, orgId])
        }
        await client.query(`INSERT INTO versions (id, landscape_id, label, root_url) VALUES ($1, $2, $3, $4)`,
          [versionId, landscapeId, `Capacity v${v + 1}`, rootUrl])
        const claims = await claimWorkspaceDocuments(client, { landscapeId, versionId }, documentIds)
        if (claims.missingVersion || claims.foreign.length > 0) throw new Error(`claim batch failed for version ${v + 1}`)
        await coverWorkspace(client, { landscapeId, versionId }, '0')
        await client.query('COMMIT')
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release(failure)
      }
      await upsertVersionScope(pool, orgId, landscapeId, versionId)
      workspaces.push({ landscapeId, versionId, rootUrl, documents: documentIds.length, diagramChanges })
      console.log(`[capacity-seed] version ${v + 1}/${plan.versions}: ${documentIds.length} document(s), root ${rootUrl}`)
    }
  } finally {
    await repo.shutdown?.()
  }
  const declaration = seedDeclaration(plan, { workspaces, elapsedMs: Date.now() - startedAt, database })
  writeFileSync(declarationPath, `${JSON.stringify(declaration, null, 2)}\n`)
  console.log(`[capacity-seed] ${plan.objects} objects / ${plan.connections} connections / ${plan.diagrams} diagrams x ${plan.versions} version(s) in ${declaration.elapsedMs} ms`)
}

main()
  .catch((error) => {
    console.error('[capacity-seed] failed:', error)
    process.exitCode = 1
  })
  .finally(async () => {
    await pool.end().catch(() => undefined)
  })
