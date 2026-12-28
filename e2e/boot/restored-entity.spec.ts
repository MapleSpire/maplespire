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
 * Real browsers: what was deleted then put back stays, whatever the
 * tabs left open write next, and what was really deleted stays deleted.
 *
 * Paul deletes; Marie opens two tabs DURING the deletion, one on the same
 * diagram, one on another; Paul undoes (one of the lines has its other end on no diagram he
 * has open), and Marie merges a draft that kept one
 * of the objects; then all three tabs edit something else. Judged by the read
 * model and by a cold profile: canvas, Model Objects, Model Connections,
 * Dependencies. Then everybody reloads and edits once more.
 *
 * NOT in CI. Start a stack that stays up, then point Playwright at it:
 *   node scripts/e2e-summary-visibility.mjs --stack-only --arm=both
 *   E2E_BOOT_URL=… E2E_BOOT_API=… DATABASE_URL=… \
 *   E2E_RESTORED_WORKSPACES='{"summary":{"landscapeId":"…","versionId":"…"},"ordinary":{…}}' \
 *   E2E_SUMMARY_SPEC=restored-entity.spec.ts \
 *   npx playwright test -c playwright.summary-visibility.config.ts
 * `SUMMARY_E2E_CLIENT_ROOT` builds another tree's client on that stack: a control.
 */
import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type Page } from '@playwright/test'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const API = process.env.E2E_BOOT_API ?? ''
const OBSERVATIONS = process.env.E2E_RESTORED_OBSERVATIONS ?? ''
type Workspace = { landscapeId: string; versionId: string }
const WORKSPACES = JSON.parse(process.env.E2E_RESTORED_WORKSPACES ?? '{}') as Record<string, Workspace | undefined>

type Kind = 'object' | 'connection'
type Line = { id: string; fromId: string; toId: string; kind?: string }
type Store = {
  currentDiagramId: string | null
  objects: { id: string; name: string }[]
  groups: { id: string }[]
  connections: Line[]
  diagrams: { id: string; objectIds: string[]; connectionIds: string[] }[]
  updateObject: (id: string, data: Record<string, string>) => void
  updateConnection: (id: string, data: Record<string, string>) => void
  addObject: (object: Record<string, unknown>) => string
  addConnection: (line: Record<string, unknown>) => string
  removeObjectFromDiagram: (id: string) => void
  deleteObject: (id: string) => void
  deleteConnection: (id: string) => void
}
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => Store }
}

const at = ({ landscapeId, versionId }: Workspace, view: string) => `/app/landscape/${landscapeId}/version/${versionId}/${view}`
/** Saved; « review » is saved too, with a value kept aside: read at the end. */
const ready = (page: Page) => expect(syncBar(page)).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 120_000 })

async function signIn(browser: Browser, baseURL: string | undefined, email: string): Promise<Page> {
  const page = await (await browser.newContext({ baseURL })).newPage()
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const field = page.getByTestId('dev-login-email')
  await field.waitFor({ state: 'visible', timeout: 60_000 })
  const legal = page.getByTestId('legal-acceptance')
  if (await legal.count()) await legal.check().catch(() => {})
  await field.fill(email)
  await field.press('Enter')
  await page.waitForURL('**/app/**', { timeout: 60_000 })
  return page
}

async function open(page: Page, ws: Workspace, diagram: string, summary: boolean): Promise<void> {
  await page.goto(at(ws, `diagram/${diagram}`), { waitUntil: 'domcontentloaded' })
  await page.waitForFunction((id) => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return state?.currentDiagramId === id && state.objects.length > 0 && !!(window as ProbeWindow).__bridgeDebug
  }, diagram, { timeout: 120_000 })
  await waitForWorkspaceProjected(page, ws)
  await ready(page)
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly === true),
    { timeout: 90_000, message: 'VOID: not the expected kind of workspace' }).toBe(summary)
}

const holds = (page: Page, kind: Kind, id: string) => page.evaluate(({ kind, id }) => {
  const state = (window as ProbeWindow).__modelStore!.getState()
  return (kind === 'object' ? state.objects : state.connections).some((entity) => entity.id === id)
}, { kind, id })
const remove = (page: Page, kind: Kind, id: string) => page.evaluate(({ kind, id }) => {
  const state = (window as ProbeWindow).__modelStore!.getState()
  if (kind === 'object') state.deleteObject(id)
  else state.deleteConnection(id)
}, { kind, id })
const edit = (page: Page, kind: Kind, id: string, data: Record<string, string>) => page.evaluate(({ kind, id, data }) => {
  const state = (window as ProbeWindow).__modelStore!.getState()
  if (kind === 'object') state.updateObject(id, data)
  else state.updateConnection(id, data)
}, { kind, id, data })
/** The key the APP expects, on the platform the browser declares. */
async function undo(page: Page): Promise<void> {
  const key = await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.()
    const { userAgentData, platform } = navigator as Navigator & { userAgentData?: { platform?: string } }
    return /mac/i.test(userAgentData?.platform || platform || navigator.userAgent) ? 'Meta+z' : 'Control+z'
  })
  await page.keyboard.press(key)
}
const post = (page: Page, url: string, body: unknown) => page.evaluate(async ({ url, body }) => {
  const response = await fetch(url, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json().catch(() => null) }
}, { url: `${API}${url}`, body })

async function search(page: Page, box: string, text: string): Promise<void> {
  await expect(async () => {
    await page.getByTestId(box).fill(text, { timeout: 5_000 })
    await page.waitForTimeout(3_000)
    expect(await page.getByTestId(box).inputValue({ timeout: 1_000 })).toBe(text)
  }).toPass({ timeout: 60_000 })
}

for (const plane of ['summary', 'ordinary'] as const) {
  test(`what was put back stays, what was deleted stays deleted (${plane})`, async ({ browser, baseURL }, testInfo) => {
    test.setTimeout(1_200_000)
    const ws = WORKSPACES[plane]
    if (!ws || !process.env.DATABASE_URL || !API) throw new Error('VOID: E2E_RESTORED_WORKSPACES, E2E_BOOT_API and DATABASE_URL are required')
    const summary = plane === 'summary'
    const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as { Client: new (options: { connectionString: string }) => {
      connect(): Promise<void>; end(): Promise<void>
      query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
    } }
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
    await db.connect()
    const here = [ws.landscapeId, ws.versionId]
    const row = async (kind: Kind, id: string) => (await db.query<{ data: Record<string, string> }>(
      `SELECT data FROM ${kind === 'object' ? 'ro_objects' : 'ro_connections'} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`, [...here, id])).rows[0]?.data ?? null
    const served = async (kind: Kind, id: string) => await row(kind, id) !== null
    const settles = (what: string, probe: () => Promise<boolean>, wanted = true) =>
      expect.poll(probe, { timeout: 60_000, message: `VOID: ${what}` }).toBe(wanted)
    /** True once served, false when still not after 40 s. */
    const comesBack = async (kind: Kind, id: string) => {
      for (const end = Date.now() + 40_000; Date.now() < end;) {
        if (await served(kind, id)) return true
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      return false
    }
    try {
      const paul = await signIn(browser, baseURL, PAUL)
      // Opened once first: an ordinary workspace is projected from there on.
      await paul.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
      await expect.poll(() => paul.evaluate(() => (window as ProbeWindow).__modelStore?.getState().diagrams.length ?? 0), { timeout: 120_000 }).toBeGreaterThan(0)
      await waitForWorkspaceProjected(paul, ws)
      let diagrams: string[] = []
      await expect.poll(async () => {
        diagrams = (await db.query<{ id: string }>(
          `SELECT diagram_id AS id FROM ro_diagram_objects WHERE landscape_id = $1 AND version_id = $2
            GROUP BY diagram_id HAVING count(*) BETWEEN 6 AND 100 ORDER BY count(*) DESC, diagram_id`, here)).rows.map(({ id }) => id)
        return diagrams.length
      }, { timeout: 60_000, message: 'VOID: one diagram at most' }).toBeGreaterThan(1)

      // ── What each entity is for ─────────────────────────────────────────
      type Pick = { undone: string; undoneLine: string; absent: string; merged: string; dead: string; again: string; offline: string; other: string }
      let home = ''
      let pick: Pick | null = null
      const refused: string[] = []
      for (const id of diagrams) {
        await open(paul, ws, id, summary)
        // The seeded diagrams are small: more objects to delete.
        if (!summary) {
          await paul.evaluate(() => {
            const state = (window as ProbeWindow).__modelStore!.getState()
            for (let i = 0; i < 5; i += 1) state.addObject({ type: 'system', name: `more ${i}`, position: { x: 200 * i, y: 900 }, size: { width: 160, height: 80 }, scope: 'internal', status: 'live', properties: {} })
          })
          await ready(paul)
        }
        const found = await paul.evaluate(() => {
          const state = (window as ProbeWindow).__modelStore!.getState()
          const diagram = state.diagrams.find((candidate) => candidate.id === state.currentDiagramId)!
          const known = new Set([...state.objects, ...state.groups].map((entity) => entity.id))
          const drawn = diagram.objectIds.filter((id) => known.has(id))
          const lines = state.connections.filter((line) => line.kind !== 'lower')
          const inside = lines.filter((line) => diagram.connectionIds.includes(line.id) && known.has(line.fromId) && known.has(line.toId))
          for (const undoneLine of inside) {
            const free = drawn.filter((id) => id !== undoneLine.fromId && id !== undoneLine.toId)
            const undone = free.find((id) => inside.some((line) => line.id !== undoneLine.id && [line.fromId, line.toId].includes(id))) ?? free[0]
            const rest = free.filter((id) => id !== undone)
            if (rest.length < 5) continue
            const [merged, dead, again, offline, absent] = rest as [string, string, string, string, string]
            return { undone: undone!, undoneLine: undoneLine.id, absent, merged, dead, again, offline, other: undoneLine.fromId }
          }
          return `${drawn.length} objects, ${inside.length} lines`
        })
        if (typeof found !== 'string') { pick = found; home = id; break }
        refused.push(`${id}: ${found}`)
      }
      if (!pick) throw new Error(`VOID: no diagram holds what the scenario needs\n${refused.join('\n')}`)
      const { undone, undoneLine, absent, merged, dead, again, offline, other } = pick
      const elsewhere = diagrams.find((id) => id !== home)!

      // ── A line whose other end is not on this diagram: Paul draws it offline
      // while Marie takes that object off the diagram ─────────────────────
      const marie = await signIn(browser, baseURL, MARIE)
      await open(marie, ws, home, summary)
      await paul.context().setOffline(true)
      const faraway = await paul.evaluate(({ from, to }) =>
        (window as ProbeWindow).__modelStore!.getState().addConnection({ fromId: from, toId: to, label: 'far', type: 'solid' }), { from: other, to: absent })
      await marie.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().removeObjectFromDiagram(id), absent)
      await ready(marie)
      await paul.waitForTimeout(1_500)
      await paul.context().setOffline(false)
      await settles('the line drawn offline was never served', () => served('connection', faraway))
      await ready(paul)
      await paul.waitForTimeout(3_000)
      await open(paul, ws, home, summary)
      expect([await holds(paul, 'connection', faraway), await holds(paul, 'object', absent)], 'VOID: the line has both ends here').toEqual([true, false])
      const stamp = `RC48-${Date.now()}`
      const objects = { undone, merged, dead, again, offline }
      const lines = { undoneLine, faraway }
      for (const [name, id] of Object.entries(objects)) await edit(paul, 'object', id, { name: `${stamp} ${name}` })
      for (const [name, id] of Object.entries(lines)) await edit(paul, 'connection', id, { label: `${stamp} ${name}` })
      await ready(paul)
      await settles('the renames were never served', async () => {
        for (const [name, id] of Object.entries(objects)) if ((await row('object', id))?.name !== `${stamp} ${name}`) return false
        for (const [name, id] of Object.entries(lines)) if ((await row('connection', id))?.label !== `${stamp} ${name}`) return false
        return true
      })

      // ── That line alone, deleted and undone before anybody else edits ───
      await open(paul, ws, home, summary)
      await remove(paul, 'connection', faraway)
      await ready(paul)
      await settles('the deletion of the far line was never served', () => served('connection', faraway), false)
      const farEndLoaded = await holds(paul, 'object', absent)
      await undo(paul)
      const farawayAlone = await comesBack('connection', faraway)

      // ── A draft that keeps one of them ──────────────────────────────────
      const made = await post(marie, `/api/landscapes/${ws.landscapeId}/drafts`, { label: `${stamp} draft`, deep: false })
      const draft = made.body?.draft?.id as string | undefined
      expect(draft, `VOID: no draft (${made.status})`).toBeTruthy()
      await settles('the draft never became active', async () => (await db.query<{ status: string }>('SELECT status FROM versions WHERE id = $1', [draft])).rows[0]?.status === 'active')
      const draftWs = { landscapeId: ws.landscapeId, versionId: draft! }
      await open(marie, draftWs, home, summary)
      await edit(marie, 'object', merged, { name: `${stamp} merged kept` })
      await marie.waitForTimeout(6_000)
      await ready(marie)

      // ── Paul deletes, Marie opens her two tabs, Paul undoes ─────────────
      const cascade = (await db.query<{ id: string }>(
        'SELECT id FROM ro_connections WHERE landscape_id = $1 AND version_id = $2 AND $3 IN (from_id, to_id) AND NOT (from_id = ANY($4) OR to_id = ANY($4))', [...here, undone, [merged, dead, again, offline]])).rows.map(({ id }) => id)
      const steps: [Kind, string][] = [['object', merged], ['object', dead], ['object', again], ['object', undone], ['connection', undoneLine], ['connection', faraway]]
      for (const [kind, id] of steps) {
        await remove(paul, kind, id)
        await ready(paul)
        await settles(`the deletion of ${id} was never served`, () => served(kind, id), false)
      }
      const same = marie
      await open(same, ws, home, summary)
      const away = await marie.context().newPage()
      await open(away, ws, elsewhere, summary)
      for (let i = steps.length - 1; i >= 2; i -= 1) {
        await undo(paul)
        await paul.waitForTimeout(1_500)
      }
      await ready(paul)
      const back = { undone: await comesBack('object', undone), undoneLine: await comesBack('connection', undoneLine), again: await comesBack('object', again), faraway: await comesBack('connection', faraway) }

      // ── The draft puts the other one back ───────────────────────────────
      let merge = await post(marie, `/api/landscapes/${ws.landscapeId}/drafts/${draft}/merge`, { resolutions: {} })
      const conflicts = (merge.body?.conflicts ?? []) as { key?: string; collection: string; id: string }[]
      if (conflicts.length) {
        const resolutions = Object.fromEntries(conflicts.flatMap((c) => [c.key, c.id, `${c.collection}:${c.id}`, `${c.collection}:${c.id}:`].filter(Boolean).map((key) => [key, 'draft'])))
        merge = await post(marie, `/api/landscapes/${ws.landscapeId}/drafts/${draft}/merge`, { resolutions })
      }
      expect(merge.status, `VOID: the merge was refused ${JSON.stringify(merge.body).slice(0, 300)}`).toBe(200)
      const mergedBack = await comesBack('object', merged)

      // ── The three tabs edit something else ──────────────────────────────
      const awayOther = await away.evaluate((used) => {
        const state = (window as ProbeWindow).__modelStore!.getState()
        return state.diagrams.find((diagram) => diagram.id === state.currentDiagramId)!.objectIds
          .find((id) => !used.includes(id) && state.objects.some((object) => object.id === id))!
      }, [...Object.values(objects), other])
      const everybodyEdits = async (round: string) => {
        for (const [who, page, id] of [['same', same, other], ['away', away, awayOther], ['paul', paul, other]] as const) {
          const mark = `${stamp} ${round} ${who}`
          await edit(page, 'object', id, { description: mark })
          await settles(`the edit of ${who} was never served`, async () => (await row('object', id))?.description === mark)
        }
        await paul.waitForTimeout(5_000)
      }
      await everybodyEdits('first')

      // ── Real deletions: by the colleague, and offline ───────────────────
      const colleagueSaw = await expect.poll(() => holds(same, 'object', again), { timeout: 40_000 }).toBe(true).then(() => true, () => false)
      if (colleagueSaw) await remove(same, 'object', again)
      await ready(same)
      await paul.context().setOffline(true)
      await remove(paul, 'object', offline)
      await paul.waitForTimeout(2_000)
      await edit(same, 'object', other, { description: `${stamp} while paul is offline` })
      await same.waitForTimeout(3_000)
      expect(await served('object', offline), 'VOID: paul was not offline').toBe(true)
      await paul.context().setOffline(false)
      const offlineArrived = await expect.poll(() => served('object', offline), { timeout: 90_000 }).toBe(false).then(() => true, () => false)
      await ready(paul)
      await everybodyEdits('second')

      const state = async () => ({
        undone: await served('object', undone), undoneLine: await served('connection', undoneLine), merged: await served('object', merged),
        cascade: `${(await Promise.all(cascade.map((id) => served('connection', id)))).filter(Boolean).length}/${cascade.length}`,
        faraway: await served('connection', faraway),
        dead: await served('object', dead), again: await served('object', again), offline: await served('object', offline),
      })
      const wanted = {
        undone: true, undoneLine: true, merged: true,
        cascade: `${cascade.length}/${cascade.length}`, faraway: true,
        dead: false, again: false, offline: false,
      }
      const readModel = await state()

      const asked = (await Promise.all([paul, same, away].map((page) => syncBar(page).getAttribute('data-status')))).filter((status) => status === 'review').length

      // ── A cold profile, on the four views ───────────────────────────────
      const cold = await signIn(browser, baseURL, MARIE)
      const shot = async (view: string) => cold.screenshot({ path: testInfo.outputPath(`${plane}-${view}.png`) })
      await open(cold, ws, home, summary)
      const canvas = await cold.evaluate(() => {
        const state = (window as ProbeWindow).__modelStore!.getState()
        const diagram = state.diagrams.find((candidate) => candidate.id === state.currentDiagramId)!
        const held = new Set([...state.objects, ...state.connections].map(({ id }) => id))
        return [...diagram.objectIds, ...diagram.connectionIds].filter((id) => held.has(id))
      })
      await cold.getByTestId('canvas-zoom-fit').click({ timeout: 10_000 }).catch(() => {})
      await cold.waitForTimeout(1_500)
      await shot('canvas')
      await cold.goto(at(ws, 'model'), { waitUntil: 'domcontentloaded' })
      await waitForWorkspaceProjected(cold, ws)
      await search(cold, 'mo-search', stamp)
      const listed = (await cold.locator('tr[data-testid^="mo-row-"]').allInnerTexts()).join('\n')
      await shot('model-objects')
      await cold.goto(at(ws, 'connections'), { waitUntil: 'domcontentloaded' })
      await waitForWorkspaceProjected(cold, ws)
      await search(cold, 'connections-search', stamp)
      const connected = (await cold.locator('[data-testid^="connection-row-"]').allInnerTexts()).join('\n')
      await shot('model-connections')
      const focus: Record<string, boolean> = {}
      for (const [name, id] of Object.entries(objects)) {
        await cold.goto(at(ws, 'dependencies'), { waitUntil: 'domcontentloaded' })
        await waitForWorkspaceProjected(cold, ws)
        await expect(async () => {
          if (!await cold.getByTestId('focus-picker-search').isVisible()) await cold.getByTestId('focus-picker-trigger').click({ timeout: 5_000 })
          await search(cold, 'focus-picker-search', `${stamp} ${name}`)
        }).toPass({ timeout: 90_000 })
        const option = cold.getByTestId(`focus-picker-option-${id}`)
        focus[name] = await option.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)
        if (focus[name]) {
          await option.click()
          focus[name] = await expect(cold.getByTestId('dep-card-focus')).toContainText(`${stamp} ${name}`, { timeout: 15_000 }).then(() => true, () => false)
        }
        if (name === 'undone') await shot('dependencies')
      }
      const views = {
        canvas: { undone: canvas.includes(undone), undoneLine: canvas.includes(undoneLine), dead: canvas.includes(dead), again: canvas.includes(again), offline: canvas.includes(offline) },
        modelObjects: Object.fromEntries(Object.keys(objects).map((name) => [name, listed.includes(`${stamp} ${name}`)])),
        modelConnections: Object.fromEntries(Object.keys(lines).map((name) => [name, connected.includes(`${stamp} ${name}`)])),
        dependencies: focus,
      }

      // ── Everybody reloads, and edits once more ──────────────────────────
      await open(paul, ws, home, summary)
      await open(same, ws, home, summary)
      await open(away, ws, elsewhere, summary)
      await everybodyEdits('after a reload')
      const reloaded = await state()

      const observation = { plane, baseURL, home, elsewhere, pick, farEndLoaded, farawayAlone, back: { ...back, merged: mergedBack }, conflicts: conflicts.length, colleagueSaw, offlineArrived, asked, readModel, views, reloaded, shots: testInfo.outputDir }
      console.log(`undone delete ${JSON.stringify(observation)}`)
      if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify(observation)}\n`)
      const present = { undone: true, merged: true, dead: false, again: false, offline: false }
      expect.soft(farawayAlone, 'the undo of a line whose end is elsewhere').toBe(true)
      expect.soft(mergedBack, 'the merge puts it back').toBe(true)
      expect.soft(back, 'the undo puts it back').toEqual(Object.fromEntries(Object.keys(back).map((name) => [name, true])))
      expect.soft(asked, 'no value kept aside').toBe(0)
      expect.soft(colleagueSaw, 'the tab left open shows it again').toBe(true)
      expect.soft(readModel, 'served, after the three tabs edited').toEqual(wanted)
      expect.soft(views, 'a cold profile').toEqual({
        canvas: { undone: true, undoneLine: true, dead: false, again: false, offline: false },
        modelObjects: present, modelConnections: Object.fromEntries(Object.keys(lines).map((name) => [name, true])), dependencies: present,
      })
      expect.soft(reloaded, 'served, after a reload and an edit').toEqual(wanted)
    } finally {
      await db.end()
    }
  })
}
