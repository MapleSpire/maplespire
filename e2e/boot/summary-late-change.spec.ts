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
 * A real browser on a SUMMARY workspace: deletions
 * within a second and a half, ModelMeta's second save being slow: the last ones
 * are made after the pass read the document, and saved before it read its
 * revision. The stack's `AM_SAVE_DEBOUNCE_MS=1500` widens that window. The
 * deleted objects were never edited: the deletion of an edited one also changes
 * its overlay document, whose pass removes the row.
 * Judged on Model Objects, Model Connections, Dependencies and the canvas, for
 * objects on the open diagram and one on none it shows, before and after a
 * server restart.
 *
 * NOT in CI. Start a stack that stays up, then point Playwright at it:
 *   AM_SAVE_DEBOUNCE_MS=1500 node scripts/e2e-summary-visibility.mjs --stack-only --suite=switch-down --arm=fixture
 *   E2E_BOOT_URL=… E2E_SUMMARY_LANDSCAPE=… E2E_SUMMARY_VERSION=… DATABASE_URL=… E2E_SERVER_CONTROL=… \
 *   E2E_SUMMARY_SPEC=summary-late-change.spec.ts \
 *   npx playwright test -c playwright.summary-visibility.config.ts
 * `E2E_LATE_CHANGE_STATE` names a file: written by a run, it lets another one
 * with `E2E_LATE_CHANGE_JUDGE=1` judge the same entities again and write
 * nothing (a workspace an earlier build left false, served by a later one).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type Page, type TestInfo } from '@playwright/test'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const LANDSCAPE = process.env.E2E_SUMMARY_LANDSCAPE ?? ''
const VERSION = process.env.E2E_SUMMARY_VERSION ?? ''
const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''
const STATE = process.env.E2E_LATE_CHANGE_STATE ?? ''
const JUDGE_ONLY = process.env.E2E_LATE_CHANGE_JUDGE === '1'

type Entity = { id: string; name: string }
type Link = { id: string; label: string }
type StoreState = {
  currentDiagramId: string | null
  objects: Entity[]
  connections: (Link & { fromId: string; toId: string })[]
  diagrams: { id: string; objectIds: string[]; layouts?: Record<string, unknown> }[]
  updateObject: (id: string, data: { name: string }) => void
  updateConnection: (id: string, data: { label: string }) => void
  deleteObject: (id: string) => void
  deleteConnection: (id: string) => void
}
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => StoreState; setState: (update: (state: StoreState) => Partial<StoreState>) => void }
}
interface Judged {
  /** The name of every live object starts with it. */
  stamp: string
  /** Under the names the fixture gave them, which others bear too: each is
   * searched by its own, and told by its id or its connections' (`links`). */
  dead: (Entity & { links: string[] })[]
  deadLinks: Link[]
  live: Entity[]
  /** Of `live` and `dead`, the ids no diagram Paul opened holds. */
  outside: string[]
}

async function enter(page: Page, email: string): Promise<void> {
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
  await page.goto(`/app/landscape/${LANDSCAPE}/version/${VERSION}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state?.currentDiagramId && state.objects.length > 0 && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null),
    { timeout: 90_000, message: 'the declared workspace is not running the summary contract: VOID' }).toBe(true)
}

const ready = (page: Page) => expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

/** Opened, and done booting: a page still loading drops what is typed in it. */
const visit = async (page: Page, view: string) => {
  await page.goto(`/app/landscape/${LANDSCAPE}/version/${VERSION}/${view}`, { waitUntil: 'domcontentloaded' })
  await waitForWorkspaceProjected(page, { landscapeId: LANDSCAPE, versionId: VERSION })
  await ready(page)
}
/** Typed, and still there once the list has answered. */
async function search(page: Page, box: string, text: string): Promise<void> {
  await expect(async () => {
    await page.getByTestId(box).fill(text, { timeout: 5_000 })
    await page.waitForTimeout(3_000)
    expect(await page.getByTestId(box).inputValue({ timeout: 1_000 })).toBe(text)
  }).toPass({ timeout: 60_000 })
}
type Found = { id: string; text: string }[]
/** A list, searched as a person does for each of `texts`: its rows. */
async function searched(page: Page, view: string, box: string, row: string, texts: string[]): Promise<Found> {
  await visit(page, view)
  const found = new Map<string, string>()
  for (const text of texts) {
    await search(page, box, text)
    for (const { id, text: line } of await page.locator(`tr[data-testid^="${row}"], div[role="row"][data-testid^="${row}"]`)
      .evaluateAll((rows) => rows.map((element) => ({ id: element.getAttribute('data-testid') ?? '', text: (element as HTMLElement).innerText })))) found.set(id.slice(row.length), line)
  }
  return [...found].map(([id, text]) => ({ id, text }))
}
/** Of `wanted`, those Dependencies offers and resolves as its focus. */
async function focused(page: Page, wanted: Entity[]): Promise<string[]> {
  const found: string[] = []
  for (const { id, name } of wanted) {
    await visit(page, 'dependencies')
    await expect(async () => {
      if (!await page.getByTestId('focus-picker-search').isVisible()) await page.getByTestId('focus-picker-trigger').click({ timeout: 5_000 })
      await search(page, 'focus-picker-search', name)
    }).toPass({ timeout: 90_000 })
    const option = page.getByTestId(`focus-picker-option-${id}`)
    if (!await option.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) continue
    await option.click()
    if (await expect(page.getByTestId('dep-card-focus')).toContainText(name, { timeout: 15_000 }).then(() => true, () => false)) found.push(name)
  }
  return found
}


type Db = { query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }> }
async function connectDb(): Promise<Db & { end(): Promise<void> }> {
  expect(LANDSCAPE && VERSION && process.env.DATABASE_URL, 'E2E_SUMMARY_LANDSCAPE, E2E_SUMMARY_VERSION, DATABASE_URL').toBeTruthy()
  const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => Db & {
    connect(): Promise<void>; end(): Promise<void>
  } }
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL! })
  await db.connect()
  return db
}
const KEY = [LANDSCAPE, VERSION]
const servedNames = async (db: Db, ids: string[]) => (await db.query<Entity>(
  'SELECT id, name FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3) ORDER BY id', [...KEY, ids])).rows
const servedLinks = async (db: Db, ids: string[]) => (await db.query<Link>(
  'SELECT id, label FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3) ORDER BY id', [...KEY, ids])).rows
/** Every `event` on `table` that matches `when` sleeps `seconds`; 0 ends it. */
async function slow(db: Db, table: string, when: string, seconds: number, event: 'UPDATE' | 'INSERT' = 'UPDATE'): Promise<void> {
  await db.query(`DROP TRIGGER IF EXISTS late_change_slow ON ${table}`)
  if (!seconds) return
  await db.query(`CREATE OR REPLACE FUNCTION late_change_slow() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
    IF ${when} THEN PERFORM pg_sleep(${seconds}); END IF; RETURN NEW; END $f$`)
  await db.query(`CREATE TRIGGER late_change_slow BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION late_change_slow()`)
}
const server = async (action: 'stop' | 'start') => expect.poll(
  async () => (await fetch(`${CONTROL}/server/${action}`, { method: 'POST' })).ok, { timeout: 200_000, message: `VOID: server ${action}` }).toBe(true)
const store = (page: Page) => page.evaluate(() => {
  const state = (window as ProbeWindow).__modelStore!.getState()
  return {
    drawn: state.diagrams.find((diagram) => diagram.id === state.currentDiagramId)?.objectIds ?? [],
    objects: state.objects.map(({ id, name }) => ({ id, name })),
    connections: state.connections.map(({ id, label, fromId, toId }) => ({ id, label, fromId, toId })),
  }
})

/** Opened from Model Objects as a person does, then back to the canvas. */
async function open(page: Page, wanted: Entity): Promise<void> {
  if (!await page.getByTestId('nav-model-objects').isVisible().catch(() => false)) await page.getByTestId('nav-menu').click()
  await page.getByTestId('nav-model-objects').click()
  await page.getByTestId('mo-search').fill(wanted.name)
  await page.getByTestId(`mo-row-${wanted.id}`).click()
  await expect.poll(async () => (await store(page)).objects.some(({ id }) => id === wanted.id), { timeout: 30_000, message: 'VOID: the outside object never opened' }).toBe(true)
  await page.goBack()
  await expect(page.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
}
async function judge(browser: Browser, baseURL: string | undefined, testInfo: TestInfo, db: Db, tag: string, when: string, wanted: Judged): Promise<void> {
  const { stamp, dead, deadLinks, live, outside } = wanted
  const cold = await browser.newContext({ baseURL })
  const marie = await cold.newPage()
  await enter(marie, MARIE)
  await ready(marie)
  const shot = (page: string) => testInfo.outputPath(`${tag}-${when}-${page}.png`)
  const canvas = await store(marie)
  await marie.getByTestId('canvas-zoom-fit').click({ timeout: 10_000 }).catch(() => {})
  await marie.waitForTimeout(1_500)
  await marie.screenshot({ path: shot('canvas') })
  const everyone = [...live, ...dead]
  const listed = await searched(marie, 'model', 'mo-search', 'mo-row-', [stamp, ...dead.map(({ name }) => name)])
  await marie.screenshot({ path: shot('objects') })
  const connected = await searched(marie, 'connections', 'connections-search', 'connection-row-', [stamp, ...dead.map(({ name }) => name)])
  await marie.screenshot({ path: shot('connections') })
  const focus = await focused(marie, [...live, ...dead])
  await marie.screenshot({ path: shot('dependencies') })
  await cold.close()
  const rows = await servedNames(db, [...live, ...dead].map(({ id }) => id))
  const links = await servedLinks(db, deadLinks.map(({ id }) => id))
  const onCanvas = canvas.objects.filter(({ id }) => canvas.drawn.includes(id) && everyone.some((wanted) => wanted.id === id)).map(({ name }) => name).sort()
  const seen = {
    served: rows.map(({ name }) => name).sort(), servedLinks: links.map(({ label }) => label),
    listed: [
      ...live.filter(({ id, name }) => listed.some((row) => row.id === id && row.text.includes(name))),
      ...dead.filter(({ id }) => listed.some((row) => row.id === id)),
    ].map(({ name }) => name).sort(),
    connections: [
      ...live.filter(({ name }) => connected.some(({ text }) => text.includes(name))),
      ...dead.filter(({ links }) => connected.some(({ id }) => links.includes(id))),
    ].map(({ name }) => name).sort(),
    connectionRows: connected.length,
    connectionLabels: deadLinks.filter(({ id }) => connected.some((row) => row.id === id)).map(({ label }) => label),
    dependencies: focus.sort(), canvas: onCanvas,
    canvasLinks: canvas.connections.filter(({ id }) => deadLinks.some((link) => link.id === id)).map(({ label }) => label),
  }
  console.log(`${tag} ${when}: ${JSON.stringify({ wanted: { live: live.map(({ name }) => name), dead: dead.map(({ name }) => name), outside }, seen, shots: testInfo.outputDir })}`)
  const alive = live.map(({ name }) => name).sort()
  expect.soft(seen.served, `${when}: served`).toEqual(alive)
  expect.soft(seen.servedLinks, `${when}: deleted connections served`).toEqual([])
  expect.soft(seen.listed, `${when}: Model Objects`).toEqual(alive)
  expect.soft(seen.connections.filter((name) => !alive.includes(name)), `${when}: Model Connections names an object it should not`).toEqual([])
  expect.soft(seen.connectionLabels, `${when}: Model Connections, deleted connections`).toEqual([])
  expect.soft(seen.dependencies, `${when}: Dependencies`).toEqual(alive)
  expect.soft(seen.canvas, `${when}: canvas`).toEqual(live.filter(({ id }) => !outside.includes(id)).map(({ name }) => name).sort())
  expect.soft(seen.canvasLinks, `${when}: canvas, deleted connections`).toEqual([])
}
async function judgeAll(browser: Browser, baseURL: string | undefined, testInfo: TestInfo, db: Db, tag: string, wanted: Judged): Promise<void> {
  // Before anyone else opens the workspace: opening the diagram of an object
  // without tags writes them, and that write alone serves the object again.
  const rows = await servedNames(db, [...wanted.live, ...wanted.dead].map(({ id }) => id))
  const names = rows.map(({ name }) => name).sort()
  console.log(`${tag} unopened: ${JSON.stringify({ served: names, links: (await servedLinks(db, wanted.deadLinks.map(({ id }) => id))).length })}`)
  expect.soft(names, 'unopened: served').toEqual(wanted.live.map(({ name }) => name).sort())
  await judge(browser, baseURL, testInfo, db, tag, 'online', wanted)
  if (!CONTROL) return
  await server('stop')
  await server('start')
  await new Promise((resolve) => setTimeout(resolve, 15_000))
  await judge(browser, baseURL, testInfo, db, tag, 'after-a-restart', wanted)
}
const saved = (tag: string) => `${STATE}.${tag}.json`
function keep(tag: string, wanted: Judged): void { if (STATE) writeFileSync(saved(tag), JSON.stringify(wanted)) }
function kept(tag: string): Judged {
  expect(existsSync(saved(tag)), `VOID: ${saved(tag)}`).toBe(true)
  return JSON.parse(readFileSync(saved(tag), 'utf8')) as Judged
}

test('a deletion saved while another one is being projected is applied (summary)', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(900_000)
  const db = await connectDb()
  try {
    if (JUDGE_ONLY) return await judge(browser, baseURL, testInfo, db, 'late-change', 'judged-again', kept('late-change'))
    const context = await browser.newContext({ baseURL })
    const paul = await context.newPage()
    await enter(paul, PAUL)
    await ready(paul)
    const stamp = `RC57-${Date.now()}`
    const now = await store(paul)
    const untouched = (await db.query<Entity>(
      `SELECT object.id, object.name FROM ro_objects object
        WHERE object.landscape_id = $1 AND object.version_id = $2 AND NOT object.id LIKE 'RC5%'
          AND EXISTS (SELECT 1 FROM ro_connections link WHERE link.landscape_id = $1 AND link.version_id = $2 AND object.id IN (link.from_id, link.to_id))
          AND NOT EXISTS (SELECT 1 FROM read_model_overlay_segments segment
            WHERE segment.landscape_id = $1 AND segment.version_id = $2 AND segment.last_projected_snapshot ? object.id)
        ORDER BY object.id`, KEY)).rows
    const away = untouched.find(({ id }) => !now.objects.some((object) => object.id === id))!
    const linked = now.connections.find(({ fromId, toId }) => now.drawn.includes(fromId) && now.drawn.includes(toId))!
    expect(linked, 'VOID: no connection on the open diagram').toBeTruthy()
    const late = untouched.find(({ id }) => now.drawn.includes(id) && id !== linked.fromId && id !== linked.toId)!
    expect(away && late, 'VOID: no untouched object, on the open diagram or off it').toBeTruthy()
    const linksOf = async (id: string) => (await db.query<{ id: string }>(
      'SELECT id FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND $3 IN (from_id, to_id)', [...KEY, id])).rows.map((row) => row.id)
    const dead = [{ ...late, links: await linksOf(late.id) }, { ...away, links: await linksOf(away.id) }]
    await open(paul, away)
    const live = [{ id: linked.fromId, name: `${stamp} from` }, { id: linked.toId, name: `${stamp} to` }]
    const link: Link = { id: linked.id, label: linked.label ?? linked.id }
    const fillers = [1, 2].map((n) => `${stamp}-filler${n}`)
    await paul.evaluate(({ live, fillers }) => {
      const api = (window as ProbeWindow).__modelStore!
      for (const { id, name } of live) api.getState().updateObject(id, { name })
      api.setState((state) => ({ objects: [...state.objects, ...fillers.map((id) => ({ id, name: id, type: 'system' }) as Entity)] }))
    }, { live, fillers })
    await ready(paul)
    await expect.poll(async () => (await servedNames(db, [...fillers, ...live.map(({ id }) => id)])).filter(({ name }) => name.startsWith(stamp)).length,
      { timeout: 60_000, message: 'VOID: the edits were never served' }).toBe(4)
    const meta = (await db.query<{ id: string }>(
      `SELECT document_id AS id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`, KEY)).rows[0]!.id
    await paul.waitForTimeout(3_000)
    const remove = (what: 'deleteObject' | 'deleteConnection', id: string) => paul.evaluate(
      ({ what, id }) => (window as ProbeWindow).__modelStore!.getState()[what](id), { what, id })
    // The second deletion's save is slow, and the pass that read it waits for
    // it; the last ones' autosave starts and ends within that wait. Nothing is
    // deleted after them: the next published pass applies every deletion the
    // document holds.
    await remove('deleteObject', fillers[0]!)
    await paul.waitForTimeout(400)
    await slow(db, 'automerge_storage', `NEW.key LIKE '${meta}/%' AND clock_timestamp() < '${new Date(Date.now() + 600).toISOString()}'`, 4, 'INSERT')
    await remove('deleteObject', fillers[1]!)
    await paul.waitForTimeout(800)
    await remove('deleteConnection', link.id)
    await remove('deleteObject', late.id)
    await remove('deleteObject', away.id)
    await paul.waitForTimeout(12_000)
    await slow(db, 'automerge_storage', '', 0)
    await ready(paul)
    await expect.poll(async () => (await servedNames(db, fillers)).length, { timeout: 60_000, message: 'VOID: the first deletions were never served' }).toBe(0)
    await paul.waitForTimeout(5_000)
    await context.close()
    const wanted: Judged = { stamp, dead, deadLinks: [link], live, outside: [away.id] }
    keep('late-change', wanted)
    await judgeAll(browser, baseURL, testInfo, db, 'late-change', wanted)
  } finally {
    await db.query('DROP TRIGGER IF EXISTS late_change_slow ON automerge_storage').catch(() => {})
    await db.end()
  }
})
