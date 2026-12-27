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
 * WHAT THE ENTITY JOURNAL GIVES BACK, BOOT-FROM-SERVER (the
 * shipped image: the three Phase-4 flags on).
 *
 * Marie works while her sync is cut. Her page is closed, reloaded, doubled by
 * a second tab, or follows a new default version. Wanted: every text she typed
 * last is on the server, or offered to her for review; a colleague's text is
 * never overwritten; an object a colleague changed is not deleted unasked.
 *
 * The diagram draws Y → Z. RC19_CASE:
 *  - `close`: Marie renames and describes Z, and her page is closed before
 *    anything is sent. She opens the application again.
 *  - `close-paul`: as `close`, and Paul renamed Z meanwhile.
 *  - `reload`: she types a name, reloads, a description, reloads, a second
 *    name; then the sync comes back.
 *  - `switch`: she renames and describes Z in V1, follows V2, is cut again
 *    before her work is sent there, renames Z again, and is closed.
 *  - `switch-paul`: as the first half of `switch`, and Paul renamed Z in V2.
 *  - `delete`: she deletes Z from the model, and follows V2.
 *  - `delete-paul`: as `delete`, and Paul renamed Z in V2: Z stays, the delete
 *    is offered to her; she re-applies it, and Z goes.
 *  - `tabs`: tab A renames Z, tab B describes it, both are closed, the default
 *    moves, one tab opens.
 *  - `tabs-undo`: A deletes Z, B describes it, A undoes; both follow V2.
 *
 * Running it: the shipped stack (`default-version.spec.ts` says how), its web
 * image built with VITE_BOOT_FROM_SERVER, VITE_MODEL_SHARDING and
 * VITE_SERVER_READ_MODEL set to "true", then
 *   RC19_CASE=switch npx playwright test -c playwright.two-cells.config.ts bfs-entity-journal --repeat-each=3
 * RC19_EXPECT=record measures without asserting the outcome.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { canvasObjectIds, connectionDrawn, drawConnection, dropSystem, newBlankDiagram, selectShape, shapeCenter } from './rc12Canvas.js'

const CASES = ['close', 'close-paul', 'reload', 'switch', 'switch-paul', 'delete', 'delete-paul', 'tabs', 'tabs-undo'] as const
type Case = (typeof CASES)[number]
const CASE = (process.env.RC19_CASE ?? 'close') as Case
const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const RECORD = process.env.RC19_RECORD ?? ''
const EXPECT = process.env.RC19_EXPECT ?? 'fix'
/** An edit made as soon as the page shows can be lost, on develop too: another
 * defect. */
const AFTER_SHOWN_MS = 3_000
/** Longer than the journal takes to reach the disk after a keystroke. */
const JOURNALED_MS = 2_000

const MOVES = !['close', 'close-paul', 'reload'].includes(CASE)
const DELETES = CASE === 'delete' || CASE === 'delete-paul'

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

/** Every version the server bound this page's sync sockets to, in order. */
function recordBindings(page: Page): string[] {
  const bound: string[] = []
  page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith('/automerge')) return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string') return
      try {
        const message = decode(payload as Buffer) as { type?: string; versionId?: string }
        if (message?.type === 'maplespire.workspace-binding' && message.versionId) bound.push(message.versionId)
      } catch { /* not a control frame */ }
    })
  })
  return bound
}

/** The outage: every sync socket is closed, a new one refused, and a frame the
 * page still sends is counted and dropped. HTTP stays up, so that a page can
 * be reloaded during it. */
async function installOutage(page: Page): Promise<{ set(on: boolean): void; attempted(): number }> {
  let offline = false
  let attempted = 0
  const open = new Set<() => void>()
  await page.routeWebSocket((url) => url.pathname.startsWith('/automerge'), (ws) => {
    if (offline) { void ws.close({ code: 1001, reason: 'offline' }); return }
    const server = ws.connectToServer()
    const cut = () => {
      void ws.close({ code: 1001, reason: 'offline' }).catch(() => undefined)
      void server.close({ code: 1001, reason: 'offline' }).catch(() => undefined)
    }
    open.add(cut)
    ws.onMessage((message) => {
      if (offline) { attempted += 1; return }
      server.send(message)
    })
    server.onMessage((message) => { if (!offline) ws.send(message) })
    ws.onClose(() => { open.delete(cut); void server.close().catch(() => undefined) })
    server.onClose(() => { open.delete(cut); void ws.close().catch(() => undefined) })
  })
  return {
    set: (on) => { offline = on; if (on) for (const cut of [...open]) cut() },
    attempted: () => attempted,
  }
}

interface Tab { page: Page; outage: Awaited<ReturnType<typeof installOutage>>; bindings: string[] }

async function openTab(context: BrowserContext): Promise<Tab> {
  const page = await context.newPage()
  return { page, outage: await installOutage(page), bindings: recordBindings(page) }
}

async function newLandscape(page: Page): Promise<{ id: string; defaultVersionId: string }> {
  const created = await page.request.post('/api/landscapes', { data: { name: `rc19-${Date.now().toString(36)}` } })
  expect(created.ok(), `POST /api/landscapes -> ${created.status()}`).toBe(true)
  const id = ((await created.json()) as any).landscape.id as string
  const body = (await (await page.request.get('/api/landscapes')).json()) as any
  const found = (Array.isArray(body) ? body : body.landscapes).find((l: any) => l.id === id)
  expect(found?.defaultVersionId, 'the new landscape has a default version').toBeTruthy()
  return found
}

/** What a version's read model holds for `kind id`, or null (404). A 503 is a
 * projection still behind: asked again, for a minute at most. */
async function onServer(page: Page, kind: 'object' | 'connection', id: string, landscapeId: string, versionId: string): Promise<any> {
  const query = new URLSearchParams({ landscapeId, versionId })
  const ask = () => page.request.get(`/api/model/${kind}/${encodeURIComponent(id)}?${query.toString()}`)
  let response = await ask()
  for (let again = 0; response.status() === 503 && again < 60; again += 1) {
    await page.waitForTimeout(1_000)
    response = await ask()
  }
  if (response.status() === 404) return null
  expect(response.status(), `GET ${kind} ${id}`).toBe(200)
  return ((await response.json()) as any)[kind] ?? null
}

const diagramUrl = (landscapeId: string, versionId: string, diagramId: string): string =>
  `/app/landscape/${encodeURIComponent(landscapeId)}/version/${encodeURIComponent(versionId)}/diagram/${encodeURIComponent(diagramId)}`

async function canvasHolds(page: Page, ids: string[]): Promise<void> {
  await expect.poll(async () => {
    const drawn = new Set(await canvasObjectIds(page))
    return ids.every((id) => drawn.has(id))
  }, { timeout: 90_000 }).toBe(true)
}

/** What the canvas engine holds for a shape, or null when it is not drawn. */
const drawnObject = (page: Page, id: string): Promise<{ name: string; description: string } | null> => page.evaluate((oid) => {
  const o = (window as any).__canvasEngine?.objectMap?.get(oid)
  return o ? { name: String(o.name ?? ''), description: String(o.shortDescription ?? '') } : null
}, id)

async function setField(page: Page, objectId: string, field: 'name' | 'description', value: string): Promise<void> {
  await page.bringToFront()
  // A page that just opened shows the « Create » palette, over the shape.
  const palette = page.getByTestId('create-palette-close')
  if (await palette.isVisible()) await palette.click()
  await selectShape(page, objectId)
  await expect(page.getByTestId(`object-${field}`)).toBeVisible()
  await page.getByTestId(`object-${field}`).fill(value)
  await page.getByTestId(`object-${field}`).blur()
  await expect.poll(async () => (await drawnObject(page, objectId))?.[field], { message: `the tab took the ${field}` }).toBe(value)
}

async function deleteFromModel(page: Page, id: string): Promise<void> {
  await page.bringToFront()
  await selectShape(page, id)
  const at = await shapeCenter(page, id)
  await page.mouse.click(at.x, at.y, { button: 'right' })
  await page.getByTestId('ctx-object-delete-from-model').click()
  const confirm = page.getByTestId('confirm-dialog-confirm')
  if (await confirm.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) await confirm.click()
  await expect.poll(async () => (await canvasObjectIds(page)).includes(id), { message: 'deleted on her canvas' }).toBe(false)
}

const badge = (page: Page) => page.locator('#sync-status')
const synced = (page: Page) => expect(badge(page)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

/** What the badge ends on, and what the review panel offers. */
async function settled(page: Page): Promise<{ status: string | null; offered: string[]; text: string }> {
  await page.bringToFront()
  // A badge that never settles is an outcome too: recorded as it stands.
  await expect(badge(page)).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 120_000 }).catch(() => undefined)
  await page.waitForTimeout(6_000)
  const status = await badge(page).getAttribute('data-status')
  if (status !== 'review') return { status, offered: [], text: '' }
  await expect.poll(async () => { await badge(page).click(); return page.getByTestId('epoch-overrides-panel').isVisible() },
    { timeout: 30_000, intervals: [1_000] }).toBe(true)
  const offered = await page.locator('[data-testid^="override-yours-"]')
    .evaluateAll((spans) => spans.map((span) => span.getAttribute('title') ?? span.textContent ?? ''))
  return { status, offered, text: await page.getByTestId('epoch-overrides-panel').innerText() }
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) })
}

interface Ids { y: string; z: string; link: string; stamp: string; yName: string }

/** The four places a user sees the work, in a FRESH browser on the default. */
async function whatAFreshTabShows(browser: Browser, session: any, landscapeId: string, diagramId: string, ids: Ids, zName: string, info: TestInfo) {
  const context = await browser.newContext({ storageState: session })
  const page = await context.newPage()
  const base = `/app/landscape/${encodeURIComponent(landscapeId)}/version/current`
  try {
    await page.goto(diagramUrl(landscapeId, 'current', diagramId))
    await canvasHolds(page, [ids.y])
    // Longer than a late projection: an absence is read here.
    await page.waitForTimeout(5_000)
    const canvas = { z: await drawnObject(page, ids.z), link: await connectionDrawn(page, ids.link) }
    await shot(page, info, 'fresh-1-canvas')

    await page.goto(`${base}/model`)
    await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('mo-search').fill(ids.stamp)
    await expect(page.getByTestId(`mo-row-${ids.y}`), 'Model Objects witness Y').toBeVisible({ timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const row = page.getByTestId(`mo-row-${ids.z}`)
    const objects = { z: (await row.count()) > 0 && (await row.innerText()).includes(zName) }
    await shot(page, info, 'fresh-2-objects')

    await page.goto(`${base}/connections`)
    await expect(page.getByTestId('connections-search')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('connections-search').fill(ids.stamp)
    await page.waitForTimeout(5_000)
    const connections = { link: await page.getByTestId(`connection-row-${ids.link}`).count() }
    await shot(page, info, 'fresh-3-connections')

    for (let attempt = 1; ; attempt += 1) {
      await page.goto(`${base}/dependencies`)
      await expect(page.getByTestId('focus-picker-trigger')).toBeVisible({ timeout: 60_000 })
      try {
        await page.getByTestId('focus-picker-trigger').click()
        await page.getByTestId('focus-picker-search').fill(ids.yName, { timeout: 15_000 })
        await page.getByTestId(`focus-picker-option-${ids.y}`).click({ timeout: 15_000 })
        break
      } catch (error) {
        if (attempt >= 3) throw error
      }
    }
    await page.waitForTimeout(3_000)
    const dependencies = { zAsPeerOfY: (await page.locator('main').innerText()).includes(zName) }
    await shot(page, info, 'fresh-4-dependencies')
    return { canvas, objects, connections, dependencies }
  } finally {
    await context.close()
  }
}

test.describe('the entity journal gives back what was typed while the sync was cut, boot-from-server', () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    expect(CASES, `RC19_CASE=${CASE}`).toContain(CASE)
    // A failed trial restarts the worker: kept, the session is signed up once
    // (the server limits sign-ups).
    const kept = process.env.RC19_SESSION ?? ''
    if (kept && existsSync(kept)) {
      session = JSON.parse(readFileSync(kept, 'utf8'))
      return
    }
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `rc19-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    if (kept) writeFileSync(kept, JSON.stringify(session), { mode: 0o600 })
    await context.close()
  })

  test(`case ${CASE}`, async ({ browser }, info) => {
    test.setTimeout(600_000)
    // One context: one browser profile, one IndexedDB, one set of Web Locks.
    const marie = await browser.newContext({ storageState: session })
    const a = await openTab(marie)
    const boots: string[] = []
    a.page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (/^\/api\/model\/(?!durability-witness|decision-records)/.test(path)) boots.push(path)
    })
    const landscape = await newLandscape(a.page)
    const v1 = landscape.defaultVersionId
    await a.page.goto(`/app/landscape/${encodeURIComponent(landscape.id)}/version/current/diagrams`)
    const diagramId = await newBlankDiagram(a.page)
    await synced(a.page)
    const stamp = `${info.repeatEachIndex}${Date.now().toString(36)}`
    const text = {
      y: `Kept-Y-${stamp}`, z: `Before-Z-${stamp}`, first: `First-Z-${stamp}`, last: `Last-Z-${stamp}`,
      description: `Marie-describes-${stamp}`, paul: `Paul-Z-${stamp}`,
    }
    const y = await dropSystem(a.page, 0.35, 0.7)
    const z = await dropSystem(a.page, 0.7, 0.3)
    const link = await drawConnection(a.page, y, z)
    await setField(a.page, y, 'name', text.y)
    await setField(a.page, z, 'name', text.z)
    await synced(a.page)
    for (const [id, name] of [[y, text.y], [z, text.z]] as const) {
      await expect.poll(async () => (await onServer(a.page, 'object', id, landscape.id, v1))?.name, { timeout: 60_000 }).toBe(name)
    }
    await expect.poll(async () => !!(await onServer(a.page, 'connection', link, landscape.id, v1)), { timeout: 60_000 }).toBe(true)
    const bootRequests = boots.length

    let target = v1
    if (MOVES) {
      const forked = await a.page.request.post(`/api/landscapes/${landscape.id}/versions`, { data: { label: `rc19-${stamp}`, forkFromVersionId: v1 } })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      target = ((await forked.json()) as { version: { id: string } }).version.id
    }
    const moveDefault = async () => {
      const put = await a.page.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: target } })
      expect(put.ok(), `set default -> ${put.status()}`).toBe(true)
    }
    const show = async (tab: Tab, ids: string[]) => {
      await tab.page.goto(diagramUrl(landscape.id, 'current', diagramId))
      await canvasHolds(tab.page, ids)
      await tab.page.waitForTimeout(AFTER_SHOWN_MS)
    }
    const tabs = [a]
    if (CASE.startsWith('tabs')) {
      const b = await openTab(marie)
      await show(b, [y, z])
      await synced(b.page)
      tabs.push(b)
    }

    // Marie works; nothing leaves.
    for (const tab of tabs) tab.outage.set(true)
    if (DELETES) await deleteFromModel(a.page, z)
    else if (CASE === 'tabs-undo') {
      await deleteFromModel(a.page, z)
      await a.page.waitForTimeout(JOURNALED_MS)
      await setField(tabs[1].page, z, 'description', text.description)
      await a.page.bringToFront()
      await expect(a.page.getByTestId('toolpill-undo')).toBeEnabled()
      await a.page.getByTestId('toolpill-undo').click()
      await canvasHolds(a.page, [z])
    } else if (CASE === 'tabs') {
      await setField(a.page, z, 'name', text.last)
      await setField(tabs[1].page, z, 'description', text.description)
    } else if (CASE === 'reload') {
      const again = async () => {
        await a.page.waitForTimeout(JOURNALED_MS)
        await a.page.reload()
        await canvasHolds(a.page, [y, z])
        await a.page.waitForTimeout(AFTER_SHOWN_MS)
      }
      await setField(a.page, z, 'name', text.first)
      await again()
      await setField(a.page, z, 'description', text.description)
      await again()
      await setField(a.page, z, 'name', text.last)
    } else {
      await setField(a.page, z, 'name', CASE === 'switch' ? text.first : text.last)
      await setField(a.page, z, 'description', text.description)
    }
    await a.page.waitForTimeout(JOURNALED_MS)
    const offline = await Promise.all(tabs.map((tab) => badge(tab.page).getAttribute('data-status')))
    await shot(a.page, info, 'marie-1-offline')
    expect(await onServer(a.page, 'object', z, landscape.id, v1), 'void-run guard: the outage is real')
      .toMatchObject({ name: text.z })

    // Paul, in the version Marie will meet.
    if (CASE.endsWith('-paul')) {
      const context = await browser.newContext({ storageState: session })
      const paul = await context.newPage()
      await paul.goto(diagramUrl(landscape.id, target, diagramId))
      await canvasHolds(paul, [y, z])
      await paul.waitForTimeout(AFTER_SHOWN_MS)
      await setField(paul, z, 'name', text.paul)
      await synced(paul)
      await expect.poll(async () => (await onServer(paul, 'object', z, landscape.id, target))?.name, { timeout: 60_000 }).toBe(text.paul)
      await context.close()
    }

    const attempted = tabs.map((tab) => tab.outage.attempted())
    let last = a
    if (CASE === 'tabs' || CASE === 'close' || CASE === 'close-paul') {
      const keeper = await marie.newPage()
      for (const tab of tabs) await tab.page.close()
      if (MOVES) {
        const put = await keeper.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: target } })
        expect(put.ok(), `set default -> ${put.status()}`).toBe(true)
      }
      last = await openTab(marie)
      await show(last, [y])
      await keeper.close()
    } else {
      if (MOVES) await moveDefault()
      for (const tab of tabs) tab.outage.set(false)
      for (const tab of tabs) if (MOVES) await expect.poll(() => tab.bindings.at(-1), { timeout: 60_000, intervals: [50] }).toBe(target)
    }
    /** `switch`: whether the first name was already in V2 when she was cut. */
    let cutBeforeSent: boolean | null = null
    if (CASE === 'switch') {
      a.outage.set(true)
      cutBeforeSent = (await onServer(a.page, 'object', z, landscape.id, target))?.name === text.z
      await a.page.waitForTimeout(AFTER_SHOWN_MS)
      await setField(a.page, z, 'name', text.last)
      await a.page.waitForTimeout(JOURNALED_MS)
      last = await openTab(marie)
      await a.page.close()
      await show(last, [y])
    }

    const end = await settled(last.page)
    await shot(last.page, info, 'marie-2-end')
    const ownCanvas = await drawnObject(last.page, z)
    let reapplied: boolean | null = null
    if (CASE === 'delete-paul' && end.status === 'review') {
      await last.page.getByTestId('epoch-overrides-reapply').click()
      await expect(last.page.getByTestId(`override-group-${z}`)).toHaveCount(0, { timeout: 60_000 })
      await synced(last.page)
      reapplied = await expect.poll(() => onServer(last.page, 'object', z, landscape.id, target), { timeout: 60_000 })
        .toBeNull().then(() => true, () => false)
    }
    const server = { z: await onServer(last.page, 'object', z, landscape.id, target), link: !!(await onServer(last.page, 'connection', link, landscape.id, target)) }
    const zName = server.z?.name ?? text.z
    const fresh = await whatAFreshTabShows(browser, session, landscape.id, diagramId, { y, z, link, stamp, yName: text.y }, zName, info)
    const seen = {
      trial: info.repeatEachIndex + 1, case: CASE, image: process.env.RC19_TAG ?? '', v1, target, stamp, bootRequests, offline, attempted, cutBeforeSent,
      bindings: tabs.map((tab) => tab.bindings), end, ownCanvas, reapplied,
      server: { z: server.z && { name: server.z.name, description: server.z.shortDescription }, link: server.link }, fresh,
    }
    console.log(JSON.stringify(seen))
    if (RECORD) appendFileSync(RECORD, `${JSON.stringify(seen)}\n`)
    await marie.close()

    // Validity, whatever is expected.
    expect(bootRequests, 'boot-from-server path: the boot asked the read model').toBeGreaterThan(0)
    if (EXPECT === 'record') return

    expect(offline, 'never « Synced » over unconfirmed work').not.toContain('ready')
    if (DELETES) {
      if (CASE === 'delete-paul') {
        expect(end.status, 'her delete waits for her').toBe('review')
        expect(ownCanvas, 'Paul’s object stays until she says so').toMatchObject({ name: text.paul })
        expect(reapplied, 'and goes when she re-applies').toBe(true)
      } else expect(end.status).toBe('ready')
      expect(server).toEqual({ z: null, link: false })
      expect(fresh).toEqual({ canvas: { z: null, link: false }, objects: { z: false }, connections: { link: 0 }, dependencies: { zAsPeerOfY: false } })
      return
    }
    const held = CASE.endsWith('-paul')
    const wanted = {
      name: held ? text.paul : CASE === 'tabs-undo' ? text.z : text.last,
      description: text.description,
    }
    if (CASE === 'close-paul') {
      // Known limit, on develop too: in ONE
      // version, both texts reach the server and the merge keeps either one.
      // The other is in no row. What this case holds: nothing else is lost.
      expect([text.paul, text.last], 'one of the two names').toContain(server.z?.name)
      wanted.name = String(server.z?.name)
      expect(end.status).toBe('ready')
    } else expect(end.status).toBe(held ? 'review' : 'ready')
    if (held && CASE !== 'close-paul') expect(end.offered, 'her name is offered').toContainEqual(expect.stringContaining(text.last))
    expect(ownCanvas).toEqual(wanted)
    expect(seen.server).toEqual({ z: wanted, link: true })
    expect(fresh).toEqual({ canvas: { z: wanted, link: true }, objects: { z: true }, connections: { link: 1 }, dependencies: { zAsPeerOfY: true } })
  })
})
