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
 * The verdict logic of `scripts/e2e-summary-visibility.mjs` — the part of the
 * the summary-workspace boot work harness that decides GREEN without a browser. The harness exists
 * because its spec SKIPPED everywhere for three months; the one thing it must
 * never do is call a skipped, empty or retried run green.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { findFreePorts, isPortFree, PORT_RANGE } from './free-ports.mjs'
import { choosePorts, ForeignServerError, isProvisioningBootRefusal, judgeBornFacts, judgeDeepMerge, judgeObjectFacts, judgeReport, judgeServerFacts, parseArgs, readyAnswer, USAGE } from './e2e-summary-visibility.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stats = (over) => ({ stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0, ...over } })

describe('judgeDeepMerge', () => {
  const result = {
    parentVersionId: 'parent', draftId: 'draft', snapshotId: 'snap',
    conflict: { id: 'c', marie: 'M', paul: 'P' },
    marieRenames: { r: 'R by Marie' }, marieCreated: ['n1', 'n2'], marieDiagramId: 'd',
    paulFinals: { p: 'P last' },
  }
  const facts = () => ({
    parentNames: { c: 'M', r: 'R by Marie', n1: 'x', n2: 'y', p: 'P last' },
    snapshotNames: { c: 'P' },
    draft: { kind: 'draft', status: 'merged' },
    snapshot: { kind: 'version', status: 'active' },
    foldHeads: ['head'],
    diagram: { doc_url: 'automerge:x', owner: 'parent' },
  })
  const chunks = (extra = []) => ({
    chunks: [
      { documentId: 'base', kind: 'object-base', chunk: 'base/snapshot/1=a' },
      { documentId: 'frozen', kind: 'registry-shard', chunk: 'frozen/snapshot/1=b' },
      { documentId: 'head', kind: 'registry-shard', chunk: 'head/snapshot/1=c' },
      ...extra,
    ],
    documents: {},
  })
  it('passes the merged state with the baseline untouched (a fold head may move)', () => {
    const after = chunks()
    after.chunks[2] = { documentId: 'head', kind: 'registry-shard', chunk: 'head/snapshot/2=d' }
    assert.equal(judgeDeepMerge(facts(), result, chunks(), after).ok, true)
  })
  it('a moved base shard or frozen registry shard is RED', () => {
    for (const index of [0, 1]) {
      const after = chunks()
      after.chunks[index] = { ...after.chunks[index], chunk: `${after.chunks[index].documentId}/snapshot/9=z` }
      const verdict = judgeDeepMerge(facts(), result, chunks(), after)
      assert.equal(verdict.ok, false)
      assert.match(verdict.reason, /baseline chunk/)
    }
  })
  it('a lost edit of Paul, a missing object of Marie, the wrong conflict choice are RED', () => {
    const lostPaul = facts(); lostPaul.parentNames.p = 'P earlier'
    assert.match(judgeDeepMerge(lostPaul, result, chunks(), chunks()).reason, /Paul's edits were lost/)
    const missing = facts(); delete missing.parentNames.n2
    assert.match(judgeDeepMerge(missing, result, chunks(), chunks()).reason, /objects are not in the parent/)
    const wrong = facts(); wrong.parentNames.c = 'P'
    assert.match(judgeDeepMerge(wrong, result, chunks(), chunks()).reason, /Marie's choice/)
  })
  it('a snapshot not published, a snapshot holding the merge, a draft not merged are RED', () => {
    const pending = facts(); pending.snapshot.status = 'preparing'
    assert.equal(judgeDeepMerge(pending, result, chunks(), chunks()).ok, false)
    const postMerge = facts(); postMerge.snapshotNames = { c: 'M' }
    assert.equal(judgeDeepMerge(postMerge, result, chunks(), chunks()).ok, false)
    const leaked = facts(); leaked.snapshotNames = { c: 'P', n1: 'x' }
    assert.equal(judgeDeepMerge(leaked, result, chunks(), chunks()).ok, false)
    const active = facts(); active.draft.status = 'active'
    assert.equal(judgeDeepMerge(active, result, chunks(), chunks()).ok, false)
  })
  it('Marie diagram not the parent\'s, no edit of Paul, a lost rename, a snapshot that is not a version are RED', () => {
    const foreign = facts(); foreign.diagram = { doc_url: 'automerge:x', owner: 'draft' }
    assert.match(judgeDeepMerge(foreign, result, chunks(), chunks()).reason, /not the parent's/)
    assert.match(judgeDeepMerge(facts(), { ...result, paulFinals: {} }, chunks(), chunks()).reason, /Paul edited nothing/)
    const lostRename = facts(); lostRename.parentNames.r = 'old'
    assert.match(judgeDeepMerge(lostRename, result, chunks(), chunks()).reason, /rename of r/)
    const draftKind = facts(); draftKind.snapshot.kind = 'draft'
    assert.match(judgeDeepMerge(draftKind, result, chunks(), chunks()).reason, /the snapshot is/)
  })
  it('an empty baseline proves nothing and is RED', () => {
    const none = { chunks: [], documents: {} }
    assert.match(judgeDeepMerge(facts(), result, none, none).reason, /no base shard/)
  })
})

describe('judgeReport', () => {
  it('passes exactly the declared number of passed tests, nothing else', () => {
    assert.equal(judgeReport(stats({})).ok, true)
    assert.equal(judgeReport(stats({ expected: 4 }), 4).ok, true)
  })
  it('a SKIP is red — the defect this harness was written against', () => {
    const verdict = judgeReport(stats({ expected: 0, skipped: 1 }))
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /SKIPPED/)
  })
  it('a skip is red even beside a pass', () => {
    assert.equal(judgeReport(stats({ expected: 1, skipped: 1 })).ok, false)
  })
  it('a failure, a flaky retry, zero tests or too many tests are red', () => {
    assert.equal(judgeReport(stats({ expected: 0, unexpected: 1 })).ok, false)
    assert.equal(judgeReport(stats({ flaky: 1, expected: 0 })).ok, false)
    assert.equal(judgeReport(stats({ expected: 0 })).ok, false)
    assert.equal(judgeReport(stats({ expected: 2 })).ok, false)
    assert.equal(judgeReport(stats({ expected: 3 }), 4).ok, false)
  })
  it('no report, or a report without stats, is red (Playwright never reached its reporter)', () => {
    assert.equal(judgeReport(null).ok, false)
    assert.equal(judgeReport({}).ok, false)
    assert.equal(judgeReport({ stats: {} }).ok, false)
  })
  it('a report for ANOTHER spec is red (a stray E2E_SUMMARY_SPEC would run a different file)', () => {
    const spec = 'summary-workspace-diagram-visible.spec.ts'
    assert.equal(judgeReport({ ...stats({}), suites: [{ file: spec }] }, 1, spec).ok, true)
    assert.equal(judgeReport({ ...stats({}), suites: [{ file: 'smoke.spec.ts' }] }, 1, spec).ok, false)
    assert.equal(judgeReport({ ...stats({}), suites: [] }, 1, spec).ok, false)
    assert.equal(judgeReport({ ...stats({}), suites: [{ file: spec }, { file: 'other.spec.ts' }] }, 1, spec).ok, false)
  })
  it('reads the shape Playwright 1.x actually writes', () => {
    // The keys the JSON reporter emits (`stats.expected/skipped/unexpected/
    // flaky`), from a real report of this spec — not an invented shape.
    const real = {
      stats: { startTime: '2026-11-22T02:38:12.000Z', duration: 21000, expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
    }
    assert.equal(judgeReport(real).ok, true)
  })
})

describe('judgeServerFacts — the row CONTENT, against witnesses the projector does not write', () => {
  const created = { diagramId: 'd1', name: 'New Context diagram', type: 'context', creationStartedAt: '2026-11-21T10:00:00.000Z' }
  const good = () => ({
    rows: [{ org_id: 'org-paul', doc_url: 'automerge:docA', name: 'New Context diagram', type: 'context' }],
    carriers: [{ documentId: 'head1', kind: 'registry-shard', meta: { name: 'New Context diagram', type: 'context', docUrl: 'automerge:docA' } }],
    queue: { revision: 3, projected_revision: 3, projected_at: '2026-11-21T10:00:02.000Z' },
    diagramDoc: { stored: true, admittedAs: { kind: 'diagram', entityId: 'd1' } },
  })
  const judge = (mutate) => {
    const facts = good()
    mutate(facts)
    return judgeServerFacts(facts, created, 'org-paul')
  }
  it('the control is green', () => assert.equal(judge(() => {}).ok, true))
  it('N2 — an empty docUrl is red', () => assert.equal(judge((f) => { f.rows[0].doc_url = null }).ok, false))
  it('a docUrl other than the registry\'s is red', () => assert.equal(judge((f) => { f.rows[0].doc_url = 'automerge:other' }).ok, false))
  it('a docUrl that resolves to nothing stored is red', () => assert.equal(judge((f) => { f.diagramDoc.stored = false }).ok, false))
  it('a DiagramDoc admitted as something else is red', () => assert.equal(judge((f) => { f.diagramDoc.admittedAs = { kind: 'diagram', entityId: 'd2' } }).ok, false))
  it('N3 — a NULL org_id, or another org, is red', () => {
    assert.equal(judge((f) => { f.rows[0].org_id = null }).ok, false)
    assert.equal(judge((f) => { f.rows[0].org_id = 'org-x' }).ok, false)
    assert.equal(judgeServerFacts(good(), created, null).ok, false)
  })
  it('a wrong name or type is red', () => {
    assert.equal(judge((f) => { f.rows[0].name = 'x' }).ok, false)
    assert.equal(judge((f) => { f.carriers[0].meta.name = 'x' }).ok, false)
    assert.equal(judge((f) => { f.rows[0].type = 'container' }).ok, false)
  })
  it('no row, or two, is red', () => {
    assert.equal(judge((f) => { f.rows = [] }).ok, false)
    assert.equal(judge((f) => { f.rows.push(f.rows[0]) }).ok, false)
  })
  it('the queue row must be the CARRIER\'s: none, two or a frozen registry carrier is red', () => {
    assert.equal(judge((f) => { f.carriers = [] }).ok, false)
    assert.equal(judge((f) => { f.carriers.push({ ...f.carriers[0], documentId: 'head2' }) }).ok, false)
    assert.equal(judge((f) => { f.carriers[0].kind = 'registry' }).ok, false)
    assert.equal(judge((f) => { f.queue = null }).ok, false)
  })
  it('an unprojected or stale carrier queue row is red', () => {
    assert.equal(judge((f) => { f.queue.projected_revision = 2 }).ok, false)
    assert.equal(judge((f) => { f.queue.revision = 0; f.queue.projected_revision = 0 }).ok, false)
    assert.equal(judge((f) => { f.queue.projected_at = '2026-11-21T09:00:00.000Z' }).ok, false)
    assert.equal(judge((f) => { f.queue.projected_at = null }).ok, false)
  })
})

describe('judgeObjectFacts — the summary-workspace boot work: Paul\'s rename, judged on the row\'s CONTENT', () => {
  const renamed = { id: 'o1', previousName: 'Carrier API', name: 'T-SUM-0b renamed 1', renameStartedAt: '2026-11-22T10:00:00.000Z' }
  const good = () => ({
    rows: [{ org_id: 'org-paul', name: 'T-SUM-0b renamed 1', data_name: 'T-SUM-0b renamed 1' }],
    carriers: [{ documentId: 'old', name: 'Carrier API' }, { documentId: 'head', name: 'T-SUM-0b renamed 1' }],
    holders: [{ documentId: 'head', name: 'T-SUM-0b renamed 1' }],
    queue: { revision: 3, projected_revision: 3, projected_at: '2026-11-22T10:00:01.000Z' },
    rotations: [{ old_document_id: 'old', new_document_id: 'head', status: 'published', published_at: '2026-11-22T09:59:00.000Z' }],
  })
  const judge = (mutate) => {
    const facts = good()
    mutate(facts)
    return judgeObjectFacts(facts, renamed, 'org-paul')
  }
  it('the control is green', () => assert.equal(judge(() => {}).ok, true))
  it('THE DEFECT — the row still under the old name, the head holding the new one, is red', () => {
    const verdict = judge((f) => { f.rows[0].name = 'Carrier API'; f.rows[0].data_name = 'Carrier API' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /never projected/)
  })
  it('the JSON name and the column are both judged', () => {
    assert.equal(judge((f) => { f.rows[0].data_name = 'Carrier API' }).ok, false)
    assert.equal(judge((f) => { f.rows[0].name = 'Carrier API' }).ok, false)
  })
  it('a NULL org_id, another org, or no expected org is red', () => {
    assert.equal(judge((f) => { f.rows[0].org_id = null }).ok, false)
    assert.equal(judge((f) => { f.rows[0].org_id = 'org-x' }).ok, false)
    assert.equal(judgeObjectFacts(good(), renamed, null).ok, false)
  })
  it('no row, or two, is red', () => {
    assert.equal(judge((f) => { f.rows = [] }).ok, false)
    assert.equal(judge((f) => { f.rows.push(f.rows[0]) }).ok, false)
  })
  it('the new name must be durable in exactly ONE admitted head (else the write never reached the server)', () => {
    assert.equal(judge((f) => { f.holders = [] }).ok, false)
    assert.equal(judge((f) => { f.holders.push({ documentId: 'other', name: renamed.name }) }).ok, false)
  })
  it('the holder\'s queue row must exist, be projected, and after the rename', () => {
    assert.equal(judge((f) => { f.queue = null }).ok, false)
    assert.equal(judge((f) => { f.queue.projected_revision = 0 }).ok, false)
    assert.equal(judge((f) => { f.queue.revision = 0; f.queue.projected_revision = 0 }).ok, false)
    assert.equal(judge((f) => { f.queue.projected_at = '2026-11-22T09:00:00.000Z' }).ok, false)
    assert.equal(judge((f) => { f.queue.projected_at = null }).ok, false)
  })
  it('a run whose holder is not a head a rotation published BEFORE the rename exercises nothing: red', () => {
    assert.equal(judge((f) => { f.rotations = [] }).ok, false)
    assert.equal(judge((f) => { f.rotations[0].published_at = '2026-11-22T10:00:05.000Z' }).ok, false)
    assert.equal(judge((f) => { f.rotations[0].status = 'admitted' }).ok, false)
    assert.equal(judge((f) => { f.rotations[0].new_document_id = 'elsewhere' }).ok, false)
  })
  it('a spec that never wrote the rename is red', () => {
    assert.equal(judgeObjectFacts(good(), null, 'org-paul').ok, false)
    assert.equal(judgeObjectFacts(good(), { ...renamed, name: '' }, 'org-paul').ok, false)
  })
})

describe('isProvisioningBootRefusal — the ONE retried dev-login failure', () => {
  it('matches the boot refusal when it is the last dev-login error', () => {
    assert.equal(isProvisioningBootRefusal('POST /api/auth/dev-login error: Error: provisioning unavailable: Automerge repo not ready (booting)\n'), true)
  })
  it('does not match any other dev-login error, nor a boot refusal followed by another error', () => {
    assert.equal(isProvisioningBootRefusal('POST /api/auth/dev-login error: error: relation "users" does not exist\n'), false)
    assert.equal(isProvisioningBootRefusal(
      'POST /api/auth/dev-login error: Error: provisioning unavailable: Automerge repo not ready (booting)\n'
      + 'POST /api/auth/dev-login error: Error: boom\n'), false)
    assert.equal(isProvisioningBootRefusal(''), false)
  })
})

describe('parseArgs', () => {
  it('defaults to the visibility suite, both arms', () => {
    assert.deepEqual(parseArgs([]), { suite: 'visibility', arm: 'both', client: 'both', stackOnly: false, help: false, playwright: [] })
  })
  it('refuses an unknown argument or arm instead of running something else', () => {
    assert.ok('error' in parseArgs(['--arms=fixture']))
    assert.ok('error' in parseArgs(['--arm=all']))
    assert.ok('error' in parseArgs(['--suite=everything']))
  })
  it('passes what follows -- to Playwright', () => {
    assert.deepEqual(parseArgs(['--arm=fixture', '--', '--headed']).playwright, ['--headed'])
  })
})

describe('the harness is wired where it claims to be', () => {
  const ciLocal = readFileSync(path.join(ROOT, 'scripts', 'ci-local.mjs'), 'utf8')
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  it('`npm run e2e:summary-visibility` runs this script and nothing else', () => {
    assert.equal(pkg.scripts['e2e:summary-visibility'], 'node scripts/e2e-summary-visibility.mjs')
  })
  it('ci-local runs it by default (not behind a flag) and counts its status', () => {
    assert.match(ciLocal, /runStreamed\('npm', \['run', '--silent', 'e2e:summary-visibility'\]/)
    assert.doesNotMatch(ciLocal, /if \(args\.[a-z]+\) \{\n[^}]*e2e:summary-visibility/)
    assert.match(ciLocal, /summaryVisibility\.status !== 0/)
  })
  it('the harness pairs every visibility arm with its SQL post-check', () => {
    const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
    assert.match(harness, /const serverOk = await postCheck\(label, target, env\.E2E_SUMMARY_CREATED_FILE\)/)
    assert.match(harness, /return browserOk && serverOk/)
  })
  it('the deep-draft-merge suite judges the server half and counts it', () => {
    const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
    assert.match(harness, /judgeDeepMerge\(await gatherDeepMergeFacts\(check, fixture, result\), result, before, after\)/)
    assert.match(harness, /verdicts\.push\(verdict\.ok\)/)
  })
  it('the post-check judges the object rename too, and needs both verdicts', () => {
    const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
    assert.match(harness, /objectVerdict = judgeObjectFacts\(facts, created\.object, paulOrgId\)/)
    assert.match(harness, /return verdict\.ok && objectVerdict\.ok/)
  })
})

describe('judgeBornFacts', () => {
  const result = {
    born: { landscapeId: 'B', versionId: 'BV' },
    big: { landscapeId: 'G', versionId: 'GV' },
    refusedName: 'refused',
    diagramIds: ['d1', 'd2'],
    objects: { o1: 'Online', o2: 'Offline' },
  }
  const facts = (over = {}) => ({
    staticSource: 'promoted',
    births: [{ actor: 'paul', target: 'B/BV', detail: { outcome: 'applied', queued: true, runs: 1, elapsedMs: 15_000 }, at: new Date() }],
    birthRequest: { state: 'applied', runs: 1 },
    doors: [
      { action: 'platform.demote-summary', actor: 'paul', via: 'route' },
      { action: 'platform.promote-summary', actor: 'paul', via: 'route' },
    ],
    paulUserId: 'paul',
    refusedLandscapes: 0,
    bigStaticSource: null,
    diagramIds: ['d1', 'd2'],
    objectNames: { o1: 'Online', o2: 'Offline' },
    ...over,
  })
  it('is green on the facts of a correct run', () => {
    assert.equal(judgeBornFacts(facts(), result).ok, true)
  })
  it('is red on every way the run can be wrong', () => {
    const red = (over, pattern) => {
      const verdict = judgeBornFacts(facts(over), result)
      assert.equal(verdict.ok, false, JSON.stringify(over))
      assert.match(verdict.reason, pattern)
    }
    red({ staticSource: null }, /not promoted/)
    red({ births: [] }, /0 audit line/)
    red({ births: [{ actor: 'marie', target: 'B/BV', detail: { outcome: 'applied' }, at: new Date() }] }, /not Paul/)
    red({ paulUserId: null }, /not Paul/)
    red({ births: [{ actor: 'paul', target: 'B/BV', detail: { outcome: 'refused' }, at: new Date() }] }, /not applied/)
    red({ births: [{ actor: 'paul', target: 'B/BV', detail: { outcome: 'applied', queued: true }, at: null }] }, /no time/)
    red({ births: [{ actor: 'paul', target: 'B/BV', detail: { outcome: 'applied' }, at: new Date() }] }, /queued/)
    red({ birthRequest: null }, /birth request is missing/)
    red({ birthRequest: { state: 'pending', runs: 1 } }, /birth request is pending/)
    red({ births: [...facts().births, { actor: 'marie', target: 'X/Y', detail: { outcome: 'refused' }, at: new Date() }] }, /must write none/)
    red({ refusedLandscapes: 1 }, /created 1 landscape/)
    red({ bigStaticSource: 'promoted' }, /recommendation was applied/)
    red({ diagramIds: ['d1'] }, /not in ro_diagrams/)
    red({ objectNames: { o1: 'Online', o2: 'stale' } }, /not in ro_objects/)
    red({ doors: [] }, /operator doors/)
    red({ doors: [{ action: 'platform.demote-summary', actor: 'paul', via: 'route' }] }, /operator doors/)
    red({ doors: [{ action: 'platform.demote-summary', actor: 'paul', via: 'route' }, { action: 'platform.promote-summary', actor: 'paul', via: 'operator-script' }] }, /operator doors/)
    red({ doors: [{ action: 'platform.demote-summary', actor: 'paul', via: 'route' }, { action: 'platform.promote-summary', actor: 'paul', via: 'route' }, { action: 'platform.promote-summary', actor: 'paul', via: 'route' }] }, /operator doors/)
  })
  it('refuses a run that recorded no write', () => {
    const empty = { ...result, diagramIds: [], objects: {} }
    assert.equal(judgeBornFacts(facts({ diagramIds: [], objectNames: {} }), empty).ok, false)
  })
  it('accepts --suite=born and is wired with its post-check', () => {
    assert.equal(parseArgs(['--suite=born']).suite, 'born')
    const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
    assert.match(harness, /judgeBornFacts\(await gatherBornFacts\(check, result, paul\.body\.user\.id\), result\)/)
    assert.match(harness, /E2E_SUMMARY_SPEC: 'summary-born-workspace\.spec\.ts'/)
    // The born server verdict is what is counted, not a constant.
    const bornCheck = harness.indexOf('born server check')
    assert.ok(bornCheck > 0, 'the born branch logs its server check')
    assert.match(harness.slice(bornCheck, bornCheck + 200), /\n\s*verdicts\.push\(verdict\.ok\)/)
    assert.match(harness, /const BORN_TESTS = 4\n/)
  })
})

describe('the offline-copy suite (the complete offline copy exit (3))', () => {
  const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
  it('is accepted and runs its own spec, with the server control', () => {
    assert.equal(parseArgs(['--suite=offline-copy']).suite, 'offline-copy')
    assert.match(USAGE, /\|born\|offline-copy\|/)
    assert.match(harness, /E2E_SUMMARY_SPEC: 'summary-offline-copy\.spec\.ts'/)
    const branch = harness.slice(harness.indexOf("args.suite === 'offline-copy') {\n      // The complete offline copy"))
    assert.match(branch.slice(0, 1_200), /E2E_SERVER_CONTROL: controlUrl/)
    assert.match(branch.slice(0, 1_200), /\}, 1\)\)/)
  })
  it('seeds the 10 000-diagram profile, never the 40-diagram smoke one', () => {
    assert.match(harness, /const profileName = args\.suite === 'offline-copy' \? 'offline' : 'smoke'/)
    assert.match(harness, /'--profile', profileName,/)
    // The seed branch itself must be entered for this suite (QA lens E1).
    const seedCall = harness.indexOf("'scripts/seed-performance.ts'")
    const seedIf = harness.lastIndexOf('if (', harness.lastIndexOf("stopAndWait(server, 'server')", seedCall))
    assert.match(harness.slice(seedIf, harness.indexOf('\n', seedIf)), /args\.suite === 'offline-copy'/)
  })
  it('hands the spec the fixture and the database it judges the server half with (QA lens E2)', () => {
    const start = harness.indexOf("args.suite === 'offline-copy') {\n      // The complete offline copy")
    const branch = harness.slice(start, harness.indexOf('} else if', start + 10))
    for (const env of ['E2E_SUMMARY_LANDSCAPE: fixture.landscapeId', 'E2E_SUMMARY_VERSION: fixture.versionId', 'DATABASE_URL,', 'E2E_SERVER_CONTROL: controlUrl', 'E2E_DEV_EMAIL: PAUL', 'E2E_COLD_EMAIL: MARIE']) {
      assert.ok(branch.includes(env), `the offline-copy branch does not pass ${env}`)
    }
  })
  it('opens the control endpoint the spec stops the server through', () => {
    assert.match(harness, /const CONTROL_SUITES = \[[^\]]*'version-copy', 'offline-copy', 'ledger-ref'\]/)
    assert.match(harness, /if \(CONTROL_SUITES\.includes\(args\.suite\)\) \{\n\s*const running/)
  })
})

describe('the ledger-ref suite (the durability-journal namespace fix exit (2))', () => {
  const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
  it('is accepted, listed last in the usage, and runs its own spec with its two cases counted', () => {
    assert.equal(parseArgs(['--suite=ledger-ref']).suite, 'ledger-ref')
    assert.match(USAGE, /\|offline-copy\|ledger-ref\]/)
    assert.match(harness, /const LEDGER_REF_TESTS = 2\n/)
    const start = harness.indexOf("} else if (args.suite === 'ledger-ref') {")
    assert.ok(start > 0, 'the ledger-ref branch runs no spec')
    const branch = harness.slice(start, harness.indexOf('} else if', start + 10))
    for (const env of [
      "E2E_SUMMARY_SPEC: 'ledger-ref-namespace.spec.ts'",
      'E2E_LEDGER_REF_WORKSPACES: JSON.stringify({ target: offlineWorkspaces.target, other: offlineWorkspaces.other })',
      'E2E_SERVER_CONTROL: controlUrl',
      'DATABASE_URL,',
      '}, LEDGER_REF_TESTS))',
    ]) {
      assert.ok(branch.includes(env), `the ledger-ref branch does not pass ${env}`)
    }
  })
  it('seeds the two ordinary landscapes the spec enters the debt through', () => {
    const seed = harness.indexOf("if (args.suite === 'ledger-ref') {")
    assert.ok(seed > 0, 'the ledger-ref suite seeds nothing')
    const body = harness.slice(seed, harness.indexOf('\n      }\n', seed))
    assert.match(body, /offlineWorkspaces\.target = await seedOrdinaryLandscape\(db, paul\)/)
    assert.match(body, /offlineWorkspaces\.other = await seedOrdinaryLandscape\(db, paul\)/)
  })
})

describe('the seed-written suite', () => {
  const harness = readFileSync(path.join(ROOT, 'scripts', 'e2e-summary-visibility.mjs'), 'utf8')
  it('is accepted, runs its own spec with its twelve tests counted, and may compact both versions', () => {
    assert.equal(parseArgs(['--suite=seed-written']).suite, 'seed-written')
    assert.match(harness, /const SEED_WRITTEN_TESTS = 12\n/)
    const start = harness.indexOf("} else if (args.suite === 'seed-written') {")
    const branch = harness.slice(start, harness.indexOf('} else if', start + 10))
    assert.ok(branch.includes("E2E_SUMMARY_SPEC: 'seed-written-fields.spec.ts'") && branch.includes('}, SEED_WRITTEN_TESTS))'))
    assert.ok(harness.includes('`${ws.landscapeId}/${ws.versionId}`, `${ws.landscapeId}/${ws.nextVersionId}`'))
  })
})

describe('two runs on one machine do not share a server', () => {
  const listenOn = (host) => new Promise((resolve, reject) => {
    const server = http.createServer((_request, response) => response.end('{"status":"ready","cellId":null}'))
    server.once('error', reject)
    server.listen(0, host, () => resolve(server))
  })
  const free = { findFree: async () => [21_000, 21_001, 21_002, 21_003], isFree: async () => true }

  const offline = { suite: 'offline', client: 'both' }
  const visibility = { suite: 'visibility', client: 'both' }

  it('a held port is not free, whichever address holds it; a released one is', async () => {
    for (const host of [undefined, '127.0.0.1']) {
      const server = await listenOn(host)
      const { port } = server.address()
      assert.equal(await isPortFree(port), false, `held on ${host}`)
      await new Promise((resolve) => server.close(resolve))
      assert.equal(await isPortFree(port), true, `released on ${host}`)
    }
  })
  it('skips a run of ports with one held, stays in the range, and gives up loudly', async () => {
    const places = [0, 0.5]
    const ports = await findFreePorts(2, { random: () => places.shift(), isFree: async (port) => port !== PORT_RANGE.from + 1 })
    assert.equal(ports[1], ports[0] + 1)
    assert.ok(ports[0] > PORT_RANGE.from + 1)
    assert.equal((await findFreePorts(4, { random: () => 0.999999, isFree: async () => true })).at(-1), PORT_RANGE.to)
    await assert.rejects(findFreePorts(2, { attempts: 3, isFree: async () => false }), /no 2 consecutive free ports/)
  })
  it('takes free ports by default and keeps the ones the environment names', async () => {
    assert.deepEqual(await choosePorts({}, offline, free), { server: '21000', vite: '21001', vite2: '21002', control: '21003' })
    assert.deepEqual(
      await choosePorts({ SUMMARY_E2E_SERVER_PORT: '3587', SUMMARY_E2E_VITE_PORT: '5587', SUMMARY_E2E_CONTROL_PORT: '3589' }, offline, free),
      { server: '3587', vite: '5587', vite2: '5588', control: '3589' },
    )
  })
  it('refuses a named port that is held, not a port, or used twice', async () => {
    const held = { ...free, isFree: async (port) => port !== 5588 }
    assert.match((await choosePorts({ SUMMARY_E2E_VITE_PORT: '5587' }, offline, held)).error, /port 5588 \(vite2\) is already in use/)
    assert.match((await choosePorts({ SUMMARY_E2E_SERVER_PORT: 'abc' }, visibility, free)).error, /"abc" is not a port number/)
    assert.match((await choosePorts({ SUMMARY_E2E_SERVER_PORT: '5588', SUMMARY_E2E_VITE_PORT: '5587' }, offline, free)).error, /two roles share one port/)
  })
  it('leaves alone a port this suite does not open', async () => {
    const env = { SUMMARY_E2E_SERVER_PORT: '5588', SUMMARY_E2E_VITE_PORT: '5587', SUMMARY_E2E_CONTROL_PORT: '3589' }
    const heldControl = { ...free, isFree: async (port) => port !== 3589 }
    assert.equal((await choosePorts(env, visibility, heldControl)).server, '5588')
    assert.match((await choosePorts(env, { suite: 'switch-down', client: 'both' }, heldControl)).error, /port 3589 \(control\) is already in use/)
  })
  it('accepts ready only from the server it started', () => {
    assert.equal(readyAnswer(200, { cellId: 'mine' }, 'mine', 'u'), true)
    assert.equal(readyAnswer(503, { cellId: 'mine' }, 'mine', 'u'), false)
    assert.equal(readyAnswer(200, null, 'mine', 'u'), false)
    for (const cellId of ['other', null]) assert.throws(() => readyAnswer(200, { cellId }, 'mine', 'u'), ForeignServerError)
  })
  it('the script itself exits 2 on a held port, before it touches the database', async () => {
    const server = await listenOn(undefined)
    const { port } = server.address()
    try {
      const run = await new Promise((resolve) => {
        execFile(process.execPath, ['scripts/e2e-summary-visibility.mjs'], {
          cwd: ROOT, timeout: 20_000,
          // Port 1 answers nothing: reaching the database would be exit 1.
          env: { ...process.env, TEST_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', SUMMARY_E2E_ADMIN_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', SUMMARY_E2E_SERVER_PORT: String(port) },
        }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }))
      })
      assert.match(run.stderr, new RegExp(`VOID: port ${port} \\(server\\) is already in use`))
      assert.equal(run.code, 2)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
  it('ci-local gives the fire drill free ports of its own', () => {
    const ciLocal = readFileSync(path.join(ROOT, 'scripts', 'ci-local.mjs'), 'utf8')
    assert.match(ciLocal, /EVICTION_DRILL_PORT_BASE \|\| String\(\(await findFreePorts\(2\)\)\[0\]\)/)
    assert.match(ciLocal, /env: \{ \.\.\.env, EVICTION_DRILL_PORT_BASE: drillPort \}/)
  })
})
