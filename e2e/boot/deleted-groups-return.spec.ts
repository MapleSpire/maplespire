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
 * A group the user takes out while an edit of it still waits for its write
 * stays out: of the tab, after a reload, in a fresh tab and on the server.
 */
import { test, expect, type Browser, type Page } from '@playwright/test'
import {
  dragNewGroupToCanvas, enterBootApp, ensureCreatePalette, reloadBootApp, serverGroup, storeGroup,
} from './helpers'

/* eslint-disable @typescript-eslint/no-explicit-any */

async function newGroups(page: Page, count: number): Promise<string[]> {
  const ids: string[] = []
  await ensureCreatePalette(page)
  for (let i = 0; i < count; i++) {
    ids.push(await dragNewGroupToCanvas(page, 0.3 + 0.1 * i, 0.3))
    await page.waitForTimeout(300)
  }
  return ids
}

const shown = async (page: Page, ids: string[]) =>
  (await Promise.all(ids.map((id) => storeGroup(page, id)))).filter(Boolean).length
const saved = async (page: Page, ids: string[]) =>
  (await Promise.all(ids.map((id) => serverGroup(page, id)))).filter(Boolean).length

async function expectGone(page: Page, browser: Browser, ids: string[], shot: string): Promise<void> {
  // Past the write (150 ms), the refresh that waits for 2.5 s of rest, and the
  // server's projection: a group that comes back does it in that window.
  await page.waitForTimeout(5_000)
  await page.screenshot({ path: test.info().outputPath(`${shot}-1-after.png`) })
  const after = { tab: await shown(page, ids), server: await saved(page, ids) }
  await reloadBootApp(page)
  await page.screenshot({ path: test.info().outputPath(`${shot}-2-reload.png`) })
  const context = await browser.newContext()
  try {
    const fresh = await context.newPage()
    await enterBootApp(fresh)
    await fresh.screenshot({ path: test.info().outputPath(`${shot}-3-fresh-tab.png`) })
    expect({ ...after, reload: await shown(page, ids), freshTab: await shown(fresh, ids), serverEnd: await saved(page, ids) })
      .toEqual({ tab: 0, server: 0, reload: 0, freshTab: 0, serverEnd: 0 })
  } finally {
    await context.close()
  }
}

test.describe('Boot-from-server — a deleted group does not come back', () => {
  test('undo, redo, undo of three new groups in quick succession', async ({ page, browser }) => {
    await enterBootApp(page)
    const ids = await newGroups(page, 3)
    await expect.poll(() => saved(page, ids), { timeout: 15_000 }).toBe(3)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.down('Control')
    for (const key of ['z', 'Shift+z', 'z']) {
      for (let i = 0; i < 3; i++) {
        await page.keyboard.press(key)
        await page.waitForTimeout(100)
      }
    }
    await page.keyboard.up('Control')
    await expectGone(page, browser, ids, 'undo-redo-undo')
  })

  test('typing in the name of a group, then deleting it from the tree', async ({ page, browser }) => {
    await enterBootApp(page)
    const ids = await newGroups(page, 1)
    await expect.poll(() => saved(page, ids), { timeout: 15_000 }).toBe(1)
    const [id] = ids
    const name = `Typed ${Date.now()}`
    await page.evaluate((g) => (window as any).__modelStore.getState().selectGroup(g), id)
    await page.getByTestId('group-name').fill(name)
    await page.getByTestId('add-shape-search').fill(name)
    await expect.poll(async () => (await serverGroup(page, id))?.name, { timeout: 15_000 }).toBe(name)
    await page.getByTestId(`tree-node-${id}`).hover()
    await page.getByTestId('group-name').press('x')
    await page.getByTestId(`tree-node-menu-${id}`).click({ force: true })
    await page.getByTestId(`tree-node-delete-${id}`).dispatchEvent('click')
    await page.getByTestId('add-shape-search').fill('')
    await expectGone(page, browser, ids, 'type-then-delete')
  })

  test('undo, redo, undo while a colleague keeps editing: what I took out goes, what she makes stays', async ({ page, browser }) => {
    await enterBootApp(page)
    const context = await browser.newContext()
    try {
      const colleague = await context.newPage()
      await enterBootApp(colleague)
      const [hers] = await newGroups(colleague, 1)
      await colleague.evaluate((id) => {
        let n = 0
        ;(window as any).__edits = setInterval(
          () => (window as any).__modelStore.getState().updateGroup(id, { name: `Hers ${n++}` }), 300)
      }, hers)
      const ids = await newGroups(page, 3)
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.keyboard.down('Control')
      for (const key of ['z', 'Shift+z', 'z']) {
        for (let i = 0; i < 3; i++) {
          await page.keyboard.press(key)
          await page.waitForTimeout(100)
        }
      }
      await page.keyboard.up('Control')
      await page.waitForTimeout(8_000)
      await colleague.evaluate(() => clearInterval((window as any).__edits))
      expect({
        mine: await shown(page, ids), hersOfMine: await shown(colleague, ids), server: await saved(page, ids),
        herGroup: await saved(page, [hers]),
      }).toEqual({ mine: 0, hersOfMine: 0, server: 0, herGroup: 1 })
    } finally {
      await context.close()
    }
  })
})
