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
 * the enterprise summary scenario — the « espace entreprise » qualification, end to end, on the
 * two-cell bench (`infra/compose/sync-cell-failover.yml`: two sync cells, the
 * owner-aware router, the production client build behind nginx, AUTH=on).
 *
 * ONE scenario (`enterpriseScenario`), played on two summary workspaces:
 *
 *  [promoted] an ORDINARY org-demo workspace whose object write head has
 *             ROTATED (ordinary head rotation on for it, a low change
 *             threshold), then promoted by the operator's route;
 *  [born]     a workspace BORN summary from the menu's « espace entreprise ».
 *
 * Paul is the operator (the bench's bootstrap platform admin, admin of his
 * organisation). Marie is a plain MEMBER of Paul's organisation, not an
 * administrator, and reads each workspace ONLY through a team grant made for
 * it — the step checks she cannot read it before.
 *
 * The steps, each with an oracle on screen (a card, a canvas whose engine
 * draws the named objects and whose pixels are not blank) and an oracle on
 * the server (its API or its tables):
 *
 *  1. access      — Marie, team-only reader/writer, opens the workspace.
 *  2. concurrent  — Paul and Marie create a diagram with an object AT ONCE;
 *                   each sees the other's.
 *  3. server cut  — EVERY cell killed (SIGKILL); both keep working offline.
 *  4. failover    — only the cell that was NOT the owner comes back: it takes
 *                   the partition and the offline work reaches it.
 *  5. version copy — Paul duplicates the version; the copy opens with his
 *                   offline work drawn.
 *  6. deep draft  — Marie makes a deep draft, renames her object in it while
 *                   Paul renames his in the parent, and merges.
 *  7. export/import — the landscape export holds every object the server
 *                   holds; a Structurizr DSL is imported INTO the workspace.
 *  8. share       — a public link, opened signed out, draws Paul's diagram.
 *
 * [restore] then takes a backup of the whole database, writes a canary AFTER
 * it, restores the bundle into an empty database, puts it in place of the
 * live one, and checks both workspaces (cold profiles, both users) — and that
 * the canary is gone.
 *
 * Run it through `node scripts/e2e-enterprise-qualification.mjs`, which owns
 * the bench (project, ports, image tags) and refuses a run that skipped.
 * Record: an internal measurement record.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'

/* eslint-disable @typescript-eslint/no-explicit-any */

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const composeFile = resolve(here, '../infra/compose/sync-cell-failover.yml')
const override = process.env.SYNC_FAILOVER_COMPOSE_OVERRIDE || null
const project = process.env.SYNC_FAILOVER_PROJECT || 'maplespire-enterprise-qual'
const PAUL = process.env.SYNC_FAILOVER_LOGIN_EMAIL || 'paul@enterprise.e2e.test'
const STAMP = Date.now().toString(36)
const MARIE = `marie-${STAMP}@enterprise.e2e.test`
const PG_PORT = process.env.SYNC_FAILOVER_POSTGRES_PORT || '55714'
const RUN_DIR = process.env.E2E_ENTERPRISE_RUN_DIR || resolve(root, 'reports', 'enterprise-qualification', `adhoc-${STAMP}`)
const cells = [
  { service: 'sync-cell-a', id: 'failover-cell-a', baseUrl: `http://127.0.0.1:${process.env.SYNC_FAILOVER_CELL_A_PORT || '3711'}` },
  { service: 'sync-cell-b', id: 'failover-cell-b', baseUrl: `http://127.0.0.1:${process.env.SYNC_FAILOVER_CELL_B_PORT || '3712'}` },
]
type Cell = typeof cells[number]
type Arm = 'promoted' | 'born'

/** Extra environment for every `docker compose` call once the promoted arm
 * has turned ordinary head rotation on for its workspace: a later `up` with
 * a different environment would recreate a cell WITHOUT it. */
const composeEnv: Record<string, string> = {}

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const container = (service: string) => `${project}-${service}-1`

function compose(...args: string[]): string {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '-f', composeFile, ...(override ? ['-f', override] : []), ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...composeEnv } },
  )
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
}

/** One SQL statement on the bench's PostgreSQL; rows as arrays of strings.
 * Parameters are psql variables (`:'p1'`), interpolated only in what psql
 * READS — so the statement goes through stdin, never `-c`. */
function sql(query: string, ...params: string[]): string[][] {
  return sqlOn('maplespire', query, ...params)
}

function sqlOn(database: string, query: string, ...params: string[]): string[][] {
  const vars = params.flatMap((value, index) => ['-v', `p${index + 1}=${value}`])
  const out = execFileSync('docker', ['exec', '-i', container('postgres'), 'psql', '-U', 'maplespire', '-d', database,
    '-At', '-F', '\u001f', '-v', 'ON_ERROR_STOP=1', ...vars], { encoding: 'utf8', input: `${query};\n`, stdio: ['pipe', 'pipe', 'pipe'] })
  return out.split('\n').filter((line) => line.length > 0).map((line) => line.split('\u001f'))
}

/** Observations for the measure record, one JSON line each. */
function observe(arm: string, step: string, facts: Record<string, unknown>): void {
  mkdirSync(RUN_DIR, { recursive: true })
  appendFileSync(join(RUN_DIR, 'observations.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), arm, step, ...facts })}\n`)
  console.log(JSON.stringify({ arm, step, ...facts }))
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
    await delay(500)
  }
  const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
  throw new Error(`${label} timed out${detail}`)
}

// ── sessions ────────────────────────────────────────────────────────────────

const baseURL = () => test.info().project.use.baseURL as string

async function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ baseURL: baseURL() })
}

/** Sign in through the dev-login door (the bench's only sign-in). The login
 * itself is not under test: the summary-workspace boot work and the born-summary promotion drove the form. */
async function devLogin(context: BrowserContext, email: string, intent?: 'invite'): Promise<{ userId: string; orgId: string | null; isPlatformAdmin: boolean }> {
  const response = await context.request.post('/api/auth/dev-login', { data: { email, ...(intent ? { intent } : {}) } })
  expect(response.status(), `dev-login ${email}: ${await response.text()}`).toBe(200)
  const body = await response.json() as { user: { id: string; isPlatformAdmin: boolean }; orgId: string | null }
  return { userId: body.user.id, orgId: body.orgId, isPlatformAdmin: body.user.isPlatformAdmin }
}

/** A grant or a seed advances the user's auth epoch: sign in again only when
 * the session no longer answers (a needless login would itself rotate the
 * epoch and sign out every other profile of that user). */
async function ensureSession(context: BrowserContext, email: string): Promise<void> {
  const me = await context.request.get('/api/auth/me')
  if (me.status() === 200) return
  await devLogin(context, email)
}

async function cookieHeader(context: BrowserContext): Promise<string> {
  return (await context.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ')
}

/** A COLD profile of the same user: their session, nothing else (no
 * IndexedDB, no cache) — what a colleague on another machine has. */
async function coldProfile(browser: Browser, of: BrowserContext): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newContext(browser)
  await context.addCookies(await of.cookies())
  return { context, page: await context.newPage() }
}

// ── cells ───────────────────────────────────────────────────────────────────

async function ownership(cell: Cell, cookie: string): Promise<any> {
  const response = await fetch(`${cell.baseUrl}/api/platform/sync-cell`, { headers: { Cookie: cookie }, signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error(`${cell.service} ownership returned HTTP ${response.status}`)
  return response.json()
}

async function owner(cookie: string): Promise<{ owner: Cell; standby: Cell }> {
  return waitFor('a ready partition owner', async () => {
    for (const [index, cell] of cells.entries()) {
      const state = await ownership(cell, cookie).catch(() => null)
      if (state?.partitionIndex === 0 && state.ready === true) return { owner: cell, standby: cells[1 - index] }
    }
    return null
  }, 120_000)
}

async function cellReady(cell: Cell): Promise<boolean> {
  return fetch(`${cell.baseUrl}/api/ready`, { signal: AbortSignal.timeout(2_000) }).then((r) => r.ok).catch(() => false)
}

async function cellsHealthy(): Promise<void> {
  await waitFor('both cells ready', async () => {
    for (const cell of cells) if (!(await cellReady(cell))) return null
    return true
  }, 240_000)
}

// ── screen ──────────────────────────────────────────────────────────────────

const ws = (landscapeId: string, versionId: string) => `/app/landscape/${landscapeId}/version/${versionId}`

async function syncStatus(page: Page): Promise<string | null> {
  return page.locator('#sync-status').getAttribute('data-status').catch(() => null)
}

/** Wait for the sync bar to say `ready`, pressing « Try again » if the app
 * offers it (the router can hold a dead cell's address for 5 s after a cell
 * comes back — recorded by the born-summary promotion, a user's gesture, counted here). */
async function waitReady(page: Page, timeout = 180_000): Promise<number> {
  let retries = 0
  await expect.poll(async () => {
    const tryAgain = page.getByRole('button', { name: 'Try again' })
    if (await tryAgain.isVisible().catch(() => false)) {
      retries += 1
      await tryAgain.click().catch(() => {})
    }
    return syncStatus(page)
  }, { timeout, intervals: [1_000, 2_000] }).toBe('ready')
  return retries
}

/** The names the canvas engine is drawing (the production build exposes
 * `__canvasEngine`; it is what was handed to the renderer). */
async function drawnNames(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const engine = (window as any).__canvasEngine
    if (!engine?.objectMap) return []
    return [...engine.objectMap.values()].map((o: any) => String(o.name))
  }).catch(() => [])
}

/** The share of sampled canvas pixels that differ from the corner pixel: a
 * blank canvas is ~0. */
async function canvasInk(page: Page, testId = 'canvas-2d'): Promise<number> {
  return page.evaluate((id) => {
    const host = document.querySelector(`[data-testid="${id}"]`)
    const canvases = host ? (host instanceof HTMLCanvasElement ? [host] : [...host.querySelectorAll('canvas')]) : []
    let best = 0
    for (const canvas of canvases) {
      const ctx = canvas.getContext('2d')
      if (!ctx || canvas.width < 4 || canvas.height < 4) continue
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const ref = [data[0], data[1], data[2]]
      let differ = 0
      let samples = 0
      const step = Math.max(1, Math.floor((canvas.width * canvas.height) / 40_000))
      for (let p = 0; p < canvas.width * canvas.height; p += step) {
        samples += 1
        const i = p * 4
        if (Math.abs(data[i] - ref[0]) + Math.abs(data[i + 1] - ref[1]) + Math.abs(data[i + 2] - ref[2]) > 24) differ += 1
      }
      best = Math.max(best, samples ? differ / samples : 0)
    }
    return best
  }, testId).catch(() => 0)
}

/** The visual oracle: the canvas is shown, its engine draws every name, and
 * its pixels are not blank. Screenshot attached. */
async function canvasDraws(page: Page, names: string[], shot: string, testId = 'canvas-2d'): Promise<{ ink: number }> {
  await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 120_000 })
  await expect.poll(async () => {
    const drawn = await drawnNames(page)
    return names.filter((name) => !drawn.includes(name))
  }, { timeout: 120_000, intervals: [1_000, 2_000], message: `${shot}: names not drawn on the canvas` }).toEqual([])
  let ink = 0
  await expect.poll(async () => (ink = await canvasInk(page, testId)), { timeout: 30_000, message: `${shot}: the canvas is blank` }).toBeGreaterThan(0.002)
  const path = test.info().outputPath(`${shot}.png`)
  await page.screenshot({ path })
  await test.info().attach(shot, { path, contentType: 'image/png' })
  return { ink }
}

async function shot(page: Page, name: string): Promise<void> {
  const path = test.info().outputPath(`${name}.png`)
  await page.screenshot({ path })
  await test.info().attach(name, { path, contentType: 'image/png' })
}

async function openDiagram(page: Page, landscapeId: string, versionId: string, diagramId: string): Promise<number> {
  await page.goto(`${ws(landscapeId, versionId)}/diagram/${diagramId}`)
  const retries = await waitReady(page)
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 60_000 }).toContain(`/diagram/${diagramId}`)
  return retries
}

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

const diagramFromUrl = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

/** Add a system to the open diagram and name it (the palette's quick add). */
async function addSystem(page: Page, name: string): Promise<void> {
  await page.keyboard.press('Escape').catch(() => {})
  // The quick add appears only once the diagram is editable: measured on
  // 2026-12-07, a diagram created right after
  // another had the palette open and no quick add for 15 s. Wait for it,
  // re-opening the panel or the palette if either closed meanwhile.
  const quickAdd = page.getByTestId('quick-add-system')
  const deadline = Date.now() + 90_000
  while (!(await quickAdd.isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('the palette never offered quick-add-system')
    if ((await page.getByTestId('workspace-right-sidebar').count()) === 0) await page.getByTestId('show-properties-panel').click().catch(() => {})
    if ((await page.getByTestId('create-shape-palette').count()) === 0) await page.getByTestId('add-shape').click().catch(() => {})
    await quickAdd.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {})
  }
  await quickAdd.click()
  const field = page.getByTestId('object-name')
  await expect(field).toBeVisible({ timeout: 30_000 })
  await field.fill(name)
  await field.blur()
  await expect(field).toHaveValue(name)
}

/** Create a diagram from the menu, name it, and put a named system on it. */
async function createDiagramWithSystem(page: Page, diagramName: string, objectName: string): Promise<string> {
  const before = diagramFromUrl(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const diagramId = diagramFromUrl(page)!
  const nameField = page.getByTestId('diagram-name')
  await nameField.fill(diagramName)
  await nameField.press('Enter').catch(() => {})
  await nameField.blur().catch(() => {})
  await addSystem(page, objectName)
  return diagramId
}

/** Rename an object from the Model Objects page, found by its current name. */
async function renameObject(page: Page, landscapeId: string, versionId: string, from: string, to: string): Promise<void> {
  await page.goto(`${ws(landscapeId, versionId)}/model`)
  const search = page.getByTestId('mo-search')
  await expect(search).toBeVisible({ timeout: 90_000 })
  await search.fill(from)
  const row = page.locator('[data-testid^="mo-row-"]', { hasText: from }).first()
  await expect(row).toBeVisible({ timeout: 120_000 })
  await row.click()
  const field = page.getByTestId('object-name')
  await expect(field).toBeVisible({ timeout: 30_000 })
  await field.fill(to)
  await field.blur()
  await expect(field).toHaveValue(to)
}

/** The Diagrams page shows a card for each id (server-answered list). */
async function diagramCards(page: Page, landscapeId: string, versionId: string, ids: string[], shotName: string): Promise<void> {
  await expect.poll(async () => {
    await page.goto(`${ws(landscapeId, versionId)}/diagrams`)
    for (const id of ids) {
      if (!(await page.getByTestId(`diagram-card-${id}`).waitFor({ state: 'visible', timeout: 30_000 }).then(() => true).catch(() => false))) return false
    }
    return true
  }, { timeout: 300_000, intervals: [2_000], message: `${shotName}: the Diagrams page lacks a card` }).toBe(true)
  await shot(page, shotName)
}

// ── server ──────────────────────────────────────────────────────────────────

const roObjectNames = (landscapeId: string, versionId: string): string[] =>
  sql(`SELECT name FROM ro_objects WHERE landscape_id = :'p1' AND version_id = :'p2'`, landscapeId, versionId).map((row) => row[0])

const roObjectByName = (landscapeId: string, versionId: string, name: string) =>
  sql(`SELECT id, name, description FROM ro_objects WHERE landscape_id = :'p1' AND version_id = :'p2' AND name = :'p3'`, landscapeId, versionId, name)
    .map(([id, objectName, description]) => ({ id, name: objectName, description }))

const roObjectById = (landscapeId: string, versionId: string, id: string) =>
  sql(`SELECT name, coalesce(data->>'shortDescription', '') FROM ro_objects WHERE landscape_id = :'p1' AND version_id = :'p2' AND id = :'p3'`, landscapeId, versionId, id)
    .map(([name, shortDescription]) => ({ name, shortDescription }))[0] ?? null

const roDiagramIds = (landscapeId: string, versionId: string): string[] =>
  sql(`SELECT id FROM ro_diagrams WHERE landscape_id = :'p1' AND version_id = :'p2'`, landscapeId, versionId).map((row) => row[0])

async function serverPollObjects(landscapeId: string, versionId: string, names: string[], label: string, timeout = 240_000): Promise<number> {
  const started = Date.now()
  await expect.poll(() => {
    const present = new Set(roObjectNames(landscapeId, versionId))
    return names.filter((name) => !present.has(name))
  }, { timeout, intervals: [1_000, 2_000], message: `${label}: ro_objects lacks a name` }).toEqual([])
  return Date.now() - started
}

/** The diagram list the SERVER answers to this user's session. */
async function listedDiagrams(context: BrowserContext, landscapeId: string, versionId: string): Promise<Array<{ id: string; name: string }>> {
  const items: Array<{ id: string; name: string }> = []
  let cursor: string | null = null
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({ landscapeId, versionId, limit: '200', ...(cursor ? { cursor } : {}) })
    const answer = await context.request.get(`/api/model/diagrams/page?${query}`)
    if (!answer.ok()) throw new Error(`/api/model/diagrams/page answered ${answer.status()}`)
    const body = await answer.json() as { items: Array<{ id: string; name: string }>; nextCursor?: string | null }
    items.push(...body.items)
    cursor = body.nextCursor ?? null
    if (!cursor) break
  }
  return items
}

async function regimeOf(context: BrowserContext, landscapeId: string): Promise<string | null> {
  const answer = await context.request.get('/api/platform/workspaces/regime')
  if (!answer.ok()) return null
  const workspaces = (await answer.json() as { workspaces: Array<{ landscapeId: string; regime: string }> }).workspaces
  return workspaces.find((w) => w.landscapeId === landscapeId)?.regime ?? null
}

async function landscapesOf(context: BrowserContext): Promise<Array<{ id: string; defaultVersionId?: string; versions: Array<{ id: string; status?: string; isDefault?: boolean }> }>> {
  const answer = await context.request.get('/api/landscapes')
  if (!answer.ok()) return []
  return (await answer.json() as { landscapes: any[] }).landscapes
}

const registryWriteHeads = (landscapeId: string) => Number(sql(
  `SELECT count(*) FROM read_model_static_documents WHERE landscape_id = :'p1' AND kind = 'registry-shard'`, landscapeId)[0][0])

// ── the shared state ────────────────────────────────────────────────────────

type ArmFacts = {
  landscapeId: string
  versionId: string
  paulDiagram: string
  marieDiagram: string
  importedDiagram: string | null
  /** Current names of the objects each diagram must draw. */
  paulNames: string[]
  marieNames: string[]
  importedNames: string[]
  shareToken: string | null
}
const facts: Partial<Record<Arm, ArmFacts>> = {}

let paulContext: BrowserContext
let paul: Page
let marieContext: BrowserContext
let marie: Page
let orgId = ''
let marieUserId = ''

test.describe.configure({ mode: 'serial' })

test.describe('the enterprise summary scenario — qualification « espace entreprise » sous cellules', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(600_000)
    await cellsHealthy()
    paulContext = await newContext(browser)
    const session = await devLogin(paulContext, PAUL)
    expect(session.isPlatformAdmin, 'Paul is the bench\'s bootstrap platform admin').toBe(true)
    orgId = session.orgId!
    expect(orgId).toBeTruthy()
    paul = await paulContext.newPage()

    // Marie: invited into Paul's organisation as a plain MEMBER, in no team.
    const invite = await paulContext.request.post(`/api/orgs/${orgId}/invites`, { data: { email: MARIE, role: 'member', teamIds: [] } })
    expect(invite.status(), await invite.text()).toBe(201)
    const token = new URL(((await invite.json()) as { acceptUrl: string }).acceptUrl).pathname.split('/').pop()!
    marieContext = await newContext(browser)
    const marieSession = await devLogin(marieContext, MARIE, 'invite')
    marieUserId = marieSession.userId
    const accepted = await marieContext.request.post(`/api/auth/invite/${token}/accept`)
    expect(accepted.status(), await accepted.text()).toBe(200)
    await ensureSession(marieContext, MARIE)
    marie = await marieContext.newPage()
    const [role] = sql(`SELECT role FROM org_members WHERE org_id = :'p1' AND user_id = :'p2'`, orgId, marieUserId)
    expect(role?.[0], 'Marie is a member, not an administrator').toBe('member')
    const [admin] = sql(`SELECT is_platform_admin FROM users WHERE id = :'p1'`, marieUserId)
    expect(admin?.[0]).toBe('f')
    observe('setup', 'users', { orgId, marieUserId, marieRole: role[0] })
  })

  test.afterAll(async () => {
    // Never leave a cell down for whoever uses the bench next.
    try { compose('up', '-d', '--no-deps', 'sync-cell-a', 'sync-cell-b') } catch { /* best effort */ }
    await paulContext?.close().catch(() => {})
    await marieContext?.close().catch(() => {})
  })

  test('[promoted] a promoted workspace that has rotated serves an enterprise', async ({ browser }) => {
    test.setTimeout(3_600_000)
    const arm: Arm = 'promoted'
    let landscapeId = ''
    let versionId = ''

    await test.step('0. an ordinary workspace whose object write head has ROTATED, then promoted', async () => {
      const seed = await paulContext.request.post(`/api/orgs/${orgId}/seed`)
      expect(seed.status(), await seed.text()).toBe(201)
      landscapeId = ((await seed.json()) as { result: { landscapeId: string } }).result.landscapeId
      // The seed grants its generated teams: Paul's epoch moves.
      await ensureSession(paulContext, PAUL)
      const landscape = (await landscapesOf(paulContext)).find((l) => l.id === landscapeId)!
      versionId = String(sql(`SELECT default_version_id FROM landscapes WHERE id = :'p1'`, landscapeId)[0][0])
      expect(landscape, 'the seeded landscape is listed').toBeTruthy()

      // Ordinary head rotation ON for this workspace, a low threshold, cells
      // recreated to read it (it is read at boot).
      Object.assign(composeEnv, {
        SYNC_FAILOVER_ORDINARY_HEAD_ROTATION: 'on',
        SYNC_FAILOVER_ORDINARY_HEAD_ROTATION_ALLOWLIST: `${landscapeId}/${versionId}`,
        SYNC_FAILOVER_ORDINARY_HEAD_ROTATION_MAX_CHANGES: '6',
      })
      compose('up', '-d', '--no-deps', '--force-recreate', 'sync-cell-a', 'sync-cell-b')
      await cellsHealthy()
      await owner(await cookieHeader(paulContext))

      const retired = () => Number(sql(
        `SELECT count(*) FROM read_model_ordinary_head_retirements WHERE landscape_id = :'p1' AND version_id = :'p2' AND collection = 'object'`,
        landscapeId, versionId)[0][0])
      await paul.goto(`${ws(landscapeId, versionId)}/model`)
      await expect(paul.getByTestId('mo-search')).toBeVisible({ timeout: 120_000 })
      const row = paul.locator('tr[data-testid^="mo-row-"]').first()
      await expect(row).toBeVisible({ timeout: 120_000 })
      const objectId = (await row.getAttribute('data-testid'))!.replace(/^mo-row-/, '')
      await row.click()
      const description = paul.getByTestId('object-description')
      await expect(description).toBeVisible({ timeout: 30_000 })
      let edits = 0
      let last = ''
      const deadline = Date.now() + 480_000
      while (retired() < 3) {
        expect(Date.now() < deadline, `VOID: 3 rotations within 8 min (${edits} edits made)`).toBe(true)
        for (let burst = 0; burst < 4; burst += 1) {
          edits += 1
          last = `Rotation edit ${edits} ${STAMP}`
          await description.fill(last)
          await paul.waitForTimeout(250)
        }
        await description.blur()
        await paul.waitForTimeout(3_500)
      }
      // The last edit reached the server (this page has no sync bar).
      await expect.poll(() => roObjectById(landscapeId, versionId, objectId)?.shortDescription, { timeout: 120_000 }).toBe(last)
      const rotations = retired()
      await paul.goto('about:blank')

      // The operator's route. Transient refusals (read model catching up, a
      // session still counted) are waited out; anything else is the answer.
      let status = 0
      let body: any = {}
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const response = await paulContext.request.post('/api/platform/workspace/promote-summary', {
          data: { landscapeId, versionId, apply: true }, timeout: 180_000,
        })
        status = response.status()
        body = await response.json().catch(() => ({}))
        const codes: string[] = (body.blockers ?? []).map((b: { code: string }) => b.code)
        if (status !== 409 && status !== 503) break
        if (status === 409 && codes.some((code) => !['read-model-not-caught-up', 'peers-connected'].includes(code))) break
        await delay(3_000)
      }
      expect(status, `promotion: ${JSON.stringify(body)}`).toBe(200)
      // SERVER: summary, promoted, the edit made before the rotations kept.
      expect(await regimeOf(paulContext, landscapeId)).toBe('summary')
      expect(sql(`SELECT source FROM read_model_static_workspaces WHERE landscape_id = :'p1'`, landscapeId)[0]?.[0]).toBe('promoted')
      await expect.poll(() => roObjectById(landscapeId, versionId, objectId)?.shortDescription, { timeout: 120_000 }).toBe(last)
      // SCREEN: the promoted workspace opens and draws its diagram.
      await paul.goto(ws(landscapeId, versionId))
      await waitReady(paul)
      await paul.getByTestId('canvas-2d').waitFor({ state: 'visible', timeout: 120_000 })
      await expect.poll(() => canvasInk(paul), { timeout: 60_000 }).toBeGreaterThan(0.002)
      await shot(paul, 'promoted-0-opened-after-promotion')
      observe(arm, 'rotated-then-promoted', { landscapeId, versionId, rotations, edits, objectId, promotion: body?.applied ?? body?.outcome ?? null })
    })

    await enterpriseScenario(browser, arm, () => ({ landscapeId, versionId }))
  })

  test('[born] a workspace born summary serves an enterprise', async ({ browser }) => {
    test.setTimeout(3_600_000)
    const arm: Arm = 'born'
    let landscapeId = ''
    let versionId = ''

    await test.step('0. the operator creates an « espace entreprise »', async () => {
      await ensureSession(paulContext, PAUL)
      await paul.goto('/app')
      await paul.waitForURL(/\/app\/landscape\//, { timeout: 90_000 })
      await waitReady(paul)
      await openNav(paul, 'workspace-landscapes')
      await paul.getByTestId('workspace-landscapes').click()
      await paul.getByTestId('new-landscape-name').fill(`Entreprise née ${STAMP}`)
      await paul.getByTestId('new-landscape-summary').check()
      const answer = paul.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/landscapes',
        { timeout: 60_000 },
      )
      await paul.getByTestId('new-landscape-add').click()
      const created = await answer
      expect(created.status(), await created.text()).toBe(202)
      landscapeId = ((await created.json()) as { landscape: { id: string } }).landscape.id
      await expect(paul.getByTestId(`landscape-preparing-${landscapeId}`)).toBeVisible({ timeout: 15_000 })
      await shot(paul, 'born-0-preparing')
      await expect.poll(() => new URL(paul.url()).pathname.match(/\/landscape\/([^/]+)\//)?.[1] ?? null,
        { timeout: 300_000, message: 'the operator was never taken into the new workspace' }).toBe(landscapeId)
      await waitReady(paul)
      versionId = String(sql(`SELECT default_version_id FROM landscapes WHERE id = :'p1'`, landscapeId)[0][0])
      // SERVER: summary, the birth applied once.
      expect(await regimeOf(paulContext, landscapeId)).toBe('summary')
      expect(sql(`SELECT state FROM summary_birth_requests WHERE landscape_id = :'p1'`, landscapeId)[0]?.[0]).toBe('applied')
      expect(registryWriteHeads(landscapeId)).toBe(1)
      await paul.getByTestId('canvas-2d').waitFor({ state: 'visible', timeout: 120_000 })
      await shot(paul, 'born-0-entered')
      observe(arm, 'born', { landscapeId, versionId })
    })

    await enterpriseScenario(browser, arm, () => ({ landscapeId, versionId }))
  })

  // Found by this scenario on 2026-12-07 (an internal measurement record, defect
  // `composition-reverted`): in a summary workspace, an object added to a
  // diagram AFTER a reload reaches the diagram's document and, for a while,
  // its `ro_diagrams` composition — but not its registry stub, which keeps
  // the creation's `objectIds`. The next pass of the same registry head (here
  // the fold of another diagram) projects that stub over the row, and every
  // cold client stops drawing the object. Reduced to those three moves.
  test('[composition] a placement made after a reload survives the next registry fold', async ({ browser }) => {
    test.setTimeout(900_000)
    const f = facts.born
    expect(f, 'the born arm ran first and left its workspace').toBeTruthy()
    const { landscapeId, versionId } = f!
    const composition = (diagramId: string): string[] => {
      const [row] = sql(`SELECT data->'objectIds' FROM ro_diagrams WHERE landscape_id = :'p1' AND version_id = :'p2' AND id = :'p3'`,
        landscapeId, versionId, diagramId)
      return row ? JSON.parse(row[0]) as string[] : []
    }
    const idOf = (objectName: string): string | null => roObjectByName(landscapeId, versionId, objectName)[0]?.id ?? null
    const first = `composition first ${STAMP}`
    const late = `composition after reload ${STAMP}`
    await ensureSession(paulContext, PAUL)
    await paul.goto(ws(landscapeId, versionId))
    await waitReady(paul)
    const diagramId = await createDiagramWithSystem(paul, `composition diagram ${STAMP}`, first)
    await expect.poll(() => idOf(first), { timeout: 120_000, message: 'the first system reached ro_objects' }).not.toBeNull()
    await expect.poll(() => composition(diagramId), { timeout: 120_000 }).toEqual([idOf(first)])
    // 1. A reload: the diagram is no longer this session's own creation.
    await openDiagram(paul, landscapeId, versionId, diagramId)
    await addSystem(paul, late)
    await expect.poll(() => idOf(late), { timeout: 120_000, message: 'the late system reached ro_objects' }).not.toBeNull()
    const lateId = idOf(late)!
    await expect.poll(() => composition(diagramId), { timeout: 120_000, message: 'the late placement reached the composition' })
      .toEqual(expect.arrayContaining([idOf(first), lateId]))
    // 2. Another diagram, folded into the same registry head.
    const other = await createDiagramWithSystem(paul, `composition other ${STAMP}`, `composition other system ${STAMP}`)
    await expect.poll(() => roDiagramIds(landscapeId, versionId), { timeout: 120_000 }).toContain(other)
    // 3. SERVER: the late placement is still in the composition, 30 s on.
    const samples: string[][] = []
    for (let i = 0; i < 15; i += 1) {
      samples.push(composition(diagramId))
      await delay(2_000)
    }
    observe('composition', 'samples', { diagramId, lateId, samples: samples.map((s) => s.length) })
    expect(samples.filter((s) => !s.includes(lateId)), 'samples where the late placement was gone').toEqual([])
    // SCREEN: a cold profile draws both systems.
    const cold = await coldProfile(browser, paulContext)
    try {
      await openDiagram(cold.page, landscapeId, versionId, diagramId)
      await canvasDraws(cold.page, [first, late], 'composition-cold-draws-both')
    } finally {
      await cold.context.close()
    }
  })

  test('[restore] a backup restored in place brings both enterprise workspaces back', async ({ browser }) => {
    test.setTimeout(1_800_000)
    const arms = (Object.keys(facts) as Arm[]).filter((arm) => facts[arm])
    expect(arms.length, 'no arm ran before the restore').toBeGreaterThan(0)
    const bundle = join(RUN_DIR, 'backup-bundle')
    const databaseUrl = `postgres://maplespire:maplespire@127.0.0.1:${PG_PORT}/maplespire`
    const canaryName = `Canary after backup ${STAMP}`
    let canaryDiagram = ''
    const first = facts[arms[0]]!

    await test.step('1. backup of the live database (the operator\'s CLI)', async () => {
      await ensureSession(paulContext, PAUL)
      const result = spawnSync('npm', ['--prefix', 'server', 'run', '--silent', 'backup:database', '--',
        '--output', bundle, '--docker-container', container('postgres')], {
        cwd: root, encoding: 'utf8', env: { ...process.env, DATABASE_URL: databaseUrl }, maxBuffer: 64 * 1024 * 1024, timeout: 900_000,
      })
      const line = (result.stdout ?? '').split('\n').find((l) => l.includes('backup.database.completed'))
      expect(result.status, `backup: ${result.stderr?.slice(-2_000)}`).toBe(0)
      expect(line, 'the backup printed no completion line').toBeTruthy()
      const completed = JSON.parse(line!)
      expect(completed.outcome).toBe('passed')
      expect(existsSync(join(bundle, 'manifest.json')), 'the bundle has a manifest').toBe(true)
      observe('restore', 'backup', { tables: completed.tables, automergeDocuments: completed.automergeDocuments, dumpBytes: completed.dumpBytes })
    })

    await test.step('2. a canary written AFTER the backup', async () => {
      await openDiagram(paul, first.landscapeId, first.versionId, first.paulDiagram)
      canaryDiagram = await createDiagramWithSystem(paul, canaryName, `${canaryName} object`)
      await waitReady(paul)
      await serverPollObjects(first.landscapeId, first.versionId, [`${canaryName} object`], 'canary')
      observe('restore', 'canary', { canaryDiagram })
    })

    await test.step('3. restore into an EMPTY database, verified, then put in place of the live one', async () => {
      // Warm profiles hold work in IndexedDB that the restore takes back; a
      // live tab would push it again. Only cold profiles look after this.
      await paul.goto('about:blank')
      await marie.goto('about:blank')
      sqlOn('postgres', 'DROP DATABASE IF EXISTS maplespire_restored')
      sqlOn('postgres', 'CREATE DATABASE maplespire_restored OWNER maplespire')
      const restore = spawnSync('npm', ['--prefix', 'server', 'run', '--silent', 'restore:database', '--',
        '--bundle', bundle, '--docker-container', container('postgres'), '--asset-target', join(RUN_DIR, 'restored-assets')], {
        cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 900_000,
        env: { ...process.env, DATABASE_URL: databaseUrl, RESTORE_DATABASE_URL: `postgres://maplespire:maplespire@127.0.0.1:${PG_PORT}/maplespire_restored` },
      })
      const line = (restore.stdout ?? '').split('\n').find((l) => l.includes('backup.database.restore_verified'))
      expect(restore.status, `restore: ${restore.stdout?.slice(-2_000)} ${restore.stderr?.slice(-2_000)}`).toBe(0)
      const verified = JSON.parse(line!)
      expect(verified.outcome, 'the restore verified the bundle').toBe('passed')
      // In place: every process holding the database stopped, the live one
      // kept aside (never dropped), the restored one renamed into its place.
      compose('stop', 'sync-ws-router', 'sync-cell-b', 'sync-cell-a')
      sqlOn('postgres', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('maplespire', 'maplespire_restored') AND pid <> pg_backend_pid()`)
      sqlOn('postgres', 'DROP DATABASE IF EXISTS maplespire_before_restore')
      sqlOn('postgres', 'ALTER DATABASE maplespire RENAME TO maplespire_before_restore')
      sqlOn('postgres', 'ALTER DATABASE maplespire_restored RENAME TO maplespire')
      compose('up', '-d', '--no-deps', 'sync-cell-a', 'sync-cell-b', 'sync-ws-router')
      await cellsHealthy()
      observe('restore', 'restored', { outcome: verified.outcome, routingReset: verified.routingReset?.outcome ?? null })
    })

    await test.step('4. both workspaces are back, the canary is not', async () => {
      // SERVER.
      expect(roDiagramIds(first.landscapeId, first.versionId), 'the canary written after the backup is gone').not.toContain(canaryDiagram)
      expect(roObjectByName(first.landscapeId, first.versionId, `${canaryName} object`)).toEqual([])
      await ensureSession(paulContext, PAUL)
      await ensureSession(marieContext, MARIE)
      for (const arm of arms) {
        const f = facts[arm]!
        expect(await regimeOf(paulContext, f.landscapeId), `${arm}: still summary after the restore`).toBe('summary')
        await serverPollObjects(f.landscapeId, f.versionId, [...f.paulNames, ...f.marieNames, ...f.importedNames], `${arm} restored`)
        const listed = (await listedDiagrams(marieContext, f.landscapeId, f.versionId)).map((d) => d.id)
        for (const id of [f.paulDiagram, f.marieDiagram, ...(f.importedDiagram ? [f.importedDiagram] : [])]) {
          expect(listed, `${arm}: Marie's session lists ${id} after the restore`).toContain(id)
        }
        if (f.shareToken) {
          const anonymous = await newContext(browser)
          try {
            expect((await anonymous.request.get(`/api/shares/${f.shareToken}`)).status(), `${arm}: the share link survived`).toBe(200)
          } finally { await anonymous.close() }
        }
      }
      // SCREEN: cold profiles of both users, every diagram drawn.
      const paulCold = await coldProfile(browser, paulContext)
      const marieCold = await coldProfile(browser, marieContext)
      try {
        for (const arm of arms) {
          const f = facts[arm]!
          await openDiagram(paulCold.page, f.landscapeId, f.versionId, f.paulDiagram)
          await canvasDraws(paulCold.page, f.paulNames, `restore-${arm}-paul-diagram`)
          await openDiagram(marieCold.page, f.landscapeId, f.versionId, f.marieDiagram)
          await canvasDraws(marieCold.page, f.marieNames, `restore-${arm}-marie-diagram`)
          if (f.importedDiagram) {
            await openDiagram(marieCold.page, f.landscapeId, f.versionId, f.importedDiagram)
            await canvasDraws(marieCold.page, f.importedNames, `restore-${arm}-imported-diagram`)
          }
          await diagramCards(marieCold.page, f.landscapeId, f.versionId, [f.paulDiagram, f.marieDiagram], `restore-${arm}-diagrams-page`)
        }
      } finally {
        await paulCold.context.close()
        await marieCold.context.close()
      }
      observe('restore', 'verified', { arms })
    })
  })
})

/**
 * THE scenario, the same for both arms. Every step ends on an oracle on the
 * screen and one on the server; any failure fails the arm.
 */
async function enterpriseScenario(browser: Browser, arm: Arm, workspace: () => { landscapeId: string; versionId: string }): Promise<void> {
  const { landscapeId, versionId } = workspace()
  const f: ArmFacts = {
    landscapeId, versionId, paulDiagram: '', marieDiagram: '', importedDiagram: null,
    paulNames: [], marieNames: [], importedNames: [], shareToken: null,
  }
  const name = (what: string) => `${arm} ${what} ${STAMP}`

  await test.step('1. Marie reads the workspace ONLY through a team grant', async () => {
    await ensureSession(marieContext, MARIE)
    // Before the grant: no access, its root and its diagram list refused.
    // (`GET /api/landscapes` lists the ORG's registry, names included, to
    // every member — by design, `index.ts`; authorization is RBAC's.)
    const accessOf = async () => {
      const answer = await marieContext.request.get(`/api/me/workspace-access?landscapeId=${landscapeId}&versionId=${versionId}`)
      expect(answer.status(), await answer.text()).toBe(200)
      return ((await answer.json()) as { access: { canRead: boolean; canWrite: boolean } }).access
    }
    const before = await accessOf()
    expect(before.canRead, 'Marie must not read it before the grant').toBe(false)
    const refused = await marieContext.request.get(`/api/automerge/root?landscapeId=${landscapeId}&versionId=${versionId}`)
    expect(refused.status(), 'the root before the grant').toBeGreaterThanOrEqual(400)
    const refusedList = await marieContext.request.get(`/api/model/diagrams/page?landscapeId=${landscapeId}&versionId=${versionId}&limit=10`)
    expect(refusedList.status(), 'the diagram list before the grant').toBeGreaterThanOrEqual(400)
    // The grant: a team, read+write on this landscape's scope, Marie in it.
    const team = await paulContext.request.post(`/api/orgs/${orgId}/teams`, { data: { name: `Équipe ${arm} ${STAMP}` } })
    expect(team.status(), await team.text()).toBeLessThan(300)
    const teamId = ((await team.json()) as { id: string }).id
    const matrix = await paulContext.request.get(`/api/orgs/${orgId}/access`)
    const { scopes } = (await matrix.json()) as { scopes: Array<{ id: string; kind: string; landscapeId?: string | null }> }
    const scope = scopes.find((s) => s.kind === 'landscape' && s.landscapeId === landscapeId)
    expect(scope, 'the landscape has a scope in the access matrix').toBeTruthy()
    const grant = await paulContext.request.put(`/api/orgs/${orgId}/access`, {
      data: { changes: [{ teamId, scopeId: scope!.id, resourceType: '*', canRead: true, canWrite: true, expectedUpdatedAt: null }] },
    })
    expect(grant.status(), await grant.text()).toBe(200)
    const member = await paulContext.request.put(`/api/orgs/${orgId}/teams/${teamId}/members/${marieUserId}`)
    expect(member.status(), await member.text()).toBe(204)
    await ensureSession(marieContext, MARIE)
    // SERVER: Marie's only way in is that team (no direct grant, member role).
    await expect.poll(async () => { await ensureSession(marieContext, MARIE); return accessOf() }, { timeout: 60_000 })
      .toEqual(expect.objectContaining({ canRead: true, canWrite: true }))
    observe(arm, 'access-before-grant', { access: before, root: refused.status(), diagramList: refusedList.status() })
    const viaTeams = Number(sql(
      `SELECT count(*) FROM team_members tm JOIN team_scope_permissions p ON p.team_id = tm.team_id
        JOIN scopes s ON s.id = p.scope_id WHERE tm.user_id = :'p1' AND s.landscape_id = :'p2'`, marieUserId, landscapeId)[0][0])
    expect(viaTeams, 'exactly one team grant reaches Marie on this landscape').toBe(1)
    const orgWide = Number(sql(
      `SELECT count(*) FROM team_members tm JOIN team_scope_permissions p ON p.team_id = tm.team_id
        JOIN scopes s ON s.id = p.scope_id WHERE tm.user_id = :'p1' AND s.kind = 'org'`, marieUserId)[0][0])
    expect(orgWide, 'no org-wide grant reaches Marie').toBe(0)
    expect(sql(`SELECT role FROM org_members WHERE org_id = :'p1' AND user_id = :'p2'`, orgId, marieUserId)[0]?.[0]).toBe('member')
    observe(arm, 'access', { teamId, scopeId: scope!.id, grantsViaTeams: viaTeams, orgWideGrants: orgWide })
    // SCREEN: she opens it, drawn.
    await marie.goto(ws(landscapeId, versionId))
    await waitReady(marie)
    await marie.getByTestId('canvas-2d').waitFor({ state: 'visible', timeout: 120_000 })
    await shot(marie, `${arm}-1-marie-opens`)
  })

  await test.step('2. Paul and Marie create a diagram with a system AT ONCE', async () => {
    await paul.goto(ws(landscapeId, versionId))
    await waitReady(paul)
    const [paulDiagram, marieDiagram] = await Promise.all([
      createDiagramWithSystem(paul, name('Paul diagram'), name('Paul system')),
      createDiagramWithSystem(marie, name('Marie diagram'), name('Marie system')),
    ])
    f.paulDiagram = paulDiagram
    f.marieDiagram = marieDiagram
    f.paulNames = [name('Paul system')]
    f.marieNames = [name('Marie system')]
    await Promise.all([waitReady(paul), waitReady(marie)])
    // SERVER: both diagrams and both systems; each session lists the other's.
    const serverMs = await serverPollObjects(landscapeId, versionId, [...f.paulNames, ...f.marieNames], `${arm} concurrent`)
    await expect.poll(async () => {
      const listed = new Map((await listedDiagrams(marieContext, landscapeId, versionId)).map((d) => [d.id, d.name]))
      return [listed.get(paulDiagram), listed.get(marieDiagram)]
    }, { timeout: 240_000, intervals: [3_000] }).toEqual([name('Paul diagram'), name('Marie diagram')])
    expect(registryWriteHeads(landscapeId), 'one registry write head').toBe(1)
    // SCREEN: each opens the other's diagram, drawn.
    await openDiagram(paul, landscapeId, versionId, marieDiagram)
    await canvasDraws(paul, f.marieNames, `${arm}-2-paul-sees-marie-diagram`)
    await openDiagram(marie, landscapeId, versionId, paulDiagram)
    await canvasDraws(marie, f.paulNames, `${arm}-2-marie-sees-paul-diagram`)
    await diagramCards(marie, landscapeId, versionId, [paulDiagram, marieDiagram], `${arm}-2-marie-diagrams-page`)
    observe(arm, 'concurrent-create', { paulDiagram, marieDiagram, serverMs })
  })

  let formerOwner: Cell
  let standby: Cell

  await test.step('3. the server is cut (every cell SIGKILLed); both work offline', async () => {
    ;({ owner: formerOwner, standby } = await owner(await cookieHeader(paulContext)))
    await openDiagram(paul, landscapeId, versionId, f.paulDiagram)
    await openDiagram(marie, landscapeId, versionId, f.marieDiagram)
    docker('kill', '-s', 'KILL', container('sync-cell-a'), container('sync-cell-b'))
    const cutAt = Date.now()
    // SERVER: nothing answers.
    for (const cell of cells) expect(await cellReady(cell), `${cell.service} still answers`).toBe(false)
    // SCREEN: both see they are offline, and keep working.
    await Promise.all([paul, marie].map((page) => expect.poll(() => syncStatus(page), { timeout: 90_000 }).not.toBe('ready')))
    const offlineStatus = { paul: await syncStatus(paul), marie: await syncStatus(marie) }
    await addSystem(paul, name('Paul offline system'))
    await addSystem(marie, name('Marie offline system'))
    f.paulNames.push(name('Paul offline system'))
    f.marieNames.push(name('Marie offline system'))
    await canvasDraws(paul, f.paulNames, `${arm}-3-paul-offline`)
    await canvasDraws(marie, f.marieNames, `${arm}-3-marie-offline`)
    // SERVER: the offline work is NOT there yet.
    expect(roObjectByName(landscapeId, versionId, name('Paul offline system'))).toEqual([])
    // Let the local writes reach IndexedDB before anything else happens.
    await paul.waitForTimeout(3_000)
    observe(arm, 'server-cut', { formerOwner: formerOwner.service, offlineStatus, offlineMs: Date.now() - cutAt })
  })

  await test.step('4. the BACKUP cell alone comes back, takes the partition, and receives the offline work', async () => {
    const startedAt = Date.now()
    compose('up', '-d', '--no-deps', standby.service)
    const cookie = await cookieHeader(paulContext)
    const state = await waitFor(`${standby.service} to own the partition`, async () => {
      const s = await ownership(standby, cookie).catch(() => null)
      return s?.partitionIndex === 0 && s.ready === true ? s : null
    }, 180_000)
    const ownedMs = Date.now() - startedAt
    expect(await cellReady(formerOwner), 'the former owner is still down').toBe(false)
    const retries = { paul: await waitReady(paul, 300_000), marie: await waitReady(marie, 300_000) }
    // SERVER: the offline work arrived, through the backup cell.
    const replayMs = await serverPollObjects(landscapeId, versionId, [...f.paulNames, ...f.marieNames], `${arm} failover replay`)
    // SCREEN: COLD profiles of each see the other's offline work drawn.
    const marieCold = await coldProfile(browser, marieContext)
    const paulCold = await coldProfile(browser, paulContext)
    try {
      await openDiagram(marieCold.page, landscapeId, versionId, f.paulDiagram)
      await canvasDraws(marieCold.page, f.paulNames, `${arm}-4-marie-cold-sees-paul-offline-work`)
      await openDiagram(paulCold.page, landscapeId, versionId, f.marieDiagram)
      await canvasDraws(paulCold.page, f.marieNames, `${arm}-4-paul-cold-sees-marie-offline-work`)
    } finally {
      await marieCold.context.close()
      await paulCold.context.close()
    }
    // The former owner returns, as the standby.
    compose('up', '-d', '--no-deps', formerOwner.service)
    await cellsHealthy()
    observe(arm, 'failover', { newOwner: standby.service, ownedMs, replayMs, tryAgain: retries, generation: state.generation ?? null })
  })

  await test.step('5. Paul copies the version; the copy opens with the offline work drawn', async () => {
    await ensureSession(paulContext, PAUL)
    await paul.goto(ws(landscapeId, versionId))
    await waitReady(paul)
    const anchor = paul.getByTestId('version-follow-default')
    for (let attempt = 0; attempt < 4 && !(await anchor.isVisible().catch(() => false)); attempt += 1) {
      await openNav(paul, 'workspace-versions')
      await paul.getByTestId('workspace-versions').click()
      await anchor.waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {})
    }
    const sourceRow = paul.getByTestId(`version-row-${versionId}`)
    await expect(sourceRow).toBeVisible({ timeout: 30_000 })
    const responded = paul.waitForResponse((response) =>
      response.request().method() === 'POST' && /\/api\/landscapes\/[^/]+\/versions$/.test(response.url()), { timeout: 60_000 })
    await sourceRow.hover()
    await sourceRow.getByTestId('version-duplicate').click({ force: true })
    const response = await responded
    expect(response.status(), await response.text()).toBe(200)
    const { version } = await response.json() as { version: { id: string; status: string } }
    const copyId = version.id
    await expect(paul.getByTestId(`version-preparing-${copyId}`)).toBeVisible({ timeout: 30_000 })
    await shot(paul, `${arm}-5-copy-preparing`)
    const requestedAt = Date.now()
    await expect(paul.getByTestId(`version-preparing-${copyId}`), 'the copy was never published').toBeHidden({ timeout: 600_000 })
    const publishedMs = Date.now() - requestedAt
    // SERVER: active, and its diagram list (the copy's own) has Paul's.
    await expect.poll(async () => (await landscapesOf(paulContext)).find((l) => l.id === landscapeId)?.versions.find((v) => v.id === copyId)?.status,
      { timeout: 120_000 }).toBe('active')
    // A fresh copy's projector attaches on first read and answers 503 until
    // then (`server/src/backup/coldApi.ts`, "503 is retried, not failed");
    // measured once on the born arm, 2026-12-07. A 503 that lasts fails here.
    await expect.poll(async () => (await listedDiagrams(paulContext, landscapeId, copyId).catch((error: Error) => {
      if (/answered 503$/.test(error.message)) return [] as Array<{ id: string }>
      throw error
    })).map((d) => d.id), { timeout: 120_000 })
      .toEqual(expect.arrayContaining([f.paulDiagram, f.marieDiagram]))
    // SCREEN: the copy draws Paul's diagram with his offline system.
    await openDiagram(paul, landscapeId, copyId, f.paulDiagram)
    await canvasDraws(paul, f.paulNames, `${arm}-5-copy-draws-paul-diagram`)
    observe(arm, 'version-copy', { copyId, publishedMs })
  })

  await test.step('6. Marie makes a DEEP draft, renames in it while Paul renames in the parent, and merges', async () => {
    await ensureSession(marieContext, MARIE)
    await marie.goto(`${ws(landscapeId, versionId)}/drafts`)
    await marie.getByTestId('new-draft-button').click({ timeout: 60_000 })
    const deep = marie.getByTestId('create-draft-deep')
    await expect(deep, 'a summary workspace offers the deep draft').toBeVisible({ timeout: 30_000 })
    await deep.check()
    await marie.locator('input[type="text"]').last().fill(name('Marie deep draft'))
    const draftResponse = marie.waitForResponse((r) => r.request().method() === 'POST' && /\/drafts$/.test(r.url()), { timeout: 60_000 })
    await marie.getByTestId('create-draft-confirm').click()
    const created = await draftResponse
    expect(created.status(), await created.text()).toBeLessThan(300)
    const { draft } = await created.json() as { draft: { id: string; status: string } }
    const draftRow = marie.getByTestId(`draft-row-${draft.id}`)
    await expect(draftRow).toContainText(/In progress/i, { timeout: 600_000 })
    await shot(marie, `${arm}-6-deep-draft-ready`)
    // In the draft: her diagram is there, drawn; she renames her system.
    await openDiagram(marie, landscapeId, draft.id, f.marieDiagram)
    await canvasDraws(marie, f.marieNames, `${arm}-6-draft-draws-marie-diagram`)
    const marieRenamed = name('Marie system merged')
    const paulRenamed = name('Paul system renamed in parent')
    // At the same time, Paul renames HIS system in the parent.
    await Promise.all([
      renameObject(marie, landscapeId, draft.id, name('Marie system'), marieRenamed),
      renameObject(paul, landscapeId, versionId, name('Paul system'), paulRenamed),
    ])
    f.paulNames = f.paulNames.map((n) => (n === name('Paul system') ? paulRenamed : n))
    // The review and the merge, from the draft.
    await openDiagram(marie, landscapeId, draft.id, f.marieDiagram)
    let review: { changes: unknown[]; conflicts: unknown[] } | null = null
    for (let attempt = 0; attempt < 30 && !review?.changes.length; attempt += 1) {
      const answer = marie.waitForResponse((r) => r.url().includes(`/drafts/${draft.id}/changes`) && r.request().method() === 'GET', { timeout: 60_000 })
      const trigger = marie.getByTestId('changes-dropdown-trigger')
      await expect(trigger).toBeEnabled({ timeout: 120_000 })
      await trigger.click()
      const r = await answer
      expect(r.status(), await r.text()).toBe(200)
      review = await r.json() as { changes: unknown[]; conflicts: unknown[] }
      if (!review.changes.length) { await trigger.click(); await marie.waitForTimeout(2_000) }
    }
    expect(review!.changes.length, 'the review lists Marie\'s rename').toBeGreaterThan(0)
    expect(review!.conflicts, 'no conflict: they renamed different objects').toEqual([])
    await shot(marie, `${arm}-6-review`)
    await marie.getByTestId('review-merge-button').click()
    const mergeButton = marie.getByTestId('merge-button')
    await expect(mergeButton).toBeEnabled({ timeout: 30_000 })
    const merged = marie.waitForResponse((r) => r.url().includes(`/drafts/${draft.id}/merge`) && r.request().method() === 'POST', { timeout: 300_000 })
    await mergeButton.click()
    const mergeResponse = await merged
    expect(mergeResponse.status(), await mergeResponse.text()).toBe(200)
    f.marieNames = f.marieNames.map((n) => (n === name('Marie system') ? marieRenamed : n))
    // SERVER: merged; the parent holds both renames.
    await expect.poll(async () => {
      const answer = await marieContext.request.get(`/api/landscapes/${landscapeId}/drafts`)
      const body = await answer.json().catch(() => ({})) as { drafts?: Array<{ id: string; status: string }> }
      return body.drafts?.find((d) => d.id === draft.id)?.status ?? null
    }, { timeout: 120_000 }).toBe('merged')
    await serverPollObjects(landscapeId, versionId, [marieRenamed, paulRenamed], `${arm} merge`)
    // SCREEN: a cold Paul sees the merged name on Marie's diagram in the parent.
    const paulCold = await coldProfile(browser, paulContext)
    try {
      await openDiagram(paulCold.page, landscapeId, versionId, f.marieDiagram)
      await canvasDraws(paulCold.page, f.marieNames, `${arm}-6-paul-cold-sees-merge`)
      await openDiagram(paulCold.page, landscapeId, versionId, f.paulDiagram)
      await canvasDraws(paulCold.page, f.paulNames, `${arm}-6-paul-cold-sees-his-parent-rename`)
    } finally {
      await paulCold.context.close()
    }
    observe(arm, 'deep-draft-merge', { draftId: draft.id, changes: review!.changes.length })
  })

  await test.step('7. export holds what the server holds; a Structurizr DSL is imported INTO the workspace', async () => {
    // EXPORT, from the editor's Share dialog.
    await openDiagram(paul, landscapeId, versionId, f.paulDiagram)
    if ((await paul.getByTestId('workspace-right-sidebar').count()) === 0) await paul.getByTestId('show-properties-panel').click()
    await paul.getByTestId('open-share').click()
    await expect(paul.getByTestId('share-modal')).toBeVisible({ timeout: 30_000 })
    await paul.getByTestId('share-tab-export').click()
    await paul.getByTestId('export-type-json').click()
    await paul.getByTestId('export-json-landscape').click()
    const [download] = await Promise.all([paul.waitForEvent('download', { timeout: 300_000 }), paul.getByTestId('export-download').click()])
    const exported = JSON.parse(readFileSync((await download.path())!, 'utf8'))
    await paul.keyboard.press('Escape').catch(() => {})
    const exportedObjects: Array<{ id: string; name: string }> = exported.objects ?? exported.model?.objects ?? []
    const exportedNames = new Set(exportedObjects.map((o) => o.name))
    const serverNames = roObjectNames(landscapeId, versionId)
    // SERVER oracle: the export holds EVERY object the server holds.
    expect(exportedObjects.length, 'the export lists as many objects as ro_objects').toBe(serverNames.length)
    expect(serverNames.filter((n) => !exportedNames.has(n)), 'objects missing from the export').toEqual([])
    for (const n of [...f.paulNames, ...f.marieNames]) expect(exportedNames, `the export has ${n}`).toContain(n)

    // IMPORT into THIS workspace, from the Diagrams page.
    const user = name('Imported user')
    const system = name('Imported system')
    const viewKey = `Imported${arm}${STAMP}`
    const dsl = [
      'workspace {',
      '  model {',
      `    u = person "${user}"`,
      `    s = softwareSystem "${system}"`,
      '    u -> s "Uses"',
      '  }',
      '  views {',
      `    systemContext s "${viewKey}" {`,
      '      include *',
      '      autolayout lr',
      '    }',
      '  }',
      '}',
    ].join('\n')
    const diagramsBefore = new Set(roDiagramIds(landscapeId, versionId))
    await paul.goto(`${ws(landscapeId, versionId)}/diagrams`)
    await paul.getByTestId('create-diagram-button').click({ timeout: 60_000 })
    await paul.getByTestId('create-import').click()
    await expect(paul.getByTestId('import-modal')).toBeVisible({ timeout: 30_000 })
    await paul.getByTestId('import-source-structurizr').click()
    await paul.getByTestId('import-textarea').fill(dsl)
    await paul.getByTestId('import-parse').click()
    await expect(paul.getByTestId('import-preview')).toBeVisible({ timeout: 120_000 })
    // The DSL source lands in THIS workspace by construction (it declares no
    // `chooseTarget`); a source that does would offer « current » here.
    if (await paul.getByTestId('import-target').count()) await paul.getByTestId('import-target-current').click()
    await shot(paul, `${arm}-7-import-preview`)
    await paul.getByTestId('import-generate').click()
    await expect(paul.getByTestId('import-modal')).toBeHidden({ timeout: 180_000 })
    f.importedNames = [user, system]
    // SERVER: the imported objects and a new diagram.
    await serverPollObjects(landscapeId, versionId, f.importedNames, `${arm} import`)
    const imported = await waitFor('the imported diagram in ro_diagrams', () =>
      roDiagramIds(landscapeId, versionId).find((id) => !diagramsBefore.has(id)) ?? null, 240_000)
    f.importedDiagram = imported
    // SCREEN: a cold Marie opens it, drawn.
    const marieCold = await coldProfile(browser, marieContext)
    try {
      await openDiagram(marieCold.page, landscapeId, versionId, imported)
      await canvasDraws(marieCold.page, f.importedNames, `${arm}-7-marie-cold-sees-import`)
    } finally {
      await marieCold.context.close()
    }
    observe(arm, 'export-import', { exportedObjects: exportedObjects.length, serverObjects: serverNames.length, importedDiagram: imported })
  })

  await test.step('8. a public share link, opened signed out, draws Paul\'s diagram', async () => {
    await openDiagram(paul, landscapeId, versionId, f.paulDiagram)
    if ((await paul.getByTestId('workspace-right-sidebar').count()) === 0) await paul.getByTestId('show-properties-panel').click()
    await paul.getByTestId('open-share').click()
    await expect(paul.getByTestId('share-modal')).toBeVisible({ timeout: 30_000 })
    await paul.getByTestId('share-tab-share').click()
    const enable = paul.getByTestId('share-enable-toggle')
    await expect(enable).toBeEnabled({ timeout: 30_000 })
    if ((await enable.getAttribute('aria-checked')) !== 'true') await enable.click()
    await expect(enable).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 })
    await paul.getByTestId('share-audience-public').click()
    await paul.waitForTimeout(1_000)
    const url = ((await paul.getByTestId('share-link-url').textContent()) ?? '').trim()
    expect(url).toMatch(/\/share\/.+$/)
    const token = url.split('/share/')[1]!.replace(/[?#].*$/, '')
    f.shareToken = token
    await paul.keyboard.press('Escape').catch(() => {})
    // SERVER: the link row, enabled, for this diagram.
    const [row] = sql(`SELECT enabled, diagram_id FROM shared_links WHERE token = :'p1'`, token)
    expect(row, 'shared_links has the token').toBeTruthy()
    expect(row[0]).toBe('t')
    expect(row[1]).toBe(f.paulDiagram)
    // SCREEN: a signed-out stranger.
    const stranger = await newContext(browser)
    try {
      const page = await stranger.newPage()
      expect((await stranger.request.get(`/api/shares/${token}`)).status()).toBe(200)
      await page.goto(`/share/${token}`)
      await canvasDraws(page, f.paulNames, `${arm}-8-stranger-sees-share`, 'viewer-canvas-2d')
    } finally {
      await stranger.close()
    }
    observe(arm, 'share', { token: token.slice(0, 6) })
  })

  facts[arm] = f
  observe(arm, 'done', { landscapeId, versionId, paulDiagram: f.paulDiagram, marieDiagram: f.marieDiagram })
}
