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
 * the born-summary workspace, on a real stack: a workspace BORN summary — « espace entreprise »
 * chosen by a human at creation — and the dashboard's recommendation.
 *
 *  1. Marie, an ORG admin who is not the operator, is not offered the choice in
 *     the workspace menu, and the server refuses her request outright (403).
 *     The owner decided on 2026-12-01 that the summary regime stays the
 *     operator's.
 *  2. Paul, the operator (platform admin), ticks « espace entreprise » in the
 *     workspace menu and creates a landscape. The creation answers at once
 *    : the menu lists it « Preparing… », the server lists it
 *     `preparing` and refuses its root, while the owner process promotes it
 *     from its queue; then Paul is taken into it, under the SUMMARY
 *     contract (the bridge's own probe), and the dashboard lists it summary
 *     (a server answer). He creates a diagram and a named object online, then
 *     goes OFFLINE (HTTP aborted, sync socket refused), creates a second
 *     diagram and a second named object, and comes back. Marie, in a COLD
 *     profile, finds both diagrams through the Diagrams page and both objects,
 *     under Paul's names, through the Model Objects page.
 *  3. The dashboard (`/platform/workspaces`) recommends promoting the BIG
 *     workspace (its read-model stats were set past both thresholds by the
 *     harness), shows the measurement each recommendation rests on, offers no
 *     control that applies it — and the workspace is still ordinary after.
 *  4. The operator's doors on the born workspace, through the routes: a
 *     demotion, a REPORT of the promotion (which must change nothing), a
 *     re-promotion — each applied one audited (the harness judges the lines).
 *
 * Run through `node scripts/e2e-summary-visibility.mjs --suite=born`, which
 * seeds HOME and BIG and judges the server half after the spec
 * (`judgeBornFacts`: the static row, ONE audit line by Paul, the writes in
 * `ro_*`, nothing left by Marie's refusal, BIG still ordinary). The tests run
 * in file order and share the result file.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { syncBar } from '../support/workspaceReady'
import { flushLocal, goOffline, goOnline, installServerRouting } from './helpers'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const API_BASE = process.env.E2E_BOOT_API ?? 'http://localhost:3587'
const RESULT_FILE = process.env.E2E_BORN_RESULT_FILE ?? null

type Workspace = { landscapeId: string; versionId: string }
const HOME: Workspace | null = process.env.E2E_BORN_HOME ? JSON.parse(process.env.E2E_BORN_HOME) : null
const BIG: Workspace | null = process.env.E2E_BORN_BIG ? JSON.parse(process.env.E2E_BORN_BIG) : null
const STAMP = Date.now().toString(36)

type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => { currentDiagramId: string | null; selectedItems: Array<{ type: string; id: string }> } }
}

/** Merge into the result file the harness judges (the tests share it). */
function record(patch: Record<string, unknown>): void {
  if (!RESULT_FILE) return
  const current = existsSync(RESULT_FILE) ? JSON.parse(readFileSync(RESULT_FILE, 'utf8')) : {}
  writeFileSync(RESULT_FILE, JSON.stringify({ ...current, ...patch }, null, 2))
}

function requireWorkspaces(): { home: Workspace; big: Workspace } {
  expect(HOME, 'E2E_BORN_HOME is not set: run through `e2e-summary-visibility.mjs --suite=born`').toBeTruthy()
  expect(BIG, 'E2E_BORN_BIG is not set: run through `e2e-summary-visibility.mjs --suite=born`').toBeTruthy()
  return { home: HOME!, big: BIG! }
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
    return !!state && !!state.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
}

async function contract(page: Page): Promise<boolean | null> {
  return page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null).catch(() => null)
}

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    const shown = await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)
    if (shown) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

async function cold(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  return { context, page: await context.newPage() }
}

async function enterWorkspace(page: Page, ws: Workspace): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
  await booted(page)
}

const landscapeFromUrl = (page: Page) => new URL(page.url()).pathname.match(/\/landscape\/([^/]+)\//)?.[1] ?? null
const diagramFromUrl = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

/** A named object on the ACTIVE diagram, through the real Create palette and
 * the properties panel's name field (as `workspace-switch-share.spec.ts`). */
async function addNamedObject(page: Page, name: string): Promise<string> {
  if ((await page.getByTestId('workspace-right-sidebar').count()) === 0) {
    await page.getByTestId('show-properties-panel').click()
  }
  if ((await page.getByTestId('create-shape-palette').count()) === 0) await page.getByTestId('add-shape').click()
  await expect(page.getByTestId('create-shape-palette')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('quick-add-system').click()
  const field = page.getByTestId('object-name')
  await expect(field, 'creating a shape must select it and open its editor').toBeVisible({ timeout: 30_000 })
  await field.fill(name)
  await field.blur()
  await expect(field).toHaveValue(name)
  const id = await page.evaluate(() => {
    const selected = (window as ProbeWindow).__modelStore?.getState().selectedItems ?? []
    return selected.find((item) => item.type === 'object')?.id ?? null
  })
  expect(id, 'the new shape is not the selection').toBeTruthy()
  if ((await page.getByTestId('create-palette-close').count()) > 0) await page.getByTestId('create-palette-close').click()
  return id!
}

/** A new context diagram, renamed. */
async function addNamedDiagram(page: Page, name: string): Promise<string> {
  const before = diagramFromUrl(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const id = diagramFromUrl(page)!
  const field = page.getByTestId('diagram-name')
  await field.fill(name)
  await field.press('Enter').catch(() => {})
  await field.blur().catch(() => {})
  await expect(field).toHaveValue(name)
  return id
}

test.describe('the born-summary workspace — espace entreprise dès la création', () => {
  test('Marie (administratrice d\'organisation) ne se voit pas proposer le choix, et le serveur la refuse', async ({ browser }) => {
    test.setTimeout(240_000)
    const { home } = requireWorkspaces()
    const marie = await cold(browser)
    try {
      await signIn(marie.page, MARIE)
      await enterWorkspace(marie.page, home)
      await marie.page.getByTestId('nav-menu').click()
      await marie.page.getByTestId('workspace-landscapes').click()
      // She CAN create landscapes (an org admin) — so the absence below is the
      // operator rule, not a read-only menu.
      await expect(marie.page.getByTestId('new-landscape-name')).toBeVisible({ timeout: 30_000 })
      await expect(marie.page.getByTestId('new-landscape-summary')).toHaveCount(0)
      await marie.page.screenshot({ path: test.info().outputPath('marie-menu-no-enterprise-choice.png') })

      const refusedName = `born-summary refused ${STAMP}`
      record({ refusedName })
      const response = await marie.context.request.post(`${API_BASE}/api/landscapes`, {
        data: { name: refusedName, summary: true }, timeout: 60_000,
      })
      expect(response.status(), `Marie's summary creation answered ${response.status()}: ${await response.text()}`).toBe(403)
      expect((await response.json()).error).toContain('platform admin')
      const list = await marie.context.request.get(`${API_BASE}/api/landscapes`)
      const names = ((await list.json()) as { landscapes: Array<{ name: string }> }).landscapes.map((l) => l.name)
      expect(names, 'a refused request must create nothing').not.toContain(refusedName)
      // The dashboard's data is the operator's too: every workspace's name and size.
      const regimes = await marie.context.request.get(`${API_BASE}/api/platform/workspaces/regime`)
      expect(regimes.status(), 'the regime list must be refused to a non-operator').toBe(403)
    } finally {
      await marie.context.close()
    }
  })

  test('Paul (opérateur) crée un espace entreprise, y travaille en ligne et hors ligne ; Marie, profil froid, voit son travail', async ({ browser }) => {
    test.setTimeout(600_000)
    const { home } = requireWorkspaces()
    const paul = await cold(browser)
    const page = paul.page
    // BEFORE the first load: the offline step below refuses the live socket.
    await installServerRouting(page)
    try {
      await signIn(page, PAUL)
      await enterWorkspace(page, home)
      expect(await contract(page), 'HOME is an ordinary workspace').toBe(false)

      // ── the gesture: « espace entreprise », ticked by a human ─────────────
      const name = `Entreprise ${STAMP}`
      await page.getByTestId('nav-menu').click()
      await page.getByTestId('workspace-landscapes').click()
      await page.getByTestId('new-landscape-name').fill(name)
      const choice = page.getByTestId('new-landscape-summary')
      await expect(choice).toBeVisible()
      await expect(page.getByText('Enterprise workspace (summary)')).toBeVisible()
      await expect(choice).not.toBeChecked()
      await choice.check()
      await page.screenshot({ path: test.info().outputPath('paul-menu-enterprise-ticked.png') })
      const createdAt = Date.now()
      const answer = page.waitForResponse(
        (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/landscapes',
        { timeout: 60_000 },
      )
      await page.getByTestId('new-landscape-add').click()
      // the creation answers at once (202) — the promotion is queued
      // and run by the process that owns the workspace.
      const created = await answer
      expect(created.status(), `the creation answered ${created.status()}`).toBe(202)
      const answered = (await created.json()) as { landscape: { id: string; defaultVersionId: string }; summary: { state: string } }
      expect(answered.summary.state).toBe('pending')
      const landscapeId = answered.landscape.id
      const createMs = Date.now() - createdAt
      // The menu says it is being prepared, and lists it « Preparing… », not
      // openable, until its owner has promoted it.
      await expect(page.getByTestId('new-landscape-summary-preparing')).toBeVisible({ timeout: 10_000 })
      await expect(page.getByTestId(`landscape-preparing-${landscapeId}`)).toBeVisible({ timeout: 10_000 })
      await page.screenshot({ path: test.info().outputPath('paul-enterprise-preparing.png') })
      // While it is owed, EVERY process lists it preparing and refuses its root
      // (the guarantee the born-summary workspace held on one process only). Polled until Paul
      // lands; the polls answered while the row was still owed are the evidence.
      const polls: Array<{ atMs: number; status: string | null; root: number }> = []
      const deadline = Date.now() + 150_000
      while (landscapeFromUrl(page) === home.landscapeId && Date.now() < deadline) {
        const during = await page.request.get(`${API_BASE}/api/landscapes`)
        const listed = ((await during.json()) as { landscapes: Array<{ id: string; defaultVersionId: string; versions: Array<{ id: string; status?: string; rootUrl: string }> }> })
          .landscapes.find((l) => l.id === landscapeId)
        const version = listed?.versions.find((v) => v.id === listed.defaultVersionId)
        const root = await page.request.get(`${API_BASE}/api/automerge/root?landscapeId=${landscapeId}&versionId=current`)
        if (version?.status === 'preparing') {
          expect(version.rootUrl, 'a preparing version must not hand out its root').toBe('')
          expect(root.status(), 'the root of a workspace being prepared must be refused').toBe(409)
        }
        polls.push({ atMs: Date.now() - createdAt, status: version?.status ?? null, root: root.status() })
        await page.waitForTimeout(500)
      }
      await expect.poll(() => landscapeFromUrl(page), { timeout: 60_000, message: 'Paul was never taken into the new landscape' })
        .toBe(landscapeId)
      expect(polls.filter((poll) => poll.status === 'preparing').length,
        `no list was taken while the promotion was owed: ${JSON.stringify(polls)}`).toBeGreaterThan(0)
      record({ listPollsDuringBirth: polls.length, createMs })
      const birthMs = Date.now() - createdAt
      await page.keyboard.press('Escape').catch(() => {})
      await booted(page)
      await expect.poll(() => contract(page), { timeout: 90_000, message: 'the new landscape did not open under the SUMMARY contract' })
        .toBe(true)
      const listed = await page.request.get(`${API_BASE}/api/landscapes`)
      const born = ((await listed.json()) as { landscapes: Array<{ id: string; defaultVersionId: string }> }).landscapes
        .find((l) => l.id === landscapeId)
      expect(born?.defaultVersionId, 'the new landscape is not in the server list').toBeTruthy()
      const ws: Workspace = { landscapeId, versionId: born!.defaultVersionId }
      record({ born: ws, birthMs })
      // SERVER oracle of the regime: the operator dashboard's own answer.
      const regimes = await page.request.get(`${API_BASE}/api/platform/workspaces/regime`)
      expect(regimes.status()).toBe(200)
      const row = ((await regimes.json()) as { workspaces: Array<{ landscapeId: string; regime: string }> }).workspaces
        .find((w) => w.landscapeId === landscapeId)
      expect(row?.regime, 'the server does not list the born workspace as summary').toBe('summary')
      await page.screenshot({ path: test.info().outputPath('paul-born-workspace.png') })

      // ── online work ───────────────────────────────────────────────────────
      const objects: Record<string, string> = {}
      const diagramIds: string[] = []
      const onlineDiagram = `Born online ${STAMP}`
      diagramIds.push(await addNamedDiagram(page, onlineDiagram))
      const onlineObject = `Born object online ${STAMP}`
      objects[await addNamedObject(page, onlineObject)] = onlineObject
      await expect(syncBar(page), 'the online work never settled').toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

      // ── offline work ──────────────────────────────────────────────────────
      await goOffline(page, { live: true })
      const offlineDiagram = `Born offline ${STAMP}`
      diagramIds.push(await addNamedDiagram(page, offlineDiagram))
      const offlineObject = `Born object offline ${STAMP}`
      objects[await addNamedObject(page, offlineObject)] = offlineObject
      await flushLocal(page)
      const offlineStatus = await syncBar(page).getAttribute('data-status').catch(() => null)
      expect(offlineStatus, 'offline, the badge must not claim the work is saved').not.toBe('ready')
      await page.screenshot({ path: test.info().outputPath('paul-offline-work.png') })
      await goOnline(page)
      await expect(syncBar(page), 'the offline work never synced once back online').toHaveAttribute('data-status', 'ready', { timeout: 180_000 })
      record({ diagramIds, objects, diagramNames: [onlineDiagram, offlineDiagram], offlineStatus })
      await paul.context.close()

      // ── Marie, a COLD profile, through the server-answered views ──────────
      const marie = await cold(browser)
      try {
        await signIn(marie.page, MARIE)
        await enterWorkspace(marie.page, ws)
        await expect.poll(() => contract(marie.page), { timeout: 90_000 }).toBe(true)
        await openNav(marie.page, 'nav-diagrams')
        await marie.page.getByTestId('nav-diagrams').click()
        const search = marie.page.getByTestId('diagrams-search')
        await expect(search).toBeVisible({ timeout: 60_000 })
        for (const [index, diagramName] of [onlineDiagram, offlineDiagram].entries()) {
          await search.fill(diagramName)
          await expect(marie.page.getByTestId(`diagram-card-${diagramIds[index]}`), `Marie does not see "${diagramName}"`)
            .toBeVisible({ timeout: 60_000 })
        }
        await marie.page.screenshot({ path: test.info().outputPath('marie-cold-diagrams.png') })
        await openNav(marie.page, 'nav-model-objects')
        await marie.page.getByTestId('nav-model-objects').click()
        const objectSearch = marie.page.getByTestId('mo-search')
        await expect(objectSearch).toBeVisible({ timeout: 60_000 })
        for (const [id, objectName] of Object.entries(objects)) {
          await objectSearch.fill(objectName)
          // The NAME in the row is the oracle, not the row's existence.
          await expect(marie.page.getByTestId(`mo-row-${id}`), `Marie does not see "${objectName}"`)
            .toContainText(objectName, { timeout: 60_000 })
        }
        await marie.page.screenshot({ path: test.info().outputPath('marie-cold-objects.png') })
      } finally {
        await marie.context.close()
      }
    } finally {
      await paul.context.close().catch(() => {})
    }
  })

  test('le tableau de bord recommande la promotion au-delà des seuils cités, sans jamais l\'appliquer', async ({ browser }) => {
    test.setTimeout(240_000)
    const { home, big } = requireWorkspaces()
    record({ big, home })
    const paul = await cold(browser)
    try {
      await signIn(paul.page, PAUL)
      // Through the console's own navigation, as an operator reaches it.
      await paul.page.goto('/platform', { waitUntil: 'domcontentloaded' })
      await paul.page.getByRole('link', { name: 'Workspace regimes' }).click({ timeout: 60_000 })
      await paul.page.waitForURL('**/platform/workspaces', { timeout: 30_000 })
      const pageRoot = paul.page.getByTestId('platform-workspace-regimes')
      await expect(pageRoot).toBeVisible({ timeout: 60_000 })
      const recommended = paul.page.getByTestId(`regime-recommend-${big.landscapeId}/${big.versionId}`)
      await expect(recommended).toBeVisible({ timeout: 60_000 })
      await expect(recommended).toContainText('12,000')
      await expect(recommended).toContainText('capacity bench on three native cells')
      await expect(recommended).toContainText('§5ter')
      await expect(paul.page.getByTestId('regime-thresholds')).toContainText('3 919–4 062 ms')
      await expect(paul.page.getByTestId(`regime-row-${big.landscapeId}/${big.versionId}`)).toHaveAttribute('data-regime', 'ordinary')
      await expect(paul.page.getByTestId(`regime-row-${home.landscapeId}/${home.versionId}`)).not.toHaveAttribute('data-recommendation', 'recommend-promotion')
      // Nothing on the page can apply it.
      await expect(pageRoot.getByRole('button')).toHaveCount(0)
      await paul.page.screenshot({ path: test.info().outputPath('dashboard-recommendation.png'), fullPage: true })
      // Still ordinary after the visit, by the server's answer.
      await paul.page.reload({ waitUntil: 'domcontentloaded' })
      await expect(paul.page.getByTestId(`regime-row-${big.landscapeId}/${big.versionId}`)).toHaveAttribute('data-regime', 'ordinary', { timeout: 60_000 })
    } finally {
      await paul.context.close()
    }
  })

  test('les portes de l\'opérateur : dépromotion, rapport sans effet, re-promotion — chacune auditée par la route', async ({ browser }) => {
    test.setTimeout(300_000)
    requireWorkspaces()
    const recorded = RESULT_FILE && existsSync(RESULT_FILE) ? JSON.parse(readFileSync(RESULT_FILE, 'utf8')) : {}
    const born = recorded.born as Workspace | undefined
    expect(born, 'the born workspace of the previous test is not recorded').toBeTruthy()
    // A context with no page on the workspace: the doors measure the census.
    const paul = await cold(browser)
    try {
      await signIn(paul.page, PAUL)
      await paul.page.goto('about:blank')
      const regimeOf = async () => {
        const answer = await paul.context.request.get(`${API_BASE}/api/platform/workspaces/regime`)
        return ((await answer.json()) as { workspaces: Array<{ landscapeId: string; versionId: string; regime: string }> })
          .workspaces.find((w) => w.landscapeId === born!.landscapeId && w.versionId === born!.versionId)?.regime ?? null
      }
      /** One door, applied, retrying only a read model still catching up or a census that lags a closed tab. */
      const door = async (route: string, data: Record<string, unknown>) => {
        let status = 0
        let body: { applied?: unknown; blockers?: Array<{ code: string }> } = {}
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const response = await paul.context.request.post(`${API_BASE}/api/platform/workspace/${route}`, {
            data: { ...born, ...data }, timeout: 180_000,
          })
          status = response.status()
          body = await response.json().catch(() => ({}))
          const codes = (body.blockers ?? []).map((blocker) => blocker.code)
          if (status !== 409 || !codes.every((code) => code === 'read-model-not-caught-up' || code === 'peers-connected')) break
          await new Promise((resolve) => setTimeout(resolve, 3_000))
        }
        return { status, body }
      }
      const demoted = await door('demote-summary', { apply: true })
      expect(demoted.status, `demotion: ${JSON.stringify(demoted.body)}`).toBe(200)
      expect(await regimeOf()).toBe('ordinary')
      // A REPORT changes nothing — the dry run of the promotion door.
      const report = await door('promote-summary', {})
      expect(report.status, `report: ${JSON.stringify(report.body)}`).toBe(200)
      expect(report.body.applied ?? null).toBeNull()
      expect(await regimeOf(), 'a report must not promote').toBe('ordinary')
      const promoted = await door('promote-summary', { apply: true })
      expect(promoted.status, `promotion: ${JSON.stringify(promoted.body)}`).toBe(200)
      expect(await regimeOf()).toBe('summary')
      record({ doors: { demote: true, promote: true } })
    } finally {
      await paul.context.close()
    }
  })
})
