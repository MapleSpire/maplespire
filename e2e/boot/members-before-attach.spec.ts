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
 * In a real browser with a slow server, on an ORDINARY workspace and on
 * a SUMMARY one:
 *  - « Expand » → create a diagram, with real clicks: the badge leaves
 *    « Saving » by itself, and the group is there for another person;
 *  - an object dropped, or shapes pasted, while the user goes back to another
 *    diagram: that other diagram receives nothing;
 *  - a colleague takes a group « Expand » created off its diagram: my next
 *    gesture there does not put it back;
 *  - an object deleted on one diagram: another one, not open, keeps its
 *    connections once it is opened and edited;
 *  - two tabs of one person, opposite gestures on one object while a tab is
 *    opening the diagram: the later gesture wins;
 *  - an object taken off while the diagram opens, undone and redone at once: it
 *    never flickers, even when the browser's database refuses the readings;
 *  - duplicating a diagram, importing one and an AI edit settle too.
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=members-before-attach`,
 * which gives the workspaces. Without them it fails; it never skips.
 * `SUMMARY_E2E_CLIENT_ROOT` runs it on another checkout's client: the control.
 */

import { appendFileSync } from 'node:fs'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'
import { clickExpandIndicator, selectShapeById, shapeScreenCenter } from './helpers'

/* eslint-disable @typescript-eslint/no-explicit-any */

interface Workspace { landscapeId: string; versionId: string }
const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const WORKSPACES = JSON.parse(process.env.E2E_MEMBERS_WORKSPACES ?? 'null') as { ordinary: Workspace | null; fixture: Workspace | null } | null
const OBSERVATIONS = process.env.E2E_MEMBERS_OBSERVATIONS ?? null

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

async function profile(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await context.newPage()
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
  return { context, page }
}

async function enter(page: Page, ws: Workspace, summary: boolean, diagramId?: string): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}${diagramId ? `/diagram/${diagramId}` : ''}`, { waitUntil: 'domcontentloaded' })
  await waitForWorkspaceProjected(page, ws)
  await editable(page, diagramId)
  const debug = await page.evaluate(() => (window as any).__bridgeDebug())
  expect(debug.bfsActive, 'the production client boots from the server: VOID otherwise').toBe(true)
  expect(!!debug.registrySummaryOnly, 'the workspace is of the other kind: VOID').toBe(summary)
}

const editable = (page: Page, id?: string) => page.waitForFunction((wanted) => {
  const open = (window as any).__modelStore?.getState().currentDiagramId
  return !!open && (!wanted || open === wanted) && !!(window as any).__automergeStatus?.getState().editReady
}, id, { timeout: 90_000 })
const current = (page: Page) => page.evaluate(() => (window as any).__modelStore.getState().currentDiagramId as string)
const lists = (page: Page, id: string) => page.evaluate((wanted) => {
  const found = (window as any).__modelStore.getState().diagrams.find((d: any) => d.id === wanted)
  return found ? { objects: [...found.objectIds], groups: [...found.groupIds] } : null
}, id)

/** What the user sees in the bottom bar: how long until it says all is saved. */
async function savedWithin(page: Page, ms: number): Promise<number | null> {
  const from = Date.now()
  const ready = await expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: ms }).then(() => true, () => false)
  return ready ? Date.now() - from : null
}

/** A blank diagram, open and saved; its id. Set-up, not a gesture under test. */
async function blank(page: Page, name: string): Promise<string> {
  const id = await page.evaluate((wanted) => {
    const s = (window as any).__modelStore.getState()
    const made = s.addDiagram({ name: wanted, type: 'context', objectIds: [], connectionIds: [], groupIds: [] })
    s.setCurrentDiagram(made)
    return made as string
  }, name)
  await editable(page, id)
  expect(await savedWithin(page, 40_000), 'set-up: the new diagram is saved').not.toBeNull()
  return id
}

/** A system on the open diagram, saved. Set-up. */
async function system(page: Page, name: string): Promise<string> {
  const id = await page.evaluate((wanted) => (window as any).__modelStore.getState().addObject({
    type: 'system', name: wanted, position: { x: 0, y: 0 }, size: { width: 200, height: 120 },
  }) as string, name)
  expect(await savedWithin(page, 40_000), 'set-up: the object is saved').not.toBeNull()
  return id
}

/** The server's render of a diagram answers `ms` late, or 504 for `ms`. */
async function slowRender(page: Page, ms: number, fail = false): Promise<() => Promise<void>> {
  const until = Date.now() + ms
  await page.route('**/api/model/diagram-render**', async (route) => {
    if (fail) {
      if (Date.now() < until) { await route.fulfill({ status: 504, body: 'gateway timeout' }); return }
    } else if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms))
    await route.continue().catch(() => {})
  })
  return () => page.unroute('**/api/model/diagram-render**')
}

/** The « Expand » menu of `objectId`, a name typed, the button clicked. */
async function expand(page: Page, objectId: string, name: string): Promise<string> {
  const from = await current(page)
  await clickExpandIndicator(page, objectId)
  await page.getByTestId('expand-create-open').click()
  await page.getByTestId('expand-create-input').fill(name)
  await page.getByTestId('expand-create-submit').click()
  await page.waitForFunction((before) => (window as any).__modelStore.getState().currentDiagramId !== before, from)
  return current(page)
}

async function seenElsewhere(browser: Browser, ws: Workspace, summary: boolean, id: string) {
  const { context, page } = await profile(browser, MARIE)
  try {
    await enter(page, ws, summary, id)
    await page.waitForTimeout(1_500)
    return await lists(page, id)
  } finally { await context.close() }
}

for (const kind of ['ordinary', 'summary'] as const) {
  const summary = kind === 'summary'
  const workspace = (): Workspace => {
    const ws = summary ? WORKSPACES?.fixture : WORKSPACES?.ordinary
    expect(ws, 'run through `e2e-summary-visibility.mjs --suite=members-before-attach`').toBeTruthy()
    return ws!
  }
  const tag = `${kind}-${Date.now().toString(36)}`

  test.describe(`members before attach, ${kind} workspace`, () => {
    test.setTimeout(420_000)

    test('« Expand » → create: saved by itself, whatever the server\'s delay', async ({ browser }) => {
      const ws = workspace()
      const { context, page } = await profile(browser, PAUL)
      try {
        await enter(page, ws, summary)
        const seen: Record<string, unknown> = {}
        const wanted: Record<string, unknown> = {}
        for (const [what, ms, fail] of [['0 ms', 0, false], ['300 ms', 300, false], ['3 s', 3_000, false], ['504 for 8 s', 8_000, true]] as const) {
          const home = await blank(page, `${tag} home ${what}`)
          const parent = await system(page, `${tag} parent ${what}`)
          const restore = await slowRender(page, ms, fail)
          const child = await expand(page, parent, `${tag} inside ${what}`)
          expect(child).not.toBe(home)
          await editable(page, child)
          const saved = await savedWithin(page, 30_000)
          await restore()
          const mine = await lists(page, child)
          await page.reload()
          await editable(page, child)
          const afterReload = await savedWithin(page, 20_000)
          const elsewhere = await seenElsewhere(browser, ws, summary, child)
          observe({ kind, gesture: 'expand', what, saved, afterReload, groups: [mine?.groups.length, elsewhere?.groups.length] })
          seen[what] = { saved: saved !== null, afterReload: afterReload !== null, groups: mine?.groups.length, elsewhere: elsewhere?.groups }
          wanted[what] = { saved: true, afterReload: true, groups: 1, elsewhere: mine?.groups }
        }
        expect(seen).toEqual(wanted)
      } finally { await context.close() }
    })

    test('a colleague takes the group off the new diagram: my next object does not bring it back', async ({ browser }) => {
      const ws = workspace()
      const { context, page } = await profile(browser, PAUL)
      const marie = await profile(browser, MARIE)
      try {
        await enter(page, ws, summary)
        await blank(page, `${tag} home colleague`)
        const parent = await system(page, `${tag} parent colleague`)
        const child = await expand(page, parent, `${tag} inside colleague`)
        await editable(page, child)
        const [group] = (await lists(page, child))!.groups
        await page.waitForTimeout(6_000)
        await enter(marie.page, ws, summary, child)
        await expect.poll(async () => (await lists(marie.page, child))?.groups).toEqual([group])
        await marie.page.evaluate((id) => (window as any).__modelStore.getState().removeGroupFromDiagram(id), group)
        expect(await savedWithin(marie.page, 30_000)).not.toBeNull()
        await expect.poll(async () => (await lists(page, child))?.groups, { message: 'her removal reaches my screen', timeout: 30_000 }).toEqual([])
        await page.getByTestId('add-shape').click()
        await page.getByTestId('quick-add-system').click()
        await page.waitForTimeout(6_000)
        const [mine, hers] = [await lists(page, child), await lists(marie.page, child)]
        observe({ kind, gesture: 'colleague', mine, hers })
        expect(mine!.objects).toHaveLength(1)
        expect([mine!.groups, hers!.groups]).toEqual([[], []])
      } finally { await context.close(); await marie.context.close() }
    })

    for (const leave of [false, true]) {
      test(leave
        ? 'an object dropped, then another diagram opened before the server answers: neither receives it'
        : 'an object dropped, the server slow: it lands where it was dropped', async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        try {
          await enter(page, ws, summary)
          // Made here, on a first diagram; a reload then leaves it out of the window.
          await blank(page, `${tag} store ${leave}`)
          const name = `${tag} far ${leave}`
          const far = await system(page, name)
          const b = await blank(page, `${tag} B ${leave}`)
          const a = await blank(page, `${tag} A ${leave}`)
          await enter(page, ws, summary, b)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
          await editable(page, a)
          expect(await page.evaluate((id) => (window as any).__modelStore.getState().objects.some((o: any) => o.id === id), far),
            'VOID otherwise: the object is not in the window').toBe(false)
          let asked = 0
          await page.route(`**/api/model/object/${far}**`, async (route) => {
            asked += 1
            await new Promise((resolve) => setTimeout(resolve, 3_000))
            await route.continue().catch(() => {})
          })
          await page.getByTestId('add-shape-search').fill(name)
          const row = page.getByTestId(`tree-node-${far}`)
          await expect(row).toBeVisible()
          await row.dragTo(page.getByTestId('canvas-2d'), { targetPosition: { x: 640, y: 380 } })
          await expect.poll(() => asked, { message: 'VOID otherwise: the drop asked the server' }).toBeGreaterThan(0)
          if (leave) {
            await page.goBack()
            await editable(page, b)
          }
          await page.waitForTimeout(6_000)
          const drawn = { a: (await lists(page, a))!.objects, b: (await lists(page, b))!.objects }
          observe({ kind, gesture: 'drop', leave, drawn, far })
          expect(drawn).toEqual(leave ? { a: [], b: [] } : { a: [far], b: [] })
          expect(await savedWithin(page, 30_000)).not.toBeNull()
        } finally { await context.close() }
      })

      test(leave
        ? 'shapes pasted, then another diagram opened before the clipboard is read: neither receives them'
        : 'shapes pasted, the clipboard slow: they land where they were pasted', async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        try {
          await enter(page, ws, summary)
          await blank(page, `${tag} copied ${leave}`)
          const source = await system(page, `${tag} copied ${leave}`)
          const b = await blank(page, `${tag} paste B ${leave}`)
          const a = await blank(page, `${tag} paste A ${leave}`)
          // The copy is made in another tab, so this one has to read the clipboard.
          const other = await context.newPage()
          await enter(other, ws, summary)
          const html = await other.evaluate(async (id) => {
            const w = window as any
            const s = w.__modelStore.getState()
            const holder = s.diagrams.find((d: any) => d.objectIds.includes(id))
            if (holder) s.setCurrentDiagram(holder.id)
            for (let i = 0; i < 100 && !(w.__automergeStatus.getState().editReady && w.__modelStore.getState().objects.some((o: any) => o.id === id)); i += 1) await new Promise((r) => setTimeout(r, 100))
            w.__modelStore.getState().selectObjects([id])
            const data = new DataTransfer()
            document.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }))
            return data.getData('text/html')
          }, source)
          expect(html, 'VOID otherwise: something was copied').not.toBe('')
          await other.close()
          await enter(page, ws, summary, b)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
          await editable(page, a)
          await page.evaluate((copied) => {
            const w = window as any
            w.__clipboardReads = 0
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
              read: async () => {
                w.__clipboardReads += 1
                await new Promise((resolve) => setTimeout(resolve, 3_000))
                return [{ types: ['text/html'], getType: async () => new Blob([copied], { type: 'text/html' }) }]
              },
            } })
          }, html)
          // As the page sees the machine: the emulated browser says Windows on a Mac.
          const mac = await page.evaluate(() => /mac/i.test((navigator as any).userAgentData?.platform || navigator.platform))
          await page.keyboard.press(`${mac ? 'Meta' : 'Control'}+Shift+V`)
          await expect.poll(() => page.evaluate(() => (window as any).__clipboardReads), { message: 'VOID otherwise: the paste read the clipboard' }).toBe(1)
          if (leave) {
            await page.goBack()
            await editable(page, b)
          }
          await page.waitForTimeout(6_000)
          const drawn = { a: (await lists(page, a))!.objects.length, b: (await lists(page, b))!.objects.length }
          observe({ kind, gesture: 'paste', leave, drawn })
          expect(drawn).toEqual(leave ? { a: 0, b: 0 } : { a: 1, b: 0 })
          expect(await savedWithin(page, 30_000)).not.toBeNull()
        } finally { await context.close() }
      })
    }

    for (const reverse of [false, true]) {
      test(reverse
        ? 'an object deleted, with a connection only another diagram draws: that diagram draws neither'
        : 'an object deleted on a diagram: another one, opened next and edited, keeps its connections', async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        try {
          await enter(page, ws, summary)
          const b = await blank(page, `${tag} linked ${reverse}`)
          const from = await system(page, `${tag} from ${reverse}`)
          const to = await system(page, `${tag} to ${reverse}`)
          const link = await page.evaluate(([fromId, toId]) => (window as any).__modelStore.getState()
            .addConnection({ fromId, toId, type: 'solid', label: 'uses' }) as string, [from, to])
          expect(await savedWithin(page, 40_000)).not.toBeNull()
          const a = await blank(page, `${tag} beside ${reverse}`)
          const alone = await system(page, `${tag} alone ${reverse}`)
          await page.waitForTimeout(3_000)
          await enter(page, ws, summary, a)
          const state = () => page.evaluate(([diagram, id]) => {
            const w = window as any
            const s = w.__modelStore.getState()
            const conn = s.connections.find((c: any) => c.id === id)
            return {
              listed: (s.diagrams.find((d: any) => d.id === diagram)?.connectionIds ?? []).includes(id) as boolean,
              held: conn !== undefined,
              drawn: conn !== undefined && w.__canvasEngine.connectionMap.has(id) && w.__canvasEngine.getConnectionGeometry(conn) !== null,
            }
          }, [b, link])
          expect((await state()).held, 'VOID otherwise: the connection is not in the window').toBe(false)
          if (reverse) {
            // From the list of the whole model, as the « Shapes » panel does.
            await page.evaluate((id) => (window as any).__modelStore.getState().deleteObject(id), to)
          } else {
            await selectShapeById(page, alone)
            const centre = await shapeScreenCenter(page, alone)
            await page.mouse.click(centre.x, centre.y, { button: 'right' })
            await page.getByTestId('ctx-object-delete-from-model').click()
          }
          await page.waitForTimeout(1_000)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), b)
          await editable(page, b)
          await page.waitForTimeout(2_000)
          const opened = await state()
          await page.getByTestId('add-shape').click()
          await page.getByTestId('quick-add-system').click()
          await page.waitForTimeout(5_000)
          expect(await savedWithin(page, 30_000)).not.toBeNull()
          const edited = await state()
          await enter(page, ws, summary, b)
          await page.waitForTimeout(3_000)
          const reloaded = await state()
          const objects = (await lists(page, b))!.objects
          observe({ kind, gesture: 'delete', reverse, opened, edited, reloaded, objects: objects.length })
          expect(objects).toContain(from)
          if (reverse) {
            expect(objects).not.toContain(to)
            expect([opened.drawn, edited.drawn, reloaded.drawn]).toEqual([false, false, false])
          } else {
            expect(objects, 'VOID otherwise: the edit is written').toHaveLength(3)
            expect(reloaded).toEqual({ listed: true, held: true, drawn: true })
          }
        } finally { await context.close() }
      })
    }

    for (const mineLast of [false, true]) {
      test(mineLast
        ? 'two tabs: the other one puts an object back, then this one takes it off while the diagram opens: it goes'
        : 'two tabs: this one takes an object off while the diagram opens, the other one does too, then undoes it: it stays', async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        try {
          await enter(page, ws, summary)
          const b = await blank(page, `${tag} both B ${mineLast}`)
          const shared = await system(page, `${tag} both ${mineLast}`)
          const a = await blank(page, `${tag} both A ${mineLast}`)
          await page.evaluate((id) => (window as any).__modelStore.getState().addObjectToDiagram(id), shared)
          expect(await savedWithin(page, 40_000)).not.toBeNull()
          await page.waitForTimeout(3_000)
          await enter(page, ws, summary, b)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
          await editable(page, a)
          // The same browser, so the same IndexedDB: a second tab of Paul's.
          const other = await context.newPage()
          await enter(other, ws, summary, b)
          await expect.poll(async () => (await lists(other, b))?.objects).toEqual([shared])
          // Listed is not drawn: the object itself comes with the server's render.
          // Without it nobody can take the shape off, and Undo would do nothing.
          await other.waitForFunction((id) => (window as any).__modelStore.getState().objects.some((o: any) => o.id === id), shared)

          // The server is slow for the first tab only, until it is let go.
          let letGo = () => {}
          const until = new Promise<void>((resolve) => { letGo = resolve })
          await page.route('**/api/model/diagram-render**', async (route) => { await until; await route.continue().catch(() => {}) })
          const mine = async () => {
            const early = await page.evaluate((id) => {
              const w = window as any
              const ready = w.__automergeStatus.getState().editReady as boolean
              w.__modelStore.getState().removeObjectFromDiagram(id)
              return !ready
            }, shared)
            expect(early, 'VOID otherwise: the document is not there yet').toBe(true)
          }
          const theirs = async () => {
            await other.bringToFront()
            await other.evaluate((id) => (window as any).__modelStore.getState().removeObjectFromDiagram(id), shared)
            await expect.poll(async () => (await lists(other, b))?.objects).toEqual([])
            await other.waitForTimeout(700)
            expect((await lists(other, b))?.objects, 'VOID otherwise: still off, there is something to undo').toEqual([])
            const mac = await other.evaluate(() => /mac/i.test((navigator as any).userAgentData?.platform || navigator.platform))
            await other.keyboard.press(`${mac ? 'Meta' : 'Control'}+Z`)
            await expect.poll(async () => (await lists(other, b))?.objects, { message: 'VOID otherwise: undone' }).toEqual([shared])
            await other.waitForTimeout(1_500)
          }
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), b)
          await page.waitForFunction(() => !(window as any).__automergeStatus.getState().editReady)
          if (mineLast) { await theirs(); await mine() } else { await mine(); await theirs() }
          await page.bringToFront()
          letGo()
          await editable(page, b)
          await page.waitForTimeout(6_000)
          const opened = { here: (await lists(page, b))!.objects, there: (await lists(other, b))!.objects }
          await page.getByTestId('add-shape').click()
          await page.getByTestId('quick-add-system').click()
          await page.waitForTimeout(6_000)
          const saved = await savedWithin(page, 30_000)
          const edited = { here: (await lists(page, b))!.objects, there: (await lists(other, b))!.objects }
          const elsewhere = (await seenElsewhere(browser, ws, summary, b))!.objects
          observe({ kind, gesture: 'two tabs', mineLast, shared, opened, edited, elsewhere, saved })
          const has = [opened.here, opened.there, edited.here, edited.there, elsewhere].map((ids) => ids.includes(shared))
          expect(has).toEqual(has.map(() => !mineLast))
          expect(elsewhere, 'VOID otherwise: the edit is written').toHaveLength(mineLast ? 1 : 2)
          expect(saved).not.toBeNull()
        } finally { await context.close() }
      })
    }

    for (const [readable, undo] of [[true, true], [false, true], [false, false]] as const) {
      test(`an object taken off while the diagram opens${undo ? ', then undone and redone at once' : ', left and opened again'}${readable ? '' : ', the tabs\' gestures unreadable for good'}: nothing flickers, and it is saved`, async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        try {
          await enter(page, ws, summary)
          const b = await blank(page, `${tag} blink B ${readable} ${undo}`)
          const taken = await system(page, `${tag} blink ${readable} ${undo}`)
          const a = await blank(page, `${tag} blink A ${readable} ${undo}`)
          // On A too, so loaded before B is: what is not loaded is not drawn, and nobody can take it off.
          await page.evaluate((id) => (window as any).__modelStore.getState().addObjectToDiagram(id), taken)
          expect(await savedWithin(page, 40_000)).not.toBeNull()
          await enter(page, ws, summary, b)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
          await editable(page, a)
          expect(await savedWithin(page, 40_000)).not.toBeNull()
          if (!readable) {
            await page.evaluate(() => {
              const w = window as any
              const get = IDBObjectStore.prototype.get
              w.__refusedReads = 0
              IDBObjectStore.prototype.get = function (key: any) {
                if (!String(key).includes('diagram-member-last-gestures')) return get.call(this, key)
                w.__refusedReads += 1
                throw new DOMException('refused by the test', 'UnknownError')
              }
            })
          }
          const uncompared: string[] = []
          page.on('console', (said) => { if (said.text().includes("not compared with the other tabs' gestures")) uncompared.push(said.text()) })
          let letGo = () => {}
          const until = new Promise<void>((resolve) => { letGo = resolve })
          await page.route('**/api/model/diagram-render**', async (route) => { await until; await route.continue().catch(() => {}) })
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), b)
          await page.waitForFunction(() => !(window as any).__automergeStatus.getState().editReady)
          await expect.poll(async () => (await lists(page, b))?.objects, { message: 'VOID otherwise: painted' }).toEqual([taken])
          const early = await page.evaluate(({ diagram, id }) => {
            const w = window as any
            const loaded = w.__modelStore.getState().objects.some((o: any) => o.id === id) as boolean
            const ready = !loaded || w.__automergeStatus.getState().editReady as boolean
            w.__modelStore.getState().removeObjectFromDiagram(id)
            // Every change of the screen from here on, a single frame included.
            const listed = () => !!w.__modelStore.getState().diagrams.find((d: any) => d.id === diagram)?.objectIds.includes(id)
            w.__listed = [listed()]
            w.__modelStore.subscribe(() => { if (w.__listed.at(-1) !== listed()) w.__listed.push(listed()) })
            return !ready
          }, { diagram: b, id: taken })
          expect(early, 'VOID otherwise: the object is loaded, the document is not there yet').toBe(true)
          const listed = () => page.evaluate(() => [...(window as any).__listed] as boolean[])
          letGo()
          await editable(page, b)
          if (undo) {
            const mod = await page.evaluate(() => /mac/i.test((navigator as any).userAgentData?.platform || navigator.platform)) ? 'Meta' : 'Control'
            await page.keyboard.press(`${mod}+Z`)
            await expect.poll(async () => (await lists(page, b))?.objects, { message: 'undone' }).toEqual([taken])
            await page.waitForTimeout(300)
            await page.keyboard.press(`${mod}+Shift+Z`)
            await expect.poll(async () => (await lists(page, b))?.objects, { message: 'redone' }).toEqual([])
          } else {
            for (const id of [a, b]) {
              await page.evaluate((to) => (window as any).__modelStore.getState().setCurrentDiagram(to), id)
              await editable(page, id)
            }
            expect(uncompared, 'VOID otherwise: left and opened again before the write').toEqual([])
          }
          const saved = await savedWithin(page, 45_000)
          await page.waitForTimeout(3_000)
          const screen = await listed()
          const refused = await page.evaluate(() => (window as any).__refusedReads as number | undefined)
          const elsewhere = (await seenElsewhere(browser, ws, summary, b))!.objects
          observe({ kind, gesture: 'undo and redo at the open', readable, undo, screen, saved, refused, uncompared, elsewhere })
          if (!readable) expect(refused, 'VOID otherwise: the readings were refused').toBeGreaterThan(0)
          // the tabs' copies answer for the database, so nothing waits and nothing is left uncompared.
          expect(uncompared).toEqual([])
          expect(screen, 'off, undone, redone: nothing else').toEqual(undo ? [false, true, false] : [false])
          expect(saved).not.toBeNull()
          if (!readable && !undo) expect(saved, 'no wait for the database to answer again').toBeLessThan(4_000)
          expect(elsewhere).toEqual([])
        } finally { await context.close() }
      })
    }

    // The owner's rule: the version Paul started from first, the hour of the
    // gestures only when Marie started from the same one.
    for (const [what, theirs, shift, mineLast] of [
      ['Marie moves it after, from the same place: hers, Paul\'s to review', 'after', 0, false],
      ['Marie moved it before, from the same place: Paul\'s', 'before', 0, true],
      ['Marie moved it twice before, Paul had seen neither: hers, whatever the hour', 'twice', 0, false],
      ['the same, Paul\'s clock an hour behind: hers', 'twice', -3_600_000, false],
    ] as const) {
      test(`Paul moves an object while the diagram opens, ${what}`, async ({ browser }) => {
        const ws = workspace()
        const { context, page } = await profile(browser, PAUL)
        const marie = await profile(browser, MARIE)
        try {
          await enter(page, ws, summary)
          const b = await blank(page, `${tag} place B ${theirs} ${shift}`)
          const moved = await system(page, `${tag} place ${theirs} ${shift}`)
          // Placed there once: with no place of the diagram's, nothing says what
          // Paul started from, and the hour alone decides.
          await page.evaluate((id) => (window as any).__modelStore.getState().moveObjectsBatch([{ id, position: { x: 100, y: 40 } }]), moved)
          await page.waitForTimeout(1_500)
          const a = await blank(page, `${tag} place A ${theirs} ${shift}`)
          await page.evaluate((id) => (window as any).__modelStore.getState().addObjectToDiagram(id), moved)
          expect(await savedWithin(page, 40_000)).not.toBeNull()
          await enter(marie.page, ws, summary, b)
          await enter(page, ws, summary, b)
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
          await editable(page, a)
          const place = (on: Page) => on.evaluate(({ diagram, id }) => {
            const at = (window as any).__modelStore.getState().diagrams.find((d: any) => d.id === diagram)?.layouts?.[id]?.position
            return at ? Math.round(at.x) : null
          }, { diagram: b, id: moved })
          const moveTo = (on: Page, x: number, clock = 0) => on.evaluate(({ id, to, by }) => {
            const now = Date.now
            if (by) Date.now = () => now() + by
            try { (window as any).__modelStore.getState().moveObjectsBatch([{ id, position: { x: to, y: 40 } }]) } finally { Date.now = now }
          }, { id: moved, to: x, by: clock })

          let letGo = () => {}
          const until = new Promise<void>((resolve) => { letGo = resolve })
          await page.route('**/api/model/diagram-render**', async (route) => { await until; await route.continue().catch(() => {}) })
          await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), b)
          await page.waitForFunction(() => !(window as any).__automergeStatus.getState().editReady)
          await expect.poll(async () => (await lists(page, b))?.objects, { message: 'VOID otherwise: painted' }).toEqual([moved])
          const mine = async () => {
            const ready = await page.evaluate(() => (window as any).__automergeStatus.getState().editReady as boolean)
            expect(ready, 'VOID otherwise: the document is not there yet').toBe(false)
            // A closed diagram may have no places; it never has one of hers.
            expect([null, 100], 'VOID otherwise: Paul has seen none of her moves').toContain(await place(page))
            await moveTo(page, 700, shift)
          }
          const hers = async () => {
            for (const x of theirs === 'twice' ? [500, 300] : [300]) {
              await moveTo(marie.page, x)
              await marie.page.waitForTimeout(1_500)
              expect(await savedWithin(marie.page, 30_000)).not.toBeNull()
            }
          }
          // Two seconds apart: a change is dated to the second.
          if (theirs !== 'after') { await hers(); await page.waitForTimeout(2_500); await mine() } else { await mine(); await page.waitForTimeout(2_500); await hers() }
          letGo()
          await editable(page, b)
          await page.waitForTimeout(6_000)
          // With a row to review the badge says so, and never « Synced ».
          const status = mineLast ? 'ready' : 'review'
          const from = Date.now()
          await expect(syncBar(page)).toHaveAttribute('data-status', status, { timeout: 30_000 })
          const saved = Date.now() - from
          const seen = { paul: await place(page), marie: await place(marie.page) }
          observe({ kind, gesture: 'two people, one place', theirs, shift, moved, seen, saved })
          const wanted = mineLast ? 700 : 300
          expect(seen).toEqual({ paul: wanted, marie: wanted })
          const review = page.getByTestId('epoch-overrides-review')
          if (mineLast) { await expect(review, 'nothing was lost').toHaveCount(0); return }
          // Paul's place is offered back, and re-applied it is Marie's too.
          await review.click()
          const row = page.locator('[data-testid^="override-places-"]')
          await expect(row).toHaveCount(1)
          await expect(row).toContainText(`${tag} place B ${theirs} ${shift}`)
          await page.screenshot({ path: test.info().outputPath(`places-row-${kind}.png`) })
          await page.getByTestId('epoch-overrides-reapply').click()
          await expect.poll(async () => ({ paul: await place(page), marie: await place(marie.page) }), { timeout: 20_000 })
            .toEqual({ paul: 700, marie: 700 })
          await expect(row).toHaveCount(0)
          await expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
          await page.reload()
          await page.waitForTimeout(4_000)
          await expect(review, 'decided: not offered again').toHaveCount(0)
        } finally { await marie.context.close(); await context.close() }
      })
    }

    test('the browser\'s database dead, an object cut from the diagram that opens and pasted on another: the tab closed at once, the paste is saved', async ({ browser }) => {
      const ws = workspace()
      const { context, page } = await profile(browser, PAUL)
      let closed = false
      try {
        await enter(page, ws, summary)
        const b = await blank(page, `${tag} dead B`)
        const taken = await system(page, `${tag} dead`)
        const a = await blank(page, `${tag} dead A`)
        await page.evaluate((id) => (window as any).__modelStore.getState().addObjectToDiagram(id), taken)
        expect(await savedWithin(page, 40_000)).not.toBeNull()
        const other = await blank(page, `${tag} dead other`)
        // Opened once by this page, `other` is in its store; the object is loaded with A.
        await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), a)
        await editable(page, a)
        expect(await savedWithin(page, 40_000)).not.toBeNull()
        await page.evaluate(() => {
          const w = window as any
          w.__refused = { reads: 0, writes: 0 }
          const refuse = (what: 'reads' | 'writes') => function () {
            w.__refused[what] += 1
            throw new DOMException('refused by the test', 'UnknownError')
          }
          const s = IDBObjectStore.prototype as any
          for (const name of ['get', 'getAll', 'openCursor']) s[name] = refuse('reads')
          for (const name of ['put', 'add', 'delete']) s[name] = refuse('writes')
        })
        let letGo = () => {}
        const until = new Promise<void>((resolve) => { letGo = resolve })
        await page.route('**/api/model/diagram-render**', async (route) => { await until; await route.continue().catch(() => {}) })
        await page.evaluate((id) => (window as any).__modelStore.getState().setCurrentDiagram(id), b)
        await page.waitForFunction(() => !(window as any).__automergeStatus.getState().editReady)
        await expect.poll(async () => (await lists(page, b))?.objects, { message: 'VOID otherwise: painted' }).toEqual([taken])
        const early = await page.evaluate(({ from, to, id }) => {
          const w = window as any
          const s = w.__modelStore.getState()
          const loaded = s.objects.some((o: any) => o.id === id) as boolean
          const ready = w.__automergeStatus.getState().editReady as boolean
          s.removeObjectFromDiagram(id, from)
          s.addObjectToDiagram(id, to)
          return { loaded, ready }
        }, { from: b, to: other, id: taken })
        expect(early, 'VOID otherwise: the object is loaded, the document is not there yet').toEqual({ loaded: true, ready: false })
        // Soon after the gesture: nothing may wait for the database.
        await page.waitForTimeout(1_300)
        const refused = await page.evaluate(() => (window as any).__refused as { reads: number; writes: number })
        const ready = await page.evaluate(() => (window as any).__automergeStatus.getState().editReady as boolean)
        await page.close()
        letGo()
        await context.close()
        closed = true
        const elsewhere = (await seenElsewhere(browser, ws, summary, other))!.objects
        const cut = (await seenElsewhere(browser, ws, summary, b))!.objects
        observe({ kind, gesture: 'dead database, cut and pasted', refused, ready, taken, elsewhere, cut })
        expect(ready, 'VOID otherwise: the first diagram had no document until the end').toBe(false)
        expect(refused.reads * refused.writes, 'VOID otherwise: the database was dead').toBeGreaterThan(0)
        expect(elsewhere, 'the paste').toEqual([taken])
      } finally { if (!closed) await context.close() }
    })

    test('a diagram duplicated, one imported and an AI edit, the server slow: all saved', async ({ browser }) => {
      const ws = workspace()
      const { context, page } = await profile(browser, PAUL)
      try {
        await enter(page, ws, summary)
        const name = `${tag} original`
        const original = await blank(page, name)
        const kept = await system(page, `${tag} kept`)
        await page.waitForTimeout(3_000)
        await slowRender(page, 3_000)
        const cards = async () => {
          await page.getByTestId('nav-menu').click()
          await page.getByTestId('nav-diagrams').click()
        }

        await cards()
        await page.getByTestId('diagrams-search').fill(name)
        await page.getByTestId(`diagram-card-${original}`).hover()
        await page.getByTestId(`diagram-menu-${original}`).click()
        await page.getByTestId('diagram-duplicate').click()
        await expect(page.getByTestId('diagram-duplicate')).toHaveCount(0, { timeout: 60_000 })
        const copy = await page.evaluate(([from, id]) => (window as any).__modelStore.getState().diagrams
          .find((d: any) => d.id !== from && d.objectIds.includes(id))?.id as string | undefined, [original, kept])
        const duplicateSaved = await savedWithin(page, 40_000)
        expect(copy, 'the copy exists').toBeTruthy()
        const copyElsewhere = await seenElsewhere(browser, ws, summary, copy!)

        await page.getByTestId('create-diagram-button').click()
        await page.getByTestId('create-import').click()
        await page.getByTestId('import-textarea').fill(`workspace {\n model {\n  u = person "${tag} U"\n  s = softwareSystem "${tag} S"\n  u -> s "uses"\n }\n views {\n  systemContext s "ctx" "${tag} view" {\n   include *\n  }\n }\n}`)
        await page.getByTestId('import-parse').click()
        await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 60_000 })
        await page.getByTestId('import-generate').click()
        await expect.poll(async () => (await page.request.get(`/api/model/objects/search?${new URLSearchParams({ ...ws, q: `${tag} S`, limit: '10' })}`)).text(),
          { timeout: 90_000, message: 'the import reaches the server' }).toContain(`${tag} S`)
        const importSaved = await savedWithin(page, 40_000)

        await enter(page, ws, summary, original)
        const answer = await page.request.post('/api/ai/tools/create_model_object', {
          headers: { origin: test.info().project.use.baseURL! }, data: { ...ws, input: { type: 'system', name: `${tag} by AI` } },
        })
        expect(answer.ok(), await answer.text()).toBe(true)
        const aiSaved = await savedWithin(page, 40_000)

        observe({ kind, gesture: 'others', duplicateSaved, copyElsewhere, importSaved, aiSaved })
        expect({ duplicate: duplicateSaved !== null, import: importSaved !== null, ai: aiSaved !== null }).toEqual({ duplicate: true, import: true, ai: true })
        expect(copyElsewhere!.objects).toEqual([kept])
      } finally { await context.close() }
    })
  })
}
