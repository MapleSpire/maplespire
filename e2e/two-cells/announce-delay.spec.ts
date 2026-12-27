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
 * HOW LONG AN OPEN TAB TAKES TO LEARN THAT THE DEFAULT VERSION MOVED,
 * while people keep working in it.
 *
 * Several tabs follow the `current` alias: some create objects without a
 * pause, others keep typing into one field each. One more tab was opened on
 * the version being left BY NAME, and keeps typing too. The default then moves
 * to a copy, by the API, and each tab is watched from the outside:
 *
 *  - on its sync sockets (frames as Chromium saw them, in the order it saw
 *    them): the announcement on the socket bound to the version left, the
 *    binding of the next socket, and every frame the page SENT on a socket bound
 *    to the version left after it learned;
 *  - on its header, which names the version it shows (`<label> · default`);
 *  - in what each version's read model holds once everything has settled.
 *
 * Times are milliseconds after the answer to the PUT, read by this process.
 * `ANNOUNCE_EXPECT=drain` runs the same thing against a web image built
 * before the announcement existed: those tabs must still follow, through the 6 s cut.
 *
 * ## Running it
 *
 * The stack of `default-version.spec.ts` (its header), then:
 *
 *   TWO_CELLS_PROJECT=… TWO_CELLS_URL=… TWO_CELLS_PASSWORD=… \
 *   ANNOUNCE_CELLS=two|one ANNOUNCE_EXPECT=announce|drain \
 *   ANNOUNCE_ROUNDS=3 ANNOUNCE_CREATORS=4 ANNOUNCE_EDITORS=3 \
 *   npx playwright test -c playwright.two-cells.config.ts announce-delay
 *
 * Each round prints one `rc9.round` JSON line: the measure record is built
 * from those lines.
 */

import { execFileSync } from 'node:child_process'
import { decode } from 'cbor-x'
import { expect, test, type Browser, type BrowserContext, type Page, type WebSocket } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'
import { offeredForReview, settled } from './reviewOffer.ts'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const EXPECT: 'announce' | 'drain' = process.env.ANNOUNCE_EXPECT === 'drain' ? 'drain' : 'announce'
const CELLS: 'one' | 'two' = process.env.ANNOUNCE_CELLS === 'one' ? 'one' : 'two'
// Bounded (server/src/envNumber.ts): a blank keeps the default, never 0 tabs.
const ROUNDS = envNumber('ANNOUNCE_ROUNDS', { fallback: 3, minimum: 1, maximum: 100, integer: true })
const CREATORS = envNumber('ANNOUNCE_CREATORS', { fallback: 4, minimum: 1, maximum: 40, integer: true })
const EDITORS = envNumber('ANNOUNCE_EDITORS', { fallback: 3, minimum: 2, maximum: 40, integer: true })
/** Not derived from the server's 6 s, for the reason default-version.spec.ts gives. */
const FOLLOW_TIMEOUT_MS = 45_000
/** How long the tabs keep working after every one of them has followed. */
const WORK_AFTER_MS = 4_000

interface Version { id: string; label: string }
interface Landscape { id: string; defaultVersionId: string; versions: Version[] }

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
  expect(link, 'the confirmation mail must carry a link').toBeTruthy()
  await page.goto(link!)
  await page.getByTestId('legal-acceptance').check()
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
  await page.waitForURL(/\/app(\/|$)/, { timeout: 60_000 })
}

/** One page's sync sockets, as Chromium reported them, in one sequence. */
interface Wire {
  seq: number
  /** Per socket: the version its binding named, or null before the frame. */
  sockets: Map<WebSocket, { bound: string | null }>
  events: { seq: number; at: number; kind: 'binding' | 'announce' | 'sent' | 'closed'; versionId: string | null }[]
}

function watchWire(page: Page): Wire {
  const wire: Wire = { seq: 0, sockets: new Map(), events: [] }
  page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith('/automerge')) return
    const state = { bound: null as string | null }
    wire.sockets.set(socket, state)
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string') return
      let message: { type?: string; versionId?: string } | null
      try { message = decode(payload) as { type?: string; versionId?: string } | null } catch { return }
      if (message?.type === 'maplespire.workspace-binding' && message.versionId) {
        state.bound = message.versionId
        wire.events.push({ seq: ++wire.seq, at: Date.now(), kind: 'binding', versionId: message.versionId })
      } else if (message?.type === 'maplespire.workspace-repointed') {
        wire.events.push({ seq: ++wire.seq, at: Date.now(), kind: 'announce', versionId: state.bound })
      }
    })
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string') return
      wire.events.push({ seq: ++wire.seq, at: Date.now(), kind: 'sent', versionId: state.bound })
    })
    socket.on('close', () => {
      wire.events.push({ seq: ++wire.seq, at: Date.now(), kind: 'closed', versionId: state.bound })
    })
  })
  return wire
}

/** Every text the header showed, with the time, from inside the page. */
const HEADER_WATCH = `(() => {
  const seen = []
  window.__rc9Header = seen
  let last = null
  const look = () => {
    const el = document.querySelector('[data-testid="nav-menu"]')
    const text = el ? el.textContent : null
    if (text !== last) { last = text; seen.push([Date.now(), text]) }
  }
  new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true })
  window.__rc9Alive = true
})()`

async function landscapes(page: Page): Promise<Landscape[]> {
  const response = await page.request.get('/api/landscapes')
  expect(response.ok(), `GET /api/landscapes -> ${response.status()}`).toBe(true)
  const body = (await response.json()) as Landscape[] | { landscapes: Landscape[] }
  return Array.isArray(body) ? body : body.landscapes
}

const objectsUrl = (landscapeId: string, versionId: string): string =>
  `/app/landscape/${encodeURIComponent(landscapeId)}/version/${encodeURIComponent(versionId)}/model`

async function synced(page: Page): Promise<void> {
  await expect(page.getByTestId('ws-sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
}

async function openObjects(page: Page, landscapeId: string, versionId = 'current'): Promise<void> {
  await page.goto(objectsUrl(landscapeId, versionId))
  await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
  await synced(page)
}

const rowIds = (page: Page): Promise<string[]> =>
  page.locator('[data-testid^="mo-row-"]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-testid')!)
      .filter((id) => !/^mo-row-(menu|delete)-/.test(id))
      .map((id) => id.slice('mo-row-'.length)))

/** Every object id of one version, from its read model. */
async function objectIds(page: Page, landscapeId: string, versionId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let after: string | null = null
  for (;;) {
    const query = new URLSearchParams({ landscapeId, versionId, limit: '500' })
    if (after) query.set('after', after)
    const response = await page.request.get(`/api/model/cache/objects?${query.toString()}`)
    expect(response.ok(), `objects of ${versionId} -> ${response.status()}`).toBe(true)
    const body = (await response.json()) as { items: { id: string; name: string }[]; nextCursor: string | null }
    for (const item of body.items) out.set(item.id, item.name)
    if (!body.nextCursor) return out
    after = body.nextCursor
  }
}

/** Polled until two reads 3 s apart agree: projections land a moment late. */
async function settledIds(page: Page, landscapeId: string, versionId: string): Promise<Map<string, string>> {
  let previous = ''
  let current = new Map<string, string>()
  await expect.poll(async () => {
    current = await objectIds(page, landscapeId, versionId)
    const key = JSON.stringify([...current.entries()].sort())
    const same = key === previous
    previous = key
    return same
  }, { timeout: 120_000, intervals: [3_000] }).toBe(true)
  return current
}

interface Writer {
  page: Page
  wire: Wire
  role: 'creator' | 'editor' | 'pinned'
  /** Creator: time of each complete click pair. Editor: time and value of each fill. */
  writes: { at: number; value?: string }[]
  failures: number
  objectId?: string
}

async function creatorLoop(writer: Writer, stop: { now: boolean }): Promise<void> {
  const { page } = writer
  while (!stop.now) {
    const at = Date.now()
    try {
      const before = new Set(await rowIds(page))
      await page.getByTestId('mo-add-object').click({ timeout: 5_000 })
      await page.getByTestId('mo-add-system').click({ timeout: 5_000 })
      const write: { at: number; value?: string } = { at }
      writer.writes.push(write)
      // Which object that click made, when the list shows it soon enough; a
      // click whose row never shows is still counted, by the totals below.
      await expect.poll(async () => (write.value = (await rowIds(page)).find((id) => !before.has(id))),
        { timeout: 3_000, intervals: [50] }).toBeTruthy().catch(() => undefined)
    } catch {
      writer.failures += 1
      await page.keyboard.press('Escape').catch(() => undefined)
    }
    await page.waitForTimeout(100)
  }
}

async function editorLoop(writer: Writer, tag: string, stop: { now: boolean }): Promise<void> {
  const { page } = writer
  let n = 0
  while (!stop.now) {
    const value = `${tag}-${++n}`
    const at = Date.now()
    try {
      const field = page.getByTestId('object-name')
      if (!(await field.isVisible())) {
        // The row is found by what this loop typed last, which is its name now.
        await page.getByTestId('mo-search').fill(tag, { timeout: 5_000 })
        await page.getByTestId(`mo-row-${writer.objectId}`).click({ timeout: 5_000 })
      }
      await field.fill(value, { timeout: 5_000 })
      writer.writes.push({ at, value })
    } catch {
      writer.failures += 1
    }
    await page.waitForTimeout(150)
  }
}

const median = (values: number[]): number | null => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

test.describe(`announcement delay (${CELLS} API server(s), expecting ${EXPECT})`, () => {
  let session: Awaited<ReturnType<BrowserContext['storageState']>>

  test.beforeAll(async ({ browser }) => {
    expect(PROJECT, 'set TWO_CELLS_PROJECT to the Compose project of your own stack').not.toBe('')
    expect(PROJECT, 'the live install is never a test bench').not.toBe('maplespire-demo')
    expect(PASSWORD.length, 'set TWO_CELLS_PASSWORD (12 characters or more)').toBeGreaterThanOrEqual(12)
    const context = await browser.newContext()
    const page = await context.newPage()
    await signUp(page, `rc9-${Date.now().toString(36)}@two-cells.example.com`)
    session = await context.storageState()
    await context.close()
  })

  const newTab = async (browser: Browser): Promise<Page> => {
    const context = await browser.newContext({ storageState: session })
    await context.addInitScript(HEADER_WATCH)
    return context.newPage()
  }

  for (let round = 1; round <= ROUNDS; round += 1) {
    test(`round ${round}`, async ({ browser }, info) => {
      test.setTimeout(600_000)
      const admin = await newTab(browser)
      await admin.goto('/app')
      const [landscape] = await landscapes(admin)
      const vOld = landscape.defaultVersionId
      await openObjects(admin, landscape.id)
      // One object per editor and one for the pinned tab, plus a connection
      // for the Model Connections check, all in the version about to be left.
      // By the API and by name: earlier rounds leave many « New system » rows,
      // and the list does not render them all.
      const owned: string[] = []
      const ownedNames: string[] = []
      for (let i = 0; i <= EDITORS; i += 1) {
        const name = `owned-r${round}-${i}-${Date.now().toString(36)}`
        const made = await admin.request.post('/api/ai/tools/create_model_object', {
          data: { landscapeId: landscape.id, versionId: vOld, input: { type: 'system', name } },
        })
        expect(made.ok(), `create_model_object -> ${made.status()}`).toBe(true)
        let id: string | undefined
        await expect.poll(async () => (id = [...(await objectIds(admin, landscape.id, vOld)).entries()]
          .find(([, shown]) => shown === name)?.[0]), { timeout: 60_000 }).toBeTruthy()
        owned.push(id!)
        ownedNames.push(name)
      }
      const connected = await admin.request.post('/api/ai/tools/create_connection', {
        data: { landscapeId: landscape.id, versionId: vOld, input: { fromId: owned[0], toId: owned[1], label: `calls-${round}` } },
      })
      expect(connected.ok(), `connection -> ${connected.status()}`).toBe(true)
      const label = `${process.env.ANNOUNCE_LABEL ?? 'rc9'}-${EXPECT}-${CELLS}-r${round}-${Date.now().toString(36)}`
      const forked = await admin.request.post(`/api/landscapes/${landscape.id}/versions`, {
        data: { label, forkFromVersionId: vOld },
      })
      expect(forked.ok(), `fork -> ${forked.status()}`).toBe(true)
      const vNew = ((await forked.json()) as { version: Version }).version.id
      const before = await settledIds(admin, landscape.id, vOld)

      const writers: Writer[] = []
      for (let i = 0; i < CREATORS; i += 1) {
        const page = await newTab(browser)
        const wire = watchWire(page)
        await openObjects(page, landscape.id)
        writers.push({ page, wire, role: 'creator', writes: [], failures: 0 })
      }
      for (let i = 0; i < EDITORS; i += 1) {
        const page = await newTab(browser)
        const wire = watchWire(page)
        await openObjects(page, landscape.id)
        await page.getByTestId('mo-search').fill(ownedNames[i])
        await page.getByTestId(`mo-row-${owned[i]}`).click()
        await expect(page.getByTestId('object-name')).toBeVisible()
        writers.push({ page, wire, role: 'editor', writes: [], failures: 0, objectId: owned[i] })
      }
      const pinnedPage = await newTab(browser)
      const pinnedWire = watchWire(pinnedPage)
      await openObjects(pinnedPage, landscape.id, vOld)
      await pinnedPage.getByTestId('mo-search').fill(ownedNames[EDITORS])
      await pinnedPage.getByTestId(`mo-row-${owned[EDITORS]}`).click()
      await expect(pinnedPage.getByTestId('object-name')).toBeVisible()
      const pinned: Writer = { page: pinnedPage, wire: pinnedWire, role: 'pinned', writes: [], failures: 0, objectId: owned[EDITORS] }
      writers.push(pinned)

      const stop = { now: false }
      const loops = writers.map((writer, i) => writer.role === 'creator'
        ? creatorLoop(writer, stop)
        : editorLoop(writer, `r${round}-${writer.role}-${i}`, stop))
      await admin.waitForTimeout(3_000)

      const askedAt = Date.now()
      const put = await admin.request.put(`/api/landscapes/${landscape.id}/default-version`, { data: { versionId: vNew } })
      const answeredAt = Date.now()
      expect(put.status()).toBe(200)

      const followers = writers.filter((writer) => writer.role !== 'pinned')
      const named = (page: Page) => page.evaluate((text) =>
        ((window as unknown as { __rc9Header?: [number, string | null][] }).__rc9Header ?? [])
          .find(([, shown]) => (shown ?? '').includes(text))?.[0] ?? null, `${label} · default`)
      await expect.poll(async () => (await Promise.all(followers.map((writer) => named(writer.page)))).every(Boolean),
        { timeout: FOLLOW_TIMEOUT_MS }).toBe(true).catch(() => undefined)
      await admin.waitForTimeout(WORK_AFTER_MS)
      stop.now = true
      await Promise.all(loops)
      for (const writer of writers) await settled(writer.page).catch(() => undefined)
      const editorWriters = writers.filter((writer) => writer.role === 'editor')
      const reviews: { review: boolean; offered: boolean }[] = []
      for (const writer of editorWriters) reviews.push(await offeredForReview(writer.page, writer.writes.at(-1)?.value ?? null))

      // ---- what each tab saw
      const perTab: {
        role: Writer['role']; announceMs: number | null; announceAfterAskMs: number | null
        boundToNewMs: number | null; oldSocketClosedMs: number | null; namedMs: number | null
        sentToOldAfterLearning: number | null; learnedAt: number | null
        writes: number; failures: number; neverReloaded: boolean
      }[] = []
      for (const writer of followers) {
        const events = writer.wire.events
        const announce = events.find((event) => event.kind === 'announce' && event.at >= askedAt && event.versionId === vOld) ?? null
        const bindNew = events.find((event) => event.kind === 'binding' && event.at >= askedAt && event.versionId === vNew) ?? null
        const oldClosed = events.find((event) => event.kind === 'closed' && event.at >= askedAt && event.versionId === vOld) ?? null
        // The moment the tab knew. A current client knows on the announcement.
        // A previous client RECEIVES that frame but cannot read it (its adapter
        // has no case for it): it knows when its socket is cut, else on the
        // next binding.
        const learned = EXPECT === 'announce' ? announce ?? bindNew : oldClosed ?? bindNew
        const sentToOldAfter = learned
          ? events.filter((event) => event.kind === 'sent' && event.seq > learned.seq && event.versionId === vOld).length
          : null
        const namedAt = await named(writer.page)
        perTab.push({
          role: writer.role,
          announceMs: announce ? announce.at - answeredAt : null,
          announceAfterAskMs: announce ? announce.at - askedAt : null,
          boundToNewMs: bindNew ? bindNew.at - answeredAt : null,
          oldSocketClosedMs: oldClosed ? oldClosed.at - answeredAt : null,
          namedMs: namedAt ? namedAt - answeredAt : null,
          sentToOldAfterLearning: sentToOldAfter,
          learnedAt: learned?.at ?? null,
          writes: writer.writes.length,
          failures: writer.failures,
          neverReloaded: await writer.page.evaluate(() => (window as unknown as { __rc9Alive?: boolean }).__rc9Alive === true),
        })
      }

      // ---- what each version holds
      const inOld = await settledIds(admin, landscape.id, vOld)
      const inNew = await settledIds(admin, landscape.id, vNew)
      const createdOld = [...inOld.keys()].filter((id) => !before.has(id))
      const createdNew = [...inNew.keys()].filter((id) => !before.has(id))
      const created = new Set([...createdOld, ...createdNew])
      const creators = writers.filter((writer) => writer.role === 'creator')
      const clicks = creators.reduce((sum, writer) => sum + writer.writes.length, 0)
      // Clicked after the tab learned, and found only in the version left.
      const createdAfterLearning = creators.flatMap((writer, i) => writer.writes
        .filter((write) => perTab[i].learnedAt !== null && write.at > perTab[i].learnedAt!))
      const afterLearningInOldOnly = createdAfterLearning
        .filter((write) => write.value && inOld.has(write.value) && !inNew.has(write.value)).length
      const unidentified = creators.reduce((sum, writer) => sum + writer.writes.filter((write) => !write.value).length, 0)

      const editors = editorWriters.map((writer, i) => {
        const tab = perTab[CREATORS + i]
        const last = writer.writes.at(-1)?.value ?? null
        const oldValue = inOld.get(writer.objectId!) ?? null
        const typedAtOld = writer.writes.find((write) => write.value === oldValue)?.at ?? null
        const lastInNew = last !== null && inNew.get(writer.objectId!) === last
        return {
          lastTyped: last,
          inNew: inNew.get(writer.objectId!) ?? null,
          inOld: oldValue,
          lastInNew,
          // In the new version, or offered to its author there.
          heldForReview: reviews[i].review,
          lastKept: lastInNew || reviews[i].offered,
          // A value typed AFTER the tab learned must never be the old version's.
          oldValueTypedAfterLearning: typedAtOld !== null && tab.learnedAt !== null && typedAtOld > tab.learnedAt,
        }
      })
      const pinnedLast = pinned.writes.at(-1)?.value ?? null
      const pinnedEvents = pinned.wire.events.filter((event) => event.at >= askedAt)
      const pinnedSaid = await pinned.page.getByTestId('nav-menu').innerText()
      const pinnedResult = {
        writes: pinned.writes.length,
        lastInOld: pinnedLast !== null && inOld.get(pinned.objectId!) === pinnedLast,
        anyInNew: (inNew.get(pinned.objectId!) ?? '').startsWith(`r${round}-pinned`),
        announcementsReceived: pinnedEvents.filter((event) => event.kind === 'announce').length,
        boundAfter: pinnedEvents.filter((event) => event.kind === 'binding').map((event) => event.versionId),
        calledDefault: / · default\b/.test(pinnedSaid),
      }

      // ---- the three views of the whole model, and the canvas, in a tab that followed
      const viewer = followers[0].page
      const lateObject = createdNew.find((id) => !inOld.has(id)) ?? null
      await viewer.getByTestId('nav-menu').click()
      await viewer.getByTestId('nav-connections').click()
      await expect(viewer.locator('[data-testid^="connection-row-"]').filter({ hasText: `calls-${round}` }).first()).toBeVisible({ timeout: 60_000 })
      await viewer.getByTestId('nav-menu').click()
      await viewer.getByTestId('nav-dependencies').click()
      await expect(viewer.getByTestId('focus-picker-trigger')).toBeVisible({ timeout: 60_000 })
      await viewer.getByTestId('focus-picker-trigger').click()
      const editorName = inNew.get(owned[0])!
      await viewer.getByTestId('focus-picker-search').fill(editorName)
      await expect(viewer.getByTestId(`focus-picker-option-${owned[0]}`)).toBeVisible({ timeout: 60_000 })
      await viewer.keyboard.press('Escape')
      await viewer.screenshot({ path: info.outputPath('dependencies.png') })
      await openObjects(viewer, landscape.id)
      // The name typed last, after the change, as Model Objects lists it.
      await viewer.getByTestId('mo-search').fill(editorName)
      await expect(viewer.getByTestId(`mo-row-${owned[0]}`)).toContainText(editorName, { timeout: 60_000 })
      await expect(viewer.getByTestId('nav-menu')).toContainText(`${label} · default`)
      await viewer.screenshot({ path: info.outputPath('model-objects.png') })
      // The canvas has no sync badge: its header and its model tree are read.
      await viewer.goto(`/app/landscape/${encodeURIComponent(landscape.id)}/version/current`)
      await expect(viewer.getByTestId('nav-menu')).toContainText(`${label} · default`, { timeout: 60_000 })
      await expect(viewer.getByRole('treeitem').first()).toBeVisible({ timeout: 60_000 })
      await viewer.screenshot({ path: info.outputPath('canvas.png') })

      const learnMs = perTab
        .map((tab) => tab.learnedAt === null ? null : tab.learnedAt - answeredAt)
        .filter((ms): ms is number => ms !== null)
      const record = {
        event: 'rc9.round',
        round, cells: CELLS, expect: EXPECT, vOld, vNew, label,
        putMs: answeredAt - askedAt,
        tabs: perTab.length,
        learnedMedianMs: median(learnMs),
        learnedMaxMs: learnMs.length ? Math.max(...learnMs) : null,
        namedMedianMs: median(perTab.map((tab) => tab.namedMs).filter((ms): ms is number => ms !== null)),
        namedMaxMs: Math.max(...perTab.map((tab) => tab.namedMs ?? Infinity)),
        creations: {
          clicks, found: created.size, lost: clicks - created.size,
          inOldOnly: createdOld.filter((id) => !inNew.has(id)).length, inNew: createdNew.length,
          clickedAfterLearning: createdAfterLearning.length, afterLearningInOldOnly, unidentified,
        },
        editors,
        pinned: pinnedResult,
        perTab,
        lateObjectChecked: lateObject,
      }
      console.log(JSON.stringify(record))
      await info.attach('rc9-round.json', { body: JSON.stringify(record, null, 2), contentType: 'application/json' })

      // ---- the exit criterion
      for (const tab of perTab) {
        if (EXPECT === 'announce') expect(tab.announceMs, 'announced on the open socket').not.toBeNull()
        else expect(tab.announceMs, 'a previous client cannot have parsed it, but it may have received it').toBeDefined()
        expect(tab.boundToNewMs, 'followed to the new version').not.toBeNull()
        expect(tab.namedMs, 'named the new version').not.toBeNull()
        expect(tab.sentToOldAfterLearning, 'nothing sent into the version left after learning').toBe(0)
        expect(tab.neverReloaded).toBe(true)
      }
      if (EXPECT === 'announce') expect(record.learnedMaxMs!).toBeLessThan(3_000)
      expect(record.creations.lost, 'no creation lost').toBe(0)
      expect(record.creations.afterLearningInOldOnly, 'created after learning, kept only by the version left').toBe(0)
      for (const editor of editors) {
        expect(editor.lastKept, `last value typed is in the new version, or offered to its author: ${JSON.stringify(editor)}`).toBe(true)
        expect(editor.oldValueTypedAfterLearning, 'a value typed after learning reached the version left').toBe(false)
      }
      // `calledDefault` is reported only: its header lists versions read before
      // the change, which the announcement does not touch.
      expect(pinnedResult).toMatchObject({ lastInOld: true, anyInNew: false })
      expect(pinnedResult.boundAfter.every((versionId) => versionId === vOld)).toBe(true)
      for (const writer of [...writers, { page: admin }]) await writer.page.context().close()
    })
  }
})
