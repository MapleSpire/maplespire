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
 * THE DEFAULT VERSION MOVES WHILE THE OTHER CELL HOLDS THE TABS.
 *
 * On the shipped stack nginx sends `/api/` to `api`, but the partition is a
 * lease: restarting `api` alone moves it to `api-b`, and it stays there. Every
 * browser socket then lives in `api-b`, while "make default" is still handled
 * by `api`. The tabs of the version being left must be told all the same;
 * otherwise they keep writing into a version nobody opens any more.
 *
 * Three arms, so that neither half of the story is assumed. No restart: the
 * request already lands beside the sockets. One restart: `api-b` holds them,
 * the failing arm. Two restarts: the tab went through the same reconnections,
 * and `api` holds the partition again — it separates "which cell holds it" from
 * "a cell was restarted".
 *
 * Two more arms take the owner away right AFTER it answered 200, before it
 * drains anything (6 s later): restarted cleanly, then killed.
 *
 * Two last scenarios stop `api`, which serves ALL of REST, right after the
 * change, with either cell holding the partition: the sockets name the new
 * version while its root cannot be read. Open tabs must wait where they are,
 * say so, and carry what is written meanwhile. They used to reload in a loop.
 * What they carry follows the field-merge rule as the default-version carry rule applies it: the object was renamed
 * in the version being left AFTER the copy, so the copy no longer holds what
 * the tabs saw; the text typed under the banner is not written over it but
 * offered to its author (« Edits to review »), and lands once re-applied.
 *
 * Witnesses, none of which needs a development build: the binding frames the
 * server sends on the tab's own sync socket, what each version's read model
 * holds, and what a freshly opened tab shows. Each arm also opens the version
 * that was left, where everything written there must still be listed, and keeps
 * a tab on a draft, which the change must not disconnect.
 *
 * ## Running it
 *
 *   export TWO_CELLS_PROJECT=<your own name> TWO_CELLS_URL=http://localhost:18088
 *   export MAPLESPIRE_WEB_PORT=18088 MAPLESPIRE_POSTGRES_PASSWORD=… \
 *          MAPLESPIRE_AUTH_SECRET=… MAPLESPIRE_METRICS_TOKEN=… TWO_CELLS_PASSWORD=…
 *   docker compose -p "$TWO_CELLS_PROJECT" -f compose.maplespire.yml \
 *     -f e2e/two-cells/compose.override.yml up -d --build --wait \
 *     api api-b sync-ws-router web
 *   npx playwright test -c playwright.two-cells.config.ts
 */

import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from '@playwright/test'

type Cell = 'api' | 'api-b'
interface Version { id: string; label: string }
interface Landscape { id: string; defaultVersionId: string; versions: Version[] }
type Presence = 'present' | 'absent' | 'unknown'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const CELL_IDS: Record<Cell, string> = { api: 'maplespire-home', 'api-b': 'maplespire-home-b' }
/** Deliberately NOT derived from the server's drain delay (6 s): a bound
 *  computed from the value under test agrees with whatever it becomes. */
const FOLLOW_TIMEOUT_MS = 45_000

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const container = (service: string): string => `${PROJECT}-${service}-1`

function redis(...command: string[]): string {
  return docker('exec', container('redis'), 'redis-cli', '--raw', ...command)
}

/** Read from the lease itself. The generation in the key carries a fingerprint
 *  of the topology, so the key is found, not spelled. */
function partitionOwner(): Cell | null {
  const keys = redis('KEYS', 'maplespire:sync-cell:partition:*:0:owner').split('\n').filter(Boolean)
  expect(keys.length, `one topology at most, read ${keys.join(' ')}`).toBeLessThanOrEqual(1)
  const cellId = keys[0] ? redis('GET', keys[0]).split('|')[0] : ''
  return (Object.keys(CELL_IDS) as Cell[]).find((cell) => CELL_IDS[cell] === cellId) ?? null
}

const other = (cell: Cell): Cell => (cell === 'api' ? 'api-b' : 'api')

async function healthy(cell: Cell): Promise<void> {
  await expect
    .poll(() => docker('inspect', '-f', '{{.State.Health.Status}}', container(cell)), { timeout: 120_000 })
    .toBe('healthy')
}

/** Put the partition on `cell` the way production does: restart its holder. */
async function moveOwnershipTo(cell: Cell): Promise<void> {
  await healthy(cell)
  if (partitionOwner() !== cell) docker('restart', container(other(cell)))
  await expect.poll(partitionOwner, { timeout: 60_000 }).toBe(cell)
  await healthy(other(cell))
  expect(partitionOwner(), 'the restarted cell must not take the partition back').toBe(cell)
}

/** Register, confirm by the mail the local provider wrote, and sign in — all
 *  through the login page, as production requires (no development login). */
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
  expect(link, 'the confirmation mail must carry a link').toBeTruthy()
  await page.goto(link!)
  await page.getByTestId('legal-acceptance').check()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await page.waitForURL(/\/app(\/|$)/, { timeout: 60_000 })
}

/** Every version the server has bound this page's sync sockets to, in order. */
function recordBindings(page: Page): string[] {
  const bound: string[] = []
  page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith('/automerge')) return
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string') return
      try {
        const message = decode(payload) as { type?: string; versionId?: string }
        if (message?.type === 'maplespire.workspace-binding' && message.versionId) bound.push(message.versionId)
      } catch { /* not a control frame */ }
    })
  })
  return bound
}

async function landscapes(page: Page): Promise<Landscape[]> {
  const response = await page.request.get('/api/landscapes')
  expect(response.ok(), `GET /api/landscapes -> ${response.status()}`).toBe(true)
  const body = (await response.json()) as Landscape[] | { landscapes: Landscape[] }
  return Array.isArray(body) ? body : body.landscapes
}

async function presence(page: Page, id: string, landscapeId: string, versionId: string): Promise<Presence> {
  const query = new URLSearchParams({ landscapeId, versionId })
  const response = await page.request.get(`/api/model/object/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() === 404) return 'absent'
  // 503 while a version has no resident projector: "I cannot see", not "absent".
  if (response.status() !== 200) return 'unknown'
  return ((await response.json()) as { object?: unknown }).object ? 'present' : 'absent'
}

/** Polled: a version without a resident projector answers "unknown" at first. */
async function settledPresence(page: Page, id: string, landscapeId: string, versionId: string): Promise<Presence> {
  let seen: Presence = 'unknown'
  await expect
    .poll(async () => (seen = await presence(page, id, landscapeId, versionId)), { timeout: 60_000 })
    .not.toBe('unknown')
  return seen
}

const objectsUrl = (landscapeId: string, versionId: string): string =>
  `/app/landscape/${encodeURIComponent(landscapeId)}/version/${encodeURIComponent(versionId)}/model`

async function openObjects(page: Page, landscapeId: string, versionId = 'current'): Promise<void> {
  await page.goto(objectsUrl(landscapeId, versionId))
  await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
  await synced(page)
}

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId('ws-sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
}

/**
 * the badge says an edit the new version kept out awaits its
 * author; its review offers `typed`, and re-applying it writes it. An object
 * is re-applied from a diagram (its undo history): the review's own way there
 * is taken when it asks, then the tab goes back to `landscapeId`'s objects.
 */
async function reapplyOffered(page: Page, landscapeId: string, typed: string): Promise<void> {
  const badge = page.getByTestId('ws-sync-status')
  await expect(badge).toHaveAttribute('data-status', 'review', { timeout: 120_000 })
  await expect.poll(async () => { await badge.click(); return page.getByTestId('epoch-overrides-panel').isVisible() }, { timeout: 30_000, intervals: [1_000] }).toBe(true)
  await expect(page.locator('[data-testid^="override-yours-"]')).toContainText([typed])
  await page.getByTestId('epoch-overrides-reapply').click()
  const toDiagram = page.getByTestId('epoch-overrides-open-diagram')
  if (await toDiagram.waitFor({ timeout: 3_000 }).then(() => true, () => false)) {
    await toDiagram.click()
    const canvasBadge = page.locator('#sync-status')
    await expect.poll(async () => {
      if (!(await page.getByTestId('epoch-overrides-panel').isVisible())) await canvasBadge.click().catch(() => undefined)
      return page.getByTestId('epoch-overrides-reapply').isEnabled().catch(() => false)
    }, { timeout: 30_000, intervals: [1_000] }).toBe(true)
    await page.getByTestId('epoch-overrides-reapply').click()
    await expect(page.getByTestId('epoch-overrides-panel')).toBeHidden({ timeout: 30_000 })
    await openObjects(page, landscapeId)
  }
  await synced(page)
}

/** What the header and the notice say about the version this tab is on. */
async function saidAboutTheVersion(page: Page): Promise<{ notice: string; calledDefault: boolean }> {
  const notice = page.getByTestId('workspace-repoint-banner')
  return {
    notice: await notice.isVisible() ? await notice.innerText() : '',
    calledDefault: / · default\b/.test(await page.getByTestId('nav-menu').innerText()),
  }
}

const rowIds = (page: Page): Promise<string[]> =>
  page.locator('[data-testid^="mo-row-"]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-testid')!)
      .filter((id) => !/^mo-row-(menu|delete)-/.test(id))
      .map((id) => id.slice('mo-row-'.length)))

async function addSystem(page: Page): Promise<string> {
  const before = new Set(await rowIds(page))
  await page.getByTestId('mo-add-object').click()
  await page.getByTestId('mo-add-system').click()
  let added: string | undefined
  await expect
    .poll(async () => (added = (await rowIds(page)).find((id) => !before.has(id))), { timeout: 20_000 })
    .toBeTruthy()
  return added!
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) })
}

test.describe('the default version moves under an open tab', () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    // A missing setting must fail, never skip: a skipped run reads as a pass.
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `owner-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    await context.close()
  })

  const newTab = async (browser: Browser): Promise<Page> =>
    (await browser.newContext({ storageState: session })).newPage()

  const ARMS: { name: string; moves: Cell[]; ownerLeaves?: 'restart' | 'kill' }[] = [
    { name: 'no restart, api holds the partition', moves: [] },
    { name: 'api restarted, api-b holds the partition', moves: ['api-b'] },
    { name: 'api then api-b restarted, api holds the partition', moves: ['api-b', 'api'] },
    { name: 'the owner restarts right after its answer', moves: [], ownerLeaves: 'restart' },
    { name: 'the owner is killed right after its answer', moves: [], ownerLeaves: 'kill' },
  ]
  for (const { name, moves, ownerLeaves } of ARMS) {
    const holder = moves.at(-1) ?? 'api'
    const holderAtTheEnd = ownerLeaves ? other(holder) : holder
    test(`an open tab follows it: ${name}`, async ({ browser }, info) => {
      await moveOwnershipTo('api')
      const tab = await newTab(browser)
      const bindings = recordBindings(tab)
      await tab.goto('/app')
      const [landscape] = await landscapes(tab)
      const v1 = landscape.defaultVersionId
      await openObjects(tab, landscape.id)
      await tab.evaluate(() => { (window as unknown as { __alive?: boolean }).__alive = true })

      // The tab stays open while its cell goes away, as in production.
      for (const cell of moves) {
        const seen = bindings.length
        await moveOwnershipTo(cell)
        await expect.poll(() => bindings.length, { timeout: 60_000 }).toBeGreaterThan(seen)
      }
      expect(bindings.at(-1)).toBe(v1)

      // Positive control: this tab writes, and what it writes reaches V1.
      const before = await addSystem(tab)
      await synced(tab)
      await expect.poll(() => presence(tab, before, landscape.id, v1), { timeout: 60_000 }).toBe('present')

      // A tab on a draft, which is not following the default.
      const drafted = await tab.request.post(`/api/landscapes/${landscape.id}/drafts`, {
        data: { label: `draft-${ARMS.findIndex((arm) => arm.name === name)}` },
      })
      expect(drafted.ok(), `draft -> ${drafted.status()}`).toBe(true)
      const draftId = ((await drafted.json()) as { draft: { id: string } }).draft.id
      const draftTab = await newTab(browser)
      const draftBindings = recordBindings(draftTab)
      await openObjects(draftTab, landscape.id, draftId)
      expect(draftBindings.at(-1)).toBe(draftId)

      // The administrator, in another tab: duplicate, then make default, by the menu.
      const admin = await newTab(browser)
      const adminBindings = recordBindings(admin)
      await openObjects(admin, landscape.id)
      const forked = await admin.request.post(`/api/landscapes/${landscape.id}/versions`, {
        data: { label: `next-${moves.length}`, forkFromVersionId: v1 },
      })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      const v2 = ((await forked.json()) as { version: Version }).version.id
      await admin.reload()
      await synced(admin)
      await admin.getByTestId('nav-menu').click()
      await admin.getByTestId('workspace-versions').click()
      await admin.getByTestId(`version-row-${v2}`).hover()
      const draftBindingsBefore = draftBindings.length
      const put = admin.waitForResponse((r) => r.url().endsWith('/default-version') && r.request().method() === 'PUT')
      await admin.getByTestId(`version-make-default-${v2}`).click()
      const answer = await put
      const answeredAt = Date.now()
      if (ownerLeaves === 'restart') docker('restart', container(holder))
      if (ownerLeaves === 'kill') {
        docker('kill', container(holder))
        // Started again at once, it would find its own lease still standing.
        await expect.poll(partitionOwner, { timeout: 60_000 }).toBe(holderAtTheEnd)
        docker('start', container(holder))
      }
      const servedBy = (await answer.allHeaders())['x-maplespire-sync-route'] ?? null
      console.log(JSON.stringify({ arm: name, v1, v2, put: answer.status(), servedBy, ownerBackAfterMs: Date.now() - answeredAt }))
      expect(answer.status()).toBe(200)
      if (ownerLeaves) {
        await expect.poll(partitionOwner, { timeout: 60_000 }).toBe(holderAtTheEnd)
        await healthy(holder)
      }
      expect((await landscapes(tab))[0].defaultVersionId).toBe(v2)
      // The administrator's own tab reloads at once, through a cell whose alias
      // cache the change did not clear itself.
      // An owner killed or restarted DURING that reload can leave it on the
      // version saved on the device, and it says so: its button must then lead to
      // the new default. Restarted: seen once in 10 runs since v15, owner back
      // 337 ms after its answer; that its cause is the kill's is not proven.
      const heldBanner = admin.getByTestId('workspace-repoint-banner')
      await expect.poll(async () => adminBindings.at(-1) === v2 || await heldBanner.isVisible(),
        { timeout: FOLLOW_TIMEOUT_MS }).toBe(true).catch(() => undefined)
      const adminHeld = await heldBanner.isVisible()
      let outcome = 'the tab followed'
      if (adminHeld) {
        const said = await saidAboutTheVersion(admin)
        await shot(admin, info, '0-administrator-held')
        outcome = /could not be loaded yet/.test(said.notice) ? 'held on the saved version' : 'waiting for the server'
        expect(said.notice).toContain('changed this landscape’s default version')
        expect(said.calledDefault, 'the version left is still called the default').toBe(false)
        await healthy(holder)
        if (ownerLeaves === 'restart') {
          // Admitted, on stricter terms: nothing written meanwhile, the button at
          // once, and the tab follows without a reload by hand.
          await admin.evaluate(() => { (window as unknown as { __kept?: boolean }).__kept = true })
          await admin.getByTestId('workspace-repoint-follow').click()
        } else if (outcome === 'held on the saved version') {
          // What is written here belongs to the version on the screen.
          await admin.goto(objectsUrl(landscape.id, 'current'))
          if (await heldBanner.isVisible()) {
            const held = await addSystem(admin)
            await expect.poll(() => presence(admin, held, landscape.id, v1), { timeout: 60_000 }).toBe('present')
            expect(await settledPresence(admin, held, landscape.id, v2)).toBe('absent')
          } else outcome += ', released by the reload'
        }
      }
      if (await heldBanner.isVisible()) {
        await admin.getByTestId('workspace-repoint-follow').click()
      }
      const adminFollowed = await expect
        .poll(() => adminBindings.at(-1), { timeout: FOLLOW_TIMEOUT_MS }).toBe(v2).then(() => true, () => false)
      if (adminHeld) await expect(heldBanner).toHaveCount(0)
      if (adminHeld && ownerLeaves === 'restart') {
        expect(adminFollowed, 'followed by its button').toBe(true)
        expect(await admin.evaluate(() => (window as unknown as { __kept?: boolean }).__kept), 'reloaded by hand').toBe(true)
        expect((await saidAboutTheVersion(admin)).calledDefault, 'the new default is named so').toBe(true)
        // The held boot lands on the canvas; writing goes through Model objects.
        await openObjects(admin, landscape.id)
        const next = await addSystem(admin)
        expect(await settledPresence(admin, next, landscape.id, v2), 'written after the button').toBe('present')
        expect(await settledPresence(admin, next, landscape.id, v1), 'written into the version left').toBe('absent')
      }

      // Not asserted yet: what the tab writes next is the symptom, and it must
      // be observed on the red side too.
      const followed = await expect
        .poll(() => bindings.at(-1), { timeout: FOLLOW_TIMEOUT_MS }).toBe(v2).then(() => true, () => false)
      if (followed) await synced(tab)
      await shot(tab, info, '1-open-tab-before-writing')

      const after = await addSystem(tab)
      await expect
        .poll(async () => [await presence(tab, after, landscape.id, v1), await presence(tab, after, landscape.id, v2)],
          { timeout: 60_000 }).toContain('present')
      await shot(tab, info, '2-open-tab-after-writing')
      const fresh = await newTab(browser)
      await openObjects(fresh, landscape.id)
      const shownInAFreshTab = (await rowIds(fresh)).includes(after)
      await shot(fresh, info, '3-fresh-tab')

      // What was written in the version being left is still there, for whoever
      // opens that version. On the failing arm, that includes `after`.
      const old = await newTab(browser)
      await openObjects(old, landscape.id, v1)
      const listedInOldVersion = await rowIds(old)
      await shot(old, info, '4-old-version')

      const seen = {
        servedBy,
        draftTabDisconnected: draftBindings.length !== draftBindingsBefore,
        earlierWorkListedInOldVersion: listedInOldVersion.includes(before),
        laterWorkListedInOldVersion: listedInOldVersion.includes(after),
        adminFollowed,
        followed,
        writtenInNewDefault: await settledPresence(tab, after, landscape.id, v2),
        writtenInOldDefault: await settledPresence(tab, after, landscape.id, v1),
        shownInAFreshTab,
        neverReloaded: await tab.evaluate(() => (window as unknown as { __alive?: boolean }).__alive === true),
        status: await tab.getByTestId('ws-sync-status').getAttribute('data-status'),
        ownerAtTheEnd: partitionOwner(),
      }
      console.log(JSON.stringify({ arm: name, ...seen, adminHeld, outcome, bindings }))
      if (ownerLeaves === undefined) expect(adminHeld, 'held although its cell answered').toBe(false)
      expect(seen).toMatchObject({
        // nginx sends REST to `api`: relayed when, and only when, `api-b` holds.
        servedBy: holder === 'api' ? 'owner' : 'proxied',
        // Losing the owner disconnects every tab, the draft's included.
        draftTabDisconnected: ownerLeaves !== undefined,
        earlierWorkListedInOldVersion: true,
        laterWorkListedInOldVersion: false,
        adminFollowed: true,
        followed: true,
        writtenInNewDefault: 'present',
        writtenInOldDefault: 'absent',
        shownInAFreshTab: true,
        neverReloaded: true,
        ownerAtTheEnd: holderAtTheEnd,
      })
    })
  }

  test('an organisation administrator makes a merge’s snapshot the default, then leaves it', async ({ browser }, info) => {
    await moveOwnershipTo('api')
    const admin = await newTab(browser)
    const bindings = recordBindings(admin)
    await admin.goto('/app')
    const [landscape] = await landscapes(admin)
    const before = landscape.defaultVersionId
    await openObjects(admin, landscape.id)
    const drafted = await admin.request.post(`/api/landscapes/${landscape.id}/drafts`, { data: { label: 'to merge' } })
    expect(drafted.ok(), `draft -> ${drafted.status()}`).toBe(true)
    const draftId = ((await drafted.json()) as { draft: { id: string } }).draft.id
    const merged = await admin.request.post(`/api/landscapes/${landscape.id}/drafts/${draftId}/merge`, { data: {} })
    expect(merged.ok(), `merge -> ${merged.status()}`).toBe(true)
    const snapshot = (await landscapes(admin))[0].versions.find((version) => version.label === 'Merge: to merge')!.id

    for (const [target, name] of [[snapshot, 'on-the-snapshot'], [before, 'back']] as const) {
      await admin.reload()
      await synced(admin)
      await admin.getByTestId('nav-menu').click()
      await admin.getByTestId('workspace-versions').click()
      await admin.getByTestId(`version-row-${target}`).hover()
      const put = admin.waitForResponse((r) => r.url().endsWith('/default-version') && r.request().method() === 'PUT')
      await admin.getByTestId(`version-make-default-${target}`).click()
      const status = (await put).status()
      console.log(JSON.stringify({ arm: 'merge snapshot', step: name, status }))
      await shot(admin, info, name)
      expect(status, name).toBe(200)
      expect((await landscapes(admin))[0].defaultVersionId).toBe(target)
      await expect.poll(() => bindings.at(-1), { timeout: FOLLOW_TIMEOUT_MS }).toBe(target)
    }
  })

  for (const holder of ['api', 'api-b'] as Cell[]) {
    test(`REST is down when the default moves, ${holder} holds: the tabs wait, and nothing is lost`, async ({ browser }, info) => {
      await moveOwnershipTo(holder)
      const tabs = [await newTab(browser), await newTab(browser)]
      const [stays, reloaded] = tabs
      const follows = [0, 0]
      tabs.forEach((page, i) => page.on('console', (message) => {
        if (message.text().includes('workspace.repoint_observed')) follows[i]++
      }))
      await stays.goto('/app')
      const [landscape] = await landscapes(stays)
      const v1 = landscape.defaultVersionId
      await openObjects(stays, landscape.id)
      const objects = [await addSystem(stays), await addSystem(stays)]
      await synced(stays)
      for (const id of objects) await expect.poll(() => presence(stays, id, landscape.id, v1), { timeout: 60_000 }).toBe('present')
      const connected = await stays.request.post('/api/ai/tools/create_connection', {
        data: { landscapeId: landscape.id, versionId: v1, input: { fromId: objects[0], toId: objects[1], label: 'calls' } },
      })
      expect(connected.ok(), `connection -> ${connected.status()}`).toBe(true)
      await openObjects(reloaded, landscape.id)
      // Open on the side panel before the outage, as someone editing has them.
      for (const [i, page] of tabs.entries()) {
        await page.getByTestId(`mo-row-${objects[i]}`).click()
        await expect(page.getByTestId('object-name')).toBeVisible()
      }
      const forked = await stays.request.post(`/api/landscapes/${landscape.id}/versions`, {
        data: { label: `outage-${holder}`, forkFromVersionId: v1 },
      })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      const v2 = ((await forked.json()) as { version: Version }).version.id
      const nameIn = async (id: string, versionId: string): Promise<string> => {
        const query = new URLSearchParams({ landscapeId: landscape.id, versionId })
        const response = await stays.request.get(`/api/model/object/${encodeURIComponent(id)}?${query.toString()}`)
        return response.ok() ? ((await response.json()) as { object: { name: string } }).object.name : `${response.status()}`
      }
      // The copy no longer holds the name these tabs see: what is typed next
      // is offered to its author, never written over it.
      for (const [i, page] of tabs.entries()) {
        await page.getByTestId('object-name').fill(`renamed after the copy ${i}`)
        await synced(page)
        await expect.poll(() => nameIn(objects[i], v1), { timeout: 60_000 }).toBe(`renamed after the copy ${i}`)
        expect(await nameIn(objects[i], v2)).not.toContain('renamed')
      }
      const put = await stays.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: v2 } })
      expect(put.status()).toBe(200)
      docker('kill', container('api'))
      const said: unknown[] = []
      try {
        for (const [i, page] of tabs.entries()) {
          await expect(page.getByTestId('workspace-repoint-banner')).toBeVisible({ timeout: FOLLOW_TIMEOUT_MS })
          await page.getByTestId('object-name').fill(`written in the outage ${i}`)
        }
        await stays.waitForTimeout(15_000)
        for (const page of tabs) said.push(await saidAboutTheVersion(page))
        expect(follows, 'a tab reloaded while the server could not answer').toEqual([1, 1])
        await expect(stays.getByTestId('ws-sync-status')).toHaveAttribute('data-status', 'offline')
        await reloaded.reload()
        await expect(reloaded.getByTestId('workspace-repoint-banner')).toBeVisible()
        said.push(await saidAboutTheVersion(reloaded))
        // The end of the sentence says where the changes will go: nothing may cut
        // it, on a wide window or a narrow one, and the page below keeps its bottom.
        for (const width of [390, 1280]) {
          await reloaded.setViewportSize({ width, height: 720 })
          await expect.poll(() => reloaded.getByTestId('workspace-repoint-banner').evaluate((banner) => {
            const message = banner.querySelector('span')!
            const text = document.createRange()
            text.selectNodeContents(message)
            const strip = banner.getBoundingClientRect()
            const shown = [...text.getClientRects()].every((line) => line.left >= 0 && line.right <= innerWidth && line.bottom <= strip.bottom + 1)
            return { shown, cut: message.scrollWidth > message.clientWidth + 1 && getComputedStyle(message).overflow !== 'visible',
              page: Math.round(banner.parentElement!.lastElementChild!.getBoundingClientRect().bottom) }
          }), { timeout: 10_000 }).toEqual({ shown: true, cut: false, page: 720 })
        }
        await shot(stays, info, '1-waiting')
        await shot(reloaded, info, '2-waiting-after-a-reload')
      } finally { docker('start', container('api')) }
      await healthy('api')
      console.log(JSON.stringify({ arm: `REST down, ${holder} holds`, said, follows }))
      for (const each of said) expect(each).toEqual({ notice: expect.stringContaining('go to the default version'), calledDefault: false })

      for (const [i, page] of tabs.entries()) {
        await expect(page.getByTestId('workspace-repoint-banner')).toHaveCount(0, { timeout: 90_000 })
        await expect(page.getByTestId('nav-menu')).toContainText(`outage-${holder} · default`)
        // the field-merge rule, the default-version carry rule: the copy holds another name than the one
        // this tab saw: kept, and what was typed under the banner is offered.
        await expect(page.getByTestId('ws-sync-status')).toHaveAttribute('data-status', 'review', { timeout: 120_000 })
        expect(await nameIn(objects[i], v2)).not.toContain('outage')
        await reapplyOffered(page, landscape.id, `written in the outage ${i}`)
        await expect.poll(() => nameIn(objects[i], v2), { timeout: 60_000 }).toBe(`written in the outage ${i}`)
        expect(await nameIn(objects[i], v1)).not.toContain('outage')
      }
      // The views of the whole model, in the tab that followed and in a fresh one.
      const fresh = await newTab(browser)
      await openObjects(fresh, landscape.id)
      for (const page of [stays, fresh]) {
        for (const i of [0, 1]) await expect(page.getByTestId(`mo-row-${objects[i]}`)).toContainText(`written in the outage ${i}`)
        await page.getByTestId('nav-menu').click()
        await page.getByTestId('nav-connections').click()
        await expect(page.locator('[data-testid^="connection-row-"]').filter({ hasText: 'calls' }).first()).toContainText('written in the outage 0')
        await page.getByTestId('nav-menu').click()
        await page.getByTestId('nav-dependencies').click()
        await expect(page.getByTestId('focus-picker-trigger')).toBeVisible()
        await page.getByTestId('focus-picker-trigger').click()
        await page.getByTestId('focus-picker-search').fill('written in the outage 0')
        await page.getByTestId(`focus-picker-option-${objects[0]}`).click()
        await expect(page.getByRole('button', { name: /^written in the outage 1/ })).toBeVisible()
        await shot(page, info, page === stays ? '3-dependencies-followed' : '4-dependencies-fresh')
      }
    })
  }
})
