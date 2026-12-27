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
 * A connection drawn between two frames with the server away: after the
 * reconnection it is in the model, nothing is offered for review, and the
 * global pages name both frames from another diagram.
 *
 * The replay looked for the ends of a connection among the objects only. The
 * second test leaves the default landscape on the forked version, like
 * `repoint-offline-create.spec.ts`.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { readFileSync } from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import {
  currentDiagramId, dragNewGroupToCanvas, enterBootApp, enterBootAppOffline, flushLocal, focusDependency, goOffline, goOnline,
  gotoConnections, gotoModelObjects, installServerRouting, openDependenciesView, reloadBootApp, serverConnection, serverGroup, storeConnection,
} from './helpers.js'

const API_BASE = process.env.E2E_BOOT_API ?? 'http://localhost:3002'

/** A blank diagram, through the UI. Returns the one that was open before. */
async function openBlankDiagram(page: Page): Promise<string> {
  const before: string = await page.evaluate(() => (window as any).__modelStore.getState().currentDiagramId)
  await page.getByTestId('nav-menu').click()
  await page.getByTestId('nav-diagrams').click()
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-blank').click()
  await page.waitForFunction((id) => (window as any).__modelStore.getState().currentDiagramId !== id, before)
  return before
}

/** By its address: the cards of the Diagrams page are drawn as they scroll by. */
async function openDiagram(page: Page, id: string): Promise<void> {
  await page.goto(`/app/landscape/default/version/current/diagram/${id}`)
  await page.waitForFunction((d) => (window as any).__modelStore?.getState().currentDiagramId === d, id, { timeout: 60_000 })
}

async function newFrame(page: Page, name: string, fx: number): Promise<string> {
  const id = await dragNewGroupToCanvas(page, fx, 0.4)
  await page.getByTestId('group-name').fill(name)
  await page.getByTestId('group-name').blur()
  await expect.poll(async () => (await serverGroup(page, id))?.name, { timeout: 20_000 }).toBe(name)
  return id
}

/** Draw `from` → `to` with the mouse, from the border point of one frame to the other's. */
async function drawConnection(page: Page, from: string, to: string): Promise<string> {
  const known: string[] = await page.evaluate(() => (window as any).__modelStore.getState().connections.map((c: any) => c.id))
  const [a, b] = await page.evaluate(([f, t]) => {
    const engine = (window as any).__canvasEngine
    const rect = engine.canvas.getBoundingClientRect()
    const box = (id: string) => engine.getGroupBounds(engine.groupMap.get(id))
    const centre = (id: string) => { const g = box(id); return { x: g.x + g.width / 2, y: g.y + g.height / 2 } }
    const anchorFacing = (id: string, other: string) => {
      const g = box(id), c = centre(id), o = centre(other)
      return engine.getActiveAnchorIndices(id)
        .map((i: number) => engine.getAnchorPoint(c.x, c.y, g.width, g.height, i))
        .sort((p: any, q: any) => Math.hypot(p.x - o.x, p.y - o.y) - Math.hypot(q.x - o.x, q.y - o.y))[0]
    }
    const onScreen = (p: any) => ({ x: p.x * engine.viewport.scale + engine.viewport.x + rect.left, y: p.y * engine.viewport.scale + engine.viewport.y + rect.top })
    return [onScreen(anchorFacing(f, t)), onScreen(anchorFacing(t, f))]
  }, [from, to] as const)
  await page.mouse.move(a.x - 30, a.y)
  await page.mouse.move(a.x, a.y, { steps: 5 })
  await page.mouse.down()
  await page.mouse.move((a.x + b.x) / 2, b.y, { steps: 5 })
  await page.mouse.move(b.x, b.y, { steps: 5 })
  await page.mouse.up()
  const drawn = () => page.evaluate((ids) => (window as any).__modelStore.getState().connections.find((c: any) => !ids.includes(c.id)), known)
  await expect.poll(async () => await drawn(), { message: 'the gesture drew nothing' }).toMatchObject({ fromId: from, toId: to })
  return (await drawn()).id
}

const expectNothingToReview = async (page: Page) => {
  await expect.poll(() => page.locator('#sync-status').getAttribute('data-status'), { timeout: 45_000 }).toBe('ready')
  await expect(page.getByTestId('epoch-overrides-corner')).toHaveCount(0)
}

async function exportFile(page: Page, type: string, scope: string): Promise<string> {
  await page.getByTestId('open-share').click()
  await page.getByTestId('share-tab-export').click()
  await page.getByTestId(`export-type-${type}`).click()
  await page.getByTestId(scope).click()
  await expect(page.getByTestId('export-download')).toBeEnabled({ timeout: 60_000 })
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-download').click()])
  return readFileSync((await download.path())!, 'utf8')
}

test.describe('Boot-from-server — a connection between two frames', () => {
  test('drawn offline, it is kept, named on the global pages, and exported', async ({ page }) => {
    test.setTimeout(300_000)
    await installServerRouting(page)
    await enterBootApp(page)
    const elsewhere = await openBlankDiagram(page)
    const stamp = Date.now().toString(36)
    const [primary, standby] = [`Primary ${stamp}`, `Standby ${stamp}`]
    const from = await newFrame(page, primary, 0.25)
    const to = await newFrame(page, standby, 0.65)
    await expectNothingToReview(page)

    await goOffline(page, { live: true })
    await expect.poll(() => page.locator('#sync-status').getAttribute('data-status'), { timeout: 20_000 }).toBe('offline')
    const id = await drawConnection(page, from, to)
    await flushLocal(page)
    await page.screenshot({ path: test.info().outputPath('1-drawn-offline.png') })
    await page.reload()
    await enterBootAppOffline(page)
    await goOnline(page)
    await reloadBootApp(page)
    await expect.poll(() => serverConnection(page, id), { timeout: 45_000 }).toMatchObject({ fromId: from, toId: to })
    await expectNothingToReview(page)

    // From another diagram: neither frame is in the window.
    await openDiagram(page, elsewhere)
    await gotoConnections(page)
    await page.getByTestId('connections-search').fill(primary)
    const row = page.getByTestId(`connection-row-${id}`)
    await expect(row).toContainText(primary)
    await expect(row).toContainText(standby)
    await page.screenshot({ path: test.info().outputPath('2-model-connections.png') })
    await gotoModelObjects(page)
    for (const [frame, name] of [[from, primary], [to, standby]]) {
      await page.getByTestId('mo-search').fill(name)
      await expect(page.getByTestId(`mo-row-${frame}`)).toContainText(name)
    }
    await page.screenshot({ path: test.info().outputPath('3-model-objects.png') })
    await openDependenciesView(page)
    await focusDependency(page, from, primary)
    await expect(page.getByText(standby).first()).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('4-dependencies.png') })

    await openDiagram(page, elsewhere)
    const mermaid = await exportFile(page, 'mermaid', 'export-code-landscape')
    expect(mermaid).toContain('C4')
    await expect(page.getByTestId('export-notes')).toContainText(`${primary} → ${standby}`)
    await page.screenshot({ path: test.info().outputPath('5-export-warning.png') })
  })

  test('drawn offline while the default version moves, it follows, with nothing to review', async ({ page }) => {
    test.setTimeout(300_000)
    await installServerRouting(page)
    await enterBootApp(page)
    await openBlankDiagram(page)
    const diagramId = await currentDiagramId(page)
    const from = await newFrame(page, 'From', 0.25)
    const to = await newFrame(page, 'To', 0.65)
    await expectNothingToReview(page)

    await goOffline(page, { live: true })
    await expect.poll(() => page.locator('#sync-status').getAttribute('data-status'), { timeout: 20_000 }).toBe('offline')
    const id = await drawConnection(page, from, to)
    await flushLocal(page)

    // `page.request` is not cut off: an administrator promotes a copy.
    const { landscapes } = await (await page.request.get(`${API_BASE}/api/landscapes`)).json() as
      { landscapes: { id: string; defaultVersionId: string }[] }
    const source = landscapes.find((l) => l.id === 'default')!.defaultVersionId
    const fork = await page.request.post(`${API_BASE}/api/landscapes/default/versions`, {
      data: { label: `frames-${Date.now().toString(36)}`, forkFromVersionId: source },
    })
    expect(fork.ok(), await fork.text()).toBe(true)
    const versionId = ((await fork.json()) as { version: { id: string } }).version.id
    expect((await page.request.put(`${API_BASE}/api/landscapes/default/default-version`, { data: { versionId } })).ok()).toBe(true)

    await goOnline(page)
    await reloadBootApp(page)
    await expect.poll(() => serverConnection(page, id), { timeout: 60_000 }).toMatchObject({ fromId: from, toId: to })
    await expect(page.getByTestId('epoch-overrides-corner')).toHaveCount(0)
    // The page opens on another diagram; the place of the connection on this
    // one is written when it is opened, and the badge says "Saving…" until then
    // (the same between two objects).
    await openDiagram(page, diagramId)
    await expect.poll(() => storeConnection(page, id), { message: 'not on the canvas' }).toBeTruthy()
    await expectNothingToReview(page)
    await page.screenshot({ path: test.info().outputPath('6-after-repoint.png') })
  })

  test('a JSON export brought back into a new landscape keeps it', async ({ page }) => {
    test.setTimeout(300_000)
    await installServerRouting(page)
    await enterBootApp(page)
    await openBlankDiagram(page)
    const stamp = Date.now().toString(36)
    const from = await newFrame(page, `Here ${stamp}`, 0.25)
    const to = await newFrame(page, `There ${stamp}`, 0.65)
    const id = await drawConnection(page, from, to)
    await expect.poll(() => serverConnection(page, id), { timeout: 45_000 }).toMatchObject({ fromId: from, toId: to })
    await expectNothingToReview(page)
    // The diagram alone: the tags of the seeded landscape are not valid ones.
    const json = await exportFile(page, 'json', 'export-json-diagram')
    await page.getByTestId('share-modal').press('Escape')

    await page.getByTestId('nav-menu').click()
    await page.getByTestId('nav-diagrams').click()
    await page.getByTestId('create-diagram-button').click()
    await page.getByTestId('create-import').click()
    await page.getByTestId('import-source-json').click()
    await page.getByTestId('import-file-input').setInputFiles({ name: 'model.json', mimeType: 'application/json', buffer: Buffer.from(json) })
    await expect(page.getByTestId('import-textarea')).not.toHaveValue('')
    await page.getByTestId('import-parse').click()
    await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 60_000 })
    await page.getByTestId('import-target-new').click()
    await page.getByTestId('import-new-name').fill(`Frames ${stamp}`)
    await page.getByTestId('import-generate').click()
    await expect(page.getByTestId('import-modal')).toBeHidden({ timeout: 180_000 })
    await page.waitForURL((url) => /\/landscape\/(?!default)/.test(url.pathname))

    await gotoConnections(page)
    await page.getByTestId('connections-search').fill(`Here ${stamp}`)
    await expect(page.locator('[data-testid^="connection-row-"]', { hasText: `There ${stamp}` })).toBeVisible({ timeout: 60_000 })
    await page.screenshot({ path: test.info().outputPath('7-after-import.png') })
  })
})
