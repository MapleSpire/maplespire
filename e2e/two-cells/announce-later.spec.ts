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
 * A TAB THAT FOLLOWED ONE ANNOUNCEMENT STILL FOLLOWS THE NEXT MOVE
 * THROUGH THE DRAIN ALONE.
 *
 * The announcement is a hint; the 6 s drain is the net for every tab that does
 * not act on it (a frame lost, a tab on a cell that did not commit, a commit
 * whose answer was lost). A review found that a tab which had
 * followed one announcement kept asking for that version BY NAME at every
 * reconnect, so the drain of a later move bound it back to the version it
 * already had and it never followed.
 *
 * Here, on the real stack: the tab follows V1 → V2 by its announcement; once
 * the window is long over, the default moves V2 → V3 and this page DROPS the
 * announcement at its boundary. Only the drain can move the tab. Edits and
 * creations go on through both moves.
 *
 * What must hold: the tab names V3; the socket it opens after the drain asks
 * for `current`; the value typed last is V3's; nothing created is lost; the
 * page never reloads.
 */

import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Page } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'
import { offeredForReview, settled } from './reviewOffer.ts'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const ROUNDS = envNumber('ANNOUNCE_ROUNDS', { fallback: 3, minimum: 1, maximum: 100, integer: true })
/** Past the server's 6 s window (`REPOINT_RESIDUAL_DRAIN_DELAY_MS`), with room. */
const AFTER_WINDOW_MS = 10_000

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

test.describe('after an announced follow, the drain alone still moves the tab', () => {
  // One account for every round: sign-ups are rate limited.
  let session: Awaited<ReturnType<import('@playwright/test').BrowserContext['storageState']>>
  test.beforeAll(async ({ browser }) => {
    expect(PROJECT).not.toBe('')
    expect(PROJECT).not.toBe('maplespire-demo')
    const context = await browser.newContext()
    await signUp(await context.newPage(), `rc9-later-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    await context.close()
  })

  for (let round = 1; round <= ROUNDS; round += 1) {
    test(`later round ${round}`, async ({ browser }, info) => {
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
      const v1 = landscape.defaultVersionId
      const ownedName = `owned-later-${round}-${Date.now().toString(36)}`
      const made0 = await admin.request.post('/api/ai/tools/create_model_object', {
        data: { landscapeId: landscape.id, versionId: v1, input: { type: 'system', name: ownedName } },
      })
      expect(made0.ok(), `create_model_object -> ${made0.status()}`).toBe(true)
      let object = ''
      await expect.poll(async () => {
        const page = (await (await admin.request.get(`/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${v1}&limit=500`)).json()) as { items: { id: string; name: string }[] }
        object = page.items.find((item) => item.name === ownedName)?.id ?? ''
        return object
      }, { timeout: 60_000 }).not.toBe('')
      const fork = async (label: string, from: string): Promise<string> => {
        const forked = await admin.request.post(`/api/landscapes/${landscape.id}/versions`, { data: { label, forkFromVersionId: from } })
        expect(forked.ok()).toBe(true)
        return ((await forked.json()) as { version: { id: string } }).version.id
      }
      const label2 = `later2-r${round}-${Date.now().toString(36)}`
      const v2 = await fork(label2, v1)

      // The page's sockets, and the announcements it is allowed to see.
      const drop = { announcements: false }
      const socketsOpened: { at: number; versionId: string | null }[] = []
      let announcementsSeen = 0
      let announcementsDropped = 0
      const tab = await (await browser.newContext({ storageState: session })).newPage()
      await tab.addInitScript(() => { (window as unknown as { __alive: boolean }).__alive = true })
      await tab.routeWebSocket(/\/automerge/, (ws) => {
        socketsOpened.push({ at: Date.now(), versionId: new URL(ws.url()).searchParams.get('versionId') })
        const server = ws.connectToServer()
        server.onMessage((message) => {
          if (typeof message !== 'string') {
            try {
              const decoded = decode(message) as { type?: string }
              if (decoded?.type === 'maplespire.workspace-repointed') {
                if (drop.announcements) {
                  announcementsDropped += 1
                  return
                }
                announcementsSeen += 1
              }
            } catch { /* forwarded as is */ }
          }
          ws.send(message)
        })
      })
      await tab.goto(objectsUrl(landscape.id, 'current'))
      await synced(tab)
      await tab.getByTestId('mo-search').fill(ownedName)
      await tab.getByTestId(`mo-row-${object}`).click()
      await expect(tab.getByTestId('object-name')).toBeVisible()

      const before = (await (await admin.request.get(`/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${v1}&limit=500`)).json()) as { items: { id: string }[] }
      const typed: { at: number; value: string }[] = []
      const made: number[] = []
      const stop = { now: false }
      const work = (async () => {
        let n = 0
        while (!stop.now) {
          const value = `later-${round}-${++n}`
          const at = Date.now()
          try {
            const field = tab.getByTestId('object-name')
            if (!(await field.isVisible())) {
              await tab.getByTestId('mo-search').fill(`later-${round}-`, { timeout: 3_000 })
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

      // First move: announced, followed.
      const put2 = await admin.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v2 } })
      const answered2 = Date.now()
      expect(put2.status()).toBe(200)
      await expect(tab.getByTestId('nav-menu')).toContainText(`${label2} · default`, { timeout: 45_000 })
      const named2Ms = Date.now() - answered2
      await tab.waitForTimeout(Math.max(0, answered2 + AFTER_WINDOW_MS - Date.now()))

      // Second move, long after the window: its announcement never reaches the page.
      const label3 = `later3-r${round}-${Date.now().toString(36)}`
      const v3 = await fork(label3, v2)
      drop.announcements = true
      const put3 = await admin.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v3 } })
      const answered3 = Date.now()
      expect(put3.status()).toBe(200)
      let named3Ms: number | null = null
      await expect(tab.getByTestId('nav-menu')).toContainText(`${label3} · default`, { timeout: 45_000 })
        .then(() => { named3Ms = Date.now() - answered3 })
        .catch(() => undefined)
      await tab.waitForTimeout(3_000)
      stop.now = true
      await work
      await settled(tab).catch(() => undefined)

      const lastTyped = typed.at(-1)!.value
      let v3Value: string | null = null
      await expect.poll(async () => (v3Value = await nameIn(admin, landscape.id, v3, object)), { timeout: 60_000 })
        .toBe(lastTyped).catch(() => undefined)
      // In the new version, or offered to its author there (reviewOffer.ts).
      const review = v3Value === lastTyped ? { review: false, offered: false } : await offeredForReview(tab, lastTyped)
      const v2Value = await nameIn(admin, landscape.id, v2, object)
      const list = async (versionId: string) => new Set(((await (await admin.request.get(
        `/api/model/cache/objects?landscapeId=${landscape.id}&versionId=${versionId}&limit=500`)).json()) as { items: { id: string }[] }).items.map((item) => item.id))
      const preexisting = new Set(before.items.map((item) => item.id))
      let created = new Set<string>()
      await expect.poll(async () => {
        const all = [...await list(v1), ...await list(v2), ...await list(v3)]
        created = new Set(all.filter((id) => !preexisting.has(id)))
        return created.size
      }, { timeout: 60_000 }).toBeGreaterThanOrEqual(made.length)
      const afterSecond = socketsOpened.filter((socket) => socket.at > answered3)

      const record = {
        event: 'rc9.later', round, v1, v2, v3,
        named2Ms, named3Ms, announcementsSeen, announcementsDropped,
        socketsAfterSecondMove: afterSecond.map((socket) => [socket.at - answered3, socket.versionId]),
        typed: typed.length, lastTyped, v3Value, v2Value,
        heldForReview: review.review, lastKept: v3Value === lastTyped || review.offered,
        made: made.length, found: created.size,
        neverReloaded: await tab.evaluate(() => (window as unknown as { __alive?: boolean }).__alive === true),
      }
      console.log(JSON.stringify(record))
      await tab.screenshot({ path: info.outputPath('followed.png') })
      expect(announcementsSeen, 'the first move was announced to the page').toBeGreaterThan(0)
      expect(announcementsDropped, 'the second move\'s announcement was taken away').toBeGreaterThan(0)
      expect(afterSecond.length, 'the drain made the page reconnect').toBeGreaterThan(0)
      expect(afterSecond[0]!.versionId, 'the reconnect after the window asks for the alias').toBe('current')
      expect(named3Ms, 'the tab names the version the drain moved it to').not.toBeNull()
      expect(record.lastKept, `the value typed last is the new version's, or offered to its author: ${JSON.stringify({ lastTyped, v3Value, v2Value })}`).toBe(true)
      expect(created.size, 'no creation lost').toBeGreaterThanOrEqual(made.length)
      expect(record.neverReloaded).toBe(true)
      await tab.context().close()
      await context.close()
    })
  }
})
