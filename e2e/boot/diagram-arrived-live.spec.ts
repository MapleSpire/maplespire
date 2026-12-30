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
import { expect, test, type Browser, type Page } from '@playwright/test'
import { enterAppWorkspace } from '../support/devLogin'
import { dragNewShapeToCanvas } from './helpers'

/**
 * A diagram written elsewhere while the page is open — by the server's DSL
 * import, or by a colleague — opens EDITABLE, without a reload.
 *
 * The defect (2026-12-28): the diagram was displayed, the badge read Synced,
 * and the toolbar stayed grey until the page was reloaded. The bridge's
 * diagram → document index was built once, at boot.
 *
 * Runs against the boot stack with dev login (AUTH=on AUTH_DEV_LOGIN=on
 * ORG_SEED=on): E2E_BOOT_URL / E2E_BOOT_API.
 */

const dsl = (name: string) => `workspace "${name}" {
  model {
    client = person "Client ${name}" "Buys"
    shop = softwareSystem "Shop ${name}" "Commerce" {
      web = container "Site ${name}" "Pages" "React"
      api = container "API ${name}" "Core" "Node.js"
    }
    client -> web "reads"
    web -> api "calls"
  }
  views { container shop { include * autoLayout } }
}`

const EMAIL = process.env.E2E_BOOT_EMAIL ?? 'arrived-live@example.test'
const created: Array<{ page: Page; id: string }> = []

async function signedIn(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const context = await browser.newContext({ baseURL, locale: 'en-US', viewport: { width: 1600, height: 900 } })
  const page = await context.newPage()
  await enterAppWorkspace(page, EMAIL)
  return page
}

async function newLandscape(page: Page, name: string): Promise<string> {
  const response = await page.request.post('/api/landscapes', { data: { name } })
  expect(response.ok(), await response.text()).toBe(true)
  const id = ((await response.json()) as any).landscape.id as string
  created.push({ page, id })
  return id
}

async function openDiagramsPage(page: Page, landscapeId: string): Promise<void> {
  await page.goto(`/app/landscape/${encodeURIComponent(landscapeId)}/version/current/diagrams`)
  await expect(page.getByTestId('create-diagram-button')).toBeVisible()
  // The defect needs a page that finished booting BEFORE the diagram exists,
  // in the window mode (a resident session keeps its index up to date).
  await expect.poll(() => page.evaluate(() => ({
    editReady: (window as any).__automergeStatus?.getState().editReady ?? null,
    window: (window as any).__bridgeDebug?.().bfsActive ?? null,
  }))).toEqual({ editReady: true, window: true })
}

async function importDsl(page: Page, name: string): Promise<void> {
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-import').click()
  await page.getByTestId('import-textarea').fill(dsl(name))
  await page.getByTestId('import-parse').click()
  await page.getByTestId('import-generate').click()
  await page.waitForURL('**/diagram/**', { timeout: 60_000 })
}

/** The toolbar unlocks, and a shape dropped on the canvas is there for someone else. */
async function expectEditable(page: Page, browser: Browser, baseURL: string | undefined): Promise<void> {
  await expect(page.getByTestId('view-3d'), 'the 3D button').toBeEnabled({ timeout: 20_000 })
  const members = () => page.evaluate(() => {
    const state = (window as any).__modelStore.getState()
    return state.diagrams.find((d: any) => d.id === state.currentDiagramId).objectIds.length as number
  })
  const before = await members()
  await dragNewShapeToCanvas(page, 'app')
  await expect.poll(members).toBe(before + 1)
  await expect(page.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })

  // Its place too: the registry lists the shape, only the document places it.
  const placed = (from: Page) => from.evaluate(() => {
    const state = (window as any).__modelStore?.getState()
    const diagram = state?.diagrams.find((d: any) => d.id === state.currentDiagramId)
    if (!diagram) return null
    return { id: diagram.id, members: diagram.objectIds.length, last: diagram.layouts?.[diagram.objectIds.at(-1)]?.position ?? null }
  })
  const mine = await placed(page)
  expect(mine?.last).toBeTruthy()
  const cold = await signedIn(browser, baseURL)
  await cold.goto(page.url())
  await expect.poll(() => placed(cold), {
    timeout: 30_000, message: 'the shape and its place, in a browser that never opened this landscape',
  }).toEqual(mine)
  await cold.context().close()
}

test.afterEach(async () => {
  for (const { page, id } of created.splice(0)) {
    await page.request.delete(`/api/landscapes/${encodeURIComponent(id)}`).catch(() => {})
    await page.context().close().catch(() => {})
  }
})

test('a DSL import opens editable in a new landscape, then in one that has diagrams', async ({ browser, baseURL }) => {
  test.setTimeout(240_000)
  const page = await signedIn(browser, baseURL)
  const landscapeId = await newLandscape(page, 'Arrived live')
  await openDiagramsPage(page, landscapeId)
  await importDsl(page, 'First')
  await expectEditable(page, browser, baseURL)

  await openDiagramsPage(page, landscapeId)
  await importDsl(page, 'Second')
  await expectEditable(page, browser, baseURL)
})

test('a colleague\'s new diagram opens editable in a page that was already open', async ({ browser, baseURL }) => {
  test.setTimeout(240_000)
  const page = await signedIn(browser, baseURL)
  const landscapeId = await newLandscape(page, 'Arrived from a colleague')
  await openDiagramsPage(page, landscapeId)

  const colleague = await signedIn(browser, baseURL)
  await openDiagramsPage(colleague, landscapeId)
  await importDsl(colleague, 'Marie')
  await colleague.context().close()

  // The page stayed on its list, with no diagram open.
  const card = page.getByText('Shop Marie - Containers').first()
  await expect(card).toBeVisible({ timeout: 20_000 })
  await card.dblclick()
  await expectEditable(page, browser, baseURL)
})

test('a diagram a colleague deleted, then imported again under its id, keeps what I add to it', async ({ browser, baseURL }) => {
  test.setTimeout(240_000)
  const colleague = await signedIn(browser, baseURL)
  const landscapeId = await newLandscape(colleague, 'Put back by a colleague')
  await openDiagramsPage(colleague, landscapeId)
  await importDsl(colleague, 'Other')
  await openDiagramsPage(colleague, landscapeId)
  await importDsl(colleague, 'Marie')
  // Reloaded: only what my page does is under test here.
  await colleague.reload()
  await expect(colleague.getByTestId('view-3d')).toBeEnabled({ timeout: 20_000 })
  const id = colleague.url().match(/diagram\/([^/?]+)/)![1]

  // My page knows the diagram, then shows another one.
  const page = await signedIn(browser, baseURL)
  const show = (target: string) => page.evaluate((value) => (window as any).__modelStore.getState().setCurrentDiagram(value), target)
  await page.goto(colleague.url())
  await expect(page.getByTestId('view-3d')).toBeEnabled({ timeout: 20_000 })
  const other = await page.evaluate((mine) => (window as any).__modelStore.getState().diagrams
    .find((d: any) => d.name.includes('Other') && d.id !== mine).id as string, id)
  await show(other)
  await expect(page.getByTestId('view-3d')).toBeEnabled({ timeout: 20_000 })

  const saved = () => expect(colleague.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 30_000 })
  const copy = await colleague.evaluate((value) => {
    const state = (window as any).__modelStore.getState()
    const found = JSON.parse(JSON.stringify(state.diagrams.find((d: any) => d.id === value)))
    state.deleteDiagram(value)
    return found
  }, id)
  const listed = () => page.evaluate((value) => (window as any).__modelStore.getState().diagrams.some((d: any) => d.id === value), id)
  await expect.poll(listed, { timeout: 30_000 }).toBe(false)
  await saved()
  // What the JSON import does: an id that is free again is kept.
  await colleague.evaluate((diagram) => (window as any).__modelStore.getState().applyJsonImport({
    objects: [], connections: [], groups: [], domains: [], tags: [], flows: [], diagrams: [diagram],
  }), copy)
  await expect.poll(listed, { timeout: 30_000 }).toBe(true)
  await saved()

  await show(id)
  await expectEditable(page, browser, baseURL)
  await colleague.context().close()
})
