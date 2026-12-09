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
 * list, per summary workspace, the current registry head and the
 * ORPHAN heads older builds minted, and fold the orphans into the server-owned registry
 * model.
 *
 *   npm run migrate:summary-registry-heads                         # every summary workspace, report
 *   npm run migrate:summary-registry-heads -- --landscape X --version Y
 *   npm run migrate:summary-registry-heads -- --landscape X --version Y --apply --assume-quiesced
 *   ... --json
 *
 * REPORT-ONLY by default; `--apply` is a second, explicit decision, and it
 * requires `--assume-quiesced`, which nothing checks (the promote-summary
 * rule). It is a LIVENESS safeguard, not a durability one: this process
 * writes the ModelMeta (and, for a re-attached head, the root) through its
 * OWN repo; a live cell keeps neither change from storage (compaction and
 * automerge-repo's saves only remove chunks they cover), but it serves its
 * in-memory copy and builds its descriptors at attach, so the fold waits for
 * its restart. Stop the cells that serve the workspace, apply, restart. Re-run the report to see the
 * fold land (`fold-pending` → `clean`), then `npm run fsck`.
 *
 * See `src/maintenance/summaryRegistryMigration.ts` for what is written, in
 * which order, and what is refused.
 *
 * Exit code: 0 when nothing is left to do (or the apply ran), 1 when a
 * workspace is blocked, the apply lock was refused, or (report mode) a
 * workspace needs the migration; 2 on an unexpected failure.
 */
import 'dotenv/config'
import { Repo } from '@automerge/automerge-repo'
import { PostgresStorageAdapter } from '../src/automergeStorage.js'
import { lifecycleApplyPool, pool } from '../src/db.js'
import { canonicalWorkspaceKey } from '../src/rbac/workspaceGate.js'
import {
  migrateSummaryRegistryHeads,
  migrationExitCode,
  type SummaryRegistryMigrationReport,
} from '../src/maintenance/summaryRegistryMigration.js'

function flag(args: string[], ...names: string[]): string | undefined {
  for (const name of names) {
    const index = args.indexOf(name)
    const value = index >= 0 ? args[index + 1] : undefined
    if (value && !value.startsWith('--')) return value
  }
  return undefined
}

function print(result: SummaryRegistryMigrationReport): void {
  console.log(`${result.reportOnly ? 'REPORT' : 'APPLY'}: ${result.workspaces.length} summary workspace(s)`)
  for (const report of result.workspaces) {
    const key = `${report.workspace.landscapeId}/${report.workspace.versionId}`
    console.log(`\n${report.status.toUpperCase()} ${key}  (${report.staticSource})  root=${report.rootUrl}`)
    const head = report.currentHead
    console.log(`  current head      ${head
      ? `${head.documentId} [${head.allowListKind ?? 'not listed'}] ${head.entries} / ${head.ceiling}`
        + `${head.overCeiling ? ' OVER THE CEILING' : ''}${head.queueOwed ? ' (pass owed)' : ''}`
      : '(none)'}`)
    console.log(`  served ids        ${report.servedIds}${report.duplicatedIds.length
      ? `, ${report.duplicatedIds.length} in two writable heads: ${report.duplicatedIds.slice(0, 10).join(', ')}` : ''}`)
    for (const orphan of report.orphanHeads) {
      console.log(`  orphan head       ${orphan.documentId} [${orphan.allowListKind ?? 'not listed'}, claim ${orphan.claim}] `
        + `${orphan.entries} entr${orphan.entries === 1 ? 'y' : 'ies'}: ${orphan.newIds.length} new, `
        + `${orphan.presentIds} already served, ${orphan.deletedIds} deleted → ${orphan.action}`
        + `${orphan.refusal ? ` (${orphan.refusal})` : ''}`)
      if (orphan.newIdsWithoutDocument.length) {
        console.log(`                    new, but their DiagramDoc is not in storage: ${orphan.newIdsWithoutDocument.slice(0, 10).join(', ')}`)
      }
      if (orphan.divergentIds.length) {
        console.log(`                    differs from the served copy, left as served: ${orphan.divergentIds.slice(0, 10).join(', ')}`)
      }
    }
    for (const inbox of report.declaredInboxes.filter((entry) => entry.pendingIds > 0 || entry.queueOwed || !entry.resolved)) {
      console.log(`  inbox owed        ${inbox.documentId}: ${inbox.resolved ? `${inbox.pendingIds} id(s) not yet folded` : 'did not resolve'}`
        + `${inbox.queueOwed ? ', pass owed' : ''}`)
    }
    for (const child of report.rotationsInFlight) console.log(`  rotation          ${child} admitted, finished by the projector`)
    for (const blocker of report.blockers) console.log(`  BLOCKER [${blocker.code}] ${blocker.detail}`)
    if (report.exclusionProven === false) {
      console.log('  EXCLUSION NOT PROVEN: the apply lock could not be proven held to the end; run fsck')
    }
    if (report.applied) {
      console.log(`  APPLIED           declared ${report.applied.declared.length} inbox(es), re-attached `
        + `${report.applied.attached.length} head(s), ${report.applied.contributionsSeeded} contribution(s) seeded, `
        + `head rotation ${report.applied.headRotationRequested ? 'requested' : 'not needed'}`)
    }
  }
  for (const key of result.lockRefused) {
    console.log(`\nREFUSED ${key.landscapeId}/${key.versionId}: another lifecycle door (promote, demote, repair) holds the apply lock`)
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const landscapeId = flag(args, '--landscape', '--landscape-id')
  const versionId = flag(args, '--version', '--version-id')
  if (Boolean(landscapeId) !== Boolean(versionId)) {
    throw new Error('usage: migrate-summary-registry-heads [--landscape <id> --version <id>] [--apply --assume-quiesced] [--json]')
  }
  const apply = args.includes('--apply')
  if (apply && !args.includes('--assume-quiesced')) {
    throw new Error('refusing --apply without --assume-quiesced: stop the sync cells serving the workspace first '
      + '(this process cannot reach a ModelMeta a cell holds in memory), then restart them so they fold')
  }
  const limitText = flag(args, '--candidate-limit')
  const limit = limitText === undefined ? undefined : Number(limitText)
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
    throw new Error(`--candidate-limit must be a positive integer, got ${limitText}`)
  }
  const workspace = landscapeId && versionId
    ? await canonicalWorkspaceKey(pool, { landscapeId, versionId })
    : undefined
  if (landscapeId && !workspace) throw new Error(`landscape ${landscapeId} has no default version to resolve '${versionId}' against`)
  const storage = new PostgresStorageAdapter({ db: pool, trackStaticReadModel: true })
  const result = await migrateSummaryRegistryHeads({
    db: pool,
    lockDb: lifecycleApplyPool,
    repoFactory: () => new Repo({ storage, network: [], saveDebounceRate: 0 }),
    ...(workspace ? { workspace } : {}),
    apply,
    ...(limit === undefined ? {} : { candidateLimit: limit }),
  })
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
  else print(result)
  process.exitCode = migrationExitCode(result)
}

main()
  .catch((error) => {
    console.error('[migrate-summary-registry-heads] failed:', error)
    process.exitCode = 2
  })
  .finally(async () => { await Promise.allSettled([pool.end(), lifecycleApplyPool.end()]) })
