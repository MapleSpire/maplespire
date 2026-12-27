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
 * WHAT THE PANEL SHOWS WHEN THE READ MODEL IS BEHIND.
 *
 * Model Connections resolves an off-window selection through the server's read
 * model. That read model can be behind what this tab wrote: the edit is in the
 * overlay document, the projection has not run yet. Three cases per trial:
 *
 *  (a) the owner types a label, reloads, selects the connection again: the
 *      panel shows the label typed, not the read model's older one;
 *  (b) the same, and a colleague then changes ANOTHER field (the description,
 *      through the AI tool, as the colleague): both changes are shown, and both
 *      are on the server at the end;
 *  (c) a connection this browser never loaded is shown with the server's value.
 *
 * The lag is MADE, not waited for: after the edit, the page's own request for
 * `/api/model/connection/:id` is answered with the copy read before the edit
 * (for (b), with the colleague's field in it — a read model that has B and not
 * A). Everything else is the real stack: the overlay document, its sync, the
 * colleague's write, the server's read model read through `page.request`,
 * which the interception does not touch. A measured projection delay would be
 * a race; this makes every trial the bad case.
 *
 * `RC14_TRIALS` (default 10) trials in one landscape; one JSON line per case,
 * prefixed `RC14S `. Run as connection-fallback.spec.ts (same env).
 */

import { execFileSync } from 'node:child_process'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const TRIALS = envNumber('RC14_TRIALS', { fallback: 10, minimum: 1, maximum: 30, integer: true })
const PANEL_TIMEOUT_MS = 15_000
/** How long the colleague's field may take to reach the open panel. */
const COLLEAGUE_TIMEOUT_MS = 20_000

interface Landscape { id: string; defaultVersionId: string }
interface Workspace { landscapeId: string; versionId: string }
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>
type Conn = Record<string, unknown> & { label?: string; description?: string }

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function signUp(page: Page, email: string): Promise<void> {
  await page.goto('/login')
  await page.getByTestId('legal-acceptance').check()
  await page.getByRole('button', { name: 'Create an account with email' }).click()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await expect(page.getByTestId('confirmation-sent')).toBeVisible()
  const mail = docker('exec', `${PROJECT}-api-1`, 'sh', '-c', `cat $(grep -l '${email}' /tmp/maplespire-outbox/*.json | tail -1)`)
  const link = /https?:\/\/[^\s"<>\\]*verify-email\?token=[^\s"<>\\&]+/.exec(mail)?.[0]
  expect(link, 'the confirmation mail must carry a link').toBeTruthy()
  await page.goto(link!)
  await page.getByTestId('legal-acceptance').check()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await page.waitForURL(/\/app(\/|$)/, { timeout: 60_000 })
}

async function json<T>(page: Page, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const origin = new URL(page.url()).origin
  const response = method === 'GET'
    ? await page.request.get(path)
    : await page.request.post(path, { data, headers: { origin, 'content-type': 'application/json' } })
  const body = await response.text()
  expect(response.ok(), `${method} ${path} -> ${response.status()} ${body.slice(0, 300)}`).toBe(true)
  return JSON.parse(body) as T
}

async function aiTool<T>(page: Page, ws: Workspace, name: string, input: Record<string, unknown>): Promise<T> {
  return (await json<{ result: T }>(page, 'POST', `/api/ai/tools/${name}`, { ...ws, input })).result
}

/** The server's read model, unintercepted (`page.request` is not routed). */
async function serverConnection(page: Page, ws: Workspace, id: string): Promise<Conn | null> {
  const query = new URLSearchParams(ws as unknown as Record<string, string>)
  const response = await page.request.get(`/api/model/connection/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() !== 200) return null
  return ((await response.json()) as { connection?: Conn }).connection ?? null
}

const base = (ws: Workspace): string =>
  `/app/landscape/${encodeURIComponent(ws.landscapeId)}/version/${encodeURIComponent(ws.versionId)}`

async function synced(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="ws-sync-status"], #sync-status').first())
    .toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
}

/** The owner's diagram, then Model Connections through the menu. */
async function openConnections(page: Page, ws: Workspace, diagramId: string): Promise<void> {
  await page.goto(`${base(ws)}/diagram/${encodeURIComponent(diagramId)}`)
  await expect(page.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
  await synced(page)
  await page.getByTestId('nav-menu').click()
  await page.getByTestId('nav-connections').click()
}

/** Narrow the table (virtualised: a row off screen is not in the DOM) to the
 *  connection by its own source's name, click its row; the label field's value
 *  once the panel shows, or null. */
async function select(page: Page, id: string, token: string): Promise<string | null> {
  await page.getByTestId('connections-search').fill(token)
  const row = page.getByTestId(`connection-row-${id}`)
  await expect(row).toBeVisible({ timeout: 60_000 })
  await row.click()
  const field = page.getByTestId('connection-label')
  const shown = await field.waitFor({ timeout: PANEL_TIMEOUT_MS }).then(() => true, () => false)
  return shown ? field.inputValue() : null
}

/** From now on, the page's read of `id` answers `copy` (a read model behind). */
async function readModelBehind(page: Page, id: string, copy: Conn): Promise<{ served: () => number }> {
  let served = 0
  await page.route((url) => url.pathname === `/api/model/connection/${id}`, async (route) => {
    served += 1
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connection: copy }) })
  })
  return { served: () => served }
}

async function typeLabel(page: Page, label: string): Promise<void> {
  const field = page.getByTestId('connection-label')
  await field.fill(label)
  await field.press('Tab')
  await synced(page)
}

interface Outcome {
  trial: number
  case: 'a' | 'b' | 'c'
  /** The label in the panel right after the selection (null: no panel). */
  shown: string | null
  expected: string
  pass: boolean
  staleServed?: number
  /** The panel did not open even before the edit (develop without the fix). */
  noPanelBeforeEdit?: true
  /** (b): what the panel shows once the colleague's field has arrived. */
  afterColleague?: { label: string | null; description: string | null }
  /** (b): the server's read model at the end, unintercepted. */
  serverEnd?: { label: string | null; description: string | null }
}

async function inContext<T>(browser: Browser, cookies: Cookies, run: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext({ storageState: { cookies, origins: [] } })
  try {
    return await run(await context.newPage())
  } finally {
    await context.close()
  }
}

test(`stale read model: ${TRIALS} trials of (a) reload, (b) a colleague's other field, (c) never loaded`, async ({ browser }) => {
  test.setTimeout(TRIALS * 5 * 60_000)
  expect(PROJECT, 'TWO_CELLS_PROJECT').not.toBe('')
  expect(PASSWORD, 'TWO_CELLS_PASSWORD').not.toBe('')
  const stamp = `${Date.now()}`
  const ownerContext = await browser.newContext()
  const ownerPage = await ownerContext.newPage()
  await signUp(ownerPage, `rc14s-owner-${stamp}@example.com`)
  const listed = await json<Landscape[] | { landscapes: Landscape[] }>(ownerPage, 'GET', '/api/landscapes')
  const landscape = (Array.isArray(listed) ? listed : listed.landscapes)[0]!
  const ws: Workspace = { landscapeId: landscape.id, versionId: landscape.defaultVersionId }
  const sys = async (name: string) => (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_model_object', { type: 'system', name })).created.id
  const home = await sys(`Owner home ${stamp}`)
  const ownerDiagram = (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_diagram', {
    name: `Owner's diagram ${stamp}`, type: 'context', objectIds: [home],
  })).created.id
  const to = await sys(`To ${stamp}`)
  // Each connection has a source of its own, named by a token the table's
  // search matches (it searches the endpoints' names).
  const made: Record<'a' | 'b' | 'c', string[]> = { a: [], b: [], c: [] }
  const token = (k: string, t: number) => `src-${k}${t}-${stamp}`
  for (let t = 1; t <= TRIALS; t++) {
    for (const k of ['a', 'b', 'c'] as const) {
      const from = await sys(token(k, t))
      made[k].push((await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_connection', {
        fromId: from, toId: to, label: `made ${k}${t} ${stamp}`, description: 'made',
      })).created.id)
    }
  }
  // The colleague: invited, works through the AI tool under their own session.
  const colleague = `rc14s-colleague-${stamp}@example.com`
  const orgId = (await json<{ claims: { orgId?: string } }>(ownerPage, 'GET', '/api/auth/me')).claims.orgId
  const invite = await json<{ acceptUrl: string }>(ownerPage, 'POST', `/api/orgs/${orgId}/invites`, { email: colleague, role: 'admin' })
  const inviteToken = new URL(invite.acceptUrl).pathname.split('/').pop()!
  const colleagueContext = await browser.newContext()
  const colleaguePage = await colleagueContext.newPage()
  await signUp(colleaguePage, colleague)
  await json(colleaguePage, 'POST', `/api/auth/invite/${encodeURIComponent(inviteToken)}/accept`, {})
  await json(colleaguePage, 'POST', '/api/auth/switch-org', { orgId })
  const cookies = await ownerContext.cookies()
  // Every connection projected before the trials: the "before" copies are real.
  for (const id of [...made.a, ...made.b, ...made.c]) {
    await expect.poll(async () => (await serverConnection(ownerPage, ws, id))?.label ?? null, { timeout: 60_000 }).not.toBeNull()
  }

  const outcomes: Outcome[] = []
  const report = (o: Outcome) => { outcomes.push(o); console.log(`RC14S ${JSON.stringify(o)}`) }
  for (let t = 1; t <= TRIALS; t++) {
    // (a) typed, reloaded, selected again.
    await inContext(browser, cookies, async (page) => {
      const id = made.a[t - 1]!
      const tok = token('a', t)
      const before = (await serverConnection(page, ws, id))!
      await openConnections(page, ws, ownerDiagram)
      const typed = `A typed ${t} ${stamp}`
      // Without the fix (develop) the panel never opens for this connection: the
      // case fails there, before any edit — recorded, not thrown.
      if (await select(page, id, tok) === null) return report({ trial: t, case: 'a', shown: null, expected: typed, pass: false, noPanelBeforeEdit: true })
      await typeLabel(page, typed)
      const stale = await readModelBehind(page, id, before)
      await page.reload()
      await synced(page)
      const shown = await select(page, id, tok)
      report({ trial: t, case: 'a', shown, expected: typed, pass: shown === typed, staleServed: stale.served() })
    })
    // (b) the same, then a colleague's description.
    await inContext(browser, cookies, async (page) => {
      const id = made.b[t - 1]!
      const tok = token('b', t)
      const before = (await serverConnection(page, ws, id))!
      await openConnections(page, ws, ownerDiagram)
      const typed = `A typed ${t} ${stamp}`
      const theirs = `B by a colleague ${t} ${stamp}`
      if (await select(page, id, tok) === null) return report({ trial: t, case: 'b', shown: null, expected: typed, pass: false, noPanelBeforeEdit: true })
      await typeLabel(page, typed)
      const stale = await readModelBehind(page, id, { ...before, description: theirs })
      await page.reload()
      await synced(page)
      const shown = await select(page, id, tok)
      await aiTool(colleaguePage, ws, 'update_connection', { id, description: theirs })
      const description = page.getByTestId('connection-description')
      const arrived = await expect.poll(async () => (await description.isVisible()) ? description.inputValue() : null, { timeout: COLLEAGUE_TIMEOUT_MS })
        .toBe(theirs).then(() => true, () => false)
      const afterColleague = {
        label: await page.getByTestId('connection-label').inputValue().catch(() => null),
        description: (await description.isVisible()) ? await description.inputValue() : null,
      }
      let end: Conn | null = null
      await expect.poll(async () => {
        end = await serverConnection(page, ws, id)
        return end?.label === typed && end?.description === theirs
      }, { timeout: 60_000 }).toBe(true).catch(() => undefined)
      const serverEnd = { label: (end as Conn | null)?.label ?? null, description: (end as Conn | null)?.description ?? null }
      report({
        trial: t, case: 'b', shown, expected: typed, staleServed: stale.served(), afterColleague, serverEnd,
        pass: shown === typed && arrived && afterColleague.label === typed && serverEnd.label === typed && serverEnd.description === theirs,
      })
    })
    // (c) never loaded by this browser.
    await inContext(browser, cookies, async (page) => {
      const id = made.c[t - 1]!
      const tok = token('c', t)
      const expected = (await serverConnection(page, ws, id))!.label!
      await openConnections(page, ws, ownerDiagram)
      const shown = await select(page, id, tok)
      report({ trial: t, case: 'c', shown, expected, pass: shown === expected })
    })
  }
  await colleagueContext.close()
  await ownerContext.close()
  for (const k of ['a', 'b', 'c'] as const) {
    const of = outcomes.filter((o) => o.case === k)
    console.log(`RC14S-COUNT ${k} ${of.filter((o) => o.pass).length}/${of.length}`)
  }
  for (const o of outcomes) expect.soft(o.pass, `trial ${o.trial} case ${o.case}: ${JSON.stringify(o)}`).toBe(true)
})
