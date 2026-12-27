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
import { test, expect, type Browser, type Page } from '@playwright/test'
import { submitDevLogin } from '../support/devLogin'
import { waitForWorkspaceProjected } from '../support/workspaceReady'
import { deleteConnectionInTable, dragNewShapeToCanvas, goOffline, goOnline, gotoConnections, gotoView, installServerRouting } from './helpers'

/**
 * The derived (dashed, `kind: 'lower'`) connections of a diagram stay drawn.
 *
 * The defect (2026-12-24): under boot-from-server the store holds the open
 * diagram only, not the relationships under its derived connections. Opening a
 * diagram re-derived them from that window, found nothing to support them and
 * removed the ones the server had just sent — for ~2.5 s, or until the next
 * reload when the diagram had been opened before. Auto-layout clicked meanwhile
 * did not see them. Any edit that re-derives (a shape added) did the same.
 *
 * Every change of the open diagram's counts is recorded by a store subscriber,
 * so a loss that lasts one frame is seen: polling is not what this asserts on.
 *
 * Needs the boot stack with AUTH=on (or dual), AUTH_DEV_LOGIN=on, ORG_SEED=on.
 */

// Every relationship below is between shapes at least one of which is missing
// from the context view, so that view draws derived connections and nothing else.
const DSL = `workspace "Derived connections" {
    !identifiers hierarchical
    model {
        customer = person "Customer" "Orders things."
        support = person "Support" "Helps customers."
        stripe = softwareSystem "Card processor" "Payments." "External"
        shop = softwareSystem "Shop" "The store." {
            web = container "Web App" "Storefront." "React"
            orders = container "Order Service" "Order lifecycle." "NodeJS" {
                api = component "Order API" "REST." "Express"
                checkout = component "Checkout" "Takes payment." "NodeJS"
            }
            db = container "Orders Database" "History." "PostgreSQL"
        }
        customer -> shop.web "Orders with"
        support -> shop.web "Looks up orders with"
        shop.web -> shop.orders.api "Places orders" "HTTPS"
        shop.orders.api -> shop.db "Stores orders" "SQL"
        shop.orders.checkout -> stripe "Charges cards" "HTTPS"
    }
    views {
        systemContext shop "Context" { include * autoLayout }
        container shop "Containers" { include * autoLayout }
    }
}`

interface Fixture { email: string; workspace: string; context: string; containers: string }
interface Entry { at: number; id: string; members: number; resident: number; direct: number; lower: number }

let fixture: Fixture

/** Installed before the app: logs each change of what the open diagram holds. */
function recordCounts(): void {
  const log: Entry[] = []
  ;(window as any).__derivedLog = log
  const arm = () => {
    const store = (window as any).__modelStore
    if (!store) return void setTimeout(arm, 5)
    let last = ''
    const look = () => {
      const s = store.getState()
      const d = s.diagrams.find((x: any) => x.id === s.currentDiagramId)
      if (!d) return
      const on = new Set(d.connectionIds)
      const members = new Set(d.objectIds)
      const mine = s.connections.filter((c: any) => on.has(c.id))
      const lower = mine.filter((c: any) => c.kind === 'lower').length
      const entry = { id: d.id, members: members.size, resident: s.objects.filter((o: any) => members.has(o.id)).length, direct: mine.length - lower, lower }
      const key = JSON.stringify(entry)
      if (key === last) return
      last = key
      log.push({ at: performance.now(), ...entry })
    }
    look()
    store.subscribe(look)
  }
  arm()
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/app')
  const devLogin = page.getByTestId('dev-login-email')
  await Promise.race([
    devLogin.waitFor({ state: 'visible', timeout: 45_000 }).catch(() => undefined),
    page.waitForURL(/\/app\/landscape\/[^/]+\/version\/[^/]+/, { timeout: 45_000 }).catch(() => undefined),
  ])
  if (await devLogin.isVisible().catch(() => false)) await submitDevLogin(page, email)
  await page.waitForURL(/\/app\/landscape\/[^/]+\/version\/[^/]+/, { timeout: 90_000 })
  await waitForWorkspaceProjected(page)
}

async function importFixture(browser: Browser): Promise<Fixture> {
  const page = await browser.newPage()
  const email = `e2e-derived-${Date.now()}@example.com`
  await signIn(page, email)
  expect(await page.evaluate(() => (window as any).__bootFromServer?.enabled?.() ?? false), 'this spec targets the windowed boot-from-server stack').toBe(true)
  const before = new URL(page.url()).pathname
  const name = `derived-e2e-${Date.now()}`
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
  const ids = await page.evaluate(() => (window as any).__modelStore.getState().diagrams
    .map((d: any) => ({ id: d.id, name: d.name })) as { id: string; name: string }[])
  // By name: a new landscape comes with an empty context diagram of its own.
  const context = ids.find((d) => d.name === 'Context')!.id
  const containers = ids.find((d) => d.name === 'Containers')!.id
  // The server draws both views in full before any test opens one.
  for (const [id, lower] of [[context, 3], [containers, 3]] as const) {
    await expect.poll(async () => (await served(page, id))?.lower, { timeout: 60_000, message: 'the server render never held the derived connections' }).toBe(lower)
  }
  await page.close()
  return { email, workspace, context, containers }
}

/** What the server answers for a diagram: the reference for what must be drawn. */
function served(page: Page, id: string): Promise<{ direct: number; lower: number } | undefined> {
  return page.evaluate(async ([api, diagramId]) => {
    const [, landscapeId, versionId] = /\/landscape\/([^/]+)\/version\/([^/]+)/.exec(window.location.pathname)!
    const query = new URLSearchParams({ id: diagramId, landscapeId, versionId, cacheScope: 'diagram' })
    const response = await fetch(`${api}/api/model/diagram-render?${query}`, { credentials: 'include' })
    if (!response.ok) return undefined
    const { connections } = await response.json() as { connections: { kind?: string }[] }
    const lower = connections.filter((c) => c.kind === 'lower').length
    return { direct: connections.length - lower, lower }
  }, [process.env.E2E_BOOT_API ?? 'http://localhost:3002', id] as const)
}

const now = (page: Page) => page.evaluate(() => performance.now())

function drawn(page: Page): Promise<{ id: string; objects: string[]; lowers: string[]; routed: string[] }> {
  return page.evaluate(() => {
    const s = (window as any).__modelStore.getState()
    const d = s.diagrams.find((x: any) => x.id === s.currentDiagramId)
    const on = new Set(d.connectionIds)
    return {
      id: d.id,
      objects: [...d.objectIds],
      lowers: s.connections.filter((c: any) => c.kind === 'lower' && on.has(c.id)).map((c: any) => `${c.fromId}→${c.toId}`).sort(),
      routed: Object.keys(d.lowerRouting ?? {}).sort(),
    }
  })
}

/** Open a diagram from the Diagrams list, as a user does. */
async function openDiagram(page: Page, id: string): Promise<number> {
  await gotoView(page, 'diagrams')
  const at = await now(page)
  await page.getByTestId(`diagram-card-${id}`).click()
  await page.getByTestId('diagram-open-editor').click()
  await expect.poll(() => page.evaluate(() => (window as any).__modelStore.getState().currentDiagramId)).toBe(id)
  await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? 0)).toBeGreaterThan(0)
  return at
}

/** From `since` on, the diagram never showed all its shapes without all `lower`
 * derived connections — and still has them past the 2.5 s the refresh waits.
 * (Before its first projection a stub can find some of its shapes, never all,
 * left in the store by the previous diagram: not a frame of this one.) */
async function expectKept(page: Page, id: string, lower: number, since: number, what: string): Promise<void> {
  await page.waitForTimeout(4_000)
  const log = await page.evaluate(() => (window as any).__derivedLog as Entry[])
  // What was standing at `since` counts too: only changes are logged, and there
  // is none when the diagram was already the open one.
  const standing = log.filter((entry) => entry.at < since).length - 1
  const seen = log.slice(Math.max(0, standing))
    .filter((entry) => entry.id === id && entry.members > 0 && entry.resident === entry.members)
  expect(seen.length, `${what}: the diagram was never seen in full`).toBeGreaterThan(0)
  const history = seen.map((entry) => `${Math.round(entry.at - since)}ms ${entry.direct}+${entry.lower}`).join(' → ')
  expect(seen.filter((entry) => entry.lower !== lower), `${what}: ${history}`).toEqual([])
  expect((await drawn(page)).lowers, `${what}: ${history}`).toHaveLength(lower)
}

test.describe('derived connections of the open diagram', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000)
    fixture = await importFixture(browser)
  })

  test.beforeEach(async ({ page }) => {
    await installServerRouting(page)
    await page.addInitScript(recordCounts)
    await signIn(page, fixture.email)
    await page.goto(`${fixture.workspace}/diagrams`)
    await waitForWorkspaceProjected(page)
  })

  test('are there on opening, after a round trip to another diagram, and after a reload', async ({ page }) => {
    let at = await openDiagram(page, fixture.context)
    await expectKept(page, fixture.context, 3, at, 'opening')
    at = await openDiagram(page, fixture.containers)
    await expectKept(page, fixture.containers, 3, at, 'opening another one')
    at = await openDiagram(page, fixture.context)
    await expectKept(page, fixture.context, 3, at, 'coming back')
    await page.reload()
    await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? 0)).toBeGreaterThan(0)
    await expectKept(page, fixture.context, 3, 0, 'after a reload')
  })

  test('are seen by an Auto-layout clicked as soon as the diagram opens', async ({ page }) => {
    await openDiagram(page, fixture.containers)
    await openDiagram(page, fixture.context)
    await page.getByTestId('auto-layout').click()
    await expect.poll(async () => (await drawn(page)).routed.length, { message: 'Auto-layout routed no derived connection' }).toBe(3)
    const after = await drawn(page)
    expect(after.routed).toEqual(after.lowers)
  })

  test('stay when an edit re-derives the diagram, a real removal still removes, an undo restores', async ({ page }) => {
    await openDiagram(page, fixture.context)
    await page.waitForTimeout(3_000)
    const at = await now(page)
    await dragNewShapeToCanvas(page, 'system')
    await expectKept(page, fixture.context, 3, at, 'adding a shape')

    // One end leaves the diagram: its derived connection goes at once, the others stay.
    const support = await page.evaluate(() => (window as any).__modelStore.getState().objects.find((o: any) => o.name === 'Support').id as string)
    const removeSupport = async () => {
      await page.evaluate((id) => (window as any).__modelStore.getState().selectObjects([id]), support)
      await page.locator('canvas').first().focus()
      await page.keyboard.press('Delete')
      await expect.poll(async () => (await drawn(page)).objects).not.toContain(support)
    }
    await removeSupport()
    // Undone at once, the shape comes back with it: sooner than the 2.5 s a refresh waits.
    await page.getByTestId('toolpill-undo').click()
    await expect.poll(async () => (await drawn(page)).objects).toContain(support)
    await expect.poll(async () => (await drawn(page)).lowers.length, { timeout: 1_000, message: 'undo brought the shape back without its derived connection' }).toBe(3)
    await removeSupport()
    const left = await drawn(page)
    expect(left.lowers).toHaveLength(2)
    expect(left.lowers.some((pair) => pair.startsWith(support))).toBe(false)
    await expectKept(page, fixture.context, 2, await now(page), 'after removing one end')
  })

  test('leave once the relationship under them is deleted elsewhere', async ({ page }) => {
    await openDiagram(page, fixture.context)
    await page.waitForTimeout(3_000)
    const before = await drawn(page)
    expect(before.lowers.length).toBeGreaterThan(1)
    const id = await page.evaluate(async ([api]) => {
      const [, landscapeId, versionId] = /\/landscape\/([^/]+)\/version\/([^/]+)/.exec(window.location.pathname)!
      const query = new URLSearchParams({ limit: '200', landscapeId, versionId })
      const response = await fetch(`${api}/api/model/page-connections?${query}`, { credentials: 'include' })
      return ((await response.json()).connections as { id: string; label?: string }[]).find((c) => c.label === 'Charges cards')!.id
    }, [process.env.E2E_BOOT_API ?? 'http://localhost:3002'] as const)
    await gotoConnections(page)
    await deleteConnectionInTable(page, id, 'Charges cards')
    await openDiagram(page, fixture.context)
    await expect.poll(async () => (await drawn(page)).lowers.length, { timeout: 30_000 }).toBe(before.lowers.length - 1)
    await expectKept(page, fixture.context, before.lowers.length - 1, await now(page), 'after the deletion')
  })

  test('stay offline: a round trip and a reload', async ({ page }) => {
    await openDiagram(page, fixture.containers)
    await openDiagram(page, fixture.context)
    await page.waitForTimeout(3_000) // both renders are in the offline cache
    const { lowers } = await drawn(page)
    expect(lowers.length).toBeGreaterThan(0)
    await goOffline(page, { live: true })
    await openDiagram(page, fixture.containers)
    const at = await openDiagram(page, fixture.context)
    await expectKept(page, fixture.context, lowers.length, at, 'offline round trip')
    await page.reload()
    await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? 0), { timeout: 60_000 }).toBeGreaterThan(0)
    await expectKept(page, fixture.context, lowers.length, 0, 'offline reload')
    await goOnline(page)
  })
})
