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
 * the server-owned registry on a REAL stack, under two
 * concurrent writers, an outage and forced head rotations.
 *
 * Per arm — a PROMOTED ordinary workspace and a performance FIXTURE — two
 * Chromium profiles, Paul and Marie, each create 50 diagrams through the
 * interface, concurrently:
 *
 *   phase 1  20 each, server up;
 *   phase 2  the SERVER STOPS; 10 each, created against no server (journal,
 *            local inbox), then the server STARTS and they replay;
 *   phase 3  20 each, server up.
 *
 * The server runs with a low `AM_REGISTRY_HEAD_CEILING` (the harness sets it,
 * 25), so the registry head is ROTATED by the server while the creations run:
 * the 100 creations cross the ceiling several times, the rotations land in the
 * middle of the writes, never before or after them alone.
 *
 * Oracles, every one required:
 *  - a THIRD, cold profile sees exactly 100 cards of the run (the Diagrams
 *    page, searched by the run's tag, every card collected through scrolling
 *    and "load more"), each answered by `/api/model/diagrams/page`;
 *  - `ro_diagrams` gained exactly 100 rows of the run, 100 distinct ids, each
 *    with the name it was given (required, polled while the
 *    DiagramDoc projections land), and the editor's name field never fell
 *    back after a fill;
 *  - the fold ledger names exactly one head per id, and no id is listed by
 *    two registry heads (nothing doubled);
 *  - at least one registry-head rotation was PUBLISHED between the first and
 *    the last creation of the arm.
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=registry-concurrency`
 * (it gives the spec both workspaces, the database and the server control).
 * Without them it fails; it never skips.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { waitForWorkspaceProjected, syncBar } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const API_BASE = process.env.E2E_BOOT_API ?? 'http://localhost:3587'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''
const OBSERVATIONS = process.env.E2E_CONCURRENCY_OBSERVATIONS ?? null
const WORKSPACES = JSON.parse(process.env.E2E_CONCURRENCY_WORKSPACES ?? '{}') as { fixture?: Workspace; ordinary?: Workspace }
/** Per writer: phase 1 (up), phase 2 (server down), phase 3 (up). */
const PHASES = [20, 10, 20] as const
const PER_WRITER = PHASES.reduce((sum, count) => sum + count, 0)
const WRITERS = 2
const EXPECTED = PER_WRITER * WRITERS
/** The server's AM_REGISTRY_HEAD_CEILING for this suite: the harness's
 * `REGISTRY_CONCURRENCY_CEILING` (scripts/e2e-summary-visibility.mjs), which
 * passes it as `E2E_REGISTRY_HEAD_CEILING`; checked equal, never parsed. */
const REGISTRY_CEILING = 25

interface Workspace { landscapeId: string; versionId: string }
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => { currentDiagramId: string | null } }
}
type Pg = { Client: new (options: { connectionString: string }) => {
  connect(): Promise<void>; end(): Promise<void>
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>
} }
const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as Pg

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

async function sql<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  try {
    return (await client.query(text, values)).rows as T[]
  } finally {
    await client.end()
  }
}

async function serverControl(action: 'stop' | 'start'): Promise<Record<string, unknown>> {
  const response = await fetch(`${CONTROL}/server/${action}`, { method: 'POST' })
  const body = await response.json() as Record<string, unknown>
  if (!response.ok || body.ok !== true) throw new Error(`server ${action}: ${response.status} ${JSON.stringify(body)}`)
  return body
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const field = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    field.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await field.fill(email)
    await field.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function booted(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state?.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
}

const contract = (page: Page) => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null).catch(() => null)

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) return
    await page.waitForTimeout(300)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

async function profile(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  const page = await context.newPage()
  await page.addInitScript(() => {
    localStorage.removeItem('maplespire:bootFromServer')
    localStorage.removeItem('maplespire:serverReadModel')
    localStorage.removeItem('maplespire:modelPaging')
  })
  await signIn(page, email)
  return { context, page }
}

async function enterSummary(page: Page, ws: Workspace): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
  await booted(page)
  await expect.poll(() => contract(page), { timeout: 90_000, message: 'the arm is not on the summary contract: VOID' }).toBe(true)
}

const routeDiagram = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

/** One creation through the interface, then its name. */
async function createDiagram(page: Page, name: string): Promise<string> {
  const before = routeDiagram(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const id = routeDiagram(page)!
  // The editor must be ON the new diagram before its name is typed (measured,
  // first run: a fill that landed before the store switched was reset to the
  // default name).
  await page.waitForFunction((wanted) => (window as ProbeWindow).__modelStore?.getState().currentDiagramId === wanted, id, { timeout: 30_000 })
  const field = page.getByTestId('diagram-name')
  let held = false
  let fills = 0
  for (let attempt = 0; attempt < 3 && !held; attempt += 1) {
    fills += 1
    await field.fill(name)
    await field.press('Enter').catch(() => {})
    await field.blur().catch(() => {})
    held = await expect(field).toHaveValue(name, { timeout: 4_000 }).then(() => true, () => false)
  }
  // the owed DiagramDoc edits work (3): the editor's name field never falls back to the default
  // (measured, the server-owned registry runs 1 and 4: it did after several fills). A field that needed a second fill is a
  // revert too; it is recorded and judged at the end of the arm.
  if (fills > 1) {
    const event = { diagramId: id, typed: name, fills, held, shown: await field.inputValue().catch(() => null) }
    reverted.push(event)
    observe({ event: 'rename-reverted', ...event })
  }
  return id
}

/** Every rename the editor reverted in this worker (`createDiagram`). */
const reverted: Array<Record<string, unknown>> = []

/** the owed DiagramDoc edits work (3), the field's source between two fills: the page's store. A
 * diagram whose name the store held as typed (not a default "New … diagram")
 * and then showed as a default again is recorded in the page, whenever it
 * happens — the fill check above only sees the moment it looks. */
async function watchNameReverts(page: Page): Promise<void> {
  await page.evaluate(() => {
    type Store = { getState: () => { diagrams: Array<{ id: string; name: string }> }; subscribe: (listener: (state: { diagrams: Array<{ id: string; name: string }> }) => void) => () => void }
    const target = window as unknown as { __modelStore?: Store; __nameReverts?: Array<{ id: string; from: string; to: string }> }
    if (!target.__modelStore || target.__nameReverts) return
    const reverts: Array<{ id: string; from: string; to: string; at: string }> = []
    target.__nameReverts = reverts
    const isDefault = (name: string) => /^New .* diagram$/.test(name)
    const typed = new Map<string, string>()
    const showingDefault = new Set<string>()
    const note = (state: { diagrams: Array<{ id: string; name: string }> }) => {
      for (const diagram of state.diagrams) {
        const before = typed.get(diagram.id)
        if (!isDefault(diagram.name)) {
          typed.set(diagram.id, diagram.name)
          showingDefault.delete(diagram.id)
        } else if (before !== undefined && !showingDefault.has(diagram.id)) {
          // One record per fall-back, not one per store update while it lasts.
          showingDefault.add(diagram.id)
          reverts.push({ id: diagram.id, from: before, to: diagram.name, at: new Date().toISOString() })
        }
      }
    }
    note(target.__modelStore.getState())
    target.__modelStore.subscribe(note)
  })
}

const nameReverts = (page: Page) => page.evaluate(() => (window as unknown as { __nameReverts?: unknown[] }).__nameReverts ?? null)

async function writerPhase(page: Page, who: string, tag: string, phase: number, count: number, created: Map<string, string>): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const name = `${tag} ${who} p${phase} ${String(index).padStart(2, '0')}`
    const id = await createDiagram(page, name)
    expect(created.has(id), `${who}: creation ${name} landed on an id already used (${id})`).toBe(false)
    created.set(id, name)
  }
}

/** The PROMOTED arm's preamble: a user opens the ordinary workspace (so its
 * read model is resident), leaves, and the operator promotes it. */
async function promote(browser: Browser, ws: Workspace): Promise<void> {
  const visit = await profile(browser, PAUL)
  try {
    await visit.page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
    await booted(visit.page)
    await waitForWorkspaceProjected(visit.page, ws)
    expect(await contract(visit.page), 'the promoted arm must START ordinary').toBe(false)
  } finally {
    await visit.context.close()
  }
  const admin = await profile(browser, PAUL)
  try {
    await admin.page.goto('about:blank')
    let status = 0
    let body: { blockers?: Array<{ code: string }> } = {}
    const transient = new Set(['read-model-not-caught-up', 'peers-connected'])
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await admin.context.request.post(`${API_BASE}/api/platform/workspace/promote-summary`, {
        data: { ...ws, apply: true }, timeout: 180_000,
      })
      status = response.status()
      body = await response.json().catch(() => ({}))
      const codes = (body.blockers ?? []).map((blocker) => blocker.code)
      if (status !== 409 || codes.length === 0 || !codes.every((code) => transient.has(code))) break
      await new Promise((resolve) => setTimeout(resolve, 3_000))
    }
    expect(status, `promotion: ${JSON.stringify(body)}`).toBe(200)
  } finally {
    await admin.context.close()
  }
}

/** Every card the cold profile's Diagrams page shows, the whole list (not a
 * search: a card is judged by its id, its name is a separate observation),
 * the virtual grid scrolled to its end, "load more" pressed until the server
 * says there is no more. */
async function collectCards(page: Page): Promise<{ cards: Set<string>; serverListed: Set<string> }> {
  const serverListed = new Set<string>()
  page.on('response', (response) => {
    if (!response.url().includes('/api/model/diagrams/page') || !response.ok()) return
    void response.json().then((body: { items?: Array<{ id?: string }> }) => {
      for (const item of body.items ?? []) if (item.id) serverListed.add(item.id)
    }).catch(() => {})
  })
  await openNav(page, 'nav-diagrams')
  await page.getByTestId('nav-diagrams').click({ timeout: 30_000 })
  const search = page.getByTestId('diagrams-search')
  await expect(search).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-testid^="diagram-card-"]').first().waitFor({ state: 'visible', timeout: 90_000 })
  const cards = new Set<string>()
  // The grid is VIRTUAL (only the rows in view are in the DOM), paged by the
  // server (60 per page, "Load more") and ordered by NAME, so a loaded page
  // inserts cards ABOVE the scroll position too (measured, runs 3-4: a
  // downward-only sweep saw 60-63 of 103). So: full sweeps from the top of
  // the list's scroll panel (`DiagramsListView`, `diagramScrollRef`) to its
  // bottom, "Load more" pressed at the bottom, until one whole sweep finds no
  // new card and nothing more to load.
  const collect = async () => {
    const ids = await page.locator('[data-testid^="diagram-card-"]').evaluateAll((nodes) => nodes.map((node) => (
      (node.getAttribute('data-testid') ?? '').replace(/^diagram-card-/, '')
    )))
    for (const id of ids) if (id) cards.add(id)
  }
  const scroll = (to: 'top' | 'down') => page.evaluate((where) => {
    const card = document.querySelector('[data-testid^="diagram-card-"]')
    const scroller = (card?.closest('.overflow-auto') ?? document.scrollingElement) as HTMLElement | null
    if (!scroller) return true
    if (where === 'top') {
      scroller.scrollTop = 0
      return false
    }
    const before = scroller.scrollTop
    scroller.scrollTop += Math.max(200, Math.floor((scroller.clientHeight || 600) * 0.6))
    return scroller.scrollTop === before
  }, to)
  for (let sweep = 0; sweep < 20; sweep += 1) {
    const before = cards.size
    await scroll('top')
    await page.waitForTimeout(250)
    for (let step = 0; step < 200; step += 1) {
      await collect()
      const atBottom = await scroll('down')
      await page.waitForTimeout(150)
      if (atBottom) break
    }
    await collect()
    const loadMore = page.getByRole('button', { name: /load more/i })
    const more = await loadMore.isVisible().catch(() => false)
    if (more) {
      await loadMore.scrollIntoViewIfNeeded().catch(() => {})
      await loadMore.click().catch(() => {})
      await page.waitForTimeout(800)
    }
    if (!more && cards.size === before) break
  }
  await page.screenshot({ path: test.info().outputPath('cold-profile-cards.png') })
  return { cards, serverListed }
}

function requireStack(): { fixture: Workspace; ordinary: Workspace } {
  const { fixture, ordinary } = WORKSPACES
  if (process.env.E2E_REGISTRY_HEAD_CEILING !== String(REGISTRY_CEILING)) {
    throw new Error(`the server's registry head ceiling (E2E_REGISTRY_HEAD_CEILING=${process.env.E2E_REGISTRY_HEAD_CEILING ?? ''}) `
      + `is not the ${REGISTRY_CEILING} this spec's rotation oracle is written for`)
  }
  if (!fixture || !ordinary || !DATABASE_URL || !CONTROL) {
    throw new Error('E2E_CONCURRENCY_WORKSPACES, DATABASE_URL and E2E_SERVER_CONTROL are required: '
      + 'run it through `node scripts/e2e-summary-visibility.mjs --suite=registry-concurrency`')
  }
  return { fixture, ordinary }
}

test.afterEach(async () => {
  await serverControl('start').catch(() => undefined)
})

for (const arm of ['fixture', 'promoted'] as const) {
  test(`exit (6), ${arm}: Paul and Marie create ${PER_WRITER} diagrams each, ${PHASES[1]} of them with the server down, across forced head rotations`, async ({ browser }) => {
    test.setTimeout(1_500_000)
    const stack = requireStack()
    const ws = arm === 'fixture' ? stack.fixture : stack.ordinary
    if (arm === 'promoted') await promote(browser, ws)
    const tag = `D6${arm[0]}${Date.now().toString(36)}`
    const rowsBefore = Number((await sql<{ n: string }>(
      'SELECT count(*) AS n FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2', [ws.landscapeId, ws.versionId],
    ))[0].n)

    const paul = await profile(browser, PAUL)
    const marie = await profile(browser, MARIE)
    const created = { paul: new Map<string, string>(), marie: new Map<string, string>() }
    try {
      await Promise.all([enterSummary(paul.page, ws), enterSummary(marie.page, ws)])
      await Promise.all([watchNameReverts(paul.page), watchNameReverts(marie.page)])
      const startedAt = new Date()
      observe({ arm, event: 'start', tag, rowsBefore })

      await Promise.all([
        writerPhase(paul.page, 'paul', tag, 1, PHASES[0], created.paul),
        writerPhase(marie.page, 'marie', tag, 1, PHASES[0], created.marie),
      ])
      const stop = await serverControl('stop')
      observe({ arm, event: 'server-stopped', stop })
      await Promise.all([
        writerPhase(paul.page, 'paul', tag, 2, PHASES[1], created.paul),
        writerPhase(marie.page, 'marie', tag, 2, PHASES[1], created.marie),
      ])
      const start = await serverControl('start')
      observe({ arm, event: 'server-started', start })
      await Promise.all([
        writerPhase(paul.page, 'paul', tag, 3, PHASES[2], created.paul),
        writerPhase(marie.page, 'marie', tag, 3, PHASES[2], created.marie),
      ])
      const endedAt = new Date()
      const all = new Map([...created.paul, ...created.marie])
      expect(all.size, 'the two writers created distinct ids').toBe(EXPECTED)

      // The writers stay open (their journals replay, their inboxes sync)
      // until the server holds every row of the run. Judged by ID: the name a
      // row shows is a second fact, observed below (measured, run 2: a rename
      // typed right after the creation reached the registry head but not
      // always the DiagramDoc, whose projection then wrote the default name).
      const ids = [...all.keys()]
      const rowsOfRun = async () => sql<{ id: string; name: string }>(
        `SELECT id, data->>'name' AS name FROM ro_diagrams
          WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`,
        [ws.landscapeId, ws.versionId, ids],
      )
      await expect.poll(async () => (await rowsOfRun()).length, {
        timeout: 300_000, intervals: [2_000],
        message: `ro_diagrams never held the ${EXPECTED} rows of the run`,
      }).toBeGreaterThanOrEqual(EXPECTED)
      const statuses = await Promise.all([paul.page, marie.page].map((page) => syncBar(page).getAttribute('data-status').catch(() => null)))
      observe({ arm, event: 'converged', statuses })

      // ── ro_diagrams: exactly the run, once each, with its names ──────────
      const rows = await rowsOfRun()
      const rowsAfter = Number((await sql<{ n: string }>(
        'SELECT count(*) AS n FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2', [ws.landscapeId, ws.versionId],
      ))[0].n)
      expect(rows.length, 'ro_diagrams: rows of the run').toBe(EXPECTED)
      expect(new Set(rows.map((row) => row.id)).size, 'ro_diagrams: distinct ids').toBe(EXPECTED)
      expect(rowsAfter - rowsBefore, 'ro_diagrams gained exactly the rows of the run').toBe(EXPECTED)
      // ── the owed DiagramDoc edits work: the NAMES. Every row of the run ends with the name its
      // writer typed (measured before the fix, the server-owned registry milestone D: 14-23 %
      // of the fixture's rows and 1-8 % of the promoted arm's kept the
      // default, the DiagramDoc never written). The DiagramDoc projection can
      // land after the row count, so the names are polled before they are
      // judged; the observation records the last reading either way.
      const misnamedNow = async () => (await rowsOfRun()).filter((row) => row.name !== all.get(row.id)).map((row) => row.id)
      let misnamed = await misnamedNow()
      const namesDeadline = Date.now() + 90_000
      while (misnamed.length > 0 && Date.now() < namesDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 2_000))
        misnamed = await misnamedNow()
      }
      observe({ arm, event: 'names', rows: rows.length, misnamed: misnamed.length, misnamedIds: misnamed })
      const revertedOfRun = reverted.filter((event) => all.has(String(event.diagramId)))
      const storeReverts = { paul: await nameReverts(paul.page), marie: await nameReverts(marie.page) }
      observe({ arm, event: 'store-name-reverts', paul: storeReverts.paul, marie: storeReverts.marie })
      expect(misnamed, 'every row of the run carries the name its writer typed').toEqual([])
      expect(revertedOfRun, 'the editor\'s name field never fell back after a fill').toEqual([])
      expect(storeReverts, 'no writer\'s store ever put a default name back over a typed one').toEqual({ paul: [], marie: [] })

      // ── the ledger and the heads: one head per id, none listed twice ─────
      const ledger = await sql<{ diagram_id: string; head_document_id: string; deleted: boolean }>(
        `SELECT diagram_id, head_document_id, deleted FROM read_model_registry_folds
          WHERE landscape_id = $1 AND version_id = $2 AND diagram_id = ANY($3::text[])`,
        [ws.landscapeId, ws.versionId, ids],
      )
      expect(ledger.length, 'the fold ledger names every id of the run').toBe(EXPECTED)
      expect(ledger.filter((row) => row.deleted).length, 'no id of the run is marked deleted').toBe(0)
      const listings = await sql<{ entity_id: string; owners: string }>(
        `SELECT entity_id, count(DISTINCT owner_id)::text AS owners FROM read_model_static_membership_deltas
          WHERE landscape_id = $1 AND version_id = $2 AND membership_kind = 'registry_shard_diagram'
            AND tombstone = false AND entity_id = ANY($3::text[])
          GROUP BY entity_id`,
        [ws.landscapeId, ws.versionId, ids],
      )
      const doubled = listings.filter((row) => Number(row.owners) > 1)
      expect(doubled, 'no id is listed by two registry heads').toEqual([])
      const heads = new Set(ledger.map((row) => row.head_document_id))

      // ── the rotations: published WHILE the run wrote ─────────────────────
      const rotations = await sql<{ new_document_id: string; published_at: Date }>(
        `SELECT new_document_id, published_at FROM read_model_registry_head_rotations
          WHERE landscape_id = $1 AND version_id = $2 AND status = 'published'
            AND published_at BETWEEN $3 AND $4
          ORDER BY published_at`,
        [ws.landscapeId, ws.versionId, startedAt, endedAt],
      )
      expect(rotations.length, 'at least one registry-head rotation was published between the first and the last creation')
        .toBeGreaterThan(0)

      // ── exit (5) on the stack: every ROTATED head is claimed, allow-listed
      // and ENROLLED in the projection queue. With 100 creations and a
      // ceiling of 25 the last head fills exactly, its own pass schedules a
      // rotation, and the head the root then names is EMPTY: no save has
      // enqueued it, so only the rotation's enrolment gives it a queue row
      // (a fold-driven rotation is written at once, and every save of an
      // allow-listed head enqueues it — measured, the first mutant battery:
      // "rotation without enrolment" survived a ceiling of 30).
      const enrolment = async () => sql<{ head: string; claimed: boolean; kind: string | null; queued: boolean }>(
        `SELECT rotation.new_document_id AS head,
                EXISTS (SELECT 1 FROM automerge_document_workspace claim
                         WHERE claim.document_id = rotation.new_document_id
                           AND claim.landscape_id = rotation.landscape_id AND claim.version_id = rotation.version_id) AS claimed,
                (SELECT kind FROM read_model_static_documents document
                  WHERE document.landscape_id = rotation.landscape_id AND document.version_id = rotation.version_id
                    AND document.document_id = rotation.new_document_id) AS kind,
                EXISTS (SELECT 1 FROM read_model_static_document_queue queue
                         WHERE queue.landscape_id = rotation.landscape_id AND queue.version_id = rotation.version_id
                           AND queue.document_id = rotation.new_document_id) AS queued
           FROM read_model_registry_head_rotations rotation
          WHERE rotation.landscape_id = $1 AND rotation.version_id = $2 AND rotation.status = 'published'
            AND rotation.published_at >= $3`,
        [ws.landscapeId, ws.versionId, startedAt],
      )
      await expect.poll(async () => (await enrolment()).length, {
        timeout: 60_000, message: 'the rotation of the last, full head was never published',
      }).toBeGreaterThanOrEqual(Math.floor(EXPECTED / REGISTRY_CEILING))
      const unenrolled = (await enrolment()).filter((row) => !row.claimed || row.kind !== 'registry-shard' || !row.queued)
      expect(unenrolled, 'every rotated head is claimed, allow-listed registry-shard and enrolled in the queue').toEqual([])
      observe({ arm, event: 'server-facts', rows: rows.length, rowsBefore, rowsAfter, heads: heads.size, rotationsDuringRun: rotations.length })
    } finally {
      await paul.context.close().catch(() => undefined)
      await marie.context.close().catch(() => undefined)
    }

    // ── a THIRD, cold profile: exactly the run's cards ─────────────────────
    const cold = await profile(browser, MARIE)
    try {
      await enterSummary(cold.page, ws)
      const { cards, serverListed } = await collectCards(cold.page)
      const all = new Map([...created.paul, ...created.marie])
      const ofRun = [...cards].filter((id) => all.has(id))
      const missing = [...all.keys()].filter((id) => !cards.has(id))
      observe({ arm, event: 'cold-cards', cards: cards.size, ofRun: ofRun.length, missing: missing.length, serverListed: serverListed.size, rowsBefore })
      expect(missing, 'the cold profile misses no card of the run').toEqual([])
      expect(ofRun.length, 'the cold profile sees exactly the cards of the run').toBe(EXPECTED)
      expect(cards.size, 'and nothing else but the workspace\'s earlier diagrams').toBe(EXPECTED + rowsBefore)
      expect(ofRun.every((id) => serverListed.has(id)), 'every card of the run came from a /api/model/diagrams/page answer').toBe(true)
      await expect(cold.page.getByTestId('diagram-list-partial-offline'), 'no partial-offline window').toHaveCount(0)
    } finally {
      await cold.context.close().catch(() => undefined)
    }
  })
}
