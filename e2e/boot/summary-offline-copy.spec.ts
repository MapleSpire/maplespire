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
 * the COMPLETE offline copy of a summary workspace of
 * 10 000 diagrams, on a real stack, with the server STOPPED.
 *
 *  1. Paul (warm profile, NO copy) and Marie (cold profile) open the summary
 *     fixture online. Marie makes it available offline through Settings.
 *  2. The server STOPS (this stack's control endpoint).
 *  3. Marie, Diagrams page: the banner says COMPLETE at generation G with its
 *     date, never "partial"; the footer says 10 000; every one of the 10 000
 *     cards is loaded through "load more", each id once. The search answers
 *     from the copy.
 *  4. Marie opens FIVE diagrams outside her session's window: each is drawn
 *     (its members resolved, ink on the canvas, its DiagramDoc's layouts) and
 *     editable (the DiagramDoc came from the copy into the local store).
 *  5. Model Objects and Model Connections answer from the copy, with the
 *     complete banner.
 *  6. Marie creates a diagram, still offline. She RELOADS (warm profile,
 *     server still down): the copy is still complete, the footer counts her
 *     creation too.
 *  7. Paul — no copy — reaches the Diagrams page with the server down: the
 *     banner stays "partial", never "complete".
 *  8. The server STARTS. Marie's creation reaches `ro_diagrams`; Paul, on a
 *     COLD profile, finds its card through the server-answered search.
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=offline-copy`
 * (it seeds the 10 000-diagram fixture and gives the spec the server
 * control). Without them it fails; it never skips.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''
const OBSERVATIONS = process.env.E2E_OFFLINE_COPY_OBSERVATIONS ?? null
const LANDSCAPE = process.env.E2E_SUMMARY_LANDSCAPE ?? ''
const VERSION = process.env.E2E_SUMMARY_VERSION ?? ''
/** The exit's size, and the fixture's (`seed:performance --profile offline`,
 * `OFFLINE_COPY_PERFORMANCE_SEED_SCALE`): checked against `ro_diagrams`
 * before anything else, so another fixture is VOID, never a pass. */
const EXPECTED_DIAGRAMS = 10_000
const OPENED_OFF_WINDOW = 5

type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean; bfsActive?: boolean }
  __modelStore?: { getState: () => {
    currentDiagramId: string | null
    diagrams: Array<{ id: string; name: string; objectIds: string[]; layouts?: Record<string, unknown> }>
    objects: Array<{ id: string }>
  } }
  __automergeStatus?: { getState: () => { editReady: boolean; visualReady: boolean } }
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
  }, undefined, { timeout: 180_000 })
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

async function gotoView(page: Page, view: 'diagrams' | 'model-objects' | 'connections'): Promise<void> {
  await openNav(page, `nav-${view}`)
  await page.getByTestId(`nav-${view}`).click({ timeout: 30_000 })
}

async function profile(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  const page = await context.newPage()
  await page.addInitScript(() => {
    localStorage.removeItem('maplespire:bootFromServer')
    localStorage.removeItem('maplespire:serverReadModel')
    localStorage.removeItem('maplespire:modelPaging')
  })
  page.on('console', (message) => {
    const text = message.text()
    if (text.includes('offline_copy.diagram_docs')) observe({ event: 'console', who: email, text })
  })
  await signIn(page, email)
  return { context, page }
}

async function enterSummary(page: Page): Promise<void> {
  await page.goto(`/app/landscape/${LANDSCAPE}/version/${VERSION}`, { waitUntil: 'domcontentloaded' })
  await booted(page)
  await expect.poll(() => contract(page), { timeout: 120_000, message: 'the fixture is not on the summary contract: VOID' }).toBe(true)
}

const routeDiagram = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

/** The REAL Settings UI (`e2e/boot/helpers.ts`, `makeAvailableOffline`), with
 * a budget for 10 000 diagrams. */
async function makeAvailableOffline(page: Page): Promise<number> {
  const started = Date.now()
  await page.getByTitle('Settings', { exact: true }).click()
  const section = page.getByTestId('settings-offline-section')
  await expect(section).toBeVisible()
  await section.getByRole('button', { name: 'Make available offline' }).click()
  await expect(section.getByText('Available offline', { exact: true })).toBeVisible({ timeout: 900_000 })
  const elapsed = Date.now() - started
  await page.getByRole('button', { name: 'Close settings' }).click()
  await expect(section).toBeHidden()
  return elapsed
}

async function storageUsage(page: Page): Promise<number | null> {
  return page.evaluate(async () => (await navigator.storage?.estimate?.())?.usage ?? null).catch(() => null)
}

async function footerTotal(page: Page): Promise<number> {
  const text = (await page.getByTestId('diagram-list-total').innerText()).replace(/[^\d]/g, '')
  return text === '' ? Number.NaN : Number(text)
}

const listAttr = (page: Page, name: string) => page.getByTestId('diagram-list-scroll').getAttribute(name)

/** Every card the list holds, by "load more" until it offers no more. */
async function loadEveryCard(page: Page): Promise<number> {
  const loadMore = page.getByTestId('diagram-list-load-more')
  for (let click = 0; click < 1_000; click += 1) {
    if (!(await loadMore.isVisible().catch(() => false))) break
    const before = Number(await listAttr(page, 'data-loaded-count'))
    await loadMore.click({ timeout: 30_000 })
    await expect.poll(async () => Number(await listAttr(page, 'data-loaded-count')), { timeout: 30_000 })
      .toBeGreaterThan(before)
  }
  return Number(await listAttr(page, 'data-loaded-count'))
}

interface CanvasInk { found: boolean; nonBackground: number; sampled: number; memberExpected: number | null; memberResolved: number | null; layouts: number }

async function readCanvasInk(page: Page): Promise<CanvasInk> {
  return page.evaluate(() => {
    const empty = { found: false, nonBackground: 0, sampled: 0, memberExpected: null, memberResolved: null, layouts: 0 }
    const canvas = [...document.querySelectorAll('canvas')]
      .filter((c) => c.width > 200 && c.height > 200)
      .sort((a, b) => b.width * b.height - a.width * a.height)[0]
    if (!canvas) return empty
    const context = canvas.getContext('2d')
    if (!context) return empty
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data
    const step = 4 * 7
    const histogram = new Map<number, number>()
    for (let i = 0; i < data.length; i += step) {
      const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4)
      histogram.set(key, (histogram.get(key) ?? 0) + 1)
    }
    let modeKey = 0
    let modeCount = -1
    for (const [key, count] of histogram) if (count > modeCount) { modeCount = count; modeKey = key }
    const bg = [((modeKey >> 8) & 15) << 4, ((modeKey >> 4) & 15) << 4, (modeKey & 15) << 4]
    let sampled = 0
    let nonBackground = 0
    for (let i = 0; i < data.length; i += step) {
      sampled += 1
      if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 40) nonBackground += 1
    }
    const state = (window as ProbeWindow).__modelStore?.getState() ?? null
    const diagram = state ? state.diagrams.find((d) => d.id === state.currentDiagramId) : undefined
    const resident = new Set((state?.objects ?? []).map((o) => o.id))
    return {
      found: true,
      nonBackground,
      sampled,
      memberExpected: diagram?.objectIds?.length ?? null,
      memberResolved: diagram?.objectIds ? diagram.objectIds.filter((id) => resident.has(id)).length : null,
      layouts: diagram?.objectIds ? diagram.objectIds.filter((id) => Boolean(diagram.layouts?.[id])).length : 0,
    }
  })
}

/** One creation through the interface, offline. */
async function createDiagramOffline(page: Page, name: string): Promise<string> {
  const before = routeDiagram(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const id = routeDiagram(page)!
  await page.waitForFunction((wanted) => (window as ProbeWindow).__modelStore?.getState().currentDiagramId === wanted, id, { timeout: 30_000 })
  const field = page.getByTestId('diagram-name')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await field.fill(name)
    await field.press('Enter').catch(() => {})
    await field.blur().catch(() => {})
    if (await expect(field).toHaveValue(name, { timeout: 4_000 }).then(() => true, () => false)) break
  }
  await expect(field).toHaveValue(name)
  return id
}

async function flushLocal(page: Page): Promise<void> {
  await page.waitForTimeout(2_000)
  await page.evaluate(async () => {
    const flush = (window as unknown as { __repoFlush?: () => Promise<void> }).__repoFlush
    if (flush) await flush()
  }).catch(() => {})
}

test('the complete offline copy: the complete offline copy of a 10 000-diagram summary workspace, server stopped', async ({ browser }) => {
  test.setTimeout(3_600_000)
  expect(LANDSCAPE && VERSION && DATABASE_URL && CONTROL, 'run me through e2e-summary-visibility.mjs --suite=offline-copy').toBeTruthy()
  const [{ total }] = await sql<{ total: string }>(
    'SELECT count(*)::text AS total FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2', [LANDSCAPE, VERSION],
  )
  expect(Number(total), 'the fixture is not the 10 000-diagram workspace the exit names: VOID').toBe(EXPECTED_DIAGRAMS)
  // The server has just restarted on a freshly seeded 10 000-diagram fixture:
  // let the static plane drain its queue before the first boot (measured, run
  // 1: a boot started at once read the root `unavailable` while it ran).
  const drainStarted = Date.now()
  await expect.poll(async () => Number((await sql<{ lag: string }>(
    `SELECT count(*)::text AS lag FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2 AND projected_revision < revision`, [LANDSCAPE, VERSION],
  ))[0]?.lag ?? 0), { timeout: 600_000, intervals: [2_000], message: 'the static plane never drained after the seed' }).toBe(0)
  observe({ event: 'static-queue-drained', ms: Date.now() - drainStarted })
  // …and let the server publish the overlay rotations it makes on its own
  // after boot over the seeded, over-full heads (the visibility suite waits
  // for the same fact). Measured, runs 1 and 3: a first boot started during
  // them read the ROOT `unavailable after 8 attempts` and failed; a boot after
  // them did not. That is a boot-during-rotation behaviour of its own, not
  // what this spec measures.
  await expect.poll(async () => (await sql<{ collection: string }>(
    `SELECT DISTINCT collection FROM read_model_overlay_rotations
      WHERE landscape_id = $1 AND version_id = $2 AND status = 'published'`, [LANDSCAPE, VERSION],
  )).length, { timeout: 180_000, intervals: [1_000], message: 'the post-seed overlay rotations were never published' }).toBe(2)
  observe({ event: 'post-seed-rotations-published', ms: Date.now() - drainStarted })
  const runTag = `offline-${Date.now().toString(36)}`
  let serverStopped = false

  const paul = await profile(browser, PAUL)
  const marie = await profile(browser, MARIE)
  try {
    // ── 1. online: both enter; Marie makes the version available offline ──
    await enterSummary(paul.page)
    await enterSummary(marie.page)
    const window0 = await marie.page.evaluate(() => (window as ProbeWindow).__modelStore!.getState().diagrams.map((d) => d.id))
    observe({ event: 'marie-window', size: window0.length })
    expect(window0.length, 'the session window is the WHOLE registry — this is not a summary session').toBeLessThan(EXPECTED_DIAGRAMS / 10)

    const usageBefore = await storageUsage(marie.page)
    const copyMs = await makeAvailableOffline(marie.page)
    const usageAfter = await storageUsage(marie.page)
    const status = await marie.page.evaluate(async (key) => {
      const open = indexedDB.databases ? await indexedDB.databases() : []
      return { key, databases: open.map((db) => db.name) }
    }, `${LANDSCAPE}/${VERSION}`)
    observe({ event: 'copy-complete', copyMs, usageBefore, usageAfter, usageDelta: usageBefore !== null && usageAfter !== null ? usageAfter - usageBefore : null, databases: status.databases })

    // Five diagrams OUTSIDE her window, of the fixture's 10-shape kind.
    const offWindow = await sql<{ id: string; name: string }>(
      `SELECT id, data->>'name' AS name FROM ro_diagrams
        WHERE landscape_id = $1 AND version_id = $2 AND NOT (id = ANY($3::text[]))
          AND cardinality(object_ids) = 10
        ORDER BY md5(id) LIMIT $4`,
      [LANDSCAPE, VERSION, window0, OPENED_OFF_WINDOW],
    )
    expect(offWindow).toHaveLength(OPENED_OFF_WINDOW)

    // ── 2. the server stops ───────────────────────────────────────────────
    observe({ event: 'server-stop', ...(await serverControl('stop')) })
    serverStopped = true

    // ── 3. Marie: the Diagrams page from the complete copy ────────────────
    await gotoView(marie.page, 'diagrams')
    const banner = marie.page.getByTestId('diagram-list-complete-offline')
    await expect(banner, 'the complete copy never answered the Diagrams page').toBeVisible({ timeout: 90_000 })
    await expect(marie.page.getByTestId('diagram-list-partial-offline')).toHaveCount(0)
    const generation = Number(await banner.getAttribute('data-copy-generation'))
    const completedAt = Number(await banner.getAttribute('data-copy-completed-at'))
    expect(generation).toBeGreaterThan(0)
    expect(completedAt).toBeGreaterThan(Date.now() - 3_600_000)
    expect(await listAttr(marie.page, 'data-list-source')).toBe('offline-copy')
    expect(await footerTotal(marie.page)).toBe(EXPECTED_DIAGRAMS)
    const listStarted = Date.now()
    const loaded = await loadEveryCard(marie.page)
    observe({ event: 'all-cards', loaded, ms: Date.now() - listStarted, bannerText: await banner.innerText(), generation, completedAt })
    await marie.page.screenshot({ path: test.info().outputPath('offline-diagrams-page.png') })
    expect(loaded, 'the offline list did not hold every diagram of the copy').toBe(EXPECTED_DIAGRAMS)
    expect(await footerTotal(marie.page)).toBe(EXPECTED_DIAGRAMS)

    // ── 4. five diagrams outside her window, drawn and editable ──────────
    for (const target of offWindow) {
      const known = await marie.page.evaluate(() => (window as ProbeWindow).__modelStore!.getState().diagrams.map((d) => d.id))
      expect(window0.includes(target.id), `${target.id} was in Marie's window`).toBe(false)
      await gotoView(marie.page, 'diagrams')
      const search = marie.page.getByTestId('diagrams-search')
      await expect(search).toBeVisible({ timeout: 60_000 })
      await search.fill(target.name)
      const card = marie.page.getByTestId(`diagram-card-${target.id}`)
      await expect(card, `the offline search never found ${target.id} ("${target.name}")`).toBeVisible({ timeout: 60_000 })
      expect(await listAttr(marie.page, 'data-list-source')).toBe('offline-copy')
      const opened = Date.now()
      await card.dblclick()
      await marie.page.waitForURL(new RegExp(`/diagram/${target.id}(?:[/?#]|$)`), { timeout: 60_000 })
      await marie.page.waitForFunction((wanted) => {
        const w = window as ProbeWindow
        return w.__modelStore?.getState().currentDiagramId === wanted && w.__automergeStatus?.getState().editReady === true
      }, target.id, { timeout: 120_000 })
      await marie.page.getByTestId('canvas-zoom-fit').click({ timeout: 30_000 }).catch(() => {})
      await marie.page.waitForTimeout(1_500)
      const ink = await readCanvasInk(marie.page)
      await marie.page.screenshot({ path: test.info().outputPath(`offline-canvas-${target.id}.png`) })
      observe({ event: 'opened-off-window', id: target.id, ms: Date.now() - opened, wasInStoreBefore: known.includes(target.id), ...ink })
      expect(ink.found, `${target.id}: no canvas`).toBe(true)
      expect(ink.memberExpected, `${target.id}: the diagram has no composition`).toBe(10)
      expect(ink.memberResolved, `${target.id}: members not resolved from the copy`).toBe(10)
      expect(ink.layouts, `${target.id}: the DiagramDoc's layouts did not arrive (exit (2))`).toBe(10)
      expect(ink.nonBackground / ink.sampled, `${target.id}: nothing drawn on the canvas`).toBeGreaterThan(0.002)
    }

    // ── 5. Model Objects and Model Connections from the copy ──────────────
    await gotoView(marie.page, 'model-objects')
    await expect(marie.page.getByTestId('model-objects-complete-offline')).toBeVisible({ timeout: 90_000 })
    await expect(marie.page.locator('[data-testid^="mo-row-"]').first()).toBeVisible({ timeout: 60_000 })
    await expect(marie.page.getByText("Offline results are limited to this device's current working set.")).toHaveCount(0)
    await marie.page.screenshot({ path: test.info().outputPath('offline-model-objects.png') })
    await gotoView(marie.page, 'connections')
    await expect(marie.page.getByTestId('connections-complete-offline')).toBeVisible({ timeout: 90_000 })
    await expect(marie.page.locator('[data-testid^="connection-row-"]').first()).toBeVisible({ timeout: 60_000 })
    observe({ event: 'global-pages-offline', modelObjects: true, connections: true })

    // ── 6. a creation offline; then a WARM reload, server still down ──────
    const createdName = `${runTag} Marie offline`
    const createdId = await createDiagramOffline(marie.page, createdName)
    await flushLocal(marie.page)
    observe({ event: 'created-offline', id: createdId, name: createdName })
    await marie.page.reload({ waitUntil: 'domcontentloaded' })
    await booted(marie.page)
    await gotoView(marie.page, 'diagrams')
    await expect(marie.page.getByTestId('diagram-list-complete-offline'), 'after a warm reload the copy no longer answered').toBeVisible({ timeout: 120_000 })
    await expect.poll(() => footerTotal(marie.page), { timeout: 60_000, message: 'the footer does not count the creation beside the copy' })
      .toBe(EXPECTED_DIAGRAMS + 1)
    await marie.page.getByTestId('diagrams-search').fill(createdName)
    await expect(marie.page.getByTestId(`diagram-card-${createdId}`)).toBeVisible({ timeout: 60_000 })
    observe({ event: 'warm-reload-offline', footer: EXPECTED_DIAGRAMS + 1 })

    // ── 7. Paul, no copy, server down: "partial", never "complete" ───────
    await gotoView(paul.page, 'diagrams')
    await expect(paul.page.getByTestId('diagram-list-partial-offline'), 'without a copy the banner is not "partial"').toBeVisible({ timeout: 90_000 })
    await expect(paul.page.getByTestId('diagram-list-complete-offline')).toHaveCount(0)
    await paul.page.screenshot({ path: test.info().outputPath('no-copy-partial.png') })
    observe({ event: 'no-copy-partial', partial: true })

    // ── 8. the server starts; Paul, COLD, sees Marie's creation ───────────
    observe({ event: 'server-start', ...(await serverControl('start')) })
    serverStopped = false
    await expect.poll(async () => (await sql<{ id: string }>(
      "SELECT id FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3 AND data->>'name' = $4",
      [LANDSCAPE, VERSION, createdId, createdName],
    )).length, { timeout: 300_000, intervals: [2_000], message: 'the offline creation never reached ro_diagrams' }).toBe(1)
    const cold = await profile(browser, PAUL)
    try {
      await enterSummary(cold.page)
      await gotoView(cold.page, 'diagrams')
      const search = cold.page.getByTestId('diagrams-search')
      await expect(search).toBeVisible({ timeout: 60_000 })
      await search.fill(createdName)
      await expect(cold.page.getByTestId(`diagram-card-${createdId}`), 'Paul (cold) does not see Marie\'s offline creation').toBeVisible({ timeout: 120_000 })
      expect(await listAttr(cold.page, 'data-list-source')).toBe('server')
      observe({ event: 'cold-paul-sees-creation', id: createdId })
    } finally {
      await cold.context.close()
    }
  } finally {
    if (serverStopped) await serverControl('start').catch(() => {})
    await paul.context.close().catch(() => {})
    await marie.context.close().catch(() => {})
  }
})
