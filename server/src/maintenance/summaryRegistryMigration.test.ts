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
 * the registry-head migration, the pure half: which document is a registry head, and how an
 * orphan's entries split into what the fold may place and what it must leave
 * alone. The split is pinned against the FOLD's own edge trigger
 * (`changedEntryIds`), not against a copy of its fingerprint.
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { changedEntryIds, registryEntries, registryStamps, type RegistryMeta } from '../readModel/registryFold.js'
import {
  isRegistryShapedDocument, migrationExitCode, splitOrphanEntries,
  type SummaryRegistryMigrationReport, type WorkspaceMigrationReport,
} from './summaryRegistryMigration.js'

const meta = (id: string, name = `Diagram ${id}`): RegistryMeta => ({ id, name, type: 'context', docUrl: `automerge:${id}doc` })

describe('isRegistryShapedDocument', () => {
  it('a head, a baseline shard and an inbox are registry documents', () => {
    expect(isRegistryShapedDocument({ diagrams: {} })).toBe(true)
    expect(isRegistryShapedDocument({ diagrams: { a: meta('a') } })).toBe(true)
    expect(isRegistryShapedDocument({ diagrams: {}, registryInbox: 1, editedAt: {} })).toBe(true)
  })
  it('a DiagramDoc, a ModelMeta, an overlay, an empty document and a list are not', () => {
    expect(isRegistryShapedDocument({ id: 'a', name: 'A', nodes: [] })).toBe(false)
    expect(isRegistryShapedDocument({ diagrams: {}, objectShardUrls: [] })).toBe(false)
    expect(isRegistryShapedDocument({ objects: {} })).toBe(false)
    expect(isRegistryShapedDocument({})).toBe(false)
    expect(isRegistryShapedDocument({ diagrams: [] })).toBe(false)
    expect(isRegistryShapedDocument(undefined)).toBe(false)
    expect(isRegistryShapedDocument([])).toBe(false)
  })
})

describe('splitOrphanEntries', () => {
  it('NEW ids are placed; PRESENT and DELETED ids are seeded so the fold sees them unchanged', () => {
    const doc = { diagrams: { fresh: meta('fresh'), served: meta('served', 'stale name'), same: meta('same'), gone: meta('gone') } }
    const split = splitOrphanEntries({
      doc,
      present: new Map([['served', meta('served', 'newer name')], ['same', meta('same')]]),
      deleted: new Set(['gone']),
    })
    expect(split.newIds).toEqual(['fresh'])
    expect(split.presentIds).toEqual(['same', 'served'])
    expect(split.deletedIds).toEqual(['gone'])
    expect(split.divergentIds).toEqual(['served'])
    // The oracle is the FOLD: with the seeds as this inbox's contributions,
    // only the new id is a change it would forward.
    const contributed = new Map(split.seeds.map((seed) => [seed.diagramId, seed.fingerprint]))
    expect(changedEntryIds(registryEntries(doc), contributed, registryStamps(doc))).toEqual(['fresh'])
  })

  it('the seed carries the inbox stamps too (a stamped entry is unchanged only WITH its stamps)', () => {
    const doc = { diagrams: { a: meta('a') }, editedAt: { a: { name: 1_700_000_000_000 } } }
    const split = splitOrphanEntries({ doc, present: new Map([['a', meta('a')]]), deleted: new Set() })
    const contributed = new Map(split.seeds.map((seed) => [seed.diagramId, seed.fingerprint]))
    expect(changedEntryIds(registryEntries(doc), contributed, registryStamps(doc))).toEqual([])
  })

  it('deleted wins over present: a tombstoned id still listed by a head is never re-placed', () => {
    const split = splitOrphanEntries({
      doc: { diagrams: { a: meta('a') } },
      present: new Map([['a', meta('a')]]),
      deleted: new Set(['a']),
    })
    expect(split).toMatchObject({ newIds: [], presentIds: [], deletedIds: ['a'] })
    expect(split.seeds.map((seed) => seed.diagramId)).toEqual(['a'])
  })
})

describe('migrationExitCode (the CLI exit code)', () => {
  const workspace = (status: WorkspaceMigrationReport['status'], extra: Partial<WorkspaceMigrationReport> = {}) => (
    { status, ...extra }) as WorkspaceMigrationReport
  const result = (
    reportOnly: boolean,
    workspaces: WorkspaceMigrationReport[],
    lockRefused: SummaryRegistryMigrationReport['lockRefused'] = [],
  ): SummaryRegistryMigrationReport => ({ reportOnly, workspaces, lockRefused })
  it('report mode: 1 when a workspace needs the migration or is blocked, 0 when clean or only owed to the fold', () => {
    expect(migrationExitCode(result(true, [workspace('clean'), workspace('fold-pending')]))).toBe(0)
    expect(migrationExitCode(result(true, [workspace('clean'), workspace('needs-migration')]))).toBe(1)
    expect(migrationExitCode(result(true, [workspace('blocked')]))).toBe(1)
  })
  it('apply: 1 when blocked, when the lock was refused, or when exclusion was not proven', () => {
    expect(migrationExitCode(result(false, [workspace('needs-migration', { exclusionProven: true })]))).toBe(0)
    expect(migrationExitCode(result(false, [workspace('needs-migration', { exclusionProven: false })]))).toBe(1)
    expect(migrationExitCode(result(false, [workspace('blocked')]))).toBe(1)
    expect(migrationExitCode(result(false, [], [{ landscapeId: 'l', versionId: 'v' }]))).toBe(1)
  })
})

describe('the CLI interlocks (refused before any database is reached)', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/migrate-summary-registry-heads.ts', ...args], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' },
  })
  it('refuses --apply without --assume-quiesced', () => {
    const outcome = run('--apply')
    expect(outcome.status).toBe(2)
    expect(outcome.stderr).toContain('refusing --apply without --assume-quiesced')
  }, 60_000)
  it('refuses a landscape without a version', () => {
    const outcome = run('--landscape', 'x')
    expect(outcome.status).toBe(2)
    expect(outcome.stderr).toContain('usage: migrate-summary-registry-heads')
  }, 60_000)
})
