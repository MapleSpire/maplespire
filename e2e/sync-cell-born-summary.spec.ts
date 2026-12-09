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
 * the born-summary promotion, on the multi-cell bench (`infra/compose/sync-cell-failover.yml`,
 * `SYNC_CELL_OWNERSHIP=on`, two cells, one partition, the production front):
 * an « espace entreprise » created by the operator is promoted by the cell
 * that OWNS it, from a durable queue — and that survives the cells.
 *
 *  1. The birth under cells: the menu lists it « Preparing… », then the
 *     operator is taken into it; the server says summary; he edits it; a COLD
 *     profile sees his diagram and object.
 *  2. kill -9 of the owner IN THE PROMOTION'S FENCE WAIT (static row committed,
 *     root not flipped — the hybrid state): the standby takes the partition,
 *     then the row once its claim lease lapses, and finishes it with the
 *     repair door.
 *  3. A graceful restart (SIGTERM) of the owner mid-promotion.
 *  4–5. Every cell killed while the promotion is owed (in it, or as soon as
 *     the creation answered), then RECREATED (fresh
 *     containers, same cell ids): the cell that held the claim hands it back
 *     at boot and the promotion completes.
 *
 * Each ends with the same oracles: the UI enters the workspace; the server
 * lists it summary; the request row is `applied`; EXACTLY ONE audit line; ONE
 * write head in the allow-list (never a second promotion); the workspace is
 * usable (a diagram and an object created, seen by a cold profile).
 *
 * Run against the bench (its own project, ports and image tags):
 *   SYNC_FAILOVER_PROJECT=… SYNC_FAILOVER_CELL_A_PORT=… SYNC_FAILOVER_CELL_B_PORT=…
 *   SYNC_FAILOVER_COMPOSE_OVERRIDE=<extra compose file, optional>
 *   E2E_BASE_URL=http://127.0.0.1:<frontend port> npx playwright test --project=sync-cell-failover sync-cell-born-summary
 */

import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'

/* eslint-disable @typescript-eslint/no-explicit-any */

const here = dirname(fileURLToPath(import.meta.url))
const composeFile = resolve(here, '../infra/compose/sync-cell-failover.yml')
const override = process.env.SYNC_FAILOVER_COMPOSE_OVERRIDE || null
const project = process.env.SYNC_FAILOVER_PROJECT || 'maplespire-sync-failover'
const loginEmail = process.env.SYNC_FAILOVER_LOGIN_EMAIL || 'failover-admin@maplespire.local'
const cells = [
  { service: 'sync-cell-a', id: 'failover-cell-a', baseUrl: `http://127.0.0.1:${process.env.SYNC_FAILOVER_CELL_A_PORT || '3311'}` },
  { service: 'sync-cell-b', id: 'failover-cell-b', baseUrl: `http://127.0.0.1:${process.env.SYNC_FAILOVER_CELL_B_PORT || '3312'}` },
]
type Cell = typeof cells[number]
const STAMP = Date.now().toString(36)

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const container = (service: string) => `${project}-${service}-1`

function compose(...args: string[]): string {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', composeFile, ...(override ? ['-f', override] : []), ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
}

/** One SQL statement on the bench's Postgres; rows as arrays of strings.
 * Parameters are psql variables (`:'p1'`), which psql interpolates only in
 * what it READS — so the statement goes through stdin, never `-c`. */
function sql(query: string, ...params: string[]): string[][] {
  const vars = params.flatMap((value, index) => ['-v', `p${index + 1}=${value}`])
  const out = execFileSync('docker', ['exec', '-i', container('postgres'), 'psql', '-U', 'maplespire', '-d', 'maplespire',
    '-At', '-F', '|', '-v', 'ON_ERROR_STOP=1', ...vars], { encoding: 'utf8', input: `${query};\n`, stdio: ['pipe', 'pipe', 'pipe'] })
  return out.split('\n').filter((line) => line.length > 0).map((line) => line.split('|'))
}

async function waitFor<T>(label: string, probe: () => Promise<T | null> | T | null, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(250)
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
  throw new Error(`${label} timed out${detail}`)
}

async function login(page: Page): Promise<void> {
  await page.goto('/login')
  await page.getByTestId('dev-login-email').fill(loginEmail)
  // A first sign-in on a fresh database asks for the terms first.
  const legal = page.getByTestId('legal-acceptance')
  if (await legal.count()) await legal.check().catch(() => {})
  await page.getByTestId('dev-login-submit').click()
  await page.waitForURL(/\/app(?:\/|$)/, { timeout: 60_000 })
}

async function cookieHeader(context: BrowserContext): Promise<string> {
  return (await context.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ')
}

async function ownership(cell: Cell, cookie: string): Promise<any> {
  const response = await fetch(`${cell.baseUrl}/api/platform/sync-cell`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error(`${cell.service} ownership returned HTTP ${response.status}`)
  return response.json()
}

/** The cell holding partition 0, and the other one. */
async function owner(cookie: string): Promise<{ owner: Cell; standby: Cell }> {
  return waitFor('a ready partition owner', async () => {
    for (const [index, cell] of cells.entries()) {
      const state = await ownership(cell, cookie).catch(() => null)
      if (state?.partitionIndex === 0 && state.ready === true) return { owner: cell, standby: cells[1 - index] }
    }
    return null
  }, 90_000)
}

async function cellsHealthy(): Promise<void> {
  await waitFor('both cells ready', async () => {
    for (const cell of cells) {
      const ready = await fetch(`${cell.baseUrl}/api/ready`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok).catch(() => false)
      if (!ready) return null
    }
    return true
  }, 180_000)
}

const landscapeFromUrl = (page: Page) => new URL(page.url()).pathname.match(/\/landscape\/([^/]+)\//)?.[1] ?? null
const diagramFromUrl = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

/** The operator's gesture: « espace entreprise » ticked, created. Returns the
 * new landscape id once the menu lists it « Preparing… ». */
async function createEnterprise(page: Page, name: string): Promise<string> {
  await openNav(page, 'workspace-landscapes')
  await page.getByTestId('workspace-landscapes').click()
  await page.getByTestId('new-landscape-name').fill(name)
  await page.getByTestId('new-landscape-summary').check()
  const answer = page.waitForResponse(
    (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/landscapes',
    { timeout: 60_000 },
  )
  await page.getByTestId('new-landscape-add').click()
  const created = await answer
  // THE DEFECT: under cells this answered 409 (`ProjectorOwnershipError`).
  expect(created.status(), `the creation answered ${created.status()}: ${await created.text()}`).toBe(202)
  const landscapeId = ((await created.json()) as { landscape: { id: string } }).landscape.id
  await expect(page.getByTestId(`landscape-preparing-${landscapeId}`), 'the menu must list it « Preparing… »').toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('new-landscape-summary-preparing')).toBeVisible()
  return landscapeId
}

function birthRow(landscapeId: string): { versionId: string; state: string; claimedBy: string; runs: number; completedBy: string } | null {
  const [row] = sql(
    `SELECT version_id, state, coalesce(claimed_by, ''), runs, coalesce(completed_by, '') FROM summary_birth_requests WHERE landscape_id = :'p1'`,
    landscapeId)
  return row ? { versionId: row[0], state: row[1], claimedBy: row[2], runs: Number(row[3]), completedBy: row[4] } : null
}

const staticSource = (landscapeId: string) => sql(
  `SELECT source FROM read_model_static_workspaces WHERE landscape_id = :'p1'`, landscapeId)[0]?.[0] ?? null

/** Wait for a promotion line on a cell's log, from `since` (ISO). */
async function waitForLog(service: string, since: string, needle: string, timeoutMs = 120_000): Promise<void> {
  await waitFor(`"${needle}" in ${service}'s log`, () => {
    const out = docker('logs', '--since', since, container(service))
    return out.includes(needle) ? true : null
  }, timeoutMs)
}

/**
 * The oracles every scenario ends with. The UI first (the operator is taken
 * into it), then the server, then the exactly-once facts, then usability.
 */
async function assertBornAndUsable(browser: Browser, page: Page, landscapeId: string, label: string): Promise<Record<string, unknown>> {
  await expect.poll(() => landscapeFromUrl(page), { timeout: 240_000, message: `${label}: the operator was never taken into the new workspace` })
    .toBe(landscapeId)
  // Right after every cell was recreated, the bench's router can still hold a
  // dead cell's address for its resolver's 5 s (`sync-cell-router.nginx.conf`,
  // `valid=5s`), and the client does not retry a 502 on the root fetch: it
  // shows « Try again ». That is what a user would press; it is recorded, not
  // hidden.
  let retriedRootLoad = false
  await expect.poll(async () => {
    const tryAgain = page.getByRole('button', { name: 'Try again' })
    if (await tryAgain.isVisible().catch(() => false)) {
      retriedRootLoad = true
      await tryAgain.click().catch(() => {})
    }
    return page.locator('#sync-status').getAttribute('data-status')
  }, { timeout: 120_000, intervals: [2_000] }).toBe('ready')
  await page.keyboard.press('Escape').catch(() => {})
  await page.screenshot({ path: test.info().outputPath(`${label}-entered.png`) })
  // SERVER: the operator dashboard's own answer.
  const regimes = await page.request.get('/api/platform/workspaces/regime')
  expect(regimes.status()).toBe(200)
  const regime = ((await regimes.json()) as { workspaces: Array<{ landscapeId: string; regime: string }> }).workspaces
    .find((w) => w.landscapeId === landscapeId)?.regime
  expect(regime, `${label}: the server does not list it summary`).toBe('summary')
  // EXACTLY ONCE.
  const row = birthRow(landscapeId)!
  expect(row.state, `${label}: the birth row`).toBe('applied')
  expect(staticSource(landscapeId)).toBe('promoted')
  const lines = sql(
    `SELECT detail->>'outcome', detail->>'via', detail->>'cellId', detail->>'runs' FROM audit_log
      WHERE action = 'platform.create-summary-workspace' AND target_id = :'p1'`, `${landscapeId}/${row.versionId}`)
  expect(lines.length, `${label}: audit lines for the birth`).toBe(1)
  expect(lines[0][0]).toBe('applied')
  const writeHeads = Number(sql(
    `SELECT count(*) FROM read_model_static_documents WHERE landscape_id = :'p1' AND kind = 'registry-shard'`, landscapeId)[0][0])
  expect(writeHeads, `${label}: registry write heads (a second promotion would mint a second)`).toBe(1)

  // USABLE: a diagram and a named object, then a cold profile sees both.
  const before = diagramFromUrl(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const diagramId = diagramFromUrl(page)!
  const diagramName = `Born ${label} diagram ${STAMP}`
  const nameField = page.getByTestId('diagram-name')
  await nameField.fill(diagramName)
  await nameField.press('Enter').catch(() => {})
  await nameField.blur().catch(() => {})
  if ((await page.getByTestId('workspace-right-sidebar').count()) === 0) await page.getByTestId('show-properties-panel').click()
  if ((await page.getByTestId('create-shape-palette').count()) === 0) await page.getByTestId('add-shape').click()
  await page.getByTestId('quick-add-system').click()
  const objectName = `Born ${label} object ${STAMP}`
  const objectField = page.getByTestId('object-name')
  await expect(objectField).toBeVisible({ timeout: 30_000 })
  await objectField.fill(objectName)
  await objectField.blur()
  await expect.poll(() => page.locator('#sync-status').getAttribute('data-status'), { timeout: 120_000 }).toBe('ready')

  const coldContext = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  const timing: { coldVisibleMs: number | null } = { coldVisibleMs: null }
  try {
    await coldContext.addCookies(await page.context().cookies())
    const cold = await coldContext.newPage()
    // Re-asked until it shows: after an ownership move the new owner's read
    // model can lag the write (measured, recorded as `coldVisibleMs` —
    // an internal measurement record). Bounded at 4 minutes. Two oracles, both from
    // the COLD profile: the server-answered diagram list its session reads,
    // and, on screen, the object in the workspace's model tree and the diagram
    // opened by its address.
    const coldStarted = Date.now()
    await expect.poll(async () => {
      const answer = await cold.request.get(`/api/model/diagrams/page?landscapeId=${landscapeId}&versionId=current&limit=200`)
      if (!answer.ok()) return false
      const items = ((await answer.json()) as { items: Array<{ id: string; name: string }> }).items
      return items.some((item) => item.id === diagramId && item.name === diagramName)
    }, { timeout: 240_000, intervals: [5_000], message: `${label}: the cold profile's session does not list the diagram` }).toBe(true)
    timing.coldVisibleMs = Date.now() - coldStarted
    await expect.poll(async () => {
      await cold.goto(`/app/landscape/${landscapeId}/version/current/diagram/${diagramId}`)
      await expect.poll(() => cold.locator('#sync-status').getAttribute('data-status'), { timeout: 90_000 }).toBe('ready')
      return cold.getByRole('treeitem', { name: new RegExp(objectName) }).first().isVisible({ timeout: 20_000 }).catch(() => false)
    }, { timeout: 240_000, intervals: [5_000], message: `${label}: the cold profile does not see the object on screen` }).toBe(true)
    expect(new URL(cold.url()).pathname, `${label}: the cold profile did not open the diagram`).toContain(`/diagram/${diagramId}`)
    await cold.getByTestId('canvas-2d').waitFor({ state: 'visible', timeout: 60_000 })
    await cold.screenshot({ path: test.info().outputPath(`${label}-cold-profile.png`) })
  } finally {
    await coldContext.close()
  }
  return { landscapeId, runs: row.runs, completedBy: row.completedBy, via: lines[0][1], auditCell: lines[0][2], retriedRootLoad, coldVisibleMs: timing.coldVisibleMs }
}

test.describe.configure({ mode: 'serial' })

test.describe('the born-summary promotion — espace né summary sous cellules de synchronisation', () => {
  let context: BrowserContext
  let page: Page
  let cookie = ''

  test.beforeAll(async ({ browser }) => {
    await cellsHealthy()
    context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
    page = await context.newPage()
    await login(page)
    cookie = await cookieHeader(context)
  })
  test.afterAll(async () => {
    // Never leave a cell down for the next run.
    try { compose('up', '-d', '--no-deps', 'sync-cell-a', 'sync-cell-b') } catch { /* best effort */ }
    await context?.close()
  })

  test('1 — born under cells: « Preparing… », then summary and usable', async ({ browser }) => {
    test.setTimeout(420_000)
    const { owner: ownerCell } = await owner(cookie)
    const landscapeId = await createEnterprise(page, `Entreprise cells ${STAMP}`)
    await page.screenshot({ path: test.info().outputPath('born-preparing.png') })
    // While owed: listed preparing and its root refused, by EVERY cell.
    for (const cell of cells) {
      const root = await fetch(`${cell.baseUrl}/api/automerge/root?landscapeId=${landscapeId}&versionId=current`, { headers: { Cookie: cookie } })
      if (birthRow(landscapeId)?.state === 'pending') expect([409, 503], `${cell.service} handed out a root being prepared`).toContain(root.status)
    }
    // A second tab deep-links into it while it is owed: the client binds a
    // socket to the workspace BEFORE its root fetch is refused (correctness
    // lens), which the peer census counts. The birth must wait it out, not be
    // refused for it. The tab stays open on its refusal until the end.
    const peek = await context.newPage()
    await peek.goto(`/app/landscape/${landscapeId}/version/current`)
    await peek.waitForTimeout(3_000)
    await peek.screenshot({ path: test.info().outputPath('born-deep-link-while-preparing.png') })
    let facts: Record<string, unknown>
    try {
      facts = await assertBornAndUsable(browser, page, landscapeId, 'born')
    } finally {
      await peek.close()
    }
    expect(facts.completedBy, 'the promotion must be run by the OWNER cell').toBe(ownerCell.id)
    console.log(JSON.stringify({ scenario: 'born-under-cells', owner: ownerCell.service, ...facts }))
  })

  test('2 — kill -9 of the owner in the fence wait: the standby finishes it, once', async ({ browser }) => {
    test.setTimeout(600_000)
    await page.goto('/app')
    await page.waitForURL(/\/app\/landscape\//, { timeout: 60_000 })
    const { owner: ownerCell, standby } = await owner(cookie)
    const since = new Date().toISOString()
    const landscapeId = await createEnterprise(page, `Entreprise kill ${STAMP}`)
    await waitForLog(ownerCell.service, since, '[create-summary] 5/6 waiting out')
    docker('kill', '-s', 'KILL', container(ownerCell.service))
    const killedAt = Date.now()
    // The state the kill left: committed static row, row still owed, claimed by the dead cell.
    const atKill = birthRow(landscapeId)!
    expect(atKill.state).toBe('pending')
    expect(atKill.claimedBy).toBe(ownerCell.id)
    expect(staticSource(landscapeId), 'killed after the COMMIT: the hybrid state').toBe('promoted')
    // Still « Preparing… » for the operator.
    await expect(page.getByTestId(`landscape-preparing-${landscapeId}`)).toBeVisible()
    await waitFor('the standby to take the partition', async () => {
      const state = await ownership(standby, cookie).catch(() => null)
      return state?.partitionIndex === 0 && state.ready === true ? state : null
    }, 60_000)
    const facts = await assertBornAndUsable(browser, page, landscapeId, 'kill9')
    expect(facts.completedBy, 'finished by the cell that acquired the lease').toBe(standby.id)
    expect(facts.via, 'a hybrid workspace is finished by the repair door, never promoted twice').toBe('repair')
    expect(facts.runs).toBeGreaterThanOrEqual(2)
    console.log(JSON.stringify({ scenario: 'kill-9-in-fence-wait', killed: ownerCell.service, finishedBy: standby.service, completedMsAfterKill: Date.now() - killedAt, ...facts }))
    compose('up', '-d', '--no-deps', ownerCell.service)
    await cellsHealthy()
  })

  test('3 — graceful restart (SIGTERM) of the owner mid-promotion', async ({ browser }) => {
    test.setTimeout(600_000)
    await page.goto('/app')
    await page.waitForURL(/\/app\/landscape\//, { timeout: 60_000 })
    const { owner: ownerCell } = await owner(cookie)
    const since = new Date().toISOString()
    const landscapeId = await createEnterprise(page, `Entreprise restart ${STAMP}`)
    await waitForLog(ownerCell.service, since, '[create-summary] 2/6')
    docker('restart', '-t', '35', container(ownerCell.service))
    await cellsHealthy()
    const facts = await assertBornAndUsable(browser, page, landscapeId, 'restart')
    console.log(JSON.stringify({ scenario: 'graceful-restart-mid-promotion', restarted: ownerCell.service, ...facts }))
  })

  /** Kill EVERY cell while the promotion is owed, recreate them (fresh
   * containers, same cell ids), and check it completes once. */
  async function recreateWhileOwed(browser: Browser, label: string, killWhen: 'in-the-promotion' | 'at-once'): Promise<void> {
    await page.goto('/app')
    await page.waitForURL(/\/app\/landscape\//, { timeout: 60_000 })
    const { owner: ownerCell } = await owner(cookie)
    const since = new Date().toISOString()
    const landscapeId = await createEnterprise(page, `Entreprise ${label} ${STAMP}`)
    // `in-the-promotion`: the first promotion step has logged, so the claim
    // is HELD. `at-once`: as soon as the creation answered — before the owner
    // has committed anything, most of the time.
    if (killWhen === 'in-the-promotion') await waitForLog(ownerCell.service, since, '[create-summary] 1/6')
    docker('kill', '-s', 'KILL', container('sync-cell-a'), container('sync-cell-b'))
    const atKill = birthRow(landscapeId)!
    const staticAtKill = staticSource(landscapeId)
    expect(atKill.state).toBe('pending')
    if (killWhen === 'in-the-promotion') expect(atKill.claimedBy).toBe(ownerCell.id)
    const recreatedAt = new Date().toISOString()
    compose('up', '-d', '--no-deps', '--force-recreate', 'sync-cell-a', 'sync-cell-b')
    await cellsHealthy()
    const healthyAt = Date.now()
    if (atKill.claimedBy) {
      // The recreated holder handed its claim back at boot instead of letting
      // a 60 s lease run out.
      const holder = cells.find((cell) => cell.id === atKill.claimedBy)!
      await waitForLog(holder.service, recreatedAt, 'resumed 1 born-summary promotion(s)', 60_000)
    }
    const facts = await assertBornAndUsable(browser, page, landscapeId, label)
    if (staticAtKill === null) expect(facts.via, 'nothing was committed before the kill: a full promotion').toBe('promote')
    console.log(JSON.stringify({
      scenario: `all-cells-recreated-${killWhen}`, owner: ownerCell.service, claimedByAtKill: atKill.claimedBy || null,
      staticAtKill, doneMsAfterHealthy: Date.now() - healthyAt, ...facts,
    }))
  }

  test('4 — every cell killed IN the promotion, then RECREATED: resumed at boot, completed once', async ({ browser }) => {
    test.setTimeout(600_000)
    await recreateWhileOwed(browser, 'recreate', 'in-the-promotion')
  })

  test('5 — every cell killed as soon as the creation answered, then RECREATED: completed once', async ({ browser }) => {
    test.setTimeout(600_000)
    await recreateWhileOwed(browser, 'recreate-early', 'at-once')
  })
})
