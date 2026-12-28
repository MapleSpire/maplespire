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
 * A real browser on a SUMMARY workspace: objects deleted then undone
 * are served again, with their connections, to a cold profile (Model Objects,
 * Model Connections, Dependencies, the canvas) and in the read model, and one
 * left deleted is on none of these pages, before and after a server restart.
 * Six undone objects are on the open diagram, one is on none it shows.
 *
 * NOT in CI. Start a stack that stays up, then point Playwright at it:
 *   node scripts/e2e-summary-visibility.mjs --stack-only --arm=fixture
 *   E2E_BOOT_URL=… E2E_SUMMARY_LANDSCAPE=… E2E_SUMMARY_VERSION=… DATABASE_URL=… \
 *   E2E_SUMMARY_SPEC=summary-delete-undone.spec.ts \
 *   npx playwright test -c playwright.summary-visibility.config.ts
 * `E2E_SERVER_CONTROL`, when set, adds the restart.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const LANDSCAPE = process.env.E2E_SUMMARY_LANDSCAPE ?? ''
const VERSION = process.env.E2E_SUMMARY_VERSION ?? ''
const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''

type Entity = { id: string; name: string }
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => {
    currentDiagramId: string | null
    objects: Entity[]
    diagrams: { id: string; objectIds: string[] }[]
    updateObject: (id: string, data: { name: string }) => void
    deleteObject: (id: string) => void
  } }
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
const names = (page: Page) => page.evaluate(() => (window as ProbeWindow).__modelStore!.getState().objects.map(({ id, name }) => ({ id, name })))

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
/** The Model Objects page, searched as a person does. */
async function searched(page: Page, text: string): Promise<string[]> {
  await visit(page, 'model')
  await search(page, 'mo-search', text)
  return page.locator('tr[data-testid^="mo-row-"]').allInnerTexts()
}
/** Of `wanted`, those whose name a row of Model Connections shows. */
async function connected(page: Page, wanted: string[]): Promise<string[]> {
  await visit(page, 'connections')
  const found: string[] = []
  for (const name of wanted) {
    await search(page, 'connections-search', name)
    if ((await page.locator('[data-testid^="connection-row-"]').allInnerTexts()).some((text) => text.includes(name))) found.push(name)
  }
  return found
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

test('objects deleted then undone are served again, one left deleted is not (summary)', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(1_500_000)
  expect(LANDSCAPE && VERSION && process.env.DATABASE_URL, 'E2E_SUMMARY_LANDSCAPE, E2E_SUMMARY_VERSION, DATABASE_URL').toBeTruthy()
  const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => {
    connect(): Promise<void>; end(): Promise<void>
    query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
  } }
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL! })
  await db.connect()
  const rows = async (ids: string[]) => (await db.query<{ id: string }>(
    'SELECT id FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3)', [LANDSCAPE, VERSION, ids])).rows.map((row) => row.id)
  try {
    const context = await browser.newContext({ baseURL })
    const paul = await context.newPage()
    await enter(paul, PAUL)
    await ready(paul)
    const stamp = `RC56-${Date.now()}`
    const drawn = await paul.evaluate(() => {
      const state = (window as ProbeWindow).__modelStore!.getState()
      return state.diagrams.find((diagram) => diagram.id === state.currentDiagramId)!.objectIds
    })
    expect(drawn.length, 'VOID: too few objects on the landing diagram').toBeGreaterThanOrEqual(7)
    // An object the open diagram does not hold, opened from Model Objects as a
    // person does, then edited from the canvas.
    const outside = (await db.query<Entity>(
      `SELECT object.id, object.name FROM ro_objects object
        WHERE object.landscape_id = $1 AND object.version_id = $2 AND NOT object.id = ANY($3) AND object.parent_id IS NULL
          AND EXISTS (SELECT 1 FROM ro_connections c WHERE c.landscape_id = $1 AND c.version_id = $2 AND object.id IN (c.from_id, c.to_id))
          AND (SELECT count(*) FROM ro_objects twin WHERE twin.landscape_id = $1 AND twin.version_id = $2 AND twin.name = object.name) = 1
        ORDER BY object.id LIMIT 1`, [LANDSCAPE, VERSION, (await names(paul)).map((object) => object.id)])).rows[0]
    expect(outside, 'VOID: every object is on the open diagram').toBeTruthy()
    const link = (view: string) => paul.getByTestId(view)
    if (!await link('nav-model-objects').isVisible().catch(() => false)) await link('nav-menu').click()
    await link('nav-model-objects').click()
    await paul.getByTestId('mo-search').fill(outside.name)
    await paul.getByTestId(`mo-row-${outside.id}`).click()
    await expect.poll(async () => (await names(paul)).some((object) => object.id === outside.id), { timeout: 30_000, message: 'VOID: the outside object never opened' }).toBe(true)
    await paul.goBack()
    await expect(paul.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
    expect((await names(paul)).some((object) => object.id === outside.id), 'VOID: the outside object left the tab').toBe(true)
    const ids = [...drawn.filter((id) => id !== outside.id).slice(0, 7), outside.id]
    const [gone, ...undone] = ids
    await paul.evaluate(({ ids, stamp }) => {
      const store = (window as ProbeWindow).__modelStore!.getState()
      ids.forEach((id, i) => store.updateObject(id, { name: `${stamp} n${i}` }))
    }, { ids, stamp })
    await ready(paul)
    await expect.poll(async () => (await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND name LIKE $3`, [LANDSCAPE, VERSION, `${stamp}%`])).rows[0].n,
      { timeout: 60_000, message: 'VOID: the renames were never served' }).toBe(8)
    const incident = async (id: string) => (await db.query<{ id: string }>(
      'SELECT id FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND $3 IN (from_id, to_id) ORDER BY id', [LANDSCAPE, VERSION, id])).rows.map((row) => row.id)

    await paul.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().deleteObject(id), gone)
    await ready(paul)
    // The key the APP expects: it reads the platform the browser declares, and
    // the emulated desktop is not the host's (`isMacPlatform`).
    const undoKeys = await paul.evaluate(() => {
      const { userAgentData, platform } = navigator as Navigator & { userAgentData?: { platform?: string } }
      return /mac/i.test(userAgentData?.platform || platform || navigator.userAgent) ? 'Meta+z' : 'Control+z'
    })
    // For every other undo, the save of ModelMeta is slow: the object reaches
    // the server while its deletion is still in force, and the lift after it.
    const metaDocumentId = (await db.query<{ id: string }>(
      `SELECT document_id AS id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'`,
      [LANDSCAPE, VERSION])).rows[0].id
    const slowMeta = async (slow: boolean) => {
      await db.query('DROP TRIGGER IF EXISTS rc56_slow ON read_model_static_document_queue')
      if (!slow) return
      await db.query(`CREATE OR REPLACE FUNCTION rc56_slow() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
        IF NEW.document_id = '${metaDocumentId}' AND NEW.revision > OLD.revision THEN PERFORM pg_sleep(6); END IF; RETURN NEW; END $f$`)
      await db.query('CREATE TRIGGER rc56_slow BEFORE UPDATE ON read_model_static_document_queue FOR EACH ROW EXECUTE FUNCTION rc56_slow()')
    }
    await expect.poll(() => rows([gone]), { timeout: 60_000, message: 'VOID: the deletion was never served' }).toEqual([])
    const links = new Map<string, string[]>()
    for (const id of undone) links.set(id, await incident(id))
    for (const [at, id] of undone.entries()) {
      await paul.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().deleteObject(id), id)
      await ready(paul)
      await expect.poll(() => rows([id]), { timeout: 60_000, message: 'VOID: the deletion was never served' }).toEqual([])
      await slowMeta(at % 2 === 1)
      await paul.keyboard.press(undoKeys)
      await expect.poll(async () => (await names(paul)).some((object) => object.id === id), { timeout: 15_000, message: 'VOID: the undo did nothing' }).toBe(true)
      await paul.waitForTimeout(1_000)
      await ready(paul)
      await slowMeta(false)
    }
    await paul.waitForTimeout(5_000)
    const judge = async (when: string) => {
      const served = await rows(ids)
      const cold = await browser.newContext({ baseURL })
      const marie = await cold.newPage()
      await enter(marie, MARIE)
      await ready(marie)
      const all = ids.map((id, i) => ({ id, name: `${stamp} n${i}` }))
      const dead = all[0]!
      const live = all.slice(1)
      // The canvas first: `enter` landed on the diagram.
      const canvas = await marie.evaluate(() => {
        const state = (window as ProbeWindow).__modelStore!.getState()
        return { member: state.diagrams.find((diagram) => diagram.id === state.currentDiagramId)?.objectIds ?? [], held: state.objects.map((object) => object.id) }
      })
      const drawnNow = live.filter(({ id }) => id !== outside.id && canvas.member.includes(id) && canvas.held.includes(id))
      const shot = (page: string) => testInfo.outputPath(`${when}-${page}.png`)
      await marie.getByTestId('canvas-zoom-fit').click({ timeout: 10_000 }).catch(() => {})
      await marie.waitForTimeout(1_500)
      await marie.screenshot({ path: shot('canvas') })
      const listed = await searched(marie, stamp)
      await marie.screenshot({ path: shot('objects') })
      const linked = await connected(marie, all.map(({ name }) => name))
      const missing: string[] = []
      for (const id of undone) { const now = await incident(id); missing.push(...links.get(id)!.filter((link) => !now.includes(link))) }
      await marie.screenshot({ path: shot('connections') })
      const focus = await focused(marie, all)
      await marie.screenshot({ path: shot('dependencies') })
      await cold.close()
      const withLinks = live.filter(({ id }) => links.get(id)!.length).map(({ name }) => name)
      console.log(`undone delete ${when}: ${JSON.stringify({ of: undone.length, served: served.length, listed: listed.length, connected: `${linked.length}/${withLinks.length}`, connectionsMissing: missing.length,
        dependencies: focus.length, canvas: `${drawnNow.length}/${live.length - 1}`, outside: { served: served.includes(outside.id), listed: listed.some((text) => text.includes(`${stamp} n7`)), focus: focus.includes(`${stamp} n7`) },
        gone: { served: served.includes(gone), listed: listed.some((text) => text.includes(dead.name)), connected: linked.includes(dead.name), focus: focus.includes(dead.name), canvas: canvas.held.includes(gone) || canvas.member.includes(gone) }, shots: testInfo.outputDir })}`)
      expect.soft([...served].sort(), `${when}: served`).toEqual([...undone].sort())
      expect.soft(listed.length, `${when}: listed in Model Objects`).toBe(undone.length)
      expect.soft(listed.some((text) => text.includes(dead.name)), `${when}: the one left deleted, in Model Objects`).toBe(false)
      expect.soft(linked, `${when}: named in Model Connections`).toEqual(withLinks)
      expect.soft(missing, `${when}: connections not served`).toEqual([])
      expect.soft(focus, `${when}: found in Dependencies`).toEqual(live.map(({ name }) => name))
      expect.soft(drawnNow.map(({ id }) => id), `${when}: on the canvas`).toEqual(live.filter(({ id }) => id !== outside.id).map(({ id }) => id))
      expect.soft(canvas.held.includes(gone) || canvas.member.includes(gone), `${when}: the one left deleted, on the canvas`).toBe(false)
    }
    await judge('after-the-undo')
    if (CONTROL) {
      const server = async (action: 'stop' | 'start') => expect.poll(
        async () => (await fetch(`${CONTROL}/server/${action}`, { method: 'POST' })).ok, { timeout: 200_000, message: `VOID: server ${action}` }).toBe(true)
      // Deleted again, then undone while the server is down: the objects and
      // the lifted deletions reach it together, in no order the user chose.
      for (const id of undone) {
        await paul.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().deleteObject(id), id)
        await paul.waitForTimeout(700)
      }
      await ready(paul)
      await expect.poll(() => rows(undone), { timeout: 60_000, message: 'VOID: the deletions were never served' }).toEqual([])
      await server('stop')
      for (let i = 0; i < undone.length; i += 1) {
        await paul.keyboard.press(undoKeys)
        await paul.waitForTimeout(300)
      }
      await expect.poll(async () => { const shown = (await names(paul)).map((object) => object.id); return undone.every((id) => shown.includes(id)) },
        { timeout: 15_000, message: 'VOID: the undo did nothing' }).toBe(true)
      await paul.waitForTimeout(2_000)
      await server('start')
      await ready(paul)
      await paul.waitForTimeout(10_000)
      await judge('undone-while-down')
      await context.close()
      await server('stop')
      await server('start')
      await new Promise((resolve) => setTimeout(resolve, 25_000))
      await judge('after-a-restart')
    }
  } finally {
    await db.query('DROP TRIGGER IF EXISTS rc56_slow ON read_model_static_document_queue').catch(() => {})
    await db.end()
  }
})
