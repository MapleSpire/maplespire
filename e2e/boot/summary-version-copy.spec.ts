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
 * the summary version copy — the asynchronous copy of a summary workspace, in the REAL UI, on a
 * real stack (`scripts/e2e-summary-visibility.mjs --suite=version-copy`):
 *
 *  1. Paul duplicates the summary workspace's version from the version menu.
 *     The request answers at once (< 2 s, measured on the response), the app
 *     does NOT switch, and the new row says "Preparing…" — not openable, not
 *     settable as default — with a notice saying so.
 *  2. While it is prepared, Paul renames an object of the SOURCE.
 *  3. The row turns ready on its own (the list is re-read); Paul opens the
 *     copy: it is a summary workspace, its object carries the name it had AT
 *     THE REQUEST (not Paul's later rename), and a diagram opens on the canvas
 *     (its DiagramDoc forked on that first open).
 *  4. Back on the source, a DEEP draft from the Drafts page: "Preparing…",
 *     then "In progress", then it opens.
 *  5. A deep draft OFFLINE: published and opened, the server STOPPED, a
 *     diagram created, the server back; a cold profile (another user) sees
 *     it in the draft, and not in its parent.
 *  6. A copy of a PROMOTED workspace (an ordinary org-demo landscape opened
 *     by a user, then promoted through the operator route): published, a
 *     diagram opens; the harness then runs fsck on the copy and its source
 *     (`scripts/fsck-workspaces.ts`) and requires both `clean`.
 *
 * Screenshots of each state are attached to the report.
 */

import { writeFileSync } from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import { syncBar as syncBarOf } from '../support/workspaceReady'

const DEV_EMAIL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const SUMMARY_LANDSCAPE = process.env.E2E_SUMMARY_LANDSCAPE ?? ''
const SUMMARY_VERSION = process.env.E2E_SUMMARY_VERSION ?? ''
const OBSERVATIONS = process.env.E2E_VERSION_COPY_OBSERVATIONS ?? null

type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => { currentDiagramId: string | null } }
}

const observations: Record<string, unknown> = {}
const observe = (key: string, value: unknown) => {
  observations[key] = value
  if (OBSERVATIONS) writeFileSync(OBSERVATIONS, JSON.stringify(observations, null, 2))
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const email = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    email.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await email.fill(DEV_EMAIL)
    await email.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function waitForBootedWorkspace(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state && !!state.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
}

const summaryContract = (page: Page) =>
  page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null)

async function enter(page: Page, versionId: string): Promise<void> {
  await page.goto(`/app/landscape/${SUMMARY_LANDSCAPE}/version/${versionId}`, { waitUntil: 'domcontentloaded' })
  await waitForBootedWorkspace(page)
  await expect.poll(() => summaryContract(page), { timeout: 90_000, message: `${versionId} is not a summary workspace` }).toBe(true)
}

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

async function openVersionPanel(page: Page): Promise<void> {
  const anchor = page.getByTestId('version-follow-default')
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await anchor.isVisible().catch(() => false)) return
    await openNav(page, 'workspace-versions')
    if (await anchor.isVisible().catch(() => false)) return
    await page.getByTestId('workspace-versions').click()
    if (await anchor.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) return
  }
  await expect(anchor).toBeVisible()
}

/** Rename the first object row of the Model Objects page, as a user does. */
async function renameFirstObject(page: Page, name: string): Promise<{ id: string; previousName: string }> {
  await openNav(page, 'nav-model-objects')
  await page.getByTestId('nav-model-objects').click({ timeout: 30_000 })
  await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
  const row = page.locator('tr[data-testid^="mo-row-"][draggable="true"]').first()
  await expect(row).toBeVisible({ timeout: 60_000 })
  const id = (await row.getAttribute('data-testid'))!.replace(/^mo-row-/, '')
  await row.click()
  const field = page.getByTestId('object-name')
  await expect(field).toBeVisible({ timeout: 30_000 })
  const previousName = await field.inputValue()
  await field.fill(name)
  await field.blur()
  await expect(field).toHaveValue(name)
  return { id, previousName }
}

/** The name the Model Objects page shows for `id`, searched by `query`. */
async function objectRowText(page: Page, id: string, query: string): Promise<string> {
  await openNav(page, 'nav-model-objects')
  await page.getByTestId('nav-model-objects').click({ timeout: 30_000 })
  const search = page.getByTestId('mo-search')
  await expect(search).toBeVisible({ timeout: 60_000 })
  await search.fill(query)
  const row = page.getByTestId(`mo-row-${id}`)
  await expect(row).toBeVisible({ timeout: 90_000 })
  return row.innerText()
}

test('the summary version copy: a summary version copy is PREPARING at once, published later, consistent at the request; a deep draft too', async ({ page }) => {
  test.setTimeout(900_000)
  expect(SUMMARY_LANDSCAPE, 'the harness declared no summary workspace').toBeTruthy()
  await signIn(page)
  await enter(page, SUMMARY_VERSION)

  // ── 1. Duplicate: preparing at once, no switch ─────────────────────────────
  await openVersionPanel(page)
  const sourceRow = page.getByTestId(`version-row-${SUMMARY_VERSION}`)
  await expect(sourceRow).toBeVisible({ timeout: 30_000 })
  const responded = page.waitForResponse((response) =>
    response.request().method() === 'POST' && /\/api\/landscapes\/[^/]+\/versions$/.test(response.url()), { timeout: 30_000 })
  const clickedAt = Date.now()
  await sourceRow.hover()
  await sourceRow.getByTestId('version-duplicate').click({ force: true })
  const response = await responded
  const requestMs = Date.now() - clickedAt
  expect(response.status(), await response.text()).toBe(200)
  const { version } = await response.json() as { version: { id: string; label: string; status: string } }
  expect(version.status).toBe('preparing')
  observe('request', { requestMs, status: version.status, label: version.label })
  expect(requestMs, 'the copy request must answer in under 2 s').toBeLessThan(2_000)
  const copyId = version.id

  const copyRow = page.getByTestId(`version-row-${copyId}`)
  await expect(copyRow).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId(`version-preparing-${copyId}`)).toBeVisible()
  await expect(page.getByTestId('version-preparing-notice')).toContainText(version.label)
  await expect(copyRow.getByTestId('version-switch')).toBeDisabled()
  await expect(copyRow.getByTestId(`version-make-default-${copyId}`)).toBeDisabled()
  // NOT switched: the app is still on the source.
  expect(new URL(page.url()).pathname).toContain(`/version/${SUMMARY_VERSION}`)
  await page.screenshot({ path: test.info().outputPath('1-copy-preparing.png') })
  await test.info().attach('1-copy-preparing', { path: test.info().outputPath('1-copy-preparing.png'), contentType: 'image/png' })

  // ── 2. Paul renames an object of the source while the copy is prepared ─────
  await page.keyboard.press('Escape').catch(() => {})
  const laterName = `Renamed after the copy request ${Date.now()}`
  const renamed = await renameFirstObject(page, laterName)
  const stillPreparing = await page.evaluate(async ({ landscapeId, copy }) => {
    const res = await fetch(`/api/landscapes`, { credentials: 'include' }).catch(() => null)
    if (!res?.ok) return null
    const body = await res.json() as { landscapes: Array<{ id: string; versions: Array<{ id: string; status?: string }> }> }
    return body.landscapes.find((l) => l.id === landscapeId)?.versions.find((v) => v.id === copy)?.status ?? null
  }, { landscapeId: SUMMARY_LANDSCAPE, copy: copyId })
  observe('renamedDuringCopy', { ...renamed, laterName, copyStatusAfterRename: stillPreparing })

  // ── 3. The row turns ready by itself; the copy opens, as of the request ────
  await openVersionPanel(page)
  const preparedSince = Date.now()
  await expect(page.getByTestId(`version-preparing-${copyId}`), 'the copy was never published')
    .toBeHidden({ timeout: 600_000 })
  observe('published', { observedAfterMs: Date.now() - preparedSince + (preparedSince - clickedAt) })
  await expect(copyRow.getByTestId('version-switch')).toBeEnabled()
  await page.screenshot({ path: test.info().outputPath('2-copy-ready.png') })
  await test.info().attach('2-copy-ready', { path: test.info().outputPath('2-copy-ready.png'), contentType: 'image/png' })
  await copyRow.getByTestId('version-switch').click()
  await page.waitForURL(new RegExp(`/version/${copyId}`), { timeout: 90_000 })
  await waitForBootedWorkspace(page)
  await expect.poll(() => summaryContract(page), { timeout: 90_000 }).toBe(true)
  // The object as it was AT THE REQUEST, not as Paul renamed it after.
  const inCopy = await objectRowText(page, renamed.id, renamed.previousName)
  expect(inCopy).toContain(renamed.previousName)
  expect(inCopy).not.toContain(laterName)
  observe('copyObject', { id: renamed.id, shown: inCopy.slice(0, 200) })
  // A diagram opens on the canvas (forked on this first open).
  await openNav(page, 'nav-diagrams')
  await page.getByTestId('nav-diagrams').click({ timeout: 30_000 })
  await expect(page.locator('[data-testid^="diagram-card-"]').first()).toBeVisible({ timeout: 90_000 })
  // A diagram OTHER than the one the copy booted on (that one was forked by
  // the boot's own diagram-meta): this open is its first.
  const current = await page.evaluate(() => (window as ProbeWindow).__modelStore?.getState().currentDiagramId ?? null)
  const card = page.locator(`[data-testid^="diagram-card-"]:not([data-testid="diagram-card-${current}"])`).first()
  await expect(card).toBeVisible({ timeout: 30_000 })
  const diagramId = (await card.getAttribute('data-testid'))!.replace(/^diagram-card-/, '')
  const meta = page.waitForResponse((r) => r.url().includes('/api/model/diagram-meta')
    && r.url().includes(`id=${encodeURIComponent(diagramId)}`) && r.url().includes(`versionId=${copyId}`), { timeout: 60_000 })
  // A card opens on a double click (a single click selects it).
  await card.dblclick()
  expect((await meta).status()).toBe(200)
  await page.waitForURL(new RegExp(`/diagram/${diagramId}`), { timeout: 60_000 })
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__modelStore?.getState().currentDiagramId ?? null),
    { timeout: 60_000 }).toBe(diagramId)
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 60_000 })
  await page.waitForTimeout(1_500)
  await page.screenshot({ path: test.info().outputPath('3-copy-diagram-open.png') })
  await test.info().attach('3-copy-diagram-open', { path: test.info().outputPath('3-copy-diagram-open.png'), contentType: 'image/png' })
  observe('copyDiagram', { diagramId })

  // ── 4. A deep draft of the source ─────────────────────────────────────────
  await enter(page, SUMMARY_VERSION)
  await openNav(page, 'nav-drafts')
  await page.getByTestId('nav-drafts').click({ timeout: 30_000 })
  await page.getByTestId('new-draft-button').click({ timeout: 30_000 })
  const deep = page.getByTestId('create-draft-deep')
  await expect(deep, 'a summary workspace offers the deep draft').toBeVisible({ timeout: 30_000 })
  await deep.check()
  const nameInput = page.locator('input[type="text"]').last()
  await nameInput.fill('Deep draft (e2e)')
  const draftResponse = page.waitForResponse((r) => r.request().method() === 'POST' && /\/drafts$/.test(r.url()), { timeout: 30_000 })
  await page.getByTestId('create-draft-confirm').click()
  const { draft } = await (await draftResponse).json() as { draft: { id: string; status: string } }
  expect(draft.status).toBe('preparing')
  const draftRow = page.getByTestId(`draft-row-${draft.id}`)
  await expect(draftRow).toContainText(/Preparing/i, { timeout: 30_000 })
  await page.screenshot({ path: test.info().outputPath('4-deep-draft-preparing.png') })
  await test.info().attach('4-deep-draft-preparing', { path: test.info().outputPath('4-deep-draft-preparing.png'), contentType: 'image/png' })
  await expect(draftRow).toContainText(/In progress/i, { timeout: 600_000 })
  await page.screenshot({ path: test.info().outputPath('5-deep-draft-ready.png') })
  await test.info().attach('5-deep-draft-ready', { path: test.info().outputPath('5-deep-draft-ready.png'), contentType: 'image/png' })
  // Selected (a single click): its review says plainly it is not available yet.
  await draftRow.click()
  await page.screenshot({ path: test.info().outputPath('6-deep-draft-selected.png') })
  await test.info().attach('6-deep-draft-selected', { path: test.info().outputPath('6-deep-draft-selected.png'), contentType: 'image/png' })
  // Opened (a double click).
  await draftRow.dblclick()
  await page.waitForURL(new RegExp(`/version/${draft.id}`), { timeout: 90_000 })
  await waitForBootedWorkspace(page)
  await expect.poll(() => summaryContract(page), { timeout: 90_000 }).toBe(true)
  await page.waitForTimeout(1_500)
  await page.screenshot({ path: test.info().outputPath('7-deep-draft-open.png') })
  await test.info().attach('7-deep-draft-open', { path: test.info().outputPath('7-deep-draft-open.png'), contentType: 'image/png' })
  observe('deepDraft', { id: draft.id, opened: true })
})

// ── Round 3 (coordinator): a deep draft OFFLINE, and a copy of a PROMOTED
// workspace whose fsck the harness judges. ──────────────────────────────────

const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''
const COLD_EMAIL = process.env.E2E_COLD_EMAIL ?? ''
const API_BASE = process.env.E2E_BOOT_API ?? ''
const PROMOTED = process.env.E2E_VERSION_COPY_PROMOTED ? JSON.parse(process.env.E2E_VERSION_COPY_PROMOTED) as { landscapeId: string; versionId: string } : null
const CREATED_FILE = process.env.E2E_VERSION_COPY_CREATED_FILE ?? null

async function serverControl(action: 'stop' | 'start'): Promise<void> {
  const response = await fetch(`${CONTROL}/server/${action}`, { method: 'POST' })
  const body = await response.json() as Record<string, unknown>
  if (!response.ok || body.ok !== true) throw new Error(`server ${action}: ${response.status} ${JSON.stringify(body)}`)
}

async function signInAs(page: Page, emailAddress: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const email = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    email.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await email.fill(emailAddress)
    await email.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function enterWorkspace(page: Page, landscapeId: string, versionId: string): Promise<void> {
  await page.goto(`/app/landscape/${landscapeId}/version/${versionId}`, { waitUntil: 'domcontentloaded' })
  await waitForBootedWorkspace(page)
  await expect.poll(() => summaryContract(page), { timeout: 90_000, message: `${versionId} is not a summary workspace` }).toBe(true)
}

/** The version (or draft) status as the server lists it. */
async function statusOf(page: Page, landscapeId: string, versionId: string, draft: boolean): Promise<string | null> {
  return page.evaluate(async ({ api, landscape, version, isDraft }) => {
    const url = isDraft ? `${api}/api/landscapes/${landscape}/drafts` : `${api}/api/landscapes`
    const res = await fetch(url, { credentials: 'include' }).catch(() => null)
    if (!res?.ok) return null
    const body = await res.json() as { drafts?: Array<{ id: string; status: string }>; landscapes?: Array<{ id: string; versions: Array<{ id: string; status?: string }> }> }
    if (isDraft) return body.drafts?.find((d) => d.id === version)?.status ?? null
    return body.landscapes?.find((l) => l.id === landscape)?.versions.find((v) => v.id === version)?.status ?? null
  }, { api: API_BASE, landscape: landscapeId, version: versionId, isDraft: draft })
}

const currentDiagram = (page: Page) => page.evaluate(() => (window as ProbeWindow).__modelStore?.getState().currentDiagramId ?? null)

test('the summary version copy: a DEEP DRAFT works OFFLINE — server stopped after it is published and opened, a diagram created, server back, a cold profile sees it', async ({ page, browser }) => {
  test.setTimeout(900_000)
  expect(CONTROL, 'the harness opened no server control (E2E_SERVER_CONTROL)').toBeTruthy()
  expect(COLD_EMAIL, 'the harness named no cold user (E2E_COLD_EMAIL)').toBeTruthy()
  await signIn(page)
  await enter(page, SUMMARY_VERSION)
  // The deep draft, through the API the Drafts page calls (the page itself is
  // the first test's subject), then published by the queue.
  const created = await page.evaluate(async ({ api, landscape }) => {
    const res = await fetch(`${api}/api/landscapes/${landscape}/drafts`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Offline deep draft (e2e)', deep: true }),
    })
    return { status: res.status, body: await res.json() as { draft?: { id: string; status: string } } }
  }, { api: API_BASE, landscape: SUMMARY_LANDSCAPE })
  expect(created.status).toBe(200)
  expect(created.body.draft?.status).toBe('preparing')
  const draftId = created.body.draft!.id
  await expect.poll(() => statusOf(page, SUMMARY_LANDSCAPE, draftId, true), { timeout: 600_000, intervals: [2_000] }).toBe('active')
  await enterWorkspace(page, SUMMARY_LANDSCAPE, draftId)
  await expect(syncBarOf(page), 'the deep draft never settled online').toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

  // SERVER DOWN. A diagram created in the deep draft, offline.
  await serverControl('stop')
  let diagramId: string
  try {
    await openNav(page, 'nav-diagrams')
    await page.getByTestId('nav-diagrams').click({ timeout: 30_000 })
    const before = await currentDiagram(page)
    await page.getByTestId('create-diagram-button').click({ timeout: 30_000 })
    await page.getByTestId('create-blank').click({ timeout: 30_000 })
    await expect.poll(() => currentDiagram(page), { timeout: 30_000 }).not.toBe(before)
    diagramId = (await currentDiagram(page))!
    await page.waitForTimeout(1_500)
    await page.screenshot({ path: test.info().outputPath('8-deep-draft-offline-created.png') })
    await test.info().attach('8-deep-draft-offline-created', { path: test.info().outputPath('8-deep-draft-offline-created.png'), contentType: 'image/png' })
  } finally {
    await serverControl('start')
  }
  observe('offline', { draftId, diagramId })
  // SERVER BACK: the edit reaches the server (the tab's own sync), then a
  // COLD profile — another user, nothing local — sees the card.
  await expect(syncBarOf(page), 'the offline creation never synced back').toHaveAttribute('data-status', 'ready', { timeout: 180_000 })
  const cold = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  try {
    const marie = await cold.newPage()
    await signInAs(marie, COLD_EMAIL)
    await enterWorkspace(marie, SUMMARY_LANDSCAPE, draftId)
    await openNav(marie, 'nav-diagrams')
    await marie.getByTestId('nav-diagrams').click({ timeout: 30_000 })
    await marie.getByTestId('diagrams-search').fill('New context diagram')
    await expect(marie.getByTestId(`diagram-card-${diagramId}`), 'the cold profile never saw the diagram created offline')
      .toBeVisible({ timeout: 120_000 })
    await marie.screenshot({ path: test.info().outputPath('9-deep-draft-offline-cold-profile.png') })
    await test.info().attach('9-deep-draft-offline-cold-profile', { path: test.info().outputPath('9-deep-draft-offline-cold-profile.png'), contentType: 'image/png' })
    // ...and NOT in the parent: the draft is independent.
    await enterWorkspace(marie, SUMMARY_LANDSCAPE, SUMMARY_VERSION)
    await openNav(marie, 'nav-diagrams')
    await marie.getByTestId('nav-diagrams').click({ timeout: 30_000 })
    await marie.getByTestId('diagrams-search').fill('New context diagram')
    await marie.waitForTimeout(3_000)
    await expect(marie.getByTestId(`diagram-card-${diagramId}`)).toHaveCount(0)
  } finally {
    await cold.close()
  }
  observe('offlineColdProfile', { seen: true, notInParent: true })
})

test('the summary version copy: a copy of a PROMOTED workspace (promoted through the route) is published and opens; the harness judges its fsck', async ({ page }) => {
  test.setTimeout(900_000)
  expect(PROMOTED, 'the harness declared no ordinary workspace to promote (E2E_VERSION_COPY_PROMOTED)').toBeTruthy()
  // A user opens the ORDINARY workspace first (it shards and projects, as any
  // workspace an operator promotes), leaves, and the operator promotes it.
  await signIn(page)
  await page.goto(`/app/landscape/${PROMOTED!.landscapeId}/version/${PROMOTED!.versionId}`, { waitUntil: 'domcontentloaded' })
  await waitForBootedWorkspace(page)
  expect(await summaryContract(page), 'the promoted arm must START ordinary').toBe(false)
  await expect(syncBarOf(page)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
  await page.goto('about:blank')
  let promoted: { status: number; body: { blockers?: Array<{ code: string }>; applied?: unknown } } = { status: 0, body: {} }
  const transient = new Set(['read-model-not-caught-up', 'peers-connected'])
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await page.request.post(`${API_BASE}/api/platform/workspace/promote-summary`, {
      data: { landscapeId: PROMOTED!.landscapeId, versionId: PROMOTED!.versionId, apply: true }, timeout: 180_000,
    })
    promoted = { status: response.status(), body: await response.json().catch(() => ({})) }
    const codes = (promoted.body.blockers ?? []).map((blocker) => blocker.code)
    if (promoted.status !== 409 || !codes.length || !codes.every((code) => transient.has(code))) break
    await new Promise((resolve) => setTimeout(resolve, 3_000))
  }
  expect(promoted.status, JSON.stringify(promoted.body)).toBe(200)
  // The copy, requested as the version menu does.
  const response = await page.request.post(`${API_BASE}/api/landscapes/${PROMOTED!.landscapeId}/versions`, {
    data: { label: 'Promoted copy (e2e)', forkFromVersionId: PROMOTED!.versionId },
  })
  expect(response.status(), await response.text()).toBe(200)
  const { version } = await response.json() as { version: { id: string; status: string } }
  expect(version.status).toBe('preparing')
  await page.goto('/app', { waitUntil: 'domcontentloaded' }).catch(() => undefined)
  await expect.poll(() => statusOf(page, PROMOTED!.landscapeId, version.id, false), { timeout: 600_000, intervals: [2_000] }).toBe('active')
  if (CREATED_FILE) writeFileSync(CREATED_FILE, JSON.stringify({ source: PROMOTED, copy: { landscapeId: PROMOTED!.landscapeId, versionId: version.id } }))
  await enterWorkspace(page, PROMOTED!.landscapeId, version.id)
  await openNav(page, 'nav-diagrams')
  await page.getByTestId('nav-diagrams').click({ timeout: 30_000 })
  await expect(page.locator('[data-testid^="diagram-card-"]').first()).toBeVisible({ timeout: 90_000 })
  const current = await currentDiagram(page)
  const card = page.locator(`[data-testid^="diagram-card-"]:not([data-testid="diagram-card-${current}"])`).first()
  const diagramId = (await card.getAttribute('data-testid'))!.replace(/^diagram-card-/, '')
  await card.dblclick()
  await expect.poll(() => currentDiagram(page), { timeout: 60_000 }).toBe(diagramId)
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 60_000 })
  await page.waitForTimeout(1_500)
  await page.screenshot({ path: test.info().outputPath('10-promoted-copy-diagram-open.png') })
  await test.info().attach('10-promoted-copy-diagram-open', { path: test.info().outputPath('10-promoted-copy-diagram-open.png'), contentType: 'image/png' })
  observe('promotedCopy', { source: PROMOTED, copy: version.id, diagramId })
})
