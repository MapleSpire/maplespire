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
 * An edit seeded from a server copy never loses a field that
 * was already written, and never puts back a colleague's.
 *
 * Bench: `node scripts/e2e-summary-visibility.mjs --suite=seed-written`. Paul
 * works through the AI tools and compacts; Marie is a browser. Cases:
 *  - `x7-pending`: Marie's name is on the server, then compacted out
 *    of the overlay; with a description typed and held, the entity leaves the
 *    store and is selected again from a copy read BEFORE her name.
 *  - `x7-clean`: the same, nothing pending at the second selection.
 *  - `v1`: Marie's name is confirmed by the server, a second field is
 *    journaled and her renderer killed; Paul changes the name and compacts;
 *    she reopens, selects the entity, and her edit is written. NOT fixed and
 *    NOT in the default list: the defect stays open for it.
 *  - `steps`: Marie writes three names in a row, each confirmed; a
 *    second field is journaled and her renderer killed; at the reopening every
 *    copy shows her SECOND name. Her third should stay; it is lost, on develop
 *    alike (measured 23/12/2026, 0 of 6 on both sides): RED, not fixed.
 *  - `m48`: Marie edits the name offline, the default version moves
 *    to a fork; she reopens there with her writes held; Paul changes the
 *    description in the fork and compacts it; she selects the entity.
 *  - `same-sync`, `same-seed`: Marie's name is journaled, never
 *    written, and her renderer killed; she reopens with her writes held, and
 *    once the replay has put the name back Paul changes the SAME field. By the
 *    sync she has the entity selected; by the seed he compacts his change and
 *    she selects it after. The hold is lifted: Paul's name must stay on the
 *    server, hers must be offered once in « Edits to review ».
 *  - `putback-seen`, `putback-frozen`, `putback-lost`, `putback-reread`
 *    (a limit, NOT in the default list): Marie's name is written and
 *    compacted, Paul sets the FIRST name back and compacts; she then edits
 *    another field. `seen`: nothing forced. `frozen`: her tab runs nothing
 *    while he does it. `lost`: the sync messages of that time never reach her,
 *    the socket stays open (no outage does that). `reread`: as `lost`, then
 *    the entity leaves the store and is selected again. The record says what
 *    her list and her panel showed.
 * Verdict: the server's read model holds both people's fields.
 *
 * Two things are forced, because no natural order was found that makes them on
 * demand: the late copy (every read-model answer about the entity is rewritten
 * to the copy captured before the edit) and, in the `x7` cases, the entity's
 * exit from the windowed store.
 *
 * Knobs: `SEED_WRITTEN_TRIALS` (3, at most 5), `SEED_WRITTEN_CASES`.
 */

import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'
import { goOffline, installServerRouting } from './helpers.js'
import { setDefaultVersion } from './repointHelpers.js'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const OBSERVATIONS = process.env.E2E_SEED_WRITTEN_OBSERVATIONS ?? null
const SHOTS = process.env.E2E_SEED_WRITTEN_SHOTS ?? null
const IMAGE = process.env.E2E_SEED_WRITTEN_IMAGE ?? 'unlabelled'
const TRIALS = envNumber('SEED_WRITTEN_TRIALS', { fallback: 3, minimum: 1, maximum: 5, integer: true })
const CASES = (process.env.SEED_WRITTEN_CASES ?? 'x7-pending,x7-clean,steps,m48,same-sync,same-seed').split(',') as Case[]
const WORKSPACES = JSON.parse(process.env.E2E_SEED_WRITTEN_WORKSPACES ?? 'null') as Record<Kind, Forked> | null
/** How long the server gets to show both fields. */
const VERDICT_MS = 30_000

type Kind = 'object' | 'connection'
type Case = 'x7-pending' | 'x7-clean' | 'v1' | 'steps' | 'm48' | 'same-sync' | 'same-seed' | 'putback-seen' | 'putback-frozen' | 'putback-lost' | 'putback-reread'
type Workspace = { landscapeId: string; versionId: string }
type Forked = Workspace & { nextVersionId: string; entities: Array<{ id: string; token: string }> }
type Entity = Record<string, unknown> & { id: string }
type JournalEntry = { id?: string; op?: string; snapshot?: Record<string, unknown>; baseline?: Record<string, unknown>; fieldMarks?: Record<string, unknown> }
type ProbeWindow = Window & {
  __holdWritesAsByHop?: (held: boolean) => void
  __bridgeDebug?: () => { dirtyObj: number; dirtyConn: number; resolvedObjectOverlayHeads: number; resolvedConnectionOverlayHeads: number }
  __modelStore?: {
    getState: () => { objects: Entity[]; connections: Entity[] }
    setState: (patch: Record<string, unknown>) => void
  }
  __seedLifted?: boolean
}

/** The field Marie writes first, the one she types next. */
const FIELDS: Record<Kind, { first: string; testId: string; next: string; nextValue: (stamp: string) => string }> = {
  object: { first: 'name', testId: 'object-name', next: 'shortDescription', nextValue: (stamp) => `typed ${stamp}` },
  connection: { first: 'label', testId: 'connection-label', next: 'type', nextValue: () => 'dashed' },
}

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), image: IMAGE, ...event })}\n`)
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const field = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    field.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await field.fill(email)
    await field.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function aiTool<T>(paul: Page, ws: Workspace, name: string, input: Record<string, unknown>): Promise<T> {
  const response = await paul.request.post(`/api/ai/tools/${name}`, {
    data: { landscapeId: ws.landscapeId, versionId: ws.versionId, input },
    headers: { origin: new URL(paul.url()).origin, 'content-type': 'application/json' },
  })
  const body = await response.text()
  expect(response.ok(), `${name} -> ${response.status()} ${body.slice(0, 300)}`).toBe(true)
  return (JSON.parse(body) as { result: T }).result
}

const queryOf = (ws: Workspace) => new URLSearchParams({ landscapeId: ws.landscapeId, versionId: ws.versionId }).toString()

/** The server's read model (Paul's requests are never intercepted). */
async function onServer(paul: Page, ws: Workspace, kind: Kind, id: string): Promise<Entity | null> {
  const response = await paul.request.get(`/api/model/${kind}/${encodeURIComponent(id)}?${queryOf(ws)}`)
  if (response.status() !== 200) return null
  return ((await response.json()) as Record<string, Entity | undefined>)[kind] ?? null
}

/** Folds the overlay into the base model; `atLeast` 1 refuses an empty fold. */
async function compact(paul: Page, ws: Workspace, atLeast = 1): Promise<void> {
  await expect.poll(async () => {
    const response = await paul.request.post(`/api/model/compact?${queryOf(ws)}`, { headers: { origin: new URL(paul.url()).origin } })
    const body = await response.json().catch(() => null) as { skippedReason?: string; objectsFolded?: number; connectionsFolded?: number } | null
    if (response.status() !== 200 || !body) return -1
    if (body.skippedReason && atLeast > 0) return -1
    return (body.objectsFolded ?? 0) + (body.connectionsFolded ?? 0)
  }, { timeout: 120_000, intervals: [1_000], message: 'VOID: the compaction never folded the overlay' }).toBeGreaterThanOrEqual(atLeast)
}

async function paulCreates(paul: Page, ws: Workspace, kind: Kind, token: string): Promise<string> {
  const make = async (tool: string, input: Record<string, unknown>) =>
    (await aiTool<{ created: { id: string } }>(paul, ws, tool, input)).created.id
  let id: string
  if (kind === 'object') id = await make('create_model_object', { type: 'system', name: `${token} made`, description: 'made by Paul' })
  else {
    const fromId = await make('create_model_object', { type: 'system', name: `${token} from` })
    const toId = await make('create_model_object', { type: 'system', name: `${token} to` })
    id = await make('create_connection', { fromId, toId, label: `${token} made`, description: 'made by Paul' })
  }
  await expect.poll(async () => (await onServer(paul, ws, kind, id))?.description ?? null,
    { timeout: 60_000, message: 'VOID: the creation never reached the read model' }).toBe('made by Paul')
  await compact(paul, ws)
  return id
}

async function paulChanges(paul: Page, ws: Workspace, kind: Kind, id: string, patch: Record<string, string>): Promise<void> {
  await aiTool(paul, ws, kind === 'object' ? 'update_model_object' : 'update_connection', { id, ...patch })
  const [field, value] = Object.entries(patch)[0]!
  await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[field] ?? null,
    { timeout: 60_000, message: `VOID: Paul's ${field} never reached the read model` }).toBe(value)
}

/** The entity-intent journal records for `id`, read raw from IndexedDB. */
async function journalFor(page: Page, id: string): Promise<JournalEntry[]> {
  return page.evaluate(async (target: string) => new Promise<JournalEntry[]>((resolve) => {
    const ns = localStorage.getItem('maplespire:accountNamespace')
    const open = indexedDB.open(ns ? `maplespire-model-index@${ns}` : 'maplespire-model-index')
    open.onerror = () => resolve([])
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('idx', 'readonly')
        const store = tx.objectStore('idx')
        const keys = store.getAllKeys()
        const values = store.getAll()
        tx.oncomplete = () => {
          db.close()
          const found: JournalEntry[] = []
          ;(keys.result as IDBValidKey[]).forEach((key, index) => {
            if (typeof key !== 'string' || !key.includes('entity-intents')) return
            const list = values.result[index]
            if (!Array.isArray(list)) return
            for (const entry of list) if ((entry as JournalEntry)?.id === target) found.push(entry as JournalEntry)
          })
          resolve(found)
        }
        tx.onerror = () => { db.close(); resolve([]) }
      } catch {
        db.close()
        resolve([])
      }
    }
  }), id)
}

/** Holds the tab's writes from the boot on, re-asserted until lifted (the
 *  bridge's start resets the latch, see `replay-keep-both.spec.ts`). */
function installHold(): void {
  const timer = setInterval(() => {
    const w = window as unknown as ProbeWindow
    if (w.__seedLifted) { clearInterval(timer); return }
    w.__holdWritesAsByHop?.(true)
  }, 1)
}

const setHold = (page: Page, held: boolean) => page.evaluate((value) => {
  const w = window as unknown as ProbeWindow
  if (!w.__holdWritesAsByHop) throw new Error('VOID: no __holdWritesAsByHop (not a DEV build)')
  if (!value) w.__seedLifted = true
  w.__holdWritesAsByHop(value)
}, held)

const dirtyCount = (page: Page, kind: Kind) => page.evaluate((k) => {
  const debug = (window as unknown as ProbeWindow).__bridgeDebug?.()
  return debug ? (k === 'object' ? debug.dirtyObj : debug.dirtyConn) : 0
}, kind)

/** The documents an edit is written into, as far as this page has opened them. */
const writeHeads = (page: Page) => page.evaluate(() => {
  const debug = (window as unknown as ProbeWindow).__bridgeDebug?.()
  return Math.min(debug?.resolvedObjectOverlayHeads ?? 0, debug?.resolvedConnectionOverlayHeads ?? 0)
})

const storeHolds = (page: Page, kind: Kind, id: string) => page.evaluate(({ kind, id }) => {
  const state = (window as unknown as ProbeWindow).__modelStore?.getState()
  return ((kind === 'object' ? state?.objects : state?.connections) ?? []).some((entity) => entity.id === id)
}, { kind, id })

const openPage = (page: Page, ws: Workspace, kind: Kind) => page.goto(
  `/app/landscape/${encodeURIComponent(ws.landscapeId)}/version/${encodeURIComponent(ws.versionId)}/${kind === 'object' ? 'model' : 'connections'}`,
  { waitUntil: 'domcontentloaded' },
)

/** Selects the entity in Model Objects / Model Connections by its token. */
async function select(page: Page, kind: Kind, id: string, token: string): Promise<string> {
  const search = page.getByTestId(kind === 'object' ? 'mo-search' : 'connections-search')
  await search.waitFor({ timeout: 120_000 })
  await search.fill(token)
  const row = page.getByTestId(kind === 'object' ? `mo-row-${id}` : `connection-row-${id}`)
  await expect(row).toBeVisible({ timeout: 60_000 })
  // A connection's end objects carry the token too, so only the connection
  // list and an object's own row are down to one.
  const rows = page.locator(`tr[data-testid^="${kind === 'object' ? 'mo-row-' : 'connection-row-'}"]`)
  await expect.poll(() => rows.count(), { timeout: 30_000, message: 'VOID: the search never filtered down to the entity' }).toBe(1)
  await row.click({ force: true })
  const field = page.getByTestId(FIELDS[kind].testId)
  await field.waitFor({ timeout: 20_000 })
  await expect.poll(() => storeHolds(page, kind, id), { timeout: 20_000, message: 'VOID: the selection never seeded the entity' }).toBe(true)
  return field.inputValue()
}

async function typeFirst(page: Page, kind: Kind, value: string): Promise<void> {
  const field = page.getByTestId(FIELDS[kind].testId)
  await field.fill(value)
  await field.press('Tab')
}

async function typeNext(page: Page, kind: Kind, stamp: string): Promise<void> {
  if (kind === 'connection') return page.getByTestId('connection-line-dashed').click()
  const field = page.getByTestId('object-description')
  await field.fill(FIELDS.object.nextValue(stamp))
  await field.press('Tab')
}

/** From now on every read-model answer to this page shows `copy` for its id. */
async function answerLate(page: Page, copy: Entity): Promise<() => number> {
  let rewritten = 0
  const swap = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(swap)
    if (value === null || typeof value !== 'object') return value
    const entity = value as Entity
    if (entity.id === copy.id && ('name' in entity || 'label' in entity)) { rewritten += 1; return { ...entity, ...copy } }
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, swap(inner)]))
  }
  await page.route((url) => url.pathname.startsWith('/api/model/'), async (route) => {
    const response = await route.fetch().catch(() => null)
    if (!response) return route.abort('connectionfailed')
    const body = await response.json().catch(() => null) as unknown
    if (response.status() !== 200 || body === null) return route.fulfill({ response })
    return route.fulfill({ response, json: swap(body) })
  })
  return () => rewritten
}

/** The entity leaves the windowed store, as a window that no longer needs it. */
const dropFromStore = (page: Page, kind: Kind, id: string) => page.evaluate(({ kind, id }) => {
  const store = (window as unknown as ProbeWindow).__modelStore!
  const state = store.getState()
  store.setState(kind === 'object'
    ? { selectedItems: [], objects: state.objects.filter((entity) => entity.id !== id) }
    : { selectedItems: [], connections: state.connections.filter((entity) => entity.id !== id) })
}, { kind, id })

async function crash(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page)
  await Promise.race([cdp.send('Page.crash').catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))])
  await Promise.race([context.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))])
}

type Trial = { paul: Page; ws: Forked; kind: Kind; stamp: string; trial: number; profile: string; baseURL: string; record: Record<string, unknown> }

async function openMarie(t: Trial, held: boolean): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(t.profile, { baseURL: t.baseURL })
  if (held) await context.addInitScript(installHold)
  const page = context.pages()[0] ?? await context.newPage()
  return { context, page }
}

const nextWritten = (t: Trial) => ({ [FIELDS[t.kind].next]: FIELDS[t.kind].nextValue(t.stamp) })

/** Both fields on the server; the last state read goes in the record. */
async function verdict(t: Trial, ws: Workspace, id: string, expected: Record<string, unknown>): Promise<boolean> {
  return expect.poll(async () => {
    const server = await onServer(t.paul, ws, t.kind, id)
    t.record.server = server ? Object.fromEntries(Object.keys(expected).map((field) => [field, server[field] ?? null])) : null
    return Object.entries(expected).every(([field, value]) => server?.[field] === value)
  }, { timeout: VERDICT_MS, intervals: [500] }).toBe(true).then(() => true, () => false)
}

async function x7(t: Trial, pending: boolean): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first, next } = FIELDS[kind]
  const token = `rc17x${Date.now().toString(36)}${t.trial}`
  const id = await paulCreates(paul, ws, kind, token)
  const before = (await onServer(paul, ws, kind, id))!
  const written = `${token} by Marie`
  const { context, page } = await openMarie(t, false)
  try {
    await signIn(page, MARIE)
    await openPage(page, ws, kind)
    expect(await select(page, kind, id, token), 'VOID: the panel shows the entity').toBe(`${token} made`)
    await typeFirst(page, kind, written)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[first], { timeout: 60_000, message: 'VOID: the first edit never reached the server' }).toBe(written)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 20_000 }).toBe(0)
    await compact(paul, ws)
    // The fold reaches the tab as a change of its overlay.
    await page.waitForTimeout(2_000)
    if (pending) {
      await setHold(page, true)
      await typeNext(page, kind, t.stamp)
      await expect.poll(() => dirtyCount(page, kind), { timeout: 10_000, message: 'VOID: the second edit is not pending' }).toBe(1)
    }
    const late = await answerLate(page, before)
    await dropFromStore(page, kind, id)
    expect(await storeHolds(page, kind, id), 'VOID: the entity left the store').toBe(false)
    t.record.shown = await select(page, kind, id, token)
    t.record.lateAnswers = late()
    if (!pending) await typeNext(page, kind, t.stamp)
    else await setHold(page, false)
    // Nothing is written by the lift alone when no write was asked meanwhile.
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[next], { timeout: 60_000, message: 'VOID: the second edit never reached the server' }).toBe(FIELDS[kind].nextValue(t.stamp))
    expect(late(), 'VOID: no late copy was ever answered').toBeGreaterThan(0)
    return await verdict(t, ws, id, { [first]: written, ...nextWritten(t) })
  } finally {
    await context.close().catch(() => undefined)
  }
}

async function putback(t: Trial, how: 'seen' | 'frozen' | 'lost' | 'reread'): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first, next } = FIELDS[kind]
  const token = `rc17p${Date.now().toString(36)}${t.trial}`
  const id = await paulCreates(paul, ws, kind, token)
  const made = `${token} made`
  const written = `${token} by Marie`
  const { context, page } = await openMarie(t, false)
  let losing = false
  let lost = 0
  if (how === 'lost' || how === 'reread') {
    await page.routeWebSocket(() => true, (ws) => {
      const server = ws.connectToServer()
      server.onMessage((message) => { if (losing) lost += 1; else ws.send(message) })
    })
  }
  const inStore = () => page.evaluate(({ kind, id, first }) => {
    const state = (window as unknown as ProbeWindow).__modelStore!.getState()
    const list = (kind === 'object' ? state.objects : state.connections) as unknown as Entity[]
    return list.find((entity) => entity.id === id)?.[first] ?? null
  }, { kind, id, first })
  try {
    await signIn(page, MARIE)
    await openPage(page, ws, kind)
    await select(page, kind, id, token)
    await typeFirst(page, kind, written)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[first], { timeout: 60_000, message: 'VOID: the first edit never reached the server' }).toBe(written)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 20_000 }).toBe(0)
    await compact(paul, ws)
    await page.waitForTimeout(2_000)
    t.record.afterFold = await inStore()
    // Every value her store takes from here on.
    await page.evaluate(({ kind, id, first }) => {
      const w = window as unknown as { __seen: unknown[]; __modelStore: { subscribe: (f: (s: { objects: Entity[]; connections: Entity[] }) => void) => void } }
      w.__seen = []
      w.__modelStore.subscribe((state) => {
        const value = (kind === 'object' ? state.objects : state.connections).find((entity) => entity.id === id)?.[first] ?? null
        if (w.__seen[w.__seen.length - 1] !== value) w.__seen.push(value)
      })
    }, { kind, id, first })
    let frozen: Promise<unknown> = Promise.resolve()
    losing = true
    if (how === 'frozen') {
      // Until Paul is done: a tab whose thread runs nothing, socket open.
      frozen = page.evaluate(() => { const end = Date.now() + 12_000; while (Date.now() < end) { /* frozen */ } })
    }
    const since = Date.now()
    await paulChanges(paul, ws, kind, id, { [first]: made })
    await compact(paul, ws)
    t.record.paulMs = Date.now() - since
    await frozen
    if (how === 'frozen') expect(t.record.paulMs, 'VOID: the tab woke before Paul was done').toBeLessThan(12_000)
    await page.waitForTimeout(4_000)
    losing = false
    if (how === 'lost' || how === 'reread') {
      t.record.lost = lost
      expect(lost, 'VOID: no sync message was lost').toBeGreaterThan(0)
    }
    t.record.row = await page.getByTestId(kind === 'object' ? `mo-row-${id}` : `connection-row-${id}`).innerText().catch(() => null)
    if (how === 'reread') {
      await dropFromStore(page, kind, id)
      expect(await storeHolds(page, kind, id), 'VOID: the entity left the store').toBe(false)
      await select(page, kind, id, token)
    }
    t.record.shown = await page.getByTestId(FIELDS[kind].testId).inputValue()
    await typeNext(page, kind, t.stamp)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[next], { timeout: 60_000, message: 'VOID: the second edit never reached the server' }).toBe(FIELDS[kind].nextValue(t.stamp))
    t.record.seen = await page.evaluate(() => (window as unknown as { __seen: unknown[] }).__seen)
    return await verdict(t, ws, id, { [first]: made, ...nextWritten(t) })
  } finally {
    await context.close().catch(() => undefined)
  }
}

async function v1(t: Trial): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first, next } = FIELDS[kind]
  const token = `rc17v${Date.now().toString(36)}${t.trial}`
  const id = await paulCreates(paul, ws, kind, token)
  const written = `${token} by Marie`
  const theirs = `${token} by Paul`
  const dead = await openMarie(t, false)
  await signIn(dead.page, MARIE)
  await openPage(dead.page, ws, kind)
  await select(dead.page, kind, id, token)
  await typeFirst(dead.page, kind, written)
  await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[first], { timeout: 60_000, message: 'VOID: the first edit never reached the server' }).toBe(written)
  await expect.poll(async () => (await journalFor(dead.page, id)).length, { timeout: 60_000, message: 'VOID: the server never confirmed the first edit' }).toBe(0)
  await setHold(dead.page, true)
  await typeNext(dead.page, kind, t.stamp)
  await expect.poll(async () => (await journalFor(dead.page, id)).some((entry) => entry.op === 'upsert' && entry.snapshot?.[next] === FIELDS[kind].nextValue(t.stamp)),
    { timeout: 15_000, message: 'VOID: the second edit never reached the disk' }).toBe(true)
  const journaled = (await journalFor(dead.page, id)).find((entry) => entry.op === 'upsert')!
  t.record.journal = { baseline: journaled.baseline?.[first] ?? null, snapshot: journaled.snapshot?.[first] ?? null, marks: Object.keys(journaled.fieldMarks ?? {}) }
  await crash(dead.context, dead.page)
  await paulChanges(paul, ws, kind, id, { [first]: theirs })
  await compact(paul, ws)
  const { context, page } = await openMarie(t, true)
  try {
    await openPage(page, ws, kind)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 60_000, message: 'VOID: the replay never put the edit back' }).toBeGreaterThanOrEqual(1)
    t.record.shown = await select(page, kind, id, token)
    await setHold(page, false)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[next], { timeout: 60_000, message: 'VOID: the replayed edit never reached the server' }).toBe(FIELDS[kind].nextValue(t.stamp))
    return await verdict(t, ws, id, { [first]: theirs, ...nextWritten(t) })
  } finally {
    await context.close().catch(() => undefined)
  }
}

async function steps(t: Trial): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first, next } = FIELDS[kind]
  const token = `rc17s${Date.now().toString(36)}${t.trial}`
  const id = await paulCreates(paul, ws, kind, token)
  const names = ['a', 'ab', 'abc'].map((text) => `${token} ${text}`)
  let late: Entity | null = null
  const dead = await openMarie(t, false)
  await signIn(dead.page, MARIE)
  await openPage(dead.page, ws, kind)
  await select(dead.page, kind, id, token)
  for (const name of names) {
    await typeFirst(dead.page, kind, name)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[first], { timeout: 60_000, message: `VOID: « ${name} » never reached the server` }).toBe(name)
    if (name === names[1]) late = await onServer(paul, ws, kind, id)
  }
  expect(late?.[first], 'VOID: the copy at the second name').toBe(names[1])
  await expect.poll(async () => (await journalFor(dead.page, id)).length, { timeout: 60_000, message: 'VOID: the server never confirmed the names' }).toBe(0)
  await compact(paul, ws)
  await dead.page.waitForTimeout(2_000)
  await setHold(dead.page, true)
  await typeNext(dead.page, kind, t.stamp)
  await expect.poll(async () => (await journalFor(dead.page, id)).some((entry) => entry.op === 'upsert' && entry.snapshot?.[next] === FIELDS[kind].nextValue(t.stamp)),
    { timeout: 15_000, message: 'VOID: the second field never reached the disk' }).toBe(true)
  const journaled = (await journalFor(dead.page, id)).find((entry) => entry.op === 'upsert')!
  t.record.journal = { baseline: journaled.baseline?.[first] ?? null, snapshot: journaled.snapshot?.[first] ?? null, marks: Object.keys(journaled.fieldMarks ?? {}) }
  await crash(dead.context, dead.page)
  const { context, page } = await openMarie(t, true)
  try {
    const answered = await answerLate(page, late!)
    await openPage(page, ws, kind)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 60_000, message: 'VOID: the replay never put the edit back' }).toBeGreaterThanOrEqual(1)
    t.record.shown = await select(page, kind, id, token)
    t.record.lateAnswers = answered()
    expect(answered(), 'VOID: no late copy was ever answered').toBeGreaterThan(0)
    await setHold(page, false)
    await expect.poll(async () => (await onServer(paul, ws, kind, id))?.[next], { timeout: 60_000, message: 'VOID: the replayed edit never reached the server' }).toBe(FIELDS[kind].nextValue(t.stamp))
    return await verdict(t, ws, id, { [first]: names[2], ...nextWritten(t) })
  } finally {
    await context.close().catch(() => undefined)
  }
}

async function m48(t: Trial): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first } = FIELDS[kind]
  const { id, token } = ws.entities[t.trial - 1]!
  const v2 = { landscapeId: ws.landscapeId, versionId: ws.nextVersionId }
  const current = { landscapeId: ws.landscapeId, versionId: 'current' }
  const written = `${token} by Marie`
  const theirs = `Paul ${t.stamp}`
  await setDefaultVersion(paul, ws.landscapeId, ws.versionId)
  // The server closes the sockets of a version 6 s after it stops being the default
  // (`REPOINT_RESIDUAL_DRAIN_DELAY_MS`): this change and the previous trial's must
  // not close Marie's while her page opens (measured as a slowdown of the `m48` case).
  await paul.waitForTimeout(7_000)
  await expect.poll(async () => (await onServer(paul, v2, kind, id))?.description ?? null, { timeout: 90_000, message: 'VOID: the fork does not hold the entity' }).toBe('made by Paul')
  // The entity is in no overlay of the new version, whatever the fork copied.
  await compact(paul, v2, 0)
  const old = await openMarie(t, false)
  await installServerRouting(old.page)
  await signIn(old.page, MARIE)
  await openPage(old.page, current, kind)
  await select(old.page, kind, id, token)
  // Offline before they are open, the page can only keep the edit in its journal.
  await expect.poll(() => writeHeads(old.page), { timeout: 20_000, message: 'VOID: the write documents were never opened' }).toBe(1)
  await goOffline(old.page, { live: true })
  await typeFirst(old.page, kind, written)
  await expect.poll(() => dirtyCount(old.page, kind), { timeout: 20_000, message: 'VOID: the offline edit was never written locally' }).toBe(0)
  await expect.poll(async () => (await journalFor(old.page, id)).some((entry) => entry.snapshot?.[first] === written),
    { timeout: 15_000, message: 'VOID: the offline edit is not journaled' }).toBe(true)
  await old.page.waitForTimeout(1_500)
  await old.context.close()
  expect((await onServer(paul, ws, kind, id))?.[first], 'VOID: the offline edit reached the old version').toBe(`${token} made`)
  await setDefaultVersion(paul, ws.landscapeId, ws.nextVersionId)
  const { context, page } = await openMarie(t, true)
  try {
    await openPage(page, current, kind)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 60_000, message: 'VOID: the edit was never carried' }).toBeGreaterThanOrEqual(1)
    await paulChanges(paul, v2, kind, id, { description: theirs })
    await compact(paul, v2)
    await page.waitForTimeout(2_000)
    t.record.shown = await select(page, kind, id, token)
    await setHold(page, false)
    await expect.poll(async () => (await onServer(paul, v2, kind, id))?.[first], { timeout: 60_000, message: 'VOID: the carried edit never reached the new version' }).toBe(written)
    return await verdict(t, v2, id, { [first]: written, description: theirs })
  } finally {
    await context.close().catch(() => undefined)
  }
}

/** Paul changes the replayed field between the replay's plan and its write. */
async function same(t: Trial, by: 'sync' | 'seed'): Promise<boolean> {
  const { paul, ws, kind } = t
  const { first } = FIELDS[kind]
  const token = `rc25${by}${Date.now().toString(36)}${t.trial}`
  const id = await paulCreates(paul, ws, kind, token)
  const written = `${token} by Marie`
  const theirs = `${token} by Paul`
  const dead = await openMarie(t, true)
  await signIn(dead.page, MARIE)
  await openPage(dead.page, ws, kind)
  await select(dead.page, kind, id, token)
  await typeFirst(dead.page, kind, written)
  await expect.poll(async () => JSON.stringify(await journalFor(dead.page, id)).includes(written),
    { timeout: 15_000, message: 'VOID: the edit never reached the disk' }).toBe(true)
  await crash(dead.context, dead.page)
  expect((await onServer(paul, ws, kind, id))?.[first], 'VOID: the edit reached the server before the crash').toBe(`${token} made`)
  const { context, page } = await openMarie(t, true)
  try {
    await openPage(page, ws, kind)
    await expect.poll(() => dirtyCount(page, kind), { timeout: 60_000, message: 'VOID: the replay never put the edit back' }).toBe(1)
    if (by === 'sync') t.record.shown = await select(page, kind, id, token)
    // The description, which Marie never touched, shows his change reached her tab.
    const description = `Paul ${t.stamp}`
    await paulChanges(paul, ws, kind, id, { [first]: theirs, description })
    const inTab = () => page.evaluate(({ kind, id }) => {
      const state = (window as unknown as ProbeWindow).__modelStore?.getState()
      return ((kind === 'object' ? state?.objects : state?.connections) ?? []).find((entity) => entity.id === id)?.description ?? null
    }, { kind, id })
    if (by === 'seed') {
      // Whether the fold reached her tab is not readable from here: a client
      // built without the seed's `meet` is the control, and must fail.
      await compact(paul, ws)
      await page.waitForTimeout(4_000)
    } else await expect.poll(inTab, { timeout: 60_000, message: 'VOID: Paul\'s change never reached her tab' }).toBe(description)
    if (by === 'seed') t.record.shown = await select(page, kind, id, token)
    expect(await dirtyCount(page, kind), 'VOID: the edit no longer waits').toBe(1)
    expect((await onServer(paul, ws, kind, id))?.[first], 'VOID: written while held').toBe(theirs)
    await setHold(page, false)
    const badge = page.getByTestId('ws-sync-status')
    await expect.poll(() => dirtyCount(page, kind), { timeout: 30_000 }).toBe(0)
    await expect(badge).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 60_000 }).catch(() => undefined)
    // An overwrite, or a second row, would come after.
    await page.waitForTimeout(8_000)
    t.record.badge = await badge.getAttribute('data-status')
    t.record.field = await page.getByTestId(FIELDS[kind].testId).inputValue().catch(() => null)
    t.record.list = await page.getByTestId(kind === 'object' ? `mo-row-${id}` : `connection-row-${id}`).innerText().catch(() => null)
    let offered: string[] = []
    if (t.record.badge === 'review') {
      await badge.click()
      await page.getByTestId('epoch-overrides-panel').waitFor({ timeout: 20_000 })
      offered = await page.locator('[data-testid^="override-yours-"]')
        .evaluateAll((spans) => spans.map((span) => span.getAttribute('title') ?? span.textContent ?? ''))
    }
    t.record.offered = offered
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${IMAGE}-${kind}-same-${by}-${t.trial}.png`) })
    // Another person, a browser that never saw any of it.
    await openPage(paul, ws, kind)
    t.record.cold = await select(paul, kind, id, token)
    const kept = await verdict(t, ws, id, { [first]: theirs })
    return kept && t.record.badge === 'review' && offered.length === 1 && offered[0]!.includes(written)
      && t.record.field === theirs && String(t.record.list).includes(theirs) && t.record.cold === theirs
  } finally {
    await context.close().catch(() => undefined)
  }
}

test.describe('the seed keeps written fields and a colleague\'s', () => {
  test.skip(!WORKSPACES, 'E2E_SEED_WRITTEN_WORKSPACES is not set (see the header)')

  for (const kind of ['object', 'connection'] as const) {
    // One landscape per kind: the kinds may run in parallel, the cases of one
    // kind move its default version and compact it, so they do not.
    test.describe(kind, () => {
      test.describe.configure({ mode: 'default' })
      for (const scenario of CASES) {
        test(`${kind}, ${scenario}`, async ({ browser, baseURL }) => {
          test.setTimeout(TRIALS * 240_000)
          const ws = WORKSPACES![kind]
          const paulContext = await browser.newContext({ baseURL })
          const paul = await paulContext.newPage()
          const outcomes: boolean[] = []
          try {
            await signIn(paul, PAUL)
            for (let trial = 1; trial <= TRIALS; trial++) {
              const record: Record<string, unknown> = { kind, case: scenario, trial }
              const profile = mkdtempSync(path.join(tmpdir(), 'maplespire-rc17-'))
              const t: Trial = { paul, ws, kind, trial, profile, baseURL: baseURL!, record, stamp: `${IMAGE}-${scenario}-${trial}-${Date.now().toString(36)}` }
              const started = Date.now()
              try {
                const kept = scenario.startsWith('putback-') ? await putback(t, scenario.slice(8) as 'seen' | 'frozen' | 'lost' | 'reread')
                  : scenario === 'same-sync' || scenario === 'same-seed' ? await same(t, scenario === 'same-seed' ? 'seed' : 'sync')
                  : scenario === 'v1' ? await v1(t) : scenario === 'steps' ? await steps(t) : scenario === 'm48' ? await m48(t) : await x7(t, scenario === 'x7-pending')
                record.pass = kept
                outcomes.push(kept)
              } catch (error) {
                record.void = String(error).slice(0, 500)
                throw error
              } finally {
                record.ms = Date.now() - started
                observe(record)
                try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* left in tmp */ }
              }
            }
          } finally {
            await paulContext.close().catch(() => undefined)
          }
          expect(outcomes.filter((ok) => !ok).length, `trials that lost a field, of ${outcomes.length} (see the observations)`).toBe(0)
        })
      }
    })
  }
})
