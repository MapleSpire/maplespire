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
 * AN OBJECT DELETE MADE OFFLINE, CARRIED INTO THE NEW DEFAULT
 * VERSION, ON THE RESIDENT PATH (Phase-4 flags off: the whole model is in the
 * tab's documents, no boot from the server's read model).
 *
 * Marie, on the alias, deletes X while her tab is offline. The administrator
 * copies V1 into V2 and makes V2 the default; her tab comes back and follows.
 * Measured on develop (resident path):
 * the delete is lost — X stays in V1 and V2, the badge says « Synced », no
 * row in « Edits to review ». Wanted (on this path too): the delete lands in
 * V2, or, when a connection Marie never saw now leads to X, it waits in
 * « Edits to review » and nothing is deleted before she chooses.
 *
 * Cases (RC16_CASE):
 *  - `none`: no new connection. X must be gone from V2, no row, badge ready.
 *  - `connected`: Paul draws Z → X in V2 after the copy, before the move.
 *  - `unsynced`: the same, but Marie's tab does not hold Paul's connection
 *    when it carries her delete. Her browser holds V2 from a visit made BEFORE
 *    Paul drew (so it boots V2 from its own copy), and after she comes back
 *    online the automerge `sync` frames the server sends her are held for
 *    RC16_HOLD_MS (her control frames — the binding — pass). The trial is
 *    VALID only if, at the end of the hold, her tab still lacks Paul's
 *    connection (`paulLocalDuringHold: false`, asserted).
 * RC16_DECIDE (`connected`, `unsynced`): `reapply`, `discard` or `none`.
 *
 * The outage: `context.setOffline` does not cut a socket the page routes
 * through `routeWebSocket` (measured: the page sent 6 frames « offline » and
 * its delete reached V1), so the route itself closes Marie's sync sockets and
 * refuses new ones while she is offline (`installDownlinkHold`).
 *
 * Witnesses need no development build: the canvas engine the page always
 * exposes, each version's read model by name, the requests the page makes (no
 * /api/model render request at boot: the resident path), and the four pages a
 * fresh tab on the new default shows.
 *
 * Running it: the shipped stack (`default-version.spec.ts` says how), with the
 * web image built with VITE_BOOT_FROM_SERVER, VITE_MODEL_SHARDING and
 * VITE_SERVER_READ_MODEL set to "false", then
 *   RC16_TRIALS=10 RC16_CASE=connected npx playwright test -c playwright.two-cells.config.ts resident-deferred-delete
 * RC16_EXPECT=record measures without asserting the outcome.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { canvasObjectIds, connectionDrawn, drawConnection, dropSystem, newBlankDiagram, newDiagramAttempts, selectShape, shapeCenter } from './rc12Canvas.js'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const TRIALS = /^[1-9][0-9]*$/.test(process.env.RC16_TRIALS ?? '') ? Number.parseInt(process.env.RC16_TRIALS!, 10) : 1
const RECORD = process.env.RC16_RECORD ?? ''
const EXPECT = process.env.RC16_EXPECT ?? 'fix'
const CASE = process.env.RC16_CASE === 'none' || process.env.RC16_CASE === 'unsynced' ? process.env.RC16_CASE : 'connected'
const DECIDE = process.env.RC16_DECIDE ?? 'none'
/** Deliberately a literal, not derived from anything in the app. */
/** Observation only (not part of the verdict): Marie also edits Z's
 * description while offline, and the record says where that edit landed. */
const ALSO_EDIT = process.env.RC16_ALSO_EDIT === '1'
const HOLD_MS = /^[1-9][0-9]*$/.test(process.env.RC16_HOLD_MS ?? '') ? Number.parseInt(process.env.RC16_HOLD_MS!, 10) : 20_000

type Presence = 'present' | 'absent' | 'unknown'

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

function controlType(payload: string | Buffer): string | null {
  if (typeof payload === 'string') return null
  try {
    const message = decode(payload) as { type?: string }
    return typeof message?.type === 'string' ? message.type : null
  } catch {
    return null
  }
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

/** Marie's DOWNLINK: while held, the automerge `sync` frames the server sends
 * her sync sockets are queued (in order) instead of delivered; every other
 * frame passes. Released, the queue is delivered and frames flow again. */
async function installDownlinkHold(page: Page): Promise<{ hold(on: boolean): void; held(): number; offline(on: boolean): void; sentWhileOffline(): number }> {
  let holding = false
  let held = 0
  let offline = false
  let sentWhileOffline = 0
  const releases = new Set<() => void>()
  const open = new Set<() => void>()
  await page.routeWebSocket((url) => url.pathname.startsWith('/automerge'), (ws) => {
    // Measured 2026-12-21: `context.setOffline` does NOT cut a routed socket
    // (the page went on sending 6 frames « offline », and its delete reached
    // V1). The outage is therefore made here: while offline, every socket is
    // closed and a new one is refused before it reaches the server.
    if (offline) { void ws.close({ code: 1001, reason: 'offline' }); return }
    const server = ws.connectToServer()
    const queue: Array<string | Buffer> = []
    const release = () => { while (queue.length) ws.send(queue.shift()!) }
    const cut = () => {
      void ws.close({ code: 1001, reason: 'offline' }).catch(() => undefined)
      void server.close({ code: 1001, reason: 'offline' }).catch(() => undefined)
    }
    releases.add(release)
    open.add(cut)
    ws.onMessage((message) => {
      // Counted, and never sent: the bench's proof that the outage held.
      if (offline) { sentWhileOffline += 1; return }
      server.send(message)
    })
    server.onMessage((message) => {
      if (offline) return
      if (holding && controlType(message) === 'sync') { held += 1; queue.push(message); return }
      ws.send(message)
    })
    ws.onClose(() => { releases.delete(release); open.delete(cut); void server.close().catch(() => undefined) })
    server.onClose(() => { releases.delete(release); open.delete(cut); void ws.close().catch(() => undefined) })
  })
  return {
    hold: (on) => { holding = on; if (!on) for (const release of releases) release() },
    held: () => held,
    offline: (on) => {
      offline = on
      if (on) for (const cut of [...open]) cut()
    },
    sentWhileOffline: () => sentWhileOffline,
  }
}

/** The page's read-model requests, but the durability witness (which the
 * resident replay may ask). Recorded whole; the assertion below names the
 * one page both paths read. */
function recordModelRequests(page: Page): string[] {
  const seen: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/model/') && !path.startsWith('/api/model/durability-witness')) seen.push(path)
  })
  return seen
}

async function newLandscape(page: Page, trial: number): Promise<{ id: string; defaultVersionId: string }> {
  const created = await page.request.post('/api/landscapes', { data: { name: `rc16-${trial}-${Date.now().toString(36)}` } })
  expect(created.ok(), `POST /api/landscapes -> ${created.status()}`).toBe(true)
  const id = ((await created.json()) as any).landscape.id as string
  const response = await page.request.get('/api/landscapes')
  expect(response.ok(), `GET /api/landscapes -> ${response.status()}`).toBe(true)
  const body = (await response.json()) as any
  const found = (Array.isArray(body) ? body : body.landscapes).find((l: any) => l.id === id)
  expect(found?.defaultVersionId, 'the new landscape has a default version').toBeTruthy()
  return found
}

async function presence(page: Page, kind: 'object' | 'connection', id: string, landscapeId: string, versionId: string): Promise<Presence> {
  const query = new URLSearchParams({ landscapeId, versionId })
  const response = await page.request.get(`/api/model/${kind}/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() === 404) return 'absent'
  if (response.status() !== 200) return 'unknown'
  const body = (await response.json()) as any
  return body[kind] ? 'present' : 'absent'
}

async function descriptionOf(page: Page, id: string, landscapeId: string, versionId: string): Promise<string | null> {
  const query = new URLSearchParams({ landscapeId, versionId })
  const response = await page.request.get(`/api/model/object/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() !== 200) return null
  const object = ((await response.json()) as any).object
  return String(object?.shortDescription ?? object?.description ?? '')
}

async function settled(page: Page, kind: 'object' | 'connection', id: string, landscapeId: string, versionId: string): Promise<Presence> {
  let seen: Presence = 'unknown'
  await expect.poll(async () => (seen = await presence(page, kind, id, landscapeId, versionId)), { timeout: 60_000 }).not.toBe('unknown')
  return seen
}

const diagramUrl = (landscapeId: string, versionId: string, diagramId: string): string =>
  `/app/landscape/${encodeURIComponent(landscapeId)}/version/${encodeURIComponent(versionId)}/diagram/${encodeURIComponent(diagramId)}`

async function canvasReady(page: Page, ids: string[]): Promise<void> {
  await expect.poll(async () => {
    const drawn = new Set(await canvasObjectIds(page))
    return ids.every((id) => drawn.has(id))
  }, { timeout: 90_000 }).toBe(true)
}

/** Whether the canvas engine HOLDS connection `id` at all (drawn or not). */
const connectionKnown = (page: Page, id: string): Promise<boolean> =>
  page.evaluate((cid) => !!(window as any).__canvasEngine?.connectionMap?.has(cid), id).catch(() => false)

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) })
}

/** The four places a user sees X and Paul's connection, in a FRESH tab on the
 * new default (`current`): canvas, Model Objects, Model Connections, Dependencies. */
async function whatAFreshTabShows(browser: Browser, session: any, landscapeId: string, diagramId: string, ids: { x: string; z: string; paul: string | null; control: string; xName: string; yName: string; zName: string; stamp: string }, info: TestInfo, tag: string) {
  const context = await browser.newContext({ storageState: session })
  const page = await context.newPage()
  const present = async (testId: string) => (await page.getByTestId(testId).count()) > 0
  try {
    await page.goto(diagramUrl(landscapeId, 'current', diagramId))
    await canvasReady(page, [ids.z])
    await expect.poll(() => connectionDrawn(page, ids.control), { timeout: 60_000, message: 'canvas witness Y → Z' }).toBe(true)
    await page.waitForTimeout(1_500)
    const canvas = {
      x: (await canvasObjectIds(page)).includes(ids.x),
      paul: ids.paul !== null && await connectionDrawn(page, ids.paul),
      // A connection the engine holds while one of its ends is gone.
      paulOrphan: ids.paul !== null && await connectionKnown(page, ids.paul) && !await connectionDrawn(page, ids.paul),
    }
    await shot(page, info, `${tag}-fresh-canvas`)
    await page.goto(`/app/landscape/${encodeURIComponent(landscapeId)}/version/current/model`)
    await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('mo-search').fill(ids.stamp)
    await expect(page.getByTestId(`mo-row-${ids.z}`), 'Model Objects witness Z').toBeVisible({ timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const objects = { x: await present(`mo-row-${ids.x}`) }
    await shot(page, info, `${tag}-fresh-objects`)
    await page.goto(`/app/landscape/${encodeURIComponent(landscapeId)}/version/current/connections`)
    await expect(page.getByTestId('connections-search')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('connections-search').fill(ids.zName)
    await expect(page.getByTestId(`connection-row-${ids.control}`), 'Model Connections witness Y → Z').toBeVisible({ timeout: 60_000 })
    await page.waitForTimeout(1_000)
    const connections = {
      paul: ids.paul !== null && await present(`connection-row-${ids.paul}`),
      unknownEnd: /\bUnknown\b/.test(await page.locator('main').innerText()),
    }
    await shot(page, info, `${tag}-fresh-connections`)
    let pickerAttempts = 0
    for (;;) {
      pickerAttempts += 1
      await page.goto(`/app/landscape/${encodeURIComponent(landscapeId)}/version/current/dependencies`)
      await expect(page.getByTestId('focus-picker-trigger')).toBeVisible({ timeout: 60_000 })
      try {
        await page.getByTestId('focus-picker-trigger').click()
        await page.getByTestId('focus-picker-search').fill(ids.zName, { timeout: 15_000 })
        await page.getByTestId(`focus-picker-option-${ids.z}`).click({ timeout: 15_000 })
        break
      } catch (error) {
        await shot(page, info, `${tag}-picker-miss-${pickerAttempts}`)
        if (pickerAttempts >= 3) throw error
      }
    }
    await expect(page.locator('main').getByText(ids.yName).first(), 'Dependencies witness: Y as a peer of Z').toBeVisible({ timeout: 60_000 })
    await page.waitForTimeout(2_000)
    const text = await page.locator('main').innerText()
    const dependencies = { xAsPeer: text.includes(ids.xName), unknownPeer: /\bUnknown\b/.test(text), pickerAttempts }
    await shot(page, info, `${tag}-fresh-dependencies`)
    return { canvas, objects, connections, dependencies }
  } finally {
    await context.close()
  }
}

test.describe('an object delete made offline, carried into the new default version, resident path', () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    const kept = process.env.RC16_SESSION ?? ''
    if (kept && existsSync(kept)) {
      session = JSON.parse(readFileSync(kept, 'utf8'))
      return
    }
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `rc16-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    if (kept) writeFileSync(kept, JSON.stringify(session))
    await context.close()
  })

  for (let trial = 1; trial <= TRIALS; trial++) {
    test(`trial ${trial} (${CASE})`, async ({ browser }, info) => {
      test.setTimeout(600_000)
      const marieContext = await browser.newContext({ storageState: session })
      const marie = await marieContext.newPage()
      const downlink = await installDownlinkHold(marie)
      const bindings = recordBindings(marie)
      const modelRequests = recordModelRequests(marie)
      const landscape = await newLandscape(marie, trial)
      const v1 = landscape.defaultVersionId
      await marie.goto(`/app/landscape/${encodeURIComponent(landscape.id)}/version/current/diagrams`)
      const diagramId = await newBlankDiagram(marie)
      await expect(marie.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      expect(marie.url(), 'still on the alias').toContain('/version/current/')

      const x = await dropSystem(marie, 0.35, 0.3)
      const y = await dropSystem(marie, 0.35, 0.7)
      const z = await dropSystem(marie, 0.7, 0.3)
      const marieConnection = await drawConnection(marie, y, x)
      const control = await drawConnection(marie, y, z)
      const stamp = `${trial}${Date.now().toString(36)}`
      const names = { x: `Deleted-X-${stamp}`, y: `Kept-Y-${stamp}`, z: `Source-Z-${stamp}` }
      for (const [id, name] of [[x, names.x], [y, names.y], [z, names.z]] as const) {
        await selectShape(marie, id)
        await expect(marie.getByTestId('object-name')).toBeVisible()
        await marie.getByTestId('object-name').fill(name)
        await marie.getByTestId('object-name').blur()
        await expect.poll(() => marie.evaluate(([oid]) => String((window as any).__canvasEngine.objectMap.get(oid)?.name), [id])).toBe(name)
      }
      await expect(marie.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      for (const [kind, id] of [['object', x], ['object', y], ['object', z], ['connection', marieConnection], ['connection', control]] as const) {
        await expect.poll(() => presence(marie, kind, id, landscape.id, v1), { timeout: 60_000, message: `${kind} ${id} in V1` }).toBe('present')
      }
      // The resident path: this tab rendered without the read model.
      const bootModelRequests = [...modelRequests]

      const forked = await marie.request.post(`/api/landscapes/${landscape.id}/versions`, {
        data: { label: `rc16-${trial}-${Date.now().toString(36)}`, forkFromVersionId: v1 },
      })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      const v2 = ((await forked.json()) as { version: { id: string } }).version.id

      // `unsynced`: Marie's browser takes its own copy of V2 BEFORE Paul draws.
      if (CASE === 'unsynced') {
        const visit = await marieContext.newPage()
        await visit.goto(diagramUrl(landscape.id, v2, diagramId))
        await canvasReady(visit, [x, z])
        await expect(visit.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
        await visit.waitForTimeout(2_000)
        await visit.close()
      }

      let paulConnection: string | null = null
      if (CASE !== 'none') {
        const paulContext = await browser.newContext({ storageState: session })
        const paul = await paulContext.newPage()
        await paul.goto(diagramUrl(landscape.id, v2, diagramId))
        await canvasReady(paul, [x, z])
        paulConnection = await drawConnection(paul, z, x)
        await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
        await expect.poll(() => presence(marie, 'connection', paulConnection!, landscape.id, v2), { timeout: 90_000 }).toBe('present')
        await paulContext.close()
      }

      // Marie deletes X while her tab is offline (a real outage: on the
      // resident path a frame dropped on an open socket is never sent again).
      downlink.offline(true)
      await marieContext.setOffline(true)
      const offlineEdit = `offline-edit-${stamp}`
      if (ALSO_EDIT) {
        await selectShape(marie, z)
        await marie.getByTestId('object-description').fill(offlineEdit)
        await marie.getByTestId('object-description').blur()
        // Positive control: her tab took the edit.
        await expect.poll(() => marie.evaluate(([oid]) => {
          const o = (window as any).__canvasEngine.objectMap.get(oid)
          return String(o?.shortDescription ?? o?.description ?? '')
        }, [z])).toBe(offlineEdit)
        await marie.waitForTimeout(1_000)
      }
      await selectShape(marie, x)
      const at = await shapeCenter(marie, x)
      await marie.mouse.click(at.x, at.y, { button: 'right' })
      await marie.getByTestId('ctx-object-delete-from-model').click()
      const confirm = marie.getByTestId('confirm-dialog-confirm')
      if (await confirm.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) await confirm.click()
      await expect.poll(async () => (await canvasObjectIds(marie)).includes(x), { timeout: 15_000 }).toBe(false)
      await marie.waitForTimeout(2_000)
      const offlineStatus = await marie.locator('#sync-status').getAttribute('data-status')
      expect(await presence(marie, 'object', x, landscape.id, v1), 'the delete reached V1').toBe('present')

      const put = await marie.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v2 } })
      expect(put.ok(), `set default -> ${put.status()}`).toBe(true)
      if (CASE === 'unsynced') downlink.hold(true)
      const sentWhileOffline = downlink.sentWhileOffline()
      downlink.offline(false)
      await marieContext.setOffline(false)
      await expect.poll(() => bindings.at(-1), { timeout: 60_000 }).toBe(v2)

      let hold: { heldFrames: number; paulLocalDuringHold: boolean; v2ShownDuringHold: boolean; xOnCanvasDuringHold: boolean; statusDuringHold: string | null } | null = null
      if (CASE === 'unsynced') {
        await marie.waitForTimeout(HOLD_MS)
        hold = {
          heldFrames: downlink.held(),
          paulLocalDuringHold: await connectionKnown(marie, paulConnection!),
          // V2 was booted from her copy: Z and the witness Y → Z are drawn.
          v2ShownDuringHold: (await canvasObjectIds(marie)).includes(z) && await connectionDrawn(marie, control),
          xOnCanvasDuringHold: (await canvasObjectIds(marie)).includes(x),
          statusDuringHold: await marie.locator('#sync-status').getAttribute('data-status'),
        }
        await shot(marie, info, '0-marie-end-of-hold')
        downlink.hold(false)
      }
      const badge = marie.locator('#sync-status')
      await expect(badge).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 120_000 })
      await marie.waitForTimeout(5_000)
      await shot(marie, info, '1-marie-after-follow')

      const status = await badge.getAttribute('data-status')
      let row: { offered: boolean; text: string } = { offered: false, text: '' }
      if (status === 'review') {
        await expect.poll(async () => { await badge.click(); return marie.getByTestId('epoch-overrides-panel').isVisible() },
          { timeout: 30_000, intervals: [1_000] }).toBe(true)
        const text = await marie.getByTestId('epoch-overrides-panel').innerText()
        row = { offered: text.includes(names.x), text }
        await shot(marie, info, '2-marie-panel')
        await marie.getByTestId('epoch-overrides-close').click().catch(() => undefined)
      }
      const marieCanvas = {
        x: (await canvasObjectIds(marie)).includes(x),
        paul: paulConnection !== null && await connectionDrawn(marie, paulConnection),
      }
      const server = {
        v2: {
          x: await settled(marie, 'object', x, landscape.id, v2),
          paul: paulConnection ? await settled(marie, 'connection', paulConnection, landscape.id, v2) : 'n/a',
          marieConnection: await settled(marie, 'connection', marieConnection, landscape.id, v2),
        },
        v1: { x: await settled(marie, 'object', x, landscape.id, v1) },
      }
      const edit = ALSO_EDIT ? {
        v1: await descriptionOf(marie, z, landscape.id, v1) === offlineEdit,
        v2: await descriptionOf(marie, z, landscape.id, v2) === offlineEdit,
      } : null
      const fresh = await whatAFreshTabShows(browser, session, landscape.id, diagramId,
        { x, z, paul: paulConnection, control, xName: names.x, yName: names.y, zName: names.z, stamp }, info, '3')
      const seen = {
        trial, case: CASE, image: process.env.RC16_TAG ?? '', v1, v2, x, paulConnection, marieConnection, control, bindings,
        bootModelRequests, offlineStatus, sentWhileOffline, edit, hold, status, row: row.offered, rowText: row.text, marieCanvas, server, fresh,
        diagramAttempts: newDiagramAttempts.at(-1),
      }
      console.log(JSON.stringify(seen))
      if (RECORD) appendFileSync(RECORD, `${JSON.stringify(seen)}\n`)
      const decides = EXPECT !== 'record' && CASE !== 'none' && (DECIDE === 'reapply' || DECIDE === 'discard')
      if (!decides) await marieContext.close()

      // Validity, whatever is expected: the resident path, and (unsynced) a
      // hold that really kept Paul's connection out of Marie's tab.
      // (The decision-record page is read on both paths; the render is not.)
      expect(bootModelRequests.filter((path) => !path.startsWith('/api/model/decision-records')),
        'resident path: no read-model render or page request at boot').toEqual([])
      if (CASE === 'unsynced') {
        expect(hold!.heldFrames, 'the hold held sync frames').toBeGreaterThan(0)
        expect(hold!.v2ShownDuringHold, 'Marie\'s tab showed V2 during the hold').toBe(true)
        expect(hold!.paulLocalDuringHold, 'Paul\'s connection was not in Marie\'s tab during the hold').toBe(false)
      }
      if (EXPECT === 'record') return

      // Unconfirmed offline: never « Synced » over the delete.
      expect(offlineStatus).not.toBe('ready')
      if (CASE === 'none') {
        expect({ status, row: row.offered }).toEqual({ status: 'ready', row: false })
        expect(server.v2.x).toBe('absent')
        expect(server.v2.marieConnection).toBe('absent')
        expect(marieCanvas.x).toBe(false)
        expect(fresh).toMatchObject({ canvas: { x: false }, objects: { x: false }, connections: { unknownEnd: false }, dependencies: { xAsPeer: false, unknownPeer: false } })
        return
      }
      // A connection Marie never saw leads to X: nothing deleted before she chooses.
      expect({ status, row: row.offered }).toEqual({ status: 'review', row: true })
      expect(row.text, 'the row names Z → X').toContain(`${names.z} → ${names.x}`)
      expect(server.v2).toMatchObject({ x: 'present', paul: 'present', marieConnection: 'present' })
      expect(marieCanvas).toEqual({ x: true, paul: true })
      expect(fresh).toMatchObject({ canvas: { x: true, paul: true, paulOrphan: false }, objects: { x: true }, connections: { paul: true, unknownEnd: false }, dependencies: { xAsPeer: true, unknownPeer: false } })

      if (DECIDE === 'reapply' || DECIDE === 'discard') {
        const page = marie
        const badgeAgain = page.locator('#sync-status')
        await expect(badgeAgain).toHaveAttribute('data-status', 'review', { timeout: 120_000 })
        await expect.poll(async () => {
          if (await page.getByTestId('epoch-overrides-panel').isVisible()) return true
          await badgeAgain.click()
          return page.getByTestId('epoch-overrides-panel').isVisible()
        }, { timeout: 30_000, intervals: [1_000] }).toBe(true)
        if (DECIDE === 'reapply') {
          await page.getByTestId('epoch-overrides-reapply').click()
        } else {
          await page.getByTestId('epoch-overrides-dismiss-all').click()
          await page.getByTestId('epoch-overrides-discard-yes').click({ timeout: 15_000 })
        }
        await expect(badgeAgain).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
        await shot(page, info, `4-${DECIDE}`)
        const gone = DECIDE === 'reapply'
        const marieAfter = {
          x: (await canvasObjectIds(marie)).includes(x),
          paul: await connectionDrawn(marie, paulConnection!),
        }
        await expect.poll(() => presence(marie, 'object', x, landscape.id, v2), { timeout: 90_000 }).toBe(gone ? 'absent' : 'present')
        await expect.poll(() => presence(marie, 'connection', paulConnection!, landscape.id, v2), { timeout: 90_000 }).toBe(gone ? 'absent' : 'present')
        await expect.poll(() => presence(marie, 'connection', marieConnection, landscape.id, v2), { timeout: 90_000 }).toBe(gone ? 'absent' : 'present')
        expect(await settled(marie, 'connection', control, landscape.id, v2), 'Y → Z untouched').toBe('present')
        const after = await whatAFreshTabShows(browser, session, landscape.id, diagramId,
          { x, z, paul: paulConnection, control, xName: names.x, yName: names.y, zName: names.z, stamp }, info, '5')
        if (RECORD) appendFileSync(RECORD, `${JSON.stringify({ trial, case: CASE, image: process.env.RC16_TAG ?? '', decide: DECIDE, marieAfter, after })}\n`)
        await marieContext.close()
        expect(marieAfter).toEqual({ x: !gone, paul: !gone })
        expect(after).toMatchObject(gone
          ? { canvas: { x: false, paul: false, paulOrphan: false }, objects: { x: false }, connections: { paul: false, unknownEnd: false }, dependencies: { xAsPeer: false, unknownPeer: false } }
          : { canvas: { x: true, paul: true, paulOrphan: false }, objects: { x: true }, connections: { paul: true, unknownEnd: false }, dependencies: { xAsPeer: true, unknownPeer: false } })
      }
    })
  }
})
