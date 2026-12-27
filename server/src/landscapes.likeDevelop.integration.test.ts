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
 * A creation WITHOUT an `operationId` does what it did before:
 * the same SQL statements in the same order, and the same draft left behind by
 * a stop.
 *
 * `testing/creationsOnDevelop.json` was recorded by THIS file on develop
 * 545a75b65, before creations were recorded: without the recording, it prints one and fails.
 * Record again only if a change of these creations is wanted.
 *
 * `POST /drafts` is `landscapes.createDraft(repo, id, label, { deep })` after
 * its checks (`index.ts`); it is called here the way the route calls it.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Repo } from '@automerge/automerge-repo'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from './testing/isolatedSchema.js'
import {
  createLandscapeSchema, openLandscapeCell, summaryLandscape, type LandscapeCell, type WorkspaceAt,
} from './testing/landscapeCell.js'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
const RECORDING = fileURLToPath(new URL('./testing/creationsOnDevelop.json', import.meta.url))

describe.skipIf(!TEST_DATABASE_URL)('creations without an operationId, against a recording of develop (live Postgres)', () => {
  let db: IsolatedSchemaDb
  let repo: Repo
  let orgId: string
  let cell: LandscapeCell
  const recorded = existsSync(RECORDING) ? JSON.parse(readFileSync(RECORDING, 'utf8')) as Record<string, unknown> : null

  beforeAll(async () => {
    db = await createIsolatedSchemaDb(TEST_DATABASE_URL!, 'like_develop')
    orgId = await createLandscapeSchema(db)
    repo = new Repo({})
    cell = await openLandscapeCell(db, repo)
  }, 120_000)
  afterAll(async () => {
    await cell?.pool.end().catch(() => {})
    await db?.teardown()
    vi.doUnmock('./db.js')
    vi.resetModules()
  })
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks(); cell.before = null; cell.start() })

  function likeDevelop(name: string, seen: unknown) {
    if (!recorded) {
      console.log(`RECORD ${JSON.stringify({ [name]: seen })}`)
      throw new Error('no recording of develop')
    }
    expect(seen).toEqual(recorded[name])
  }

  const light = () => summaryLandscape(db, repo, orgId)
  const largeSource = () => summaryLandscape(db, repo, orgId, { onStaticPlane: true })
  const ordinary = async (): Promise<WorkspaceAt> => {
    const landscape = await cell.landscapes.createLandscape(repo, 'ordinary', orgId)
    return { landscapeId: landscape.id, versionId: landscape.defaultVersionId! }
  }
  const post = (deep: boolean) => ({ landscapeId }: WorkspaceAt) => cell.landscapes.createDraft(repo, landscapeId, 'plain', { deep })

  const CREATIONS: Record<string, [() => Promise<WorkspaceAt>, (at: WorkspaceAt) => Promise<unknown>]> = {
    'create_draft, light': [light, (at) => cell.createDraft(at, { label: 'plain' })],
    'create_draft, full': [ordinary, (at) => cell.createDraft(at, { label: 'plain' })],
    'POST /drafts, light': [light, post(false)],
    'POST /drafts, full': [ordinary, post(false)],
    'POST /drafts, deep copy of a large workspace': [largeSource, post(true)],
    'create_version, empty': [ordinary, (at) => cell.createVersion(at, { label: 'plain' })],
    'create_version, fork': [ordinary, (at) => cell.createVersion(at, { label: 'plain', forkFromVersionId: at.versionId })],
    'create_version, copy of a large workspace': [largeSource, (at) => cell.createVersion(at, { label: 'plain', forkFromVersionId: at.versionId })],
  }

  it.each(Object.keys(CREATIONS))('%s: the same statements in the same order, and the same row', async (name) => {
    const [open, create] = CREATIONS[name]!
    const at = await open()
    // The index reads the coverage of a workspace it was told of on its own time.
    await new Promise((resolve) => setTimeout(resolve, 200))
    cell.sent.length = 0
    await create(at)
    const statements = cell.sent.filter((text) => !text.startsWith('SELECT covered, protocol, invalidations'))
    expect(statements.some((text) => text.startsWith('INSERT INTO versions'))).toBe(true)
    const { rows } = await db.pool.query(
      `SELECT kind, status, ARRAY(SELECT jsonb_object_keys(COALESCE(base_manifest, '{}')) ORDER BY 1) AS manifest
         FROM versions WHERE landscape_id = $1 AND label = 'plain'`, [at.landscapeId])
    likeDevelop(name, { statements, rows })
  }, 30_000)

  /** What the user meets: is the draft listed, may they open it, what is it filled with, does it open on another cell. */
  async function met({ landscapeId }: WorkspaceAt) {
    const drafts = await cell.landscapes.listDrafts(landscapeId)
    return Promise.all(drafts.map(async ({ id, status, rootUrl }) => {
      const key = { landscapeId, versionId: id }
      const count = async (sql: string) => Number((await db.pool.query<{ n: string }>(sql, [landscapeId, id])).rows[0]!.n)
      const { staticReadModelQueryWorkspaceIfPresent } = await import('./readModel/staticWorkspace.js')
      const { prewarmWorkspaceFailoverDocuments } = await import('./syncCells/repoFreshness.js')
      const from = await staticReadModelQueryWorkspaceIfPresent(db.pool, key)
      const taken = await prewarmWorkspaceFailoverDocuments(repo, db.pool, key).then((done) => done.modelKind, (error: Error) => `refused: ${error.message}`)
      const ownedAtRest = await count('SELECT count(*) AS n FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2')
      // The first opening: the walk an uncovered workspace gets.
      const { WorkspaceDocIndex } = await import('./rbac/docScope.js')
      const index = new WorkspaceDocIndex(repo, db.pool)
      index.preWarmWorkspaceRoute(key)
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      return {
        status,
        rightRegistered: await count('SELECT count(*) AS n FROM scopes WHERE landscape_id = $1 AND version_id = $2 AND deleted_at IS NULL') > 0,
        globalViews: from ? (from.versionId === id ? 'its own' : 'the parent\'s') : 'no static plane',
        takenOverByAnotherCell: taken,
        ownedDocuments: { atRest: ownedAtRest, afterFirstOpening: await count('SELECT count(*) AS n FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2') },
        rootOpens: await index.resolveDocWorkspace(rootUrl.replace('automerge:', '')).then((found) => found?.versionId === id),
      }
    }))
  }

  it.each(['create_draft, light', 'POST /drafts, light'])('%s, stopped after the row and before the list, never repeated: the user meets the same draft', async (name) => {
    const [open, create] = CREATIONS[name]!
    const at = await open()
    let published = false
    let stopped = false
    cell.before = (text) => {
      if (published && !stopped) { stopped = true; cell.stop() }
      if (/INSERT INTO versions/.test(text)) published = true
      return undefined
    }
    await expect(create(at)).rejects.toThrow()
    expect(stopped).toBe(true)
    cell.before = null
    cell.start()
    const drafts = await met(at)
    expect(drafts).toHaveLength(1)
    likeDevelop(`${name}, stopped after its row`, drafts)
  }, 30_000)
})
