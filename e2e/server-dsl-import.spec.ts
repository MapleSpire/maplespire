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
 * The server import: "Generate" on a Structurizr DSL hands the import to the
 * server, and the user sees its progress.
 *
 * The owner's report: in a summary workspace, the save badge stayed on
 * « Saving… » until every imported diagram had been opened. With the server
 * import, the client writes nothing, so:
 *  - the modal shows the SERVER's progress (phases, k/n);
 *  - the badge is `ready` without opening a single diagram;
 *  - a COLD profile (new browser context, empty IndexedDB) sees the 20
 *    diagrams, the 5 flows, and Model Objects / Model Connections totals equal
 *    to the read model's, and Dependencies resolves.
 * Run once in an ORDINARY workspace and once in a SUMMARY one.
 *
 * Stack: AUTH=on, AUTH_DEV_LOGIN=on, READ_MODEL=on, the Phase-4 Vite flags,
 * PLATFORM_ADMIN_BOOTSTRAP_EMAIL = E2E_IMP_EMAIL (summary creation is an
 * operator gesture). The server's Postgres is read through `docker exec` on
 * E2E_IMP_PG_CONTAINER (user/database E2E_IMP_PG_USER / E2E_IMP_PG_DB):
 *   E2E_AUTH_BASE_URL=http://localhost:<vite> E2E_IMP_EMAIL=… E2E_IMP_PG_CONTAINER=… \
 *     npx playwright test --project=chromium-auth server-dsl-import
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test, expect, type Browser, type Page } from '@playwright/test'
import { submitDevLogin } from './support/devLogin'
import { waitForWorkspaceProjected } from './support/workspaceReady'

const PRET_DSL = readFileSync(fileURLToPath(new URL('../src/lib/structurizr/fixtures/pret.dsl', import.meta.url)), 'utf8')
const EMAIL = process.env.E2E_IMP_EMAIL ?? ''
const PG_CONTAINER = process.env.E2E_IMP_PG_CONTAINER ?? ''
const PG_USER = process.env.E2E_IMP_PG_USER ?? 'postgres'
const PG_DB = process.env.E2E_IMP_PG_DB ?? 'postgres'

test.skip(!EMAIL || !PG_CONTAINER, 'needs E2E_IMP_EMAIL and E2E_IMP_PG_CONTAINER (header of the spec)')

interface Plan {
  objects: Array<{ id: string }>
  connections: Array<{ id: string }>
  diagrams: Array<{ id: string; name: string }>
  flows: Array<{ id: string; name: string; diagramId: string }>
}

function sql(query: string, ...params: string[]): string[] {
  const vars = params.flatMap((value, index) => ['-v', `p${index + 1}=${value}`])
  const out = execFileSync('docker', ['exec', '-i', PG_CONTAINER, 'psql', '-U', PG_USER, '-d', PG_DB,
    '-At', '-v', 'ON_ERROR_STOP=1', ...vars], {
    encoding: 'utf8', input: `${query};\n`, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  })
  return out.split('\n').filter((line) => line.length > 0)
}

const WORKSPACE = /\/app\/landscape\/([^/]+)\/version\/([^/?#]+)/

function workspaceOf(page: Page): { landscapeId: string; versionId: string } | null {
  const found = new URL(page.url()).pathname.match(WORKSPACE)
  return found ? { landscapeId: found[1], versionId: found[2] } : null
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/app')
  const devLogin = page.getByTestId('dev-login-email')
  await Promise.race([
    devLogin.waitFor({ state: 'visible', timeout: 45_000 }).catch(() => undefined),
    page.waitForURL(WORKSPACE, { timeout: 45_000 }).catch(() => undefined),
  ])
  if (await devLogin.isVisible().catch(() => false)) await submitDevLogin(page, EMAIL)
  await page.waitForURL(WORKSPACE, { timeout: 90_000 })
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

const badge = (page: Page) => page.locator('#sync-status').getAttribute('data-status').catch(() => null)

async function createLandscape(page: Page, name: string, summary: boolean): Promise<string> {
  await openNav(page, 'workspace-landscapes')
  await page.getByTestId('workspace-landscapes').click()
  await page.getByTestId('new-landscape-name').fill(name)
  if (summary) await page.getByTestId('new-landscape-summary').check()
  const answer = page.waitForResponse(
    (response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/landscapes',
    { timeout: 60_000 },
  )
  await page.getByTestId('new-landscape-add').click()
  const created = await answer
  expect(created.status(), await created.text()).toBeLessThan(300)
  const landscapeId = ((await created.json()) as { landscape: { id: string } }).landscape.id
  // NOT Escape first: a born-summary landscape is entered by this dialog once
  // its promotion is applied (`summary-born-workspace.spec.ts`); closing it
  // left the tab on the old workspace with the promotion done (measured).
  await expect.poll(() => workspaceOf(page)?.landscapeId, { timeout: 240_000, message: 'never taken into the new landscape' })
    .toBe(landscapeId)
  await page.keyboard.press('Escape').catch(() => {})
  await waitForWorkspaceProjected(page)
  await expect.poll(() => badge(page), { timeout: 120_000 }).toBe('ready')
  return landscapeId
}

/** Generate, and watch the server's progress in the modal until it ends. */
async function importThroughServer(page: Page): Promise<Set<string>> {
  await openNav(page, 'nav-diagrams')
  await page.getByTestId('nav-diagrams').click()
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-import').click()
  await page.getByTestId('import-textarea').fill(PRET_DSL)
  await page.getByTestId('import-parse').click()
  await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 120_000 })
  const post = page.waitForResponse(
    (response) => response.request().method() === 'POST' && /\/imports$/.test(new URL(response.url()).pathname),
    { timeout: 30_000 },
  )
  await page.getByTestId('import-generate').click()
  expect((await post).status(), 'the server took the import').toBe(202)
  const progress = page.getByTestId('server-import-progress').first()
  await expect(progress, 'the modal shows the server progress').toBeVisible({ timeout: 15_000 })
  await page.screenshot({ path: test.info().outputPath('progress.png') })
  const phases = new Set<string>()
  await expect.poll(async () => {
    const phase = await progress.getAttribute('data-phase').catch(() => null)
    const state = await progress.getAttribute('data-state').catch(() => null)
    if (phase) phases.add(phase)
    // Applied: the modal closes on the entry diagram, the banner keeps the result.
    if (state === null && await page.getByTestId('server-import-banner').getAttribute('data-state').catch(() => null) === 'applied') return 'applied'
    return state
  }, { timeout: 300_000, intervals: [250] }).toBe('applied')
  return phases
}

async function coldProfileChecks(browser: Browser, url: string, plan: Plan, workspace: { landscapeId: string; versionId: string }): Promise<void> {
  const context = await browser.newContext({ locale: 'en-US' })
  const page = await context.newPage()
  try {
    await signIn(page)
    await page.goto(url)
    await waitForWorkspaceProjected(page)
    await expect.poll(() => badge(page), { timeout: 120_000 }).toBe('ready')

    // The 20 diagrams, found the way a user does: the list and its search.
    await openNav(page, 'nav-diagrams')
    await page.getByTestId('nav-diagrams').click()
    for (const diagram of plan.diagrams) {
      await page.getByTestId('diagrams-search').fill(diagram.name)
      await expect(page.getByTestId(`diagram-card-${diagram.id}`), `cold profile: diagram « ${diagram.name} »`).toBeVisible({ timeout: 30_000 })
    }
    await page.getByTestId('diagrams-search').fill('')
    await page.screenshot({ path: test.info().outputPath('cold-diagrams.png') })

    // The 5 flows, in the flow panel of the diagram each belongs to.
    const base = `/app/landscape/${workspace.landscapeId}/version/${workspace.versionId}`
    for (const flow of plan.flows) {
      await page.goto(`${base}/diagram/${flow.diagramId}`)
      await waitForWorkspaceProjected(page)
      await page.getByTestId('left-tab-flows').click({ timeout: 60_000 })
      await page.getByTestId('flow-dropdown-trigger').click()
      await expect(page.getByTestId(`flow-name-edit-${flow.id}`), `cold profile: flow « ${flow.name} »`).toBeVisible({ timeout: 30_000 })
      await page.keyboard.press('Escape').catch(() => {})
    }

    // Model Objects and Model Connections: the totals the read model holds.
    // The Model Objects footer is the explorer tree's total, objects PLUS
    // groups (`server/src/readModel/objectExplorer.ts`, the total query).
    const [objectRows, groupRows, connections] = sql(
      `SELECT (SELECT count(*) FROM ro_objects WHERE landscape_id = :'p1' AND version_id = :'p2')
        || '|' || (SELECT count(*) FROM ro_groups WHERE landscape_id = :'p1' AND version_id = :'p2')
        || '|' || (SELECT count(*) FROM ro_connections WHERE landscape_id = :'p1' AND version_id = :'p2')`,
      workspace.landscapeId, workspace.versionId)[0].split('|').map(Number)
    expect(objectRows).toBeGreaterThanOrEqual(plan.objects.length)
    const objects = objectRows + groupRows
    expect(connections).toBeGreaterThanOrEqual(plan.connections.length)
    const total = async (testId: string) => Number((await page.getByTestId(testId).innerText()).replace(/[^\d]/g, ''))
    await openNav(page, 'nav-model-objects')
    await page.getByTestId('nav-model-objects').click()
    await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => total('ws-footer-total-objects'), { timeout: 60_000, message: 'Model Objects total' }).toBe(objects)
    await page.screenshot({ path: test.info().outputPath('cold-model-objects.png') })
    await openNav(page, 'nav-connections')
    await page.getByTestId('nav-connections').click()
    await expect.poll(() => total('ws-footer-total-connections'), { timeout: 60_000, message: 'Model Connections total' }).toBe(connections)
    await page.screenshot({ path: test.info().outputPath('cold-model-connections.png') })
    await openNav(page, 'nav-dependencies')
    await page.getByTestId('nav-dependencies').click()
    await expect(page.getByTestId('dep-card-focus'), 'Dependencies resolved a focus entity').toBeVisible({ timeout: 60_000 })
    await page.screenshot({ path: test.info().outputPath('cold-dependencies.png') })
  } finally {
    await context.close()
  }
}

// One import at a time per workspace; a second
// attempt says to wait for the running one, shows ITS progress and starts
// nothing. The running import is held, deterministically, by a lease of a
// cell that is not this server (another cell's work in progress), so the
// queue here leaves it alone for the whole test — a real first import would
// race the attempt (it ends in 15 to 40 s).
test('a second import while one runs: « wait » with the running import\'s progress, nothing started', async ({ page }) => {
  test.setTimeout(600_000)
  await signIn(page)
  const landscapeId = await createLandscape(page, `import second ${Date.now()}`, false)
  const [versionId] = sql(`SELECT default_version_id FROM landscapes WHERE id = :'p1'`, landscapeId)
  const runningId = `e2e-running-${Date.now()}`
  sql(`INSERT INTO model_import_jobs
         (id, version_id, landscape_id, requested_by, client_request_id, format, source, source_sha256,
          phase, progress, claimed_by, claimed_until, generation, runs)
       VALUES (:'p1', :'p2', :'p3', 'a-colleague', 'e2e-running-0001', 'structurizr-dsl', 'workspace { }', 'e2e',
          'layout', '{"done":7,"total":20}'::jsonb, 'another-cell', now() + interval '1 hour', 1, 1)`,
  runningId, versionId, landscapeId)
  try {
    const jobsBefore = Number(sql(`SELECT count(*) FROM model_import_jobs WHERE version_id = :'p1'`, versionId)[0])

    await openNav(page, 'nav-diagrams')
    await page.getByTestId('nav-diagrams').click()
    await page.getByTestId('create-diagram-button').click()
    await page.getByTestId('create-import').click()
    await page.getByTestId('import-textarea').fill(PRET_DSL)
    await page.getByTestId('import-parse').click()
    await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 120_000 })
    const post = page.waitForResponse(
      (response) => response.request().method() === 'POST' && /\/imports$/.test(new URL(response.url()).pathname),
      { timeout: 30_000 },
    )
    await page.getByTestId('import-generate').click()
    const answer = await post
    expect(answer.status(), 'the server refused a second import').toBe(409)
    expect(((await answer.json()) as { error: string; job: { id: string } })).toMatchObject({ error: 'import-active', job: { id: runningId } })

    const wait = page.getByTestId('server-import-wait')
    await expect(wait, 'the « wait for the running import » notice').toBeVisible({ timeout: 15_000 })
    await expect(wait).toContainText('Wait for it to finish')
    // The modal's panel (the workspace banner shows the same job too).
    const panel = page.getByTestId('import-server-job')
    const progress = panel.getByTestId('server-import-progress')
    await expect(progress, 'the RUNNING import\'s progress').toHaveAttribute('data-phase', 'layout')
    await expect(progress).toHaveAttribute('data-state', 'pending')
    await expect(panel.getByTestId('server-import-count')).toContainText('7')
    await expect(page.getByTestId('server-import-banner'), 'and the banner follows it').toBeVisible()
    await expect(page.getByTestId('import-generate'), 'no second start from this modal').toBeDisabled()
    await expect(page.getByTestId('import-error')).toHaveCount(0)
    await page.screenshot({ path: test.info().outputPath('second-import-wait.png') })

    // Nothing was started: no new row, the running one untouched.
    expect(Number(sql(`SELECT count(*) FROM model_import_jobs WHERE version_id = :'p1'`, versionId)[0])).toBe(jobsBefore)
    expect(sql(`SELECT state || '|' || claimed_by FROM model_import_jobs WHERE id = :'p1'`, runningId)).toEqual(['pending|another-cell'])
  } finally {
    sql(`DELETE FROM model_import_jobs WHERE id = :'p1'`, runningId)
  }
})

// When the import a user WAITED for ends,
// their modal stays: no navigation, no close, the DSL they pasted and never
// sent is still there, and « Generate » starts THEIR import. The awaited
// import is held by another cell's lease, then finished in the database the
// way that cell would (`applied`, no entry diagram: the case where the modal closes).
test('the import waited for ends: the modal stays, the pasted DSL is kept, the user can import it', async ({ page }) => {
  test.setTimeout(600_000)
  await signIn(page)
  const landscapeId = await createLandscape(page, `import wait ${Date.now()}`, false)
  const [versionId] = sql(`SELECT default_version_id FROM landscapes WHERE id = :'p1'`, landscapeId)
  const runningId = `e2e-awaited-${Date.now()}`
  sql(`INSERT INTO model_import_jobs
         (id, version_id, landscape_id, requested_by, client_request_id, format, source, source_sha256,
          phase, progress, claimed_by, claimed_until, generation, runs)
       VALUES (:'p1', :'p2', :'p3', 'a-colleague', 'e2e-awaited-0001', 'structurizr-dsl', 'workspace { }', 'e2e',
          'writing', '{"done":12,"total":20}'::jsonb, 'another-cell', now() + interval '1 hour', 1, 1)`,
  runningId, versionId, landscapeId)
  try {
    await openNav(page, 'nav-diagrams')
    await page.getByTestId('nav-diagrams').click()
    await page.getByTestId('create-diagram-button').click()
    await page.getByTestId('create-import').click()
    await page.getByTestId('import-textarea').fill(PRET_DSL)
    await page.getByTestId('import-parse').click()
    await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 120_000 })
    const refused = page.waitForResponse(
      (response) => response.request().method() === 'POST' && /\/imports$/.test(new URL(response.url()).pathname),
      { timeout: 30_000 },
    )
    await page.getByTestId('import-generate').click()
    expect((await refused).status(), 'another import is running').toBe(409)
    await expect(page.getByTestId('server-import-wait')).toBeVisible({ timeout: 15_000 })
    const urlWhileWaiting = page.url()

    // The colleague's import ends — as its cell would record it.
    sql(`UPDATE model_import_jobs
            SET state = 'applied', phase = 'done', progress = '{"done":20,"total":20}'::jsonb,
                outcome = '{"mode":"ordinary","counts":{"diagrams":20}}'::jsonb,
                completed_at = now(), claimed_by = NULL, claimed_until = NULL
          WHERE id = :'p1'`, runningId)

    await expect(page.getByTestId('server-import-wait-over'), 'told the wait is over').toBeVisible({ timeout: 30_000 })
    await expect(page.getByTestId('server-import-wait')).toHaveCount(0)
    await expect(page.getByTestId('import-generate'), 'the import is possible again').toBeEnabled()
    // Past the 15 s landing bound: still open, still here, DSL intact.
    await page.waitForTimeout(16_000)
    await expect(page.getByTestId('import-server-job'), 'the modal did not close').toBeVisible()
    expect(page.url(), 'no navigation to the awaited import').toBe(urlWhileWaiting)
    await expect(page.getByTestId('import-textarea')).toHaveValue(PRET_DSL)
    await page.screenshot({ path: test.info().outputPath('wait-over.png') })

    // Now THEIR import: accepted, and it ends applied.
    const accepted = page.waitForResponse(
      (response) => response.request().method() === 'POST' && /\/imports$/.test(new URL(response.url()).pathname),
      { timeout: 30_000 },
    )
    await page.getByTestId('import-generate').click()
    expect((await accepted).status(), 'their import was taken').toBe(202)
    await expect(page.getByTestId('server-import-wait-over')).toHaveCount(0)
    await expect.poll(() => sql(
      `SELECT state FROM model_import_jobs WHERE version_id = :'p1' AND id <> :'p2' ORDER BY requested_at DESC LIMIT 1`,
      versionId, runningId)[0], { timeout: 300_000, intervals: [1_000] }).toBe('applied')
    await expect(page.getByTestId('import-server-job'), 'their own import closes the modal on landing').toHaveCount(0, { timeout: 30_000 })
  } finally {
    sql(`DELETE FROM model_import_jobs WHERE id = :'p1'`, runningId)
  }
})

for (const mode of ['ordinary', 'summary'] as const) {
  test(`${mode}: the server imports PRET with visible progress; badge ready without opening a diagram; a cold profile sees everything`, async ({ page, browser }) => {
    test.setTimeout(900_000)
    await signIn(page)
    const landscapeId = await createLandscape(page, `import ${mode} ${Date.now()}`, mode === 'summary')
    const visited = new Set<string>()
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      const found = new URL(frame.url()).pathname.match(/\/diagram\/([^/?#]+)/)
      if (found) visited.add(found[1])
    })

    const phases = await importThroughServer(page)
    expect([...phases].some((phase) => ['parsing', 'layout', 'writing', 'projecting'].includes(phase)),
      `the modal showed a working phase (${[...phases].join(', ')})`).toBe(true)

    const [row] = sql(
      `SELECT state || '|' || version_id || '|' || (outcome->>'mode') || '|' || (outcome->>'projectionPending') FROM model_import_jobs
        WHERE landscape_id = :'p1' ORDER BY requested_at DESC LIMIT 1`, landscapeId)
    const [state, versionId, written, pending] = row.split('|')
    expect({ state, written, pending }).toEqual({ state: 'applied', written: mode, pending: 'false' })
    const plan = JSON.parse(sql(`SELECT plan::text FROM model_import_jobs WHERE landscape_id = :'p1' ORDER BY requested_at DESC LIMIT 1`, landscapeId)[0]) as Plan
    expect({ diagrams: plan.diagrams.length, flows: plan.flows.length }).toEqual({ diagrams: 20, flows: 5 })

    // The badge: ready, and at most the ENTRY diagram was opened (by the
    // modal's own navigation) — none of the other 19.
    await expect.poll(() => badge(page), { timeout: 60_000, message: 'the save badge reached ready' }).toBe('ready')
    expect([...visited].filter((id) => plan.diagrams.some((d) => d.id === id)).length).toBeLessThanOrEqual(1)
    await page.screenshot({ path: test.info().outputPath('badge-ready.png') })

    await coldProfileChecks(browser, page.url(), plan, { landscapeId, versionId })
  })
}
