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
 * A CONNECTION THIS TAB NEVER HAD, EDITED FROM THE GLOBAL PAGES.
 *
 * Model Connections and Dependencies list connections from the server's read
 * model, but the side panel resolved the selected one through the paged
 * query's `connection`, which read the local index only. A connection made
 * elsewhere — by a colleague's tab, or by the AI on the server — was listed,
 * selected, and could not be edited: the panel showed the diagram's settings
 * (found 18/12/2026).
 *
 * Four cases per run, each read in a FRESH browser context (nothing in
 * IndexedDB, so the connection is not local by construction): Model
 * Connections and Dependencies × a connection a colleague drew on a diagram
 * the owner never opened, and one the AI tool created with no diagram at all.
 * Each case types a new label in the panel and asks the server's read model
 * for it: shown is not enough, it must be written.
 *
 * Witnesses need no development build: the panel's own fields, the network
 * request the panel makes, and the server's read model.
 *
 * ## Running it
 *
 * Against the shipped stack — one cell is enough, the cell topology is not
 * what is under test:
 *
 *   export TWO_CELLS_PROJECT=<your own name> TWO_CELLS_URL=http://localhost:18588
 *   export MAPLESPIRE_WEB_PORT=18588 MAPLESPIRE_POSTGRES_PASSWORD=… \
 *          MAPLESPIRE_AUTH_SECRET=… MAPLESPIRE_METRICS_TOKEN=… TWO_CELLS_PASSWORD=…
 *   docker compose -p "$TWO_CELLS_PROJECT" -f compose.maplespire.yml \
 *     -f e2e/two-cells/compose.override.yml up -d --build --wait \
 *     api sync-ws-router web
 *   npx playwright test -c playwright.two-cells.config.ts connection-fallback
 *
 * `RC14_TRIALS` (default 3) runs that many independent trials, each with its
 * own accounts and landscape. Every case's outcome is printed as one JSON line
 * prefixed `RC14 ` so a run is a measurement, not only a verdict.
 */

import { execFileSync } from 'node:child_process'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const TRIALS = envNumber('RC14_TRIALS', { fallback: 3, minimum: 1, maximum: 20, integer: true })
/** How long a selection may take to open the connection's panel. Not derived
 *  from any timeout in the code under test. */
const PANEL_TIMEOUT_MS = 15_000

interface Landscape { id: string; defaultVersionId: string; orgId?: string }
interface Workspace { landscapeId: string; versionId: string }
interface Outcome {
  trial: number
  page: 'connections' | 'dependencies'
  origin: 'colleague' | 'ai'
  panelShown: boolean
  connectionRequests: number
  panelMs: number | null
  shownInstead: 'diagram-settings' | 'other' | null
  written: boolean
  /** The server's other fields are what they were before the edit. */
  othersKept: boolean | null
}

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

/** The owner's session cookies, and nothing else: no localStorage, no
 *  IndexedDB. A context made from it has never held any model data. (It also
 *  keeps the run under the password routes' per-IP rate limit, which a
 *  sign-in per case would exceed over three trials.) */
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>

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

async function serverConnection(page: Page, ws: Workspace, id: string): Promise<Record<string, unknown> & { label?: string } | null> {
  const query = new URLSearchParams(ws as unknown as Record<string, string>)
  const response = await page.request.get(`/api/model/connection/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() !== 200) return null
  return ((await response.json()) as { connection?: Record<string, unknown> & { label?: string } }).connection ?? null
}

/** Every field but the label, sorted: what an edit of the label must leave. */
const besidesLabel = (c: Record<string, unknown> | null): string =>
  JSON.stringify(Object.entries(c ?? {}).filter(([k]) => k !== 'label').sort(([a], [b]) => a.localeCompare(b)))

const base = (ws: Workspace): string =>
  `/app/landscape/${encodeURIComponent(ws.landscapeId)}/version/${encodeURIComponent(ws.versionId)}`

async function synced(page: Page): Promise<void> {
  // The table pages carry `ws-sync-status`; the canvas carries `#sync-status`.
  await expect(page.locator('[data-testid="ws-sync-status"], #sync-status').first())
    .toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
}

/** The two biggest drawn shapes on the 2D canvas, in page coordinates. Grid
 *  dots and labels are far smaller than a shape, so they never win. */
async function shapeCentres(page: Page): Promise<Array<{ x: number; y: number }>> {
  return page.getByTestId('canvas-2d').evaluate((element) => {
    const canvas = element as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    const { width, height } = canvas
    const data = ctx.getImageData(0, 0, width, height).data
    const step = 4
    const cols = Math.floor(width / step)
    const rows = Math.floor(height / step)
    const at = (x: number, y: number) => (y * width + x) * 4
    const bg = [data[at(2, 2)], data[at(2, 2) + 1], data[at(2, 2) + 2]]
    const ink = new Uint8Array(cols * rows)
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = at(c * step, r * step)
        const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2])
        ink[r * cols + c] = d > 24 ? 1 : 0
      }
    }
    const seen = new Uint8Array(cols * rows)
    const blobs: Array<{ n: number; sx: number; sy: number }> = []
    for (let start = 0; start < ink.length; start++) {
      if (!ink[start] || seen[start]) continue
      const stack = [start]
      seen[start] = 1
      let n = 0, sx = 0, sy = 0
      while (stack.length) {
        const k = stack.pop()!
        const r = Math.floor(k / cols), c = k % cols
        n++; sx += c; sy += r
        for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const rr = r + dr, cc = c + dc
          if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue
          const kk = rr * cols + cc
          if (ink[kk] && !seen[kk]) { seen[kk] = 1; stack.push(kk) }
        }
      }
      blobs.push({ n, sx, sy })
    }
    const rect = canvas.getBoundingClientRect()
    const scale = rect.width / width
    return blobs.sort((a, b) => b.n - a.n).slice(0, 2)
      .map((b) => ({ x: rect.left + (b.sx / b.n) * step * scale, y: rect.top + (b.sy / b.n) * step * scale }))
      .sort((a, b) => a.x - b.x)
  })
}

/** The colleague draws `from → to` on a diagram, in their own tab. */
async function colleagueDraws(page: Page, ws: Workspace, diagramId: string, ids: { left: string; right: string }): Promise<string[]> {
  // The sign-up's redirect, then the org switch, may each reload the page:
  // a navigation interrupted by them is retried until the diagram's URL holds.
  const url = `${base(ws)}/diagram/${encodeURIComponent(diagramId)}`
  await expect.poll(async () => {
    await page.goto(url).catch(() => undefined)
    await page.waitForTimeout(1_000)
    return page.url().includes(diagramId)
  }, { timeout: 60_000 }).toBe(true)
  await expect(page.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
  await synced(page)
  await page.getByTestId('canvas-zoom-fit').click()
  await page.waitForTimeout(800)
  const [left, right] = await shapeCentres(page)
  expect(left && right, 'two shapes on the colleague\'s canvas').toBeTruthy()
  const made: string[] = []
  for (const [a, b] of [[left!, right!], [right!, left!]]) {
    await page.getByTestId('tool-connection').click()
    await page.mouse.click(a.x, a.y)
    await page.mouse.click(b.x, b.y)
    await page.getByTestId('tool-select').click()
  }
  await synced(page)
  // Read back which connections now join the pair, from the server.
  await expect.poll(async () => {
    const page_ = await json<{ items: Array<{ connection: { id: string; fromId: string; toId: string } }> }>(
      page, 'GET', `/api/model/connections/page?${new URLSearchParams({ ...ws, limit: '100' }).toString()}`,
    )
    made.length = 0
    for (const item of page_.items) {
      const c = item.connection
      if ((c.fromId === ids.left && c.toId === ids.right) || (c.fromId === ids.right && c.toId === ids.left)) made.push(c.id)
    }
    return made.length
  }, { timeout: 60_000 }).toBe(2)
  return [...made]
}

/** In a FRESH context carrying only `cookies`, `open` a page and select the
 *  connection there, type a label, and report what happened. */
async function editFromPage(
  browser: Browser, cookies: Cookies, ws: Workspace, connectionId: string, label: string,
  open: (page: Page) => Promise<number>, shot: string,
): Promise<Omit<Outcome, 'trial' | 'page' | 'origin'>> {
  const context = await browser.newContext({ storageState: { cookies, origins: [] } })
  const page = await context.newPage()
  try {
    let connectionRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === `/api/model/connection/${connectionId}`) connectionRequests += 1
    })
    // `open` returns the moment of the selecting click.
    const started = await open(page)
    const field = page.getByTestId('connection-label')
    const panelShown = await field.waitFor({ timeout: PANEL_TIMEOUT_MS }).then(() => true, () => false)
    const panelMs = panelShown ? Date.now() - started : null
    // The symptom, named: what the panel shows when it is not the connection.
    const shownInstead = panelShown ? null
      : await page.getByTestId('diagram-name').isVisible() ? 'diagram-settings' : 'other'
    await page.screenshot({ path: shot })
    let written = false
    let othersKept: boolean | null = null
    if (panelShown) {
      const before = await serverConnection(page, ws, connectionId)
      await field.fill(label)
      await field.press('Tab')
      await synced(page)
      written = await expect
        .poll(async () => (await serverConnection(page, ws, connectionId))?.label, { timeout: 60_000 })
        .toBe(label).then(() => true, () => false)
      othersKept = besidesLabel(await serverConnection(page, ws, connectionId)) === besidesLabel(before)
    }
    return { panelShown, shownInstead, connectionRequests, panelMs, written, othersKept }
  } finally {
    await context.close()
  }
}

for (let trial = 1; trial <= TRIALS; trial++) {
  test(`trial ${trial}: a connection made elsewhere is edited from Model Connections and Dependencies`, async ({ browser }, info) => {
    expect(PROJECT, 'TWO_CELLS_PROJECT').not.toBe('')
    expect(PASSWORD, 'TWO_CELLS_PASSWORD').not.toBe('')
    const stamp = `${Date.now()}-${trial}`
    const owner = `rc14-owner-${stamp}@example.com`
    const colleague = `rc14-colleague-${stamp}@example.com`

    // The owner, their landscape.
    const ownerContext = await browser.newContext()
    const ownerPage = await ownerContext.newPage()
    await signUp(ownerPage, owner)
    const listed = await json<Landscape[] | { landscapes: Landscape[] }>(ownerPage, 'GET', '/api/landscapes')
    const landscape = (Array.isArray(listed) ? listed : listed.landscapes)[0]!
    const ws: Workspace = { landscapeId: landscape.id, versionId: landscape.defaultVersionId }

    // The owner's tab works on THEIR diagram, which holds one system of its
    // own; it reaches the global pages through the menu, so that diagram is its
    // window. Four other systems, none on it: 3 and 4 go on a diagram only the
    // colleague opens; 1 and 2 stay on no diagram at all.
    const sys = async (name: string) => (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_model_object', { type: 'system', name })).created.id
    const home = await sys(`Owner home ${stamp}`)
    const ownerDiagram = (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_diagram', {
      name: `Owner's diagram ${stamp}`, type: 'context', objectIds: [home],
    })).created.id
    const s1 = await sys(`AI from ${stamp}`)
    const s2 = await sys(`AI to ${stamp}`)
    const s3 = await sys(`Colleague left ${stamp}`)
    const s4 = await sys(`Colleague right ${stamp}`)
    const diagram = (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_diagram', {
      name: `Colleague's diagram ${stamp}`, type: 'context', objectIds: [s3, s4],
    })).created.id

    // The AI's two connections, on no diagram.
    const aiMade = [
      (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_connection', { fromId: s1, toId: s2, label: 'made by the AI' })).created.id,
      (await aiTool<{ created: { id: string } }>(ownerPage, ws, 'create_connection', { fromId: s2, toId: s1, label: 'made by the AI, back' })).created.id,
    ]

    // The colleague: invited into the owner's org, draws two connections.
    const orgId = (await json<{ claims: { orgId?: string } }>(ownerPage, 'GET', '/api/auth/me')).claims.orgId
    expect(orgId, 'the owner\'s session is pinned to their organisation').toBeTruthy()
    const invite = await json<{ acceptUrl: string }>(ownerPage, 'POST', `/api/orgs/${orgId}/invites`, { email: colleague, role: 'admin' })
    const token = new URL(invite.acceptUrl).pathname.split('/').pop()!
    const colleagueContext = await browser.newContext()
    const colleaguePage = await colleagueContext.newPage()
    await signUp(colleaguePage, colleague)
    await json(colleaguePage, 'POST', `/api/auth/invite/${encodeURIComponent(token)}/accept`, {})
    // A new account is pinned to the org its sign-up made; work in the owner's.
    await json(colleaguePage, 'POST', '/api/auth/switch-org', { orgId })
    const colleagueMade = await colleagueDraws(colleaguePage, ws, diagram, { left: s3, right: s4 })
    await colleagueContext.close()
    // The Dependencies colleague case focuses on its connection's source.
    const colleagueBack = await connectionFromServer(ownerPage, ws, colleagueMade[1]!)
    const cookies = await ownerContext.cookies()
    await ownerContext.close()

    const outcomes: Outcome[] = []
    const cases: Array<{ page: Outcome['page']; origin: Outcome['origin']; id: string; focus: string; peer: string }> = [
      { page: 'connections', origin: 'colleague', id: colleagueMade[0]!, focus: '', peer: '' },
      { page: 'connections', origin: 'ai', id: aiMade[0]!, focus: '', peer: '' },
      { page: 'dependencies', origin: 'colleague', id: colleagueMade[1]!, focus: '', peer: '' },
      { page: 'dependencies', origin: 'ai', id: aiMade[1]!, focus: s2, peer: s1 },
    ]
    cases[2]!.focus = colleagueBack.fromId
    cases[2]!.peer = colleagueBack.toId

    for (const c of cases) {
      const label = `edited ${c.page} ${c.origin} ${stamp}`
      const result = await editFromPage(browser, cookies, ws, c.id, label, async (page) => {
        // The owner's diagram first, then the page through the menu (a user's
        // path; a `goto` would boot the page with another window).
        await page.goto(`${base(ws)}/diagram/${encodeURIComponent(ownerDiagram)}`)
        await expect(page.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
        await synced(page)
        await page.getByTestId('nav-menu').click()
        await page.getByTestId(c.page === 'connections' ? 'nav-connections' : 'nav-dependencies').click()
        if (c.page === 'connections') {
          const row = page.getByTestId(`connection-row-${c.id}`)
          await expect(row).toBeVisible({ timeout: 60_000 })
          await row.click()
          return Date.now()
        } else {
          await page.getByTestId('focus-picker-trigger').click()
          await page.getByTestId('focus-picker-search').fill(stamp)
          await page.getByTestId(`focus-picker-option-${c.focus}`).click()
          // Both directions join the pair, so the peer has a card on each
          // side; the connection from the focus is the OUTGOING (right) one.
          const connectors = page.getByRole('button', { name: 'Select connection' })
          await expect(connectors).toHaveCount(2, { timeout: 60_000 })
          const boxes = await Promise.all([0, 1].map((i) => connectors.nth(i).boundingBox()))
          await connectors.nth((boxes[0]?.x ?? 0) > (boxes[1]?.x ?? 0) ? 0 : 1).click()
          return Date.now()
        }
      }, info.outputPath(`${c.page}-${c.origin}.png`))
      const outcome: Outcome = { trial, page: c.page, origin: c.origin, ...result }
      outcomes.push(outcome)
      console.log(`RC14 ${JSON.stringify(outcome)}`)
    }

    for (const o of outcomes) {
      expect.soft(o.panelShown, `${o.page}/${o.origin}: the connection's panel opens`).toBe(true)
      // The panel was opened BY the server read this task adds, not by some
      // other path that happened to have the connection.
      expect.soft(o.connectionRequests, `${o.page}/${o.origin}: the connection was read from the server`).toBeGreaterThanOrEqual(1)
      expect.soft(o.written, `${o.page}/${o.origin}: the typed label reaches the server`).toBe(true)
      expect.soft(o.othersKept, `${o.page}/${o.origin}: nothing else of the connection changed`).toBe(true)
    }
  })
}

/** The connection as the server's read model holds it, read by `email`. */
async function connectionFromServer(page: Page, ws: Workspace, id: string): Promise<{ fromId: string; toId: string }> {
  let found: { fromId: string; toId: string } | null = null
  await expect.poll(async () => {
    const query = new URLSearchParams(ws as unknown as Record<string, string>)
    const response = await page.request.get(`/api/model/connection/${encodeURIComponent(id)}?${query.toString()}`)
    if (response.status() !== 200) return false
    found = ((await response.json()) as { connection: { fromId: string; toId: string } }).connection
    return true
  }, { timeout: 60_000 }).toBe(true)
  return found!
}
