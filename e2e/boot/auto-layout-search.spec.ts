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

/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFileSync } from 'node:fs'
import { test, expect, type Browser, type Page } from '@playwright/test'
import { submitDevLogin } from '../support/devLogin'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'
import { goOffline, goOnline, gotoView, installServerRouting, shapeScreenCenter } from './helpers'

/**
 * Auto-layout shows a quick layout, then looks for a better one in the background and
 * puts it in place, unless somebody changed the diagram meanwhile.
 *
 * What the unit tests stand in for is real here: the layout workers, our own write
 * coming back from the document and the server (it must not pass for somebody else's
 * change), a colleague in another browser.
 *
 * The view is pret "SynchronizationFlow": the search improves it whatever ids the import
 * draws, with its derived lines and without, as a summary workspace holds it (six imports
 * of each, 2026-12-25). On most other views that depends on the import.
 *
 * Runs on an ordinary workspace, then on one promoted to `registrySummaryOnly`, where the
 * server renders the diagram again after each write. That half needs a platform admin.
 *
 * Needs the boot stack with AUTH=on (or dual), AUTH_DEV_LOGIN=on, ORG_SEED=on, and for the
 * second half E2E_AUTH_PLATFORM_EMAIL, the PLATFORM_ADMIN_BOOTSTRAP_EMAIL of the stack.
 */
const DSL = readFileSync('src/lib/structurizr/fixtures/pret.dsl', 'utf8')
  .replace(/^ {4}views \{$/m, `$&
        component dataverse "SharedLines" {
            include catCollections catBookcases catPlaces catContacts
        }`)
const FOUND = /^a better layout was found/i
const STOPPED = /^the search for a better layout stopped/i

type Placed = Record<string, { x: number; y: number }>
/** `tablesUrl`: "DataverseComponents"; `sharedUrl`: a diagram that draws three of its lines. */
type Fixture = { email: string; url: string; tablesUrl: string; sharedUrl: string }
let fixture: Fixture
const PLATFORM_EMAIL = process.env.E2E_AUTH_PLATFORM_EMAIL

/** Another browser: nothing shared with the test's own page, not even its options. */
async function anotherBrowser(browser: Browser): Promise<Page> {
  const { baseURL, locale } = test.info().project.use
  return (await browser.newContext({ baseURL, locale })).newPage()
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/app')
  const devLogin = page.getByTestId('dev-login-email')
  await devLogin.waitFor({ state: 'visible', timeout: 45_000 })
  await submitDevLogin(page, email)
  await page.waitForURL(/\/app\/landscape\/[^/]+\/version\/[^/]+/, { timeout: 90_000 })
  await waitForWorkspaceProjected(page)
}

async function importFixture(browser: Browser, email: string): Promise<Fixture> {
  const page = await anotherBrowser(browser)
  await signIn(page, email)
  const before = new URL(page.url()).pathname
  const name = `auto-layout-e2e-${Date.now()}`
  await page.getByTestId('nav-menu').click()
  await page.getByTestId('workspace-landscapes').click()
  await page.getByTestId('new-landscape-name').fill(name)
  await page.getByTestId('new-landscape-add').click()
  await expect(page.getByTestId('nav-menu')).toContainText(name, { timeout: 60_000 })
  await page.keyboard.press('Escape')
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 30_000 }).not.toBe(before)
  await waitForWorkspaceProjected(page)
  await gotoView(page, 'diagrams')
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-import').click()
  await page.getByTestId('import-textarea').fill(DSL)
  await page.getByTestId('import-parse').click()
  await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 30_000 })
  await page.getByTestId('import-generate').click()
  await page.waitForURL(/\/diagram\//, { timeout: 60_000 })
  const workspace = new URL(page.url()).pathname.match(/^\/app\/landscape\/[^/]+\/version\/[^/]+/)![0]
  const [id, tablesId, sharedId] = await page.evaluate(() => ['SynchronizationFlow', 'DataverseComponents', 'SharedLines'].map((name) => (window as any).__modelStore.getState().diagrams.find((d: any) => d.name === name).id as string))
  await expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: 60_000 })
  await page.context().close()
  const at = (diagram: string) => `${workspace}/diagram/${diagram}`
  return { email, url: at(id), tablesUrl: at(tablesId), sharedUrl: at(sharedId) }
}

/** Promotes the workspace through the operator's route, with nobody connected to it. */
async function promote(browser: Browser, { email, url }: Fixture): Promise<void> {
  const [, landscapeId, versionId] = url.match(/landscape\/([^/]+)\/version\/([^/]+)/)!
  const page = await anotherBrowser(browser)
  await signIn(page, email)
  await page.goto('about:blank')
  let answer = ''
  await expect.poll(async () => {
    // The route waits out its own fence (15 s) and checks the workspace: well over the default timeout.
    const response = await page.request.post(`${process.env.E2E_BOOT_API ?? 'http://localhost:3002'}/api/platform/workspace/promote-summary`, {
      data: { landscapeId, versionId, apply: true }, timeout: 180_000,
    })
    answer = await response.text()
    return response.status()
  }, { timeout: 240_000, intervals: [3_000], message: () => `promotion refused: ${answer}` } as any).toBe(200)
  await page.context().close()
}

async function open(page: Page, url = fixture.url): Promise<void> {
  await page.goto(url)
  await waitForWorkspaceProjected(page)
  await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? 0)).toBeGreaterThan(5)
}

/** Where every shape of the open diagram is, in the store. In 3D a shape nobody placed
 * there shows where it is in 2D. */
function placed(page: Page, board: '2d' | '3d' = '2d'): Promise<Placed> {
  return page.evaluate((space) => {
    const s = (window as any).__modelStore.getState()
    const d = s.diagrams.find((x: any) => x.id === s.currentDiagramId)
    return Object.fromEntries(d.objectIds.map((id: string) => {
      const at = ((space === '3d' && d.layouts3d?.[id]) || d.layouts[id]).position
      return [id, { x: Math.round(at.x), y: Math.round(at.y) }]
    }))
  }, board)
}

/** What a diagram draws on both boards: the place of every shape, the route of every line.
 * The 3D board takes from the 2D route each field its own does not have (viewLayouts.ts). */
function drawn(page: Page, name: string): Promise<unknown> {
  return page.evaluate(async (wanted) => {
    const { CONNECTION_3D_TWINS, connectionsByRouteKey, drawnRoute } = await import(/* @vite-ignore */ '/src/lib/history/modelDiff.ts' as string)
    const { connectionRouteKey } = await import(/* @vite-ignore */ '/src/lib/diagrams/lowerRouting.ts' as string)
    const s = (window as any).__modelStore.getState()
    const d = s.diagrams.find((x: any) => x.name === wanted)
    const byKey = connectionsByRouteKey(s.connections)
    // "No bends" is an empty list or no field at all, and draws the same straight line:
    // the first 3D edit writes the list, and its undo leaves it (`forkRoute3d`).
    const asDrawn = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => !(Array.isArray(value) && value.length === 0)))
    const route = (key: string, board: string) => {
      const flat = drawnRoute(d, key, byKey, '2d') ?? {}
      if (board === '2d') return asDrawn(flat)
      const own = drawnRoute(d, key, byKey, '3d') ?? {}
      return asDrawn(Object.fromEntries(Object.entries(CONNECTION_3D_TWINS).map(([twin, field]) => [field, own[twin] ?? flat[field as string]])))
    }
    const byId = <T>(ids: string[], of: (id: string) => T) => Object.fromEntries([...ids].sort().map((id) => [id, of(id)]))
    return JSON.parse(JSON.stringify(['2d', '3d'].map((board) => ({
      shapes: byId(d.objectIds, (id) => ((board === '3d' && d.layouts3d?.[id]) || d.layouts[id]).position),
      lines: byId(d.connectionIds.map((id: string) => connectionRouteKey(s.connections.find((c: any) => c.id === id))), (key) => route(key, board)),
    }))))
  }, name)
}

/** The same places, as a server render of a summary workspace writes them on the shapes. */
function stamped(page: Page): Promise<Placed> {
  return page.evaluate(() => {
    const s = (window as any).__modelStore.getState()
    const d = s.diagrams.find((x: any) => x.id === s.currentDiagramId)
    return Object.fromEntries(s.objects.filter((o: any) => d.objectIds.includes(o.id)).map((o: any) => [o.id, { x: Math.round(o.position.x), y: Math.round(o.position.y) }]))
  })
}

const notice = (page: Page) => page.getByTestId('auto-layout-notice')
const autoLayout = (page: Page) => page.getByTestId('auto-layout').click()
const undo = (page: Page) => page.getByTestId('toolpill-undo').click()

/** Drag a shape by hand, far enough to see it. */
async function drag(page: Page, id: string, by: { x: number; y: number }): Promise<void> {
  const at = await shapeScreenCenter(page, id)
  await page.mouse.move(at.x, at.y)
  await page.mouse.down()
  await page.mouse.move(at.x + by.x / 2, at.y + by.y / 2, { steps: 4 })
  await page.mouse.move(at.x + by.x, at.y + by.y, { steps: 4 })
  await page.mouse.up()
}

/** Each round of the search takes this much longer, as on a larger diagram. */
function slowSearch(page: Page, ms: number): Promise<void> {
  return page.evaluate((wait) => {
    const send = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (this: Worker, message: any, ...rest: any[]) {
      if (message?.job?.kind === 'search') setTimeout(() => send.call(this, message, ...rest), wait)
      else send.call(this, message, ...rest)
    }
  }, ms)
}

/** Records how long the page went without answering, from now on. */
function watchFreezes(page: Page): Promise<void> {
  return page.evaluate(() => {
    let last = performance.now()
    ;(window as any).__longestGap = 0
    setInterval(() => {
      const now = performance.now()
      ;(window as any).__longestGap = Math.max((window as any).__longestGap, now - last)
      last = now
    }, 10)
  })
}

for (const summary of [false, true]) test.describe(`Auto-layout and its background search, ${summary ? 'summary' : 'ordinary'} workspace`, () => {
  test.skip(summary && !PLATFORM_EMAIL, 'set E2E_AUTH_PLATFORM_EMAIL to the platform admin of the stack')

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(480_000)
    fixture = await importFixture(browser, summary ? PLATFORM_EMAIL! : `e2e-auto-layout-${Date.now()}@example.com`)
    if (summary) await promote(browser, fixture)
  })

  test.beforeEach(async ({ page }) => {
    await installServerRouting(page)
    await signIn(page, fixture.email)
    await open(page)
    // This view's search is over in a moment, and the scenarios act while it runs.
    await slowSearch(page, 1_000)
    // Not the plane this half is about: void, not green.
    expect(await page.evaluate(() => !!(window as any).__bridgeDebug?.().registrySummaryOnly)).toBe(summary)
  })

  test('shows the quick layout, then a better one; one undo takes both back; a reload keeps it', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    const mine = await placed(page)
    await watchFreezes(page)

    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    expect(quick).not.toEqual(mine)
    // Our own write comes back from the document and the server while the search runs.
    await expect(notice(page)).toContainText(FOUND, { timeout: 30_000 })
    const better = await placed(page)
    expect(better).not.toEqual(quick)
    const gap = await page.evaluate(() => (window as any).__longestGap as number)
    console.log(`longest time the page did not answer: ${Math.round(gap)} ms`)
    expect(gap).toBeLessThan(500)

    await undo(page)
    expect(await placed(page)).toEqual(mine)
    await page.getByTestId('toolpill-redo').click()
    expect(await placed(page)).toEqual(better)

    await page.waitForTimeout(4_000)
    expect(await placed(page)).toEqual(better)
    await page.reload()
    await open(page)
    expect(await placed(page)).toEqual(better)

    // Clicked again on what it made, it changes nothing.
    await drag(page, shape, { x: 40, y: 40 })
    await autoLayout(page)
    await expect(notice(page)).toContainText(FOUND, { timeout: 30_000 })
    const settled = await placed(page)
    await autoLayout(page)
    await page.waitForTimeout(1_500)
    expect(await placed(page)).toEqual(settled)
  })

  test('goes on when the server sends our own quick layout back', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await slowSearch(page, 5_000)
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    // The render comes once the user has been quiet for 2.5 s: before the search ends.
    expect(await stamped(page), 'nothing left for the render to change').not.toEqual(quick)
    if (summary) await expect.poll(() => stamped(page), { timeout: 15_000 }).toEqual(quick)
    else await page.waitForTimeout(4_000)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    expect(await placed(page)).toEqual(quick)
    await expect(notice(page)).toContainText(FOUND, { timeout: 60_000 })
    expect(await placed(page)).not.toEqual(quick)
  })

  test('in 3D, lays out that board only, as one undo step', async ({ page }) => {
    const flat = await placed(page)
    await page.getByTestId('view-3d').click()
    await page.waitForTimeout(1_500)
    const before = await placed(page, '3d')
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout')).toBeEnabled()
    await expect(page.getByTestId('auto-layout-stop')).toHaveCount(0, { timeout: 30_000 })
    console.log(`3D: ${(await notice(page).allTextContents()).join() || 'no search'}`)
    expect(await placed(page, '3d')).not.toEqual(before)
    expect(await placed(page)).toEqual(flat)
    await undo(page)
    expect(await placed(page, '3d')).toEqual(before)
    await page.getByTestId('view-2d').click()
    expect(await placed(page)).toEqual(flat)
  })

  test('undone, redone and undone again, saved each time, gives both boards back; a diagram that shares its lines keeps its own', async ({ page, browser }) => {
    const look = async (at: Page) => {
      await at.goto(fixture.sharedUrl)
      await waitForWorkspaceProjected(at)
      await expect.poll(() => at.evaluate(() => {
        const s = (window as any).__modelStore.getState()
        const ids = s.diagrams.find((d: any) => d.name === 'SharedLines')?.connectionIds ?? []
        return ids.filter((id: string) => s.connections.some((c: any) => c.id === id && c.kind !== 'lower')).length
      })).toBe(3)
      await at.waitForTimeout(1_000)
      return drawn(at, 'SharedLines')
    }
    const shared = await look(page)
    await open(page, fixture.tablesUrl)
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    const saved = async () => {
      await page.waitForTimeout(2_500)
      await expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
    }
    await saved()
    const before = await drawn(page, 'DataverseComponents')
    for (const board of ['2d', '3d']) {
      await page.getByTestId(`view-${board}`).click()
      await page.waitForTimeout(1_500)
      await autoLayout(page)
      await expect(page.getByTestId('auto-layout')).toBeEnabled()
      await expect(page.getByTestId('auto-layout-stop')).toHaveCount(0, { timeout: 30_000 })
      const after = await drawn(page, 'DataverseComponents')
      expect(after).not.toEqual(before)
      await saved()
      expect(await drawn(page, 'DataverseComponents'), `${board}: laid out`).toEqual(after)
      for (const [step, want] of [['undo', before], ['redo', after], ['undo', before]] as const) {
        await page.getByTestId(`toolpill-${step}`).click()
        expect(await drawn(page, 'DataverseComponents'), `${board}: ${step}`).toEqual(want)
        await saved()
        expect(await drawn(page, 'DataverseComponents'), `${board}: ${step}, saved`).toEqual(want)
      }
    }
    const colleague = await anotherBrowser(browser)
    await signIn(colleague, fixture.email)
    await open(colleague, fixture.tablesUrl)
    await expect.poll(() => drawn(colleague, 'DataverseComponents'), { timeout: 30_000 }).toEqual(before)
    expect(await look(colleague)).toEqual(shared)
    await colleague.context().close()
  })

  test('gives way to a shape the user moves during the search', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    await drag(page, shape, { x: -80, y: 70 })
    const mine = await placed(page)
    await expect(notice(page)).toContainText(STOPPED, { timeout: 30_000 })
    await page.waitForTimeout(3_500)
    expect(await placed(page)).toEqual(mine)
  })

  test('gives way to a shape a colleague moves during the search', async ({ page, browser }) => {
    const colleague = await anotherBrowser(browser)
    await signIn(colleague, fixture.email)
    await open(colleague)
    const ids = Object.keys(await placed(page))
    const shape = ids[1]
    await drag(page, ids[0], { x: 60, y: 90 })

    // A button held down keeps a finished search waiting, up to ten seconds: enough
    // for the colleague's move to arrive.
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    await page.mouse.move(400, 700)
    await page.mouse.down({ button: 'middle' })
    await expect.poll(() => placed(colleague), { timeout: 15_000, message: 'the colleague never saw the quick layout' }).toEqual(quick)
    await colleague.evaluate((id) => {
      const s = (window as any).__modelStore.getState()
      const at = s.diagrams.find((d: any) => d.id === s.currentDiagramId).layouts[id].position
      s.moveObject(id, { x: at.x + 33, y: at.y + 55 })
    }, shape)
    const theirs = (await placed(colleague))[shape]
    await page.waitForTimeout(1_500)
    await page.mouse.up({ button: 'middle' })

    await expect(notice(page)).toContainText(STOPPED, { timeout: 30_000 })
    await expect.poll(async () => (await placed(page))[shape], { timeout: 15_000 }).toEqual(theirs)
    expect(await placed(page)).toEqual({ ...quick, [shape]: theirs })
    expect(await placed(colleague)).toEqual({ ...quick, [shape]: theirs })
    await colleague.context().close()
  })

  test('goes on when a colleague only comments', async ({ page, browser }) => {
    const colleague = await anotherBrowser(browser)
    await signIn(colleague, fixture.email)
    await open(colleague)
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    await page.mouse.move(400, 700)
    await page.mouse.down({ button: 'middle' })
    const comment = await colleague.evaluate(() => {
      const s = (window as any).__modelStore.getState()
      return s.addComment({ diagramId: s.currentDiagramId, type: 'question', text: 'why?', position: { x: 0, y: 0 }, author: 'Marie', resolved: false, pinned: false, replies: [] }) as string
    })
    await page.waitForTimeout(2_500)
    expect(await placed(page), 'the better layout must not be there before the comment').toEqual(quick)
    await page.mouse.up({ button: 'middle' })
    await expect(notice(page)).toContainText(FOUND, { timeout: 30_000 })
    await expect.poll(() => page.evaluate((id) => (window as any).__modelStore.getState().comments.some((c: any) => c.id === id), comment)).toBe(true)
    await colleague.context().close()
  })

  test('works offline, and reaches the server once back online', async ({ page, browser }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await page.waitForTimeout(1_000)
    await goOffline(page, { live: true })
    await autoLayout(page)
    await expect(notice(page)).toContainText(FOUND, { timeout: 30_000 })
    const better = await placed(page)
    await page.waitForTimeout(3_000)
    expect(await placed(page)).toEqual(better)
    await goOnline(page)

    const colleague = await anotherBrowser(browser)
    await signIn(colleague, fixture.email)
    await open(colleague)
    await expect.poll(() => placed(colleague), { timeout: 60_000 }).toEqual(better)
    await colleague.context().close()
  })

  test('offline, the page closed as soon as the better layout is there: the next one has it, and the server too', async ({ page, browser }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await page.waitForTimeout(1_000)
    await goOffline(page, { live: true })
    await autoLayout(page)
    await page.waitForFunction(() => /^a better layout was found/i.test(document.querySelector('[data-testid="auto-layout-notice"]')?.textContent ?? ''), undefined, { timeout: 30_000 })
    const better = await placed(page)
    await page.close()

    const next = await page.context().newPage()
    await open(next)
    await expect.poll(() => placed(next), { timeout: 60_000 }).toEqual(better)
    const colleague = await anotherBrowser(browser)
    await signIn(colleague, fixture.email)
    await open(colleague)
    await expect.poll(() => placed(colleague), { timeout: 60_000 }).toEqual(better)
    await colleague.context().close()
    // Written again at most by this opening: nothing moves any more.
    await next.waitForTimeout(3_000)
    expect(await placed(next)).toEqual(better)
  })

  test('says nothing when the user only looks elsewhere, and leaves the layout as it was', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    await gotoView(page, 'model-objects')
    await expect(page.getByTestId('mo-search')).toBeVisible()
    await expect(page.locator('#root')).toContainText('Total objects: 113')
    await page.waitForTimeout(3_000)
    await gotoView(page, 'connections')
    await expect(page.locator('#root')).toContainText('0:N relation')
    await gotoView(page, 'dependencies')
    await expect(page.getByTestId('focus-picker-trigger')).toBeVisible()
    for (let i = 0; i < 3; i += 1) await page.goBack()
    await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? 0)).toBeGreaterThan(5)
    await expect(notice(page)).toHaveCount(0)
    expect(await placed(page)).toEqual(quick)
  })

  test('says nothing either when the canvas goes 3D, and leaves both layouts as they were', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await autoLayout(page)
    await expect(page.getByTestId('auto-layout-stop')).toBeVisible()
    const quick = await placed(page)
    await page.getByTestId('view-3d').click()
    await page.waitForTimeout(6_000)
    await expect(notice(page)).toHaveCount(0)
    await page.getByTestId('view-2d').click()
    expect(await placed(page)).toEqual(quick)
  })

  test('Stop keeps the quick layout', async ({ page }) => {
    const [shape] = Object.keys(await placed(page))
    await drag(page, shape, { x: 60, y: 90 })
    await autoLayout(page)
    await page.getByTestId('auto-layout-stop').click()
    const quick = await placed(page)
    await expect(notice(page)).toHaveCount(0)
    await expect(page.getByTestId('auto-layout')).toBeEnabled()
    await page.waitForTimeout(5_000)
    expect(await placed(page)).toEqual(quick)
  })
})
