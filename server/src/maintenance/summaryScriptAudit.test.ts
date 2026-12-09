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
 * an operator SCRIPT apply writes the same audit line the route
 * writes, attributed to the OS account and marked `via: operator-script`.
 */

import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { EXIT_APPLIED_UNAUDITED, auditOperatorScriptApply, auditScriptOutcome, scriptOsUser } from './summaryScriptAudit.js'

function capturingPool(fail = false): Pool & { inserts: Array<{ sql: string; params: unknown[] }> } {
  const inserts: Array<{ sql: string; params: unknown[] }> = []
  return {
    inserts,
    query: async (sql: string, params: unknown[]) => {
      if (fail) throw new Error('db down')
      inserts.push({ sql, params })
      return { rows: [], rowCount: 1 }
    },
  } as unknown as Pool & { inserts: Array<{ sql: string; params: unknown[] }> }
}

describe('auditOperatorScriptApply', () => {
  it('inserts one audit_log row naming the OS user, the action and the workspace', async () => {
    const db = capturingPool()
    await auditOperatorScriptApply(db, { landscapeId: 'L', versionId: 'V' }, {
      door: 'promote',
      applied: { writeHeadUrl: 'automerge:h', allowListSize: 5, diagramCount: 1, fenceWaitMs: 15_000 },
      overridden: [],
    }, 'ops')
    expect(db.inserts).toHaveLength(1)
    expect(db.inserts[0].sql).toContain('INSERT INTO audit_log')
    const [orgId, actor, impersonator, action, targetKind, targetId, detail] = db.inserts[0].params
    expect({ orgId, actor, impersonator, action, targetKind, targetId }).toEqual({
      orgId: null, actor: 'operator-script:ops', impersonator: null,
      action: 'platform.promote-summary', targetKind: 'workspace', targetId: 'L/V',
    })
    expect(JSON.parse(detail as string)).toMatchObject({ via: 'operator-script', writeHeadUrl: 'automerge:h' })
  })

  it('rejects when the row cannot be written, so the script can say so', async () => {
    await expect(auditOperatorScriptApply(capturingPool(true), { landscapeId: 'L', versionId: 'V' }, {
      door: 'demote', applied: { staticRowsDeleted: 1 }, overridden: [],
    }, 'ops')).rejects.toThrow(/platform\.demote-summary/)
  })
})

describe('auditScriptOutcome — the tail every operator script runs', () => {
  const workspace = { landscapeId: 'L', versionId: 'V' }
  it('writes nothing when the report applied nothing', async () => {
    const db = capturingPool()
    expect(await auditScriptOutcome({ db, tag: 't', workspace, facts: null, osUser: 'ops' })).toBe(false)
    expect(db.inserts).toHaveLength(0)
  })
  it('writes the line when the report applied', async () => {
    const db = capturingPool()
    const codes: number[] = []
    expect(await auditScriptOutcome({
      db, tag: 't', workspace, osUser: 'ops', setExitCode: (code) => codes.push(code),
      facts: { door: 'repair', applied: { writeHeadUrl: 'automerge:w', adoptedFromAllowList: false, diagramCount: 0 } },
    })).toBe(true)
    expect(db.inserts).toHaveLength(1)
    expect(db.inserts[0].params[3]).toBe('platform.repair-summary-flag')
    expect(codes).toEqual([])
  })
  it('says the change WAS APPLIED and exits 3 when the line cannot be written', async () => {
    const logged: string[] = []
    const codes: number[] = []
    expect(await auditScriptOutcome({
      db: capturingPool(true), tag: 'demote-summary', workspace, osUser: 'ops',
      facts: { door: 'demote', applied: { staticRowsDeleted: 1 }, overridden: [] },
      log: (message) => logged.push(message), setExitCode: (code) => codes.push(code),
    })).toBe(false)
    expect(logged.join('\n')).toContain('WAS APPLIED')
    expect(codes).toEqual([EXIT_APPLIED_UNAUDITED])
    expect(EXIT_APPLIED_UNAUDITED).toBe(3)
  })
  // A SOURCE assertion, and named as one: the scripts boot `db.ts` and are run
  // by no test (`server-tests-and-typecheck.md`), so this only says each script
  // still hands its door to the tail — not that the tail runs. The tail's own
  // behaviour is pinned above; a demote run against a real database is in
  // an internal measurement record (`scriptAuditRun`).
  it('each operator script hands its own door to the tail, before the repo shutdown', () => {
    for (const [script, door] of [['promote-summary', 'promote'], ['demote-summary', 'demote'], ['repair-summary-flag', 'repair']]) {
      const source = readFileSync(resolve(import.meta.dirname, '../../scripts', `${script}.ts`), 'utf8')
      const tail = source.indexOf('await auditScriptOutcome({')
      expect(tail, script).toBeGreaterThan(0)
      expect(source.slice(tail, tail + 300), script).toContain(`door: '${door}'`)
      expect(source.slice(tail, tail + 300), script).toContain(`tag: '${script}'`)
      expect(source.indexOf('await repo.shutdown()', tail), `${script}: shutdown after the audit`).toBeGreaterThan(tail)
    }
  })
})

describe('scriptOsUser', () => {
  it('names the account running the process', () => {
    const name = scriptOsUser()
    expect(typeof name).toBe('string')
    expect((name ?? '').length).toBeGreaterThan(0)
  })
})
