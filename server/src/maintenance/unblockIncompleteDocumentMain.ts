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
 *   node dist/maintenance/unblockIncompleteDocumentMain.js --list
 *   node dist/maintenance/unblockIncompleteDocumentMain.js --landscape X --version Y
 *   node dist/maintenance/unblockIncompleteDocumentMain.js --landscape X --version Y --confirm <digest>
 *
 * See `unblockIncompleteDocument.ts`. In `src/` because the shipped image has
 * no `scripts/`. `--list` only reads; the alerts name it.
 *
 * Exit code: 0 previewed, accepted, or nothing to accept; 1 refused, nothing
 * written; 2 failed; 3 accepted, but its audit line is missing.
 */
import 'dotenv/config'
import { appendAudit } from '../auth/audit.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { pool } from '../db.js'
import { durableHeadsDecoder } from '../readModel/durableHeadsDecoder.js'
import { listOpenIncidents } from '../readModel/incompleteDocumentGauge.js'
import { EXIT_APPLIED_UNAUDITED, scriptOsUser } from './summaryScriptAudit.js'
import { operatorScriptAuditActor } from './summaryMigrationRoute.js'
import { awaitServed, describeDocuments, describePreview, projectionMark, unblockIncompleteDocument } from './unblockIncompleteDocument.js'

const USAGE = 'usage: unblockIncompleteDocumentMain.js --list | --landscape X --version Y [--confirm DIGEST] [--json]'

function parse(args: readonly string[]): { landscapeId: string; versionId: string; confirm?: string; json: boolean } | null {
  const values = new Map<string, string>()
  let json = false
  for (let at = 0; at < args.length; at += 1) {
    const name = args[at]!
    if (name === '--json') { json = true; continue }
    const value = args[at + 1]
    if (!['--landscape', '--version', '--confirm'].includes(name) || !value || value.startsWith('--') || values.has(name)) return null
    values.set(name, value)
    at += 1
  }
  const landscapeId = values.get('--landscape'), versionId = values.get('--version')
  return landscapeId && versionId ? { landscapeId, versionId, confirm: values.get('--confirm'), json } : null
}

async function main(): Promise<number> {
  if (process.argv.slice(2).join(' ') === '--list') {
    const incidents = await listOpenIncidents(pool)
    if (!incidents.length) console.log('No incomplete stored document.')
    for (const { state, landscapeId, versionId, documentId, role } of incidents) {
      console.log(`${state}  --landscape ${landscapeId} --version ${versionId}  document ${documentId} (${role})`)
    }
    return 0
  }
  const args = parse(process.argv.slice(2))
  if (!args) { console.error(USAGE); return 2 }
  const workspace = { landscapeId: args.landscapeId, versionId: args.versionId }
  const acceptedBy = operatorScriptAuditActor(scriptOsUser())
  const before = await projectionMark(pool, workspace)
  const report = await unblockIncompleteDocument({
    db: pool, storage: new PostgresStorageAdapter({ db: pool }), workspace, confirm: args.confirm, acceptedBy,
  })
  if (args.json) console.log(JSON.stringify(report, null, 2))
  const say = (...lines: string[]) => { if (!args.json) for (const line of lines) console.log(line) }
  say(...describeDocuments(report.documents))
  if (report.aside.length) {
    say('These documents cannot be opened. The workspace is not built from them, so they do not stop it: a diagram, or a document no list names any more.',
      ...report.aside.map((documentId) => `  ${documentId}`))
  }
  switch (report.outcome) {
    case 'no-workspace': say('No such workspace.'); return 1
    case 'nothing-to-accept': say('No incomplete document refuses this workspace.'); return 0
    case 'lock-unavailable': say('Another maintenance operation holds this workspace. Nothing was written; try again.'); return 1
    case 'static-workspace': say('A summary workspace is never refused for an incomplete document: nothing to accept.'); return args.confirm === undefined ? 0 : 1
    case 'undecodable': say('These bytes cannot be opened, so what is lost cannot be shown or accepted. Restore a backup.'); return 1
    case 'moved':
      say('The documents are no longer in the state that was previewed. Nothing was written; preview again.')
      return 1
    case 'preview':
      say('', ...describePreview(report.rebuild), '',
        'Before confirming: a device that worked offline, or a running server, may still hold the lost change.',
        'Open the document from it first: the workspace then recovers with nothing lost.',
        'No stored row is deleted by the confirmation, and the change still applies if it comes back later.', '',
        `To accept: --landscape ${args.landscapeId} --version ${args.versionId} --confirm ${report.digest}`)
      return 0
    case 'accepted': {
      let code = 0
      try {
        const { rows } = await pool.query<{ org_id: string | null }>(
          `SELECT org_id FROM scopes WHERE kind = 'version' AND landscape_id = $1 AND version_id = $2 LIMIT 1`, [args.landscapeId, args.versionId])
        await appendAudit(pool, {
          orgId: rows[0]?.org_id ?? null, actorUserId: acceptedBy, action: 'workspace.incomplete_document_accepted',
          targetKind: 'version', targetId: `${args.landscapeId}/${args.versionId}`,
          detail: { digest: report.digest, documents: report.documents.map(({ documentId, role }) => ({ documentId, role })) },
        })
      } catch (error) {
        console.error('Accepted, but the audit line could not be written:', error)
        code = EXIT_APPLIED_UNAUDITED
      }
      if (!report.exclusionProven) console.error('Accepted, but this session could not prove it held the workspace lock to the end. Run fsck on this workspace.')
      say('Accepted. Waiting up to 60 s for a server to rebuild the workspace (open a page of it)...')
      const served = await awaitServed(pool, workspace, before, report.aside, 60_000)
      say(served === 'served' ? 'Served again.'
        : served === 'refused-again' ? 'Refused again: more was lost meanwhile. Preview again.'
          : 'No server has rebuilt it yet: it will at the next request for it.')
      return code || (served === 'refused-again' ? 1 : 0)
    }
  }
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  console.error('[unblock-incomplete-document] failed:', error)
  process.exitCode = 2
}).finally(async () => {
  await durableHeadsDecoder.close().catch(() => undefined)
  await pool.end().catch(() => undefined)
})
