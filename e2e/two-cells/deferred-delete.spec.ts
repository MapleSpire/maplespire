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
 * AN OBJECT DELETE CARRIED INTO THE NEW DEFAULT VERSION.
 *
 * Marie deletes object X on the canvas while what she sends does not reach the
 * server (her sync socket drops her frames: the delete stays unconfirmed in
 * V1). Meanwhile the administrator copies V1 into V2, Paul opens V2 by name
 * and draws a connection Z → X there, and V2 becomes the default. Marie's tab
 * follows and carries her delete into V2.
 *
 * Measured on develop: what becomes of
 * X and of Paul's connection in V2, on the canvas and on the pages off the
 * canvas. Wanted: the delete is not applied over Paul's connection without
 * Marie choosing; it waits in « Edits to review ».
 *
 * Witnesses need no development build: the canvas engine the page always
 * exposes, the read model of each version by name, and the pages a fresh tab
 * on the new default shows.
 *
 * Running it: the shipped stack, started as `default-version.spec.ts` says
 * (one cell is enough), then
 *   RC12_TRIALS=10 npx playwright test -c playwright.two-cells.config.ts deferred-delete
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { canvasObjectIds, connectionDrawn, drawConnection, dropSystem, newBlankDiagram, newDiagramAttempts, selectShape, shapeCenter } from './rc12Canvas.js'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const TRIALS = /^[1-9][0-9]*$/.test(process.env.RC12_TRIALS ?? '') ? Number.parseInt(process.env.RC12_TRIALS!, 10) : 1
const RECORD = process.env.RC12_RECORD ?? ''
/** `fix`: the run must show the row and keep V2 whole; `record`: measure only. */
const EXPECT = process.env.RC12_EXPECT ?? 'fix'
/** `connected`: Paul draws Z → X in V2 (the case); `none`: no new connection
 * (the delete must then simply land, as before). */
const CASE = process.env.RC12_CASE ?? 'connected'
/** After the row is seen (connected case, `fix`): `reapply`, `discard`, or
 * `none` (leave it pending). */
const DECIDE = process.env.RC12_DECIDE ?? 'none'
// How Marie's delete is kept from the server: `frames` (default) or `offline`.
const CUT = process.env.RC12_CUT === 'offline' ? 'offline' : 'frames'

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

/** Marie's uplink: while `cut`, what her page sends on its sync sockets is
 * dropped (the server never confirms it); the server still talks to her. */
async function installUplinkCut(page: Page): Promise<{ cut(on: boolean): void; dropped(): number }> {
  let cut = false
  let dropped = 0
  await page.routeWebSocket((url) => url.pathname.startsWith('/automerge'), (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((message) => { if (cut) { dropped += 1; return } server.send(message) })
    server.onMessage((message) => ws.send(message))
  })
  return { cut: (on) => { cut = on }, dropped: () => dropped }
}

/** A landscape of the trial's own: the account is kept across trials, and a
 * landscape that has had its default moved many times over is no clean start
 * (measured: after ~15 trials in one landscape, a new diagram opened « Diagram
 * not found », a harness failure, not the defect). */
async function newLandscape(page: Page, trial: number): Promise<{ id: string; defaultVersionId: string }> {
  const created = await page.request.post('/api/landscapes', { data: { name: `rc12-${trial}-${Date.now().toString(36)}` } })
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

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) })
}

/** The four places a user sees X and Paul's connection, in a FRESH tab on the
 * new default (`current`): canvas, Model Objects, Model Connections, Dependencies. */
async function whatAFreshTabShows(browser: Browser, session: any, landscapeId: string, diagramId: string, ids: { x: string; z: string; paul: string | null; control: string; xName: string; yName: string; zName: string; stamp: string }, info: TestInfo, tag: string) {
  const context = await browser.newContext({ storageState: session })
  const page = await context.newPage()
  // `locator.isVisible()` does NOT wait (its timeout is ignored): every read
  // below waits for its page's positive witness first, then reads at once.
  const present = async (testId: string) => (await page.getByTestId(testId).count()) > 0
  try {
    await page.goto(diagramUrl(landscapeId, 'current', diagramId))
    await canvasReady(page, [ids.z])
    await expect.poll(() => connectionDrawn(page, ids.control), { timeout: 60_000, message: 'canvas witness Y → Z' }).toBe(true)
    await page.waitForTimeout(1_500)
    const canvas = {
      x: (await canvasObjectIds(page)).includes(ids.x),
      paul: ids.paul !== null && await connectionDrawn(page, ids.paul),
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
    // A connection whose end is gone shows that end as « Unknown » (the
    // defect on develop): read on the whole page, filtered on Z's name.
    const connections = {
      paul: ids.paul !== null && await present(`connection-row-${ids.paul}`),
      unknownEnd: /\bUnknown\b/.test(await page.locator('main').innerText()),
    }
    await shot(page, info, `${tag}-fresh-connections`)
    // Picking Z can miss (measured: 3 of 20 reads after a decision, the
    // option never showed in 15 s); each miss is photographed and counted
    // (`pickerAttempts`), and the page is opened again, three times at most.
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
    // The peer list names X; a connection to a deleted object shows « Unknown ».
    const text = await page.locator('main').innerText()
    const dependencies = { xAsPeer: text.includes(ids.xName), unknownPeer: /\bUnknown\b/.test(text), pickerAttempts }
    await shot(page, info, `${tag}-fresh-dependencies`)
    return { canvas, objects, connections, dependencies }
  } finally {
    await context.close()
  }
}

test.describe('an object delete carried into the new default version', () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    // A failed trial restarts the worker, and with it this hook: the account is
    // kept in a file (RC12_SESSION) so that ten trials do not make ten
    // sign-ups, which the server's sign-up limit slows down.
    const kept = process.env.RC12_SESSION ?? ''
    if (kept && existsSync(kept)) {
      session = JSON.parse(readFileSync(kept, 'utf8'))
      return
    }
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `rc12-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    if (kept) writeFileSync(kept, JSON.stringify(session))
    await context.close()
  })

  for (let trial = 1; trial <= TRIALS; trial++) {
    test(`trial ${trial} (${CASE})`, async ({ browser }, info) => {
      test.setTimeout(600_000)
      const marieContext = await browser.newContext({ storageState: session })
      const marie = await marieContext.newPage()
      const uplink = await installUplinkCut(marie)
      const bindings = recordBindings(marie)
      const landscape = await newLandscape(marie, trial)
      const v1 = landscape.defaultVersionId
      // On the alias, so that a move of the default moves her; a blank diagram
      // of this trial's own (the account is kept across trials).
      await marie.goto(`/app/landscape/${encodeURIComponent(landscape.id)}/version/current/diagrams`)
      const diagramId = await newBlankDiagram(marie)
      await expect(marie.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      expect(marie.url(), 'still on the alias').toContain('/version/current/')

      // X, Y, Z and Marie's own connection Y → X, confirmed in V1.
      const x = await dropSystem(marie, 0.35, 0.3)
      const y = await dropSystem(marie, 0.35, 0.7)
      const z = await dropSystem(marie, 0.7, 0.3)
      const marieConnection = await drawConnection(marie, y, x)
      // The positive witness of every page read below: Y → Z and Y stay in
      // every case, so a page that does not show them has not loaded yet,
      // and its « X absent » would mean nothing.
      const control = await drawConnection(marie, y, z)
      // Names of their own, so that a page listing « X » means X.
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

      // The administrator copies V1 into V2.
      const forked = await marie.request.post(`/api/landscapes/${landscape.id}/versions`, {
        data: { label: `rc12-${trial}-${Date.now().toString(36)}`, forkFromVersionId: v1 },
      })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      const v2 = ((await forked.json()) as { version: { id: string } }).version.id

      // Paul, in V2 by name, draws Z → X after the copy.
      let paulConnection: string | null = null
      if (CASE === 'connected') {
        const paulContext = await browser.newContext({ storageState: session })
        const paul = await paulContext.newPage()
        await paul.goto(diagramUrl(landscape.id, v2, diagramId))
        await canvasReady(paul, [x, z])
        paulConnection = await drawConnection(paul, z, x)
        await expect(paul.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
        await expect.poll(() => presence(marie, 'connection', paulConnection!, landscape.id, v2), { timeout: 90_000 }).toBe('present')
        await paulContext.close()
      }

      // Marie deletes X from the model, on the canvas; nothing she sends reaches the server.
      // `frames` drops her sync frames on an open socket (the boot-from-server
      // path writes through its journal, which replays them). `offline` takes
      // her tab off the network: on the resident path a dropped frame is never
      // sent again on the same socket (the sync remembers what it sent), which
      // no real outage does — measured 2026-12-20, X back in V1 and V2.
      // (`page.request` runs outside the page, so the checks below still reach
      // the server.)
      if (CUT === 'offline') await marieContext.setOffline(true)
      else uplink.cut(true)
      await selectShape(marie, x)
      const at = await shapeCenter(marie, x)
      await marie.mouse.click(at.x, at.y, { button: 'right' })
      await marie.getByTestId('ctx-object-delete-from-model').click()
      const confirm = marie.getByTestId('confirm-dialog-confirm')
      if (await confirm.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) await confirm.click()
      await expect.poll(async () => (await canvasObjectIds(marie)).includes(x), { timeout: 15_000 }).toBe(false)
      await marie.waitForTimeout(2_000)
      if (CUT === 'frames') expect(uplink.dropped(), 'the delete must have been sent, and dropped').toBeGreaterThan(0)
      expect(await presence(marie, 'object', x, landscape.id, v1), 'the delete reached V1').toBe('present')

      // V2 becomes the default; Marie's tab follows and carries her delete.
      const put = await marie.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v2 } })
      expect(put.ok(), `set default -> ${put.status()}`).toBe(true)
      if (CUT === 'offline') await marieContext.setOffline(false)
      else uplink.cut(false)
      await expect.poll(() => bindings.at(-1), { timeout: 60_000 }).toBe(v2)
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
      const fresh = await whatAFreshTabShows(browser, session, landscape.id, diagramId,
        { x, z, paul: paulConnection, control, xName: names.x, yName: names.y, zName: names.z, stamp }, info, '3')
      const seen = { trial, case: CASE, cut: CUT, image: process.env.RC12_TAG ?? '', v1, v2, x, paulConnection, marieConnection, control, bindings, status, row: row.offered, marieCanvas, server, fresh, diagramAttempts: newDiagramAttempts.at(-1) }
      console.log(JSON.stringify(seen))
      if (RECORD) appendFileSync(RECORD, `${JSON.stringify(seen)}\n`)
      // Marie's tab stays open when she has a decision to make in it.
      const decides = EXPECT !== 'record' && CASE === 'connected' && (DECIDE === 'reapply' || DECIDE === 'discard')
      if (!decides) await marieContext.close()

      if (EXPECT === 'record') return
      if (CASE === 'connected') {
        // Nothing deleted without Marie: X and Paul's connection stay in V2,
        // everywhere, and the delete waits for her in « Edits to review ».
        expect({ status, row: row.offered }).toEqual({ status: 'review', row: true })
        // The row names the connections that lead to X.
        expect(row.text, 'the row names Z → X').toContain(`${names.z} → ${names.x}`)
        expect(server.v2).toMatchObject({ x: 'present', paul: 'present' })
        expect(marieCanvas).toEqual({ x: true, paul: true })
        expect(fresh).toMatchObject({ canvas: { x: true, paul: true }, objects: { x: true }, connections: { paul: true, unknownEnd: false }, dependencies: { xAsPeer: true, unknownPeer: false } })

        // Then Marie decides (RC12_DECIDE): re-apply deletes X and every
        // connection to it, none left « Unknown »; discard keeps them all.
        if (DECIDE === 'reapply' || DECIDE === 'discard') {
          // In Marie's own tab: the review lives in her browser's storage, a
          // fresh profile has none to decide on.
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
            // « Discard all » always asks first.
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
          // Marie's own Y → X goes with X too: no connection to X is left behind.
          await expect.poll(() => presence(marie, 'connection', marieConnection, landscape.id, v2), { timeout: 90_000 }).toBe(gone ? 'absent' : 'present')
          // The witness stays whatever she decides.
          expect(await settled(marie, 'connection', control, landscape.id, v2), 'Y → Z untouched').toBe('present')
          const after = await whatAFreshTabShows(browser, session, landscape.id, diagramId,
            { x, z, paul: paulConnection, control, xName: names.x, yName: names.y, zName: names.z, stamp }, info, '5')
          if (RECORD) appendFileSync(RECORD, `${JSON.stringify({ trial, case: CASE, image: process.env.RC12_TAG ?? '', decide: DECIDE, marieAfter, after })}\n`)
          await marieContext.close()
          expect(marieAfter).toEqual({ x: !gone, paul: !gone })
          expect(after).toMatchObject(gone
            ? { canvas: { x: false, paul: false }, objects: { x: false }, connections: { paul: false, unknownEnd: false }, dependencies: { xAsPeer: false, unknownPeer: false } }
            : { canvas: { x: true, paul: true }, objects: { x: true }, connections: { paul: true, unknownEnd: false }, dependencies: { xAsPeer: true, unknownPeer: false } })
        }
      } else {
        // No new connection: the delete lands in V2, without a row.
        expect({ status, row: row.offered }).toEqual({ status: 'ready', row: false })
        expect(server.v2.x).toBe('absent')
        // On all four views: X gone, and no connection left « Unknown ».
        expect(fresh).toMatchObject({ canvas: { x: false }, objects: { x: false }, connections: { unknownEnd: false }, dependencies: { xAsPeer: false, unknownPeer: false } })
      }
    })
  }
})
