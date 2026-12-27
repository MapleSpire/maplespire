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

/**
 * The object menu lists every group. With enough of them it was taller than the
 * window and "Delete from the model" could not be reached.
 */

import { test, expect, type Page } from '@playwright/test'
import { dragNewShapeToCanvas, enterBootApp, serverGroup, serverObject, shapeScreenCenter } from './helpers'

const PREFIX = 'e2e-menu-group-'
// Names are unique per run, so a group left by a killed run cannot be matched twice.
const RUN = `${PREFIX}${Date.now()}-`

const addGroups = (page: Page, count: number) => page.evaluate(([prefix, total]) => {
  const store = (window as any).__modelStore
  for (let index = 0; index < (total as number); index++) {
    store.getState().addGroup({ name: `${prefix}${index}`, color: '#E0DBD2', objectIds: [] })
  }
}, [RUN, count] as const)

// The groups are workspace data: leaving them would lengthen every later menu.
// One at a time: after 30 deletions made in one loop the server can still return
// 29 of them (seen 2026-12-23, same on develop; see the measure record). Only this
// run's groups, and each must be gone before the next.
async function removeGroups(page: Page) {
  const ids: string[] = await page.evaluate((prefix) => (window as any).__modelStore.getState().groups
    .filter((g: any) => g.name.startsWith(prefix)).map((g: any) => g.id), RUN)
  for (const id of ids) {
    await page.evaluate((groupId) => (window as any).__modelStore.getState().deleteGroup(groupId), id)
    await expect.poll(async () => await serverGroup(page, id), { timeout: 15_000 }).toBeFalsy()
  }
}

// How many shapes, other than `own`, lie within `margin` pixels of a screen point.
const shapesAt = (page: Page, x: number, y: number, margin: number, own: string | null) =>
  page.evaluate(([px, py, pad, skip]) => {
    const engine = (window as any).__canvasEngine
    const rect = engine.canvas.getBoundingClientRect()
    const vp = engine.viewport
    return [...engine.objectMap.values()].filter((o: any) => {
      const left = o.position.x * vp.scale + vp.x + rect.left
      const top = o.position.y * vp.scale + vp.y + rect.top
      return o.id !== skip
        && (px as number) >= left - (pad as number) && (px as number) <= left + o.size.width * vp.scale + (pad as number)
        && (py as number) >= top - (pad as number) && (py as number) <= top + o.size.height * vp.scale + (pad as number)
    }).length
  }, [x, y, margin, own] as const)

// Earlier tests and interrupted runs leave shapes behind, and shapes that
// overlap are stacked by id once the server's copy arrives: a right-click could
// open the menu of an older one. Find a place with nothing around it, high
// enough to stay on screen once the window is 420 pixels tall.
async function freeDropSpot(page: Page): Promise<{ fx: number; fy: number }> {
  await page.waitForFunction(() => (window as any).__canvasEngine?.objectMap?.size > 0)
  const rect = await page.evaluate(() => {
    const box = (window as any).__canvasEngine.canvas.getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  })
  for (const fy of [0.35, 0.28, 0.42]) {
    for (const fx of [0.5, 0.4, 0.6, 0.34, 0.68]) {
      if (!await shapesAt(page, rect.left + fx * rect.width, rect.top + fy * rect.height, 60, null)) return { fx, fy }
    }
  }
  throw new Error('no free spot on the canvas: the diagram is full of leftover shapes')
}

async function openMenuOnNewShape(page: Page, height: number): Promise<string> {
  await enterBootApp(page)
  const spot = await freeDropSpot(page)
  const id = await dragNewShapeToCanvas(page, 'system', spot.fx, spot.fy)
  await expect(page.getByTestId('object-name')).toBeVisible()
  // The create palette stays open after the drop and covers the shape on a low window.
  await page.getByTestId('add-shape').click()
  await expect(page.getByTestId('create-shape-palette')).toHaveCount(0)
  await expect.poll(async () => await serverObject(page, id), { timeout: 30_000 }).toBeTruthy()
  // Added once the app is settled: the boot load would replace earlier ones.
  await addGroups(page, 30)
  await page.setViewportSize({ width: 1280, height })
  // A refit after the resize frames every leftover shape and can leave this one
  // outside the window: frame it, then wait for it to stop moving.
  await page.evaluate((shapeId) => (window as any).__canvasEngine.focusOnObject(shapeId), id)
  let previous = ''
  await expect
    .poll(async () => {
      const now = await shapeScreenCenter(page, id).then((at) => JSON.stringify(at), () => '')
      const still = now !== '' && now === previous
      previous = now
      return still
    })
    .toBe(true)
  const center = await shapeScreenCenter(page, id)
  expect(await shapesAt(page, center.x, center.y, 0, id), 'another shape under the pointer').toBe(0)
  await page.mouse.click(center.x, center.y, { button: 'right' })
  await expect(page.getByTestId('ctx-object-menu')).toBeVisible()
  // Shapes can stack at the drop point: the menu must be about this one.
  expect(await page.evaluate(() => (window as any).__modelStore.getState().selectedItems[0]?.id)).toBe(id)
  return id
}

async function expectInsideWindow(page: Page, testId: string, height: number) {
  const box = await page.getByTestId(testId).boundingBox()
  expect(box, testId).not.toBeNull()
  expect(box!.y, `${testId} top`).toBeGreaterThanOrEqual(0)
  expect(box!.y + box!.height, `${testId} bottom`).toBeLessThanOrEqual(height)
}

test.describe('canvas — the object menu stays inside the window', () => {
  test.afterEach(async ({ page }) => {
    await removeGroups(page)
  })

  for (const height of [720, 420]) {
    test(`delete from the model is clickable at a height of ${height}`, async ({ page }) => {
      const id = await openMenuOnNewShape(page, height)
      await expectInsideWindow(page, 'ctx-object-menu', height)
      await expectInsideWindow(page, 'ctx-object-delete-from-model', height)
      // The groups are still all reachable, by scrolling their own list.
      const list = page.getByTestId('ctx-object-groups')
      expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
      const last = list.getByRole('button', { name: `${RUN}29`, exact: true })
      await last.scrollIntoViewIfNeeded()
      await expect(last).toBeInViewport()
      await expectInsideWindow(page, 'ctx-object-delete-from-model', height)

      await page.getByTestId('ctx-object-delete-from-model').click()
      await expect.poll(async () => await serverObject(page, id), { timeout: 30_000 }).toBeFalsy()
    })
  }

  test('delete from the model is reachable with the keyboard on a low window', async ({ page }) => {
    const id = await openMenuOnNewShape(page, 420)
    const row = page.getByTestId('ctx-object-delete-from-model')
    // Start on the first row of the menu and walk down with Tab.
    const buttons = page.getByTestId('ctx-object-menu').getByRole('button')
    await buttons.first().focus()
    for (let presses = await buttons.count(); presses > 0; presses--) {
      if (await row.evaluate((el) => el === document.activeElement)) break
      await page.keyboard.press('Tab')
    }
    await expect(row).toBeFocused()
    await expectInsideWindow(page, 'ctx-object-delete-from-model', 420)
    await page.keyboard.press('Enter')
    await expect.poll(async () => await serverObject(page, id), { timeout: 30_000 }).toBeFalsy()
  })
})
