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
 * Canvas gestures for a PRODUCTION bundle (the shipped stack): no store
 * handle, only the canvas engine the page always exposes (`__canvasEngine`,
 * CanvasView) to read where a shape is drawn. Every change goes through the
 * mouse and the keyboard, as a user makes it.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { expect, type Page } from '@playwright/test'

/** The objects the canvas holds; empty while the page navigates (a poll
 * across a navigation must keep polling, not throw). */
export const canvasObjectIds = (page: Page): Promise<string[]> =>
  page.evaluate(() => [...((window as any).__canvasEngine?.objectMap?.keys() ?? [])].map(String)).catch(() => [])

/** Connections the canvas draws, with their ends. */
export const canvasConnections = (page: Page): Promise<Array<{ id: string; fromId: string; toId: string }>> =>
  page.evaluate(() => [...((window as any).__canvasEngine?.connectionMap?.values() ?? [])]
    .map((c: any) => ({ id: String(c.id), fromId: String(c.fromId), toId: String(c.toId) })))

/** Whether the canvas DRAWS connection `id`: in its map, with both ends on the
 * canvas. A connection whose end was deleted stays in the engine's map and is
 * not drawn (measured on develop). */
export const connectionDrawn = (page: Page, id: string): Promise<boolean> =>
  page.evaluate((cid) => {
    const engine = (window as any).__canvasEngine
    const c = engine?.connectionMap?.get(cid)
    return !!c && engine.objectMap.has(c.fromId) && engine.objectMap.has(c.toId)
  }, id)

/** A new blank diagram, through the menu (All diagrams → Create → Blank):
 * its id, read off the address the app moves to. */
export async function newBlankDiagram(page: Page): Promise<string> {
  const list = new URL(page.url())
  // Erratum 2026-12-20: failures first read here as a develop defect (a new
  // diagram "never shown") were this harness's: `locator.isVisible()` does
  // NOT wait (its timeout is ignored), and the failure snapshots show the
  // canvas and its « Add shapes » button. It waits now (`waitFor`). A reload
  // and a new diagram are still tried, and counted (`newDiagramAttempts`).
  const shown = (timeout: number) => page.getByTestId('add-shape').waitFor({ state: 'visible', timeout }).then(() => true, () => false)
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1 || !/\/diagrams(\?|$)/.test(list.pathname)) await page.goto(list.toString())
    // The Diagrams page has no sync badge; it says « Synced » once loaded.
    await expect(page.locator('main').getByText(/\bSynced\b/)).toBeVisible({ timeout: 120_000 })
    const before = page.url()
    await page.getByTestId('create-diagram-button').click({ timeout: 60_000 })
    await page.getByTestId('create-blank').click()
    await expect.poll(() => page.url() !== before && /\/diagram\/[^/?#]+/.test(page.url()), { timeout: 30_000 }).toBe(true)
    for (let reload = 0; reload < 3; reload++) {
      if (await shown(30_000)) break
      await expect(page.locator('#sync-status')).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await page.waitForTimeout(3_000)
      await page.reload()
    }
    if (await shown(30_000)) {
      newDiagramAttempts.push(attempt)
      await expect.poll(() => page.evaluate(() => (window as any).__canvasEngine?.objectMap?.size ?? -1).catch(() => -1),
        { timeout: 60_000 }).toBe(0)
      return decodeURIComponent(/\/diagram\/([^/?#]+)/.exec(page.url())![1])
    }
  }
  throw new Error('no new diagram could be shown after 3 attempts')
}

/** How many attempts each `newBlankDiagram` took, for the record. */
export const newDiagramAttempts: number[] = []

/** Screen point of a world point. */
async function toScreen(page: Page, world: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return page.evaluate((w) => {
    const engine = (window as any).__canvasEngine
    const rect = engine.canvas.getBoundingClientRect()
    const vp = engine.viewport
    return { x: w.x * vp.scale + vp.x + rect.left, y: w.y * vp.scale + vp.y + rect.top }
  }, world)
}

async function shapeBox(page: Page, id: string): Promise<{ x: number; y: number; w: number; h: number }> {
  return page.evaluate((oid) => {
    const o = (window as any).__canvasEngine.objectMap.get(oid)
    if (!o) throw new Error(`object not on canvas: ${oid}`)
    return { x: o.position.x, y: o.position.y, w: o.size.width, h: o.size.height }
  }, id)
}

export async function shapeCenter(page: Page, id: string): Promise<{ x: number; y: number }> {
  const box = await shapeBox(page, id)
  return toScreen(page, { x: box.x + box.w / 2, y: box.y + box.h / 2 })
}

/** Open the « + Add » palette and drop a new system at (fx, fy) of the canvas. */
export async function dropSystem(page: Page, fx: number, fy: number): Promise<string> {
  if (!(await page.getByTestId('create-shape-palette').count())) {
    await page.getByTestId('add-shape').click()
    await page.getByTestId('create-shape-palette').waitFor({ state: 'visible', timeout: 10_000 })
  }
  const before = new Set(await canvasObjectIds(page))
  await page.evaluate(({ fx, fy }) => {
    const source = document.querySelector('[data-testid="quick-add-system"]') as HTMLElement | null
    const canvas = document.querySelector('canvas') as HTMLCanvasElement | null
    if (!source || !canvas) throw new Error('palette tile or canvas missing')
    const rect = canvas.getBoundingClientRect()
    const x = rect.left + rect.width * fx
    const y = rect.top + rect.height * fy
    const dt = new DataTransfer()
    const fire = (el: Element, type: string, extra: Record<string, unknown> = {}) =>
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, ...extra }))
    fire(source, 'dragstart')
    fire(canvas, 'dragenter', { clientX: x, clientY: y })
    fire(canvas, 'dragover', { clientX: x, clientY: y })
    fire(canvas, 'drop', { clientX: x, clientY: y })
    fire(source, 'dragend')
  }, { fx, fy })
  let added: string | undefined
  await expect.poll(async () => (added = (await canvasObjectIds(page)).find((id) => !before.has(id))), { timeout: 20_000 })
    .toBeTruthy()
  return added!
}

/**
 * Draw a connection from `fromId` to `toId` with the mouse: press on the
 * source's right-hand anchor, drag, release over the target's centre.
 */
export async function drawConnection(page: Page, fromId: string, toId: string): Promise<string> {
  const before = new Set((await canvasConnections(page)).map(({ id }) => id))
  for (let attempt = 0; attempt < 5; attempt++) {
    // The anchors show on hover; the engine names the one under the pointer.
    const box = await shapeBox(page, fromId)
    const start = await toScreen(page, { x: box.x + box.w, y: box.y + box.h / 2 })
    const centre = await shapeCenter(page, fromId)
    await page.mouse.move(centre.x, centre.y)
    await page.mouse.move(start.x - 1, start.y, { steps: 4 })
    const armed = await page.evaluate(() => (window as any).__canvasEngine.hoveredAnchorIndex !== null)
    if (!armed) { await page.mouse.move(start.x + 3, start.y, { steps: 2 }) }
    await page.mouse.down()
    const end = await shapeCenter(page, toId)
    await page.mouse.move(end.x, end.y, { steps: 12 })
    await page.mouse.up()
    const drawn = (await canvasConnections(page)).find(({ id, fromId: f, toId: t }) => !before.has(id) && f === fromId && t === toId)
    if (drawn) return drawn.id
    await page.waitForTimeout(500)
    const late = (await canvasConnections(page)).find(({ id, fromId: f, toId: t }) => !before.has(id) && f === fromId && t === toId)
    if (late) return late.id
    await page.keyboard.press('Escape')
  }
  throw new Error(`no connection ${fromId} -> ${toId} after five gestures`)
}

/** Click a shape until the engine shows it selected. */
export async function selectShape(page: Page, id: string): Promise<void> {
  await expect.poll(async () => {
    const c = await shapeCenter(page, id)
    await page.mouse.click(c.x, c.y)
    return page.evaluate((oid) => {
      return (window as any).__canvasEngine.selectedObjectIds.has(oid) as boolean
    }, id)
  }, { timeout: 15_000 }).toBe(true)
}
