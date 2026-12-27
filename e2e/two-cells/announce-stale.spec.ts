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
 * AN ANNOUNCED TAB IS NEVER SENT BACK TO THE VERSION IT LEFT, even when
 * everything it asks during the window still names that version.
 *
 * The shipped stack's caches cannot be made stale on demand (the router's
 * directory is late only on a half-open LISTEN, `workspaceDirectory.ts`), so
 * the staleness is SIMULATED at the browser's boundary, on the real stack:
 * from the PUT until `STALE_MS` later, this page's
 *  - root lookups of `current` are answered with the root of the version left
 *    (what a late cache would answer), and
 *  - new sync sockets on `current` are answered by a stand-in that binds them
 *    to the version left (what a late router would do) and keeps whatever the
 *    page sends it.
 * Sockets opened before the window (the one the announcement arrives on) are
 * the real ones. After the window the stand-in closes its sockets with 1012
 * and the page meets the real stack again.
 *
 * What must hold: inside the window the page opens no new sync socket (it does
 * not re-enter a late cell) and shows no waiting banner; it sends no document
 * to the stand-in after it learned, ends on the new version and names it, and
 * loses nothing it typed or created.
 *
 * Measured 2026-12-18 on the one-cell bench, 2 rounds, with the window rule
 * disabled in an otherwise identical web image (`repointFollower.ts`, the
 * `settlesAt` branch never taken): the page logged `workspace.repoint_waiting`
 * and opened ONE stand-in socket inside the window, every round; it sent that
 * socket no document, and still ended on the new version. So the documents are
 * kept by the withholding of the follow path, and what the window rule adds,
 * and what this spec can see fail, is the reconnect and the banner. With the
 * rule: 0 stand-in sockets and no waiting log, 6 rounds over both benches.
 *
 * Run as announce-delay.spec.ts, with `-g stale` or the file name.
 */

import { execFileSync } from 'node:child_process'
import { decode, encode } from 'cbor-x'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'
import { offeredForReview, settled } from './reviewOffer.ts'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const ROUNDS = envNumber('ANNOUNCE_ROUNDS', { fallback: 3, minimum: 1, maximum: 100, integer: true })
/**
 * `ANNOUNCE_STALE=both` (default): root answers AND new sockets are late, for
 * 5.5 s, under the server's 6 s window, so the rule under test, not its
 * expiry, decides.
 *
 * `ANNOUNCE_STALE=socket`: only new sockets are late, for 3 s. That is the
 * production shape: the root and the follower's question read the database
 * (`rbac/workspaceGate.ts`), and the late source is the router's directory,
 * which serves `current` unconfirmed for at most `DIRECTORY_CURRENT_MAX_AGE_MS`
 * (3 s, `workspaceDirectory.ts`) when its LISTEN is half-open.
 */
const STALE_MODE: 'both' | 'socket' = process.env.ANNOUNCE_STALE === 'socket' ? 'socket' : 'both'
const STALE_MS = STALE_MODE === 'socket' ? 3_000 : 5_500

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
const container = (service: string): string => `${PROJECT}-${service}-1`

async function signUp(page: Page, email: string): Promise<void> {
  await page.goto('/login')
  await page.getByTestId('legal-acceptance').check()
  await page.getByRole('button', { name: 'Create an account with email' }).click()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await expect(page.getByTestId('confirmation-sent')).toBeVisible()
  const mail = docker('exec', container('api'), 'sh', '-c', `cat $(grep -l '${email}' /tmp/maplespire-outbox/*.json | tail -1)`)
  const link = /https?:\/\/[^\s"<>\\]*verify-email\?token=[^\s"<>\\&]+/.exec(mail)?.[0]
  expect(link).toBeTruthy()
  await page.goto(link!)
  await page.getByTestId('legal-acceptance').check()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await page.waitForURL(/\/app(\/|$)/, { timeout: 60_000 })
}

const objectsUrl = (landscapeId: string, versionId: string): string =>
  `/app/landscape/${encodeURIComponent(landscapeId)}/version/${encodeURIComponent(versionId)}/model`

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId('ws-sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
}

async function nameIn(page: Page, landscapeId: string, versionId: string, id: string): Promise<string | null> {
  const query = new URLSearchParams({ landscapeId, versionId })
  const response = await page.request.get(`/api/model/object/${encodeURIComponent(id)}?${query.toString()}`)
  return response.ok() ? ((await response.json()) as { object: { name: string } }).object.name : null
}

interface Seen {
  learnedAt: number | null
  /** Automerge messages the page sent to the stand-in after it learned. */
  documentsToStandInAfterLearning: number
  standInSockets: number
  realSocketsInWindow: number
}

/** Route this page's sync sockets: the real server, except inside the window. */
async function routeSockets(page: Page, stale: { until: number }, vOld: string, landscapeId: string, seen: Seen): Promise<void> {
  const standIns: WebSocketRoute[] = []
  await page.routeWebSocket(/\/automerge/, (ws) => {
    const current = new URL(ws.url()).searchParams.get('versionId') === 'current'
    if (current && Date.now() < stale.until) {
      seen.standInSockets += 1
      standIns.push(ws)
      ws.send(Buffer.from(encode({ type: 'maplespire.workspace-binding', landscapeId, versionId: vOld })))
      ws.onMessage((message) => {
        if (typeof message === 'string' || seen.learnedAt === null) return
        try {
          const decoded = decode(message) as { type?: string }
          if (decoded?.type && decoded.type !== 'join') seen.documentsToStandInAfterLearning += 1
        } catch { /* not ours to judge */ }
      })
      setTimeout(() => { void ws.close({ code: 1012, reason: 'stand-in window over' }) }, Math.max(0, stale.until - Date.now()))
      return
    }
    if (Date.now() < stale.until) seen.realSocketsInWindow += 1
    const server = ws.connectToServer()
    server.onMessage((message) => {
      if (typeof message !== 'string') {
        try {
          const decoded = decode(message) as { type?: string }
          if (decoded?.type === 'maplespire.workspace-repointed' && seen.learnedAt === null) seen.learnedAt = Date.now()
        } catch { /* forwarded as is */ }
      }
      ws.send(message)
    })
  })
}

test.describe('an announced tab meets stale answers for the whole window', () => {
  // One account for every round: sign-ups are rate limited.
  let session: Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>
  test.beforeAll(async ({ browser }) => {
    expect(PROJECT).not.toBe('')
    expect(PROJECT).not.toBe('maplespire-demo')
    const context = await browser.newContext()
    await signUp(await context.newPage(), `rc9-stale-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    await context.close()
  })

  for (let round = 1; round <= ROUNDS; round += 1) {
    test(`stale round ${round}`, async ({ browser }, info) => {
      test.setTimeout(300_000)
      const context = await browser.newContext({ storageState: session })
      const admin = await context.newPage()
      await admin.goto('/app')
      type Listed = { id: string; defaultVersionId: string }
      let found: Listed[] = []
      await expect.poll(async () => {
        const listed = (await (await admin.request.get('/api/landscapes')).json()) as Listed[] | { landscapes: Listed[] }
        found = Array.isArray(listed) ? listed : listed.landscapes
        return found.length
      }, { timeout: 60_000 }).toBeGreaterThan(0)
      const [landscape] = found
      const vOld = landscape.defaultVersionId
      // By the API and by name: earlier rounds leave many rows the list does not render.
      const ownedName = `owned-stale-${round}-${Date.now().toString(36)}`
      const made0 = await admin.request.post('/api/ai/tools/create_model_object', {
        data: { landscapeId: landscape.id, versionId: vOld, input: { type: 'system', name: ownedName } },
      })
      expect(made0.ok(), `create_model_object -> ${made0.status()}`).toBe(true)
      let object = ''
      await expect.poll(async () => {
        const page = (await (await admin.request.get(`/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${vOld}&limit=500`)).json()) as { items: { id: string; name: string }[] }
        object = page.items.find((item) => item.name === ownedName)?.id ?? ''
        return object
      }, { timeout: 60_000 }).not.toBe('')
      const label = `stale-r${round}-${Date.now().toString(36)}`
      const forked = await admin.request.post(`/api/landscapes/${landscape.id}/versions`, { data: { label, forkFromVersionId: vOld } })
      expect(forked.ok()).toBe(true)
      const vNew = ((await forked.json()) as { version: { id: string } }).version.id
      const oldRoot = (await (await admin.request.get(
        `/api/automerge/root?landscapeId=${encodeURIComponent(landscape.id)}&versionId=${encodeURIComponent(vOld)}`)).json()) as Record<string, unknown>

      const stale = { until: 0 }
      const seen: Seen = { learnedAt: null, documentsToStandInAfterLearning: 0, standInSockets: 0, realSocketsInWindow: 0 }
      const tab = await (await browser.newContext({ storageState: session })).newPage()
      await tab.addInitScript(() => { (window as unknown as { __alive: boolean }).__alive = true })
      // The follow path's own log (bridge.ts, the follower's `waiting`): the
      // banner is shown exactly when this is written.
      const waitingLogs: number[] = []
      const workspaceLogs: string[] = []
      tab.on('console', (message) => {
        const text = message.text()
        if (text.includes('"event":"workspace.repoint_waiting"')) waitingLogs.push(Date.now())
        if (/workspace[.-]|repoint|binding/i.test(text)) workspaceLogs.push(`${Date.now()} ${text.slice(0, 300)}`)
      })
      let staleRootAnswers = 0
      await tab.route(/\/api\/automerge\/root(\?|$)/, async (route) => {
        const versionId = new URL(route.request().url()).searchParams.get('versionId')
        if (STALE_MODE === 'both' && (versionId === null || versionId === 'current') && Date.now() < stale.until) {
          staleRootAnswers += 1
          await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(oldRoot) })
        } else await route.continue()
      })
      await routeSockets(tab, stale, vOld, landscape.id, seen)
      await tab.goto(objectsUrl(landscape.id, 'current'))
      await synced(tab)
      await tab.getByTestId('mo-search').fill(ownedName)
      await tab.getByTestId(`mo-row-${object}`).click()
      await expect(tab.getByTestId('object-name')).toBeVisible()

      // Read BEFORE anything is created: every later object counts.
      const before = (await (await admin.request.get(`/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${vOld}&limit=500`)).json()) as { items: { id: string }[] }
      // Typing and creating, without a pause, through the whole change.
      const typed: { at: number; value: string }[] = []
      const made: number[] = []
      const stop = { now: false }
      const work = (async () => {
        let n = 0
        while (!stop.now) {
          const value = `stale-${round}-${++n}`
          const at = Date.now()
          try {
            const field = tab.getByTestId('object-name')
            if (!(await field.isVisible())) {
              await tab.getByTestId('mo-search').fill(`stale-${round}-`, { timeout: 3_000 })
              await tab.getByTestId(`mo-row-${object}`).click({ timeout: 3_000 })
            }
            await field.fill(value, { timeout: 3_000 })
            typed.push({ at, value })
            if (n % 3 === 0) {
              await tab.getByTestId('mo-add-object').click({ timeout: 3_000 })
              await tab.getByTestId('mo-add-system').click({ timeout: 3_000 })
              made.push(at)
            }
          } catch { await tab.keyboard.press('Escape').catch(() => undefined) }
          await tab.waitForTimeout(150)
        }
      })()
      await tab.waitForTimeout(2_000)

      stale.until = Date.now() + STALE_MS
      const put = await admin.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: vNew } })
      const answeredAt = Date.now()
      expect(put.status()).toBe(200)
      await expect(tab.getByTestId('nav-menu')).toContainText(`${label} · default`, { timeout: 45_000 })
      const namedMs = Date.now() - answeredAt
      await tab.waitForTimeout(3_000)
      stop.now = true
      await work
      await settled(tab)

      const lastTyped = typed.at(-1)!.value
      // Recorded BEFORE it is asserted: when it fails, where the value went is
      // the finding.
      let newValue: string | null = null
      await expect.poll(async () => (newValue = await nameIn(admin, landscape.id, vNew, object)), { timeout: 60_000 })
        .toBe(lastTyped).catch(() => undefined)
      // In the new version, or offered to its author there (reviewOffer.ts).
      const review = newValue === lastTyped ? { review: false, offered: false } : await offeredForReview(tab, lastTyped)
      const oldValue = await nameIn(admin, landscape.id, vOld, object)
      const oldValueAt = typed.find((write) => write.value === oldValue)?.at ?? null
      const list = async (versionId: string) => new Set(((await (await admin.request.get(
        `/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${versionId}&limit=500`)).json()) as { items: { id: string }[] }).items.map((item) => item.id))
      let inOld = new Set<string>()
      let inNew = new Set<string>()
      const preexisting = new Set(before.items.map((item) => item.id))
      await expect.poll(async () => {
        inOld = await list(vOld)
        inNew = await list(vNew)
        return new Set([...inOld, ...inNew].filter((id) => !preexisting.has(id))).size
      }, { timeout: 60_000 }).toBeGreaterThanOrEqual(made.length)
      const created = new Set([...inOld, ...inNew].filter((id) => !preexisting.has(id)))

      const record = {
        event: 'rc9.stale', round, vOld, vNew, label, ...seen,
        learnedAfterAnswerMs: seen.learnedAt === null ? null : seen.learnedAt - answeredAt,
        namedMs, staleRootAnswers,
        mode: STALE_MODE, staleMs: STALE_MS,
        waitingInWindow: waitingLogs.filter((at) => at < stale.until).length,
        waitingLogs: waitingLogs.map((at) => at - answeredAt),
        typed: typed.length, lastTyped, newValue, oldValue,
        heldForReview: review.review, lastKept: newValue === lastTyped || review.offered,
        typedMs: typed.map((write) => [write.value, write.at - answeredAt]),
        workspaceLogs,
        oldValueTypedAfterLearning: oldValueAt !== null && seen.learnedAt !== null && oldValueAt > seen.learnedAt,
        made: made.length, found: created.size,
        neverReloaded: await tab.evaluate(() => (window as unknown as { __alive?: boolean }).__alive === true),
      }
      console.log(JSON.stringify(record))
      await tab.screenshot({ path: info.outputPath('followed.png') })
      expect(seen.learnedAt, 'announced on the real socket').not.toBeNull()
      expect(record.lastKept, `the value typed last is the new version's, or offered to its author: ${JSON.stringify({ lastTyped, newValue, oldValue })}`).toBe(true)
      // In `socket` mode nothing at the page shows that the simulation could
      // catch a socket once the rule holds (no alias socket is opened in the
      // window); its control is the same spec against a client without the
      // rule, recorded with the measurement.
      if (STALE_MODE === 'both') expect(staleRootAnswers, 'the simulation reached the page').toBeGreaterThan(0)
      expect(seen.standInSockets, 'an alias socket inside the window, which a late router binds to the version left').toBe(0)
      expect(record.waitingInWindow, 'waiting banner inside the window').toBe(0)
      expect(seen.documentsToStandInAfterLearning, 'documents sent to the version left after learning').toBe(0)
      expect(record.oldValueTypedAfterLearning).toBe(false)
      expect(created.size, 'no creation lost').toBeGreaterThanOrEqual(made.length)
      expect(record.neverReloaded).toBe(true)
      await tab.context().close()
      await context.close()
    })
  }
})
