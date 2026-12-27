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
 * AN OBJECT PUT ON, TAKEN OFF, OR CREATED ON AN EXISTING DIAGRAM
 * OFFLINE, CARRIED INTO THE NEW DEFAULT VERSION, BOOT-FROM-SERVER (the shipped
 * image: the three Phase-4 flags on).
 *
 * Marie works while her tab is offline. V1 was copied into V2 before that; the
 * administrator makes V2 the default, and her tab comes back and follows.
 * Wanted: the diagram of V2 shows what she did to it, and the model is
 * untouched (taken off a diagram is not deleted).
 *
 * The diagram draws Y → Z. X is in the model and on no diagram. RC21_CASE:
 *  - `add`: Marie drags X from the shapes panel onto the diagram.
 *  - `remove`: Marie selects Z and presses Delete (off this diagram, with the
 *    connection it took along).
 *  - `colleague`: as `add`, and Paul took Z off V2's diagram: Z stays off.
 *  - `create`: Marie makes a shape N on the diagram, and N → Y.
 *  - `connected` :as `remove`, and Paul put X on V2's
 *    diagram and drew X → Z there. Z stays, the removal is offered to Marie;
 *    she re-applies it, and Z leaves the diagram with both connections.
 *  - `ghost` (a known limit, measured, RC21_EXPECT=record only): as `add`, but
 *    Paul had put X on V2's diagram and taken it off, so it is offered to
 *    Marie; Paul then deletes X from the model, and Marie re-applies.
 *
 * Running it: the shipped stack (`default-version.spec.ts` says how), its web
 * image built with VITE_BOOT_FROM_SERVER, VITE_MODEL_SHARDING and
 * VITE_SERVER_READ_MODEL set to "true", then
 *   RC21_CASE=remove npx playwright test -c playwright.two-cells.config.ts bfs-diagram-membership --repeat-each=3
 * RC21_EXPECT=record measures without asserting the outcome.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { canvasObjectIds, connectionDrawn, drawConnection, dropSystem, newBlankDiagram, selectShape, shapeCenter } from './rc12Canvas.js'

const CASES = ['add', 'remove', 'colleague', 'create', 'connected', 'ghost'] as const
type Case = (typeof CASES)[number]
const CASE = (process.env.RC21_CASE ?? 'add') as Case
const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const RECORD = process.env.RC21_RECORD ?? ''
const EXPECT = process.env.RC21_EXPECT ?? 'fix'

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

/** The outage (`context.setOffline` does not cut a routed socket, as in the
 * deferred-delete spec): every sync socket is closed, a new one is refused, and a frame the
 * page still sends is counted and dropped. */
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

async function newLandscape(page: Page): Promise<{ id: string; defaultVersionId: string }> {
  const created = await page.request.post('/api/landscapes', { data: { name: `rc21-${Date.now().toString(36)}` } })
  expect(created.ok(), `POST /api/landscapes -> ${created.status()}`).toBe(true)
  const id = ((await created.json()) as any).landscape.id as string
  const body = (await (await page.request.get('/api/landscapes')).json()) as any
  const found = (Array.isArray(body) ? body : body.landscapes).find((l: any) => l.id === id)
  expect(found?.defaultVersionId, 'the new landscape has a default version').toBeTruthy()
  return found
}

/** Whether a version's read model holds `kind id`. A 503 is a projection still
 * behind: asked again, for a minute at most. */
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

async function canvasHolds(page: Page, ids: string[], timeout = 90_000): Promise<void> {
  await expect.poll(async () => {
    const drawn = new Set(await canvasObjectIds(page))
    return ids.every((id) => drawn.has(id))
  }, { timeout }).toBe(true)
}

const positionOf = (page: Page, id: string): Promise<{ x: number; y: number } | null> => page.evaluate((oid) => {
  const o = (window as any).__canvasEngine?.objectMap?.get(oid)
  return o ? { x: Math.round(o.position.x), y: Math.round(o.position.y) } : null
}, id)

async function rename(page: Page, objectId: string, value: string): Promise<void> {
  await selectShape(page, objectId)
  await expect(page.getByTestId('object-name')).toBeVisible()
  await page.getByTestId('object-name').fill(value)
  await page.getByTestId('object-name').blur()
  await expect.poll(() => page.evaluate((oid) => (window as any).__canvasEngine.objectMap.get(oid)?.name, objectId)).toBe(value)
}

/** Select the shape and press Delete: off this diagram, kept in the model. */
async function takeOff(page: Page, objectId: string): Promise<void> {
  await selectShape(page, objectId)
  await page.keyboard.press('Delete')
  await expect.poll(async () => (await canvasObjectIds(page)).includes(objectId), { message: 'her canvas took the shape off' }).toBe(false)
}

/** Drag the object's row of the shapes panel onto the canvas. */
async function putOn(page: Page, objectId: string, fx: number, fy: number): Promise<void> {
  await page.evaluate(({ id, fx, fy }) => {
    const source = document.querySelector(`[data-testid="tree-node-${id}"]`)
    const canvas = document.querySelector('canvas')
    if (!source || !canvas) throw new Error('shapes-panel row or canvas missing')
    const rect = canvas.getBoundingClientRect()
    const at = { clientX: rect.left + rect.width * fx, clientY: rect.top + rect.height * fy }
    const dt = new DataTransfer()
    const fire = (el: Element, type: string, extra: Record<string, unknown> = {}) =>
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...extra }))
    fire(source, 'dragstart')
    fire(canvas, 'dragenter', at)
    fire(canvas, 'dragover', at)
    fire(canvas, 'drop', at)
    fire(source, 'dragend')
  }, { id: objectId, fx, fy })
  await canvasHolds(page, [objectId], 20_000)
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) })
}

/** The shapes a FRESH tab draws on the diagram in `versionId`. */
async function drawnInVersion(browser: Browser, session: any, landscapeId: string, versionId: string, diagramId: string, witness: string): Promise<string[]> {
  const context = await browser.newContext({ storageState: session })
  const page = await context.newPage()
  try {
    await page.goto(diagramUrl(landscapeId, versionId, diagramId))
    await canvasHolds(page, [witness])
    await page.waitForTimeout(3_000)
    return (await canvasObjectIds(page)).sort()
  } finally {
    await context.close()
  }
}

interface Ids { x: string; y: string; z: string; link: string; stamp: string; yName: string; zName: string }

/** The four places a user sees the work, in a FRESH tab on the new default. */
async function whatAFreshTabShows(browser: Browser, session: any, landscapeId: string, diagramId: string, ids: Ids, info: TestInfo) {
  const context = await browser.newContext({ storageState: session })
  const page = await context.newPage()
  const base = `/app/landscape/${encodeURIComponent(landscapeId)}/version/current`
  try {
    await page.goto(diagramUrl(landscapeId, 'current', diagramId))
    await canvasHolds(page, [ids.y])
    // Longer than a late projection: an absence is read here.
    await page.waitForTimeout(5_000)
    const drawn = await canvasObjectIds(page)
    const canvas = {
      x: drawn.includes(ids.x) ? await positionOf(page, ids.x) : null,
      z: drawn.includes(ids.z),
      link: await connectionDrawn(page, ids.link),
    }
    await shot(page, info, 'fresh-1-canvas')

    await page.goto(`${base}/model`)
    await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('mo-search').fill(ids.stamp)
    await expect(page.getByTestId(`mo-row-${ids.y}`), 'Model Objects witness Y').toBeVisible({ timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const objects = {
      x: await page.getByTestId(`mo-row-${ids.x}`).count(),
      z: await page.getByTestId(`mo-row-${ids.z}`).count(),
    }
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
    const dependencies = { zAsPeerOfY: (await page.locator('main').innerText()).includes(ids.zName) }
    await shot(page, info, 'fresh-4-dependencies')
    return { canvas, objects, connections, dependencies }
  } finally {
    await context.close()
  }
}

test.describe('a diagram’s members changed offline follow the new default version, boot-from-server', () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    expect(CASES, `RC21_CASE=${CASE}`).toContain(CASE)
    // A failed trial restarts the worker: kept, the session is signed up once
    // (the server limits sign-ups).
    const kept = process.env.RC21_SESSION ?? ''
    if (kept && existsSync(kept)) {
      session = JSON.parse(readFileSync(kept, 'utf8'))
      return
    }
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `rc21-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    if (kept) writeFileSync(kept, JSON.stringify(session), { mode: 0o600 })
    await context.close()
  })

  test(`case ${CASE}`, async ({ browser }, info) => {
    test.setTimeout(600_000)
    const marieContext = await browser.newContext({ storageState: session })
    const marie = await marieContext.newPage()
    const outage = await installOutage(marie)
    const bindings = recordBindings(marie)
    const renders: string[] = []
    marie.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (/^\/api\/model\/(?!durability-witness|decision-records)/.test(path)) renders.push(path)
    })
    const badge = marie.locator('#sync-status')
    const settled = () => expect(badge).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
    const landscape = await newLandscape(marie)
    const v1 = landscape.defaultVersionId
    await marie.goto(`/app/landscape/${encodeURIComponent(landscape.id)}/version/current/diagrams`)
    const diagramId = await newBlankDiagram(marie)
    await settled()

    const stamp = `${info.repeatEachIndex}${Date.now().toString(36)}`
    const names = { x: `Spare-X-${stamp}`, y: `Kept-Y-${stamp}`, z: `Other-Z-${stamp}` }
    const y = await dropSystem(marie, 0.35, 0.7)
    const z = await dropSystem(marie, 0.7, 0.3)
    const x = await dropSystem(marie, 0.7, 0.75)
    const link = await drawConnection(marie, y, z)
    await rename(marie, y, names.y)
    await rename(marie, z, names.z)
    await rename(marie, x, names.x)
    await settled()
    // X in the model, on no diagram.
    await takeOff(marie, x)
    await settled()
    for (const [id, name] of [[x, names.x], [y, names.y], [z, names.z]] as const) {
      await expect.poll(async () => (await onServer(marie, 'object', id, landscape.id, v1))?.name, { timeout: 60_000 }).toBe(name)
    }
    await expect.poll(async () => !!(await onServer(marie, 'connection', link, landscape.id, v1)), { timeout: 60_000 }).toBe(true)
    await expect(marie.getByTestId(`tree-node-${x}`), 'X is offered by the shapes panel').toBeVisible({ timeout: 60_000 })
    const bootRenders = renders.length

    const forked = await marie.request.post(`/api/landscapes/${landscape.id}/versions`, {
      data: { label: `rc21-${stamp}`, forkFromVersionId: v1 },
    })
    expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
    const v2 = ((await forked.json()) as { version: { id: string } }).version.id

    // The copy is right before anyone touches it: Y and Z drawn, X not.
    const paulContext = await browser.newContext({ storageState: session })
    const paul = await paulContext.newPage()
    await paul.goto(diagramUrl(landscape.id, v2, diagramId))
    await canvasHolds(paul, [y, z])
    expect(await canvasObjectIds(paul), 'void-run guard: X is not on the copy').not.toContain(x)
    if (CASE === 'colleague') {
      await takeOff(paul, z)
      await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await paul.waitForTimeout(3_000)
      await paul.reload()
      await canvasHolds(paul, [y])
      await paul.waitForTimeout(3_000)
      expect(await canvasObjectIds(paul), 'void-run guard: Paul’s removal is in V2').not.toContain(z)
    }
    let paulsLink = ''
    if (CASE === 'connected') {
      await putOn(paul, x, 0.4, 0.4)
      paulsLink = await drawConnection(paul, x, z)
      await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await expect.poll(async () => !!(await onServer(paul, 'connection', paulsLink, landscape.id, v2)), { timeout: 60_000 }).toBe(true)
    }
    if (CASE === 'ghost') {
      await putOn(paul, x, 0.4, 0.4)
      await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await takeOff(paul, x)
      await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await paul.waitForTimeout(3_000)
    }
    await paulContext.close()

    outage.set(true)
    await marieContext.setOffline(true)
    /** What the case is about: X and Y → Z, or what Marie creates. */
    let subject = { x, link }
    if (CASE === 'remove' || CASE === 'connected') await takeOff(marie, z)
    else if (CASE === 'create') {
      const made = await dropSystem(marie, 0.6, 0.55)
      subject = { x: made, link: await drawConnection(marie, made, y) }
      await rename(marie, made, `Made-N-${stamp}`)
    } else await putOn(marie, x, 0.7, 0.75)
    await marie.waitForTimeout(2_000)
    // Positive control: what her own tab shows before the default moves.
    const marieBefore = { drawn: await canvasObjectIds(marie), x: await positionOf(marie, subject.x), link: await connectionDrawn(marie, subject.link) }
    if (CASE === 'remove' || CASE === 'connected') expect(marieBefore).toMatchObject({ drawn: [y], link: false })
    else expect([...marieBefore.drawn].sort()).toEqual([subject.x, y, z].sort())
    const offlineStatus = await badge.getAttribute('data-status')
    await shot(marie, info, 'marie-1-offline')
    // The outage is real: V1's diagram, read by another tab, is as it was. And
    // V2's is what Marie will meet when her link comes back.
    const duringOutage = {
      v1: await drawnInVersion(browser, session, landscape.id, v1, diagramId, y),
      v2: await drawnInVersion(browser, session, landscape.id, v2, diagramId, y),
    }
    expect(duringOutage, 'void-run guard: the servers’ diagrams during the outage')
      .toEqual({ v1: [y, z].sort(), v2: CASE === 'colleague' ? [y] : CASE === 'connected' ? [x, y, z].sort() : [y, z].sort() })

    const put = await marie.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v2 } })
    expect(put.ok(), `set default -> ${put.status()}`).toBe(true)
    const attemptedWhileOffline = outage.attempted()
    outage.set(false)
    await marieContext.setOffline(false)
    await expect.poll(() => bindings.at(-1), { timeout: 60_000 }).toBe(v2)
    await expect(badge).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 120_000 })
    await marie.waitForTimeout(8_000)
    const status = await badge.getAttribute('data-status')
    const marieAfter = { x: await positionOf(marie, subject.x), z: (await canvasObjectIds(marie)).includes(z) }
    await shot(marie, info, 'marie-2-followed')
    let review: { text: string; checked: boolean; zAfter: boolean } | null = null
    if (CASE === 'connected' && await marie.getByTestId('epoch-overrides-review').isVisible()) {
      await marie.getByTestId('epoch-overrides-review').click()
      const group = marie.getByTestId(`override-group-${z}`)
      await expect(group).toBeVisible()
      const text = await group.innerText()
      const checked = await group.getByRole('checkbox').isChecked()
      await shot(marie, info, 'marie-3-review')
      await marie.getByTestId('epoch-overrides-reapply').click()
      await expect(group).toHaveCount(0, { timeout: 60_000 })
      await expect(badge).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await marie.waitForTimeout(3_000)
      review = { text, checked, zAfter: (await canvasObjectIds(marie)).includes(z) }
      await shot(marie, info, 'marie-4-reapplied')
    }
    let ghost: Record<string, unknown> | null = null
    if (CASE === 'ghost') {
      await marie.getByTestId('epoch-overrides-review').click()
      const group = marie.getByTestId(`override-group-${x}`)
      await expect(group, 'void-run guard: X is offered').toBeVisible()
      const offered = await group.innerText()
      const again = await browser.newContext({ storageState: session })
      const deleter = await again.newPage()
      await deleter.goto(diagramUrl(landscape.id, v2, diagramId))
      await canvasHolds(deleter, [y, z])
      await expect(deleter.getByTestId(`tree-node-${x}`)).toBeVisible({ timeout: 60_000 })
      await putOn(deleter, x, 0.4, 0.4)
      await selectShape(deleter, x)
      const at = await shapeCenter(deleter, x)
      await deleter.mouse.click(at.x, at.y, { button: 'right' })
      await deleter.getByTestId('ctx-object-delete-from-model').click()
      const confirm = deleter.getByTestId('confirm-dialog-confirm')
      if (await confirm.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) await confirm.click()
      await expect(deleter.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await expect.poll(async () => await onServer(deleter, 'object', x, landscape.id, v2), { message: 'void-run guard: X is deleted in V2', timeout: 60_000 }).toBeNull()
      await again.close()
      await marie.waitForTimeout(3_000)
      const atTheClick = await group.innerText()
      const reapply = marie.getByTestId('epoch-overrides-reapply')
      const enabled = await reapply.isEnabled()
      await shot(marie, info, 'ghost-1-review')
      if (enabled) await reapply.click()
      await marie.waitForTimeout(10_000)
      await shot(marie, info, 'ghost-2-reapplied')
      const rowLeft = await group.count()
      const drawn = await canvasObjectIds(marie)
      const statusThen = await badge.getAttribute('data-status')
      await marie.goto(diagramUrl(landscape.id, 'current', diagramId))
      await canvasHolds(marie, [y, z])
      await marie.waitForTimeout(5_000)
      await shot(marie, info, 'ghost-3-reloaded')
      const query = new URLSearchParams({ id: diagramId, landscapeId: landscape.id, versionId: v2 })
      const meta = (await (await marie.request.get(`/api/model/diagram-meta?${query.toString()}`)).json()) as any
      ghost = {
        offered, atTheClick, enabled, rowLeft, statusThen, drawn: drawn.includes(x), drawnAfterReload: (await canvasObjectIds(marie)).includes(x),
        statusAfterReload: await badge.getAttribute('data-status'), listedOnServer: (meta.diagram?.objectIds ?? []).includes(x),
      }
    }
    const modelV2 = {
      x: !!(await onServer(marie, 'object', subject.x, landscape.id, v2)),
      z: !!(await onServer(marie, 'object', z, landscape.id, v2)),
      link: !!(await onServer(marie, 'connection', subject.link, landscape.id, v2)),
    }
    const fresh = await whatAFreshTabShows(browser, session, landscape.id, diagramId, { ...subject, y, z, stamp, yName: names.y, zName: names.z }, info)
    const seen = {
      trial: info.repeatEachIndex + 1, case: CASE, image: process.env.RC21_TAG ?? '', v1, v2, stamp, bindings, bootRenders,
      offlineStatus, attemptedWhileOffline, marieBefore, duringOutage, ids: { x, y, z, link, subject, paulsLink }, status, marieAfter, review, ghost, modelV2, fresh,
    }
    console.log(JSON.stringify(seen))
    if (RECORD) appendFileSync(RECORD, `${JSON.stringify(seen)}\n`)
    await marieContext.close()

    // Validity, whatever is expected.
    expect(bootRenders, 'boot-from-server path: the boot asked the read model').toBeGreaterThan(0)
    expect(attemptedWhileOffline, 'the outage is real: nothing was sent').toBe(0)
    expect(modelV2, 'the model keeps all of it').toEqual({ x: CASE !== 'ghost', z: true, link: true })
    if (EXPECT === 'record' || CASE === 'ghost') return

    expect(offlineStatus, 'never « Synced » over unconfirmed work').not.toBe('ready')
    expect(marieAfter.z, 'her own canvas').toBe(CASE === 'add' || CASE === 'create' || CASE === 'connected')
    if (CASE === 'connected') {
      expect(review, 'the removal is offered, and re-applied').toMatchObject({ checked: true, zAfter: false })
      expect(review!.text, 'it names Paul’s connection').toContain(`${names.x} → ${names.z}`)
      expect(fresh.canvas).toMatchObject({ z: false, link: false })
      expect(fresh.canvas.x, 'Paul’s shape stays').not.toBeNull()
    } else {
      expect(status).toBe('ready')
      expect(fresh.canvas, 'V2’s diagram').toEqual({
        x: CASE === 'remove' ? null : marieBefore.x,
        z: CASE === 'add' || CASE === 'create',
        link: CASE === 'add' || CASE === 'create',
      })
    }
    expect(fresh.objects).toEqual({ x: 1, z: 1 })
    expect(fresh.connections).toEqual({ link: 1 })
    expect(fresh.dependencies).toEqual({ zAsPeerOfY: true })
  })
})
