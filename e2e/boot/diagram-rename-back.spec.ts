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

import { test, expect, type Browser, type Page } from '@playwright/test'
import { enterBootApp, goOffline, goOnline, reloadBootApp } from './helpers'

// The diagram's name field saves at every key. A letter typed then erased
// inside the 150 ms write delay left the abandoned name in the crash journal, and
// its replay put it back: on screen, then in the documents. Ordinary workspace,
// real keys, read back after a reload and from a cold browser.

/* eslint-disable @typescript-eslint/no-explicit-any */

const NAME = 'diagram-name'
const shown = (page: Page) => page.getByTestId(NAME).inputValue()
const diagramId = (page: Page) => page.evaluate(() => (window as any).__modelStore.getState().currentDiagramId as string)
const stored = (page: Page, id: string) => page.evaluate(
  (wanted) => (window as any).__modelStore.getState().diagrams.find((d: any) => d.id === wanted)?.name as string, id)

async function open(page: Page): Promise<string> {
  await enterBootApp(page)
  const contract = await page.evaluate(() => (window as any).__bridgeDebug().registrySummaryOnly)
  expect(!!contract, 'an ordinary workspace').toBe(false)
  await expect(page.getByTestId(NAME)).toBeEditable({ timeout: 20_000 })
  return shown(page)
}

/** One letter typed at the end of the name, erased by the next key. */
async function typeAndErase(page: Page): Promise<number> {
  await page.getByTestId(NAME).focus()
  await page.keyboard.press('End')
  const started = Date.now()
  await page.keyboard.press('x')
  await page.keyboard.press('Backspace')
  return Date.now() - started
}

/** Past the write delay, the replay it schedules, and that replay's own write. */
const settled = (page: Page) => page.waitForTimeout(4_000)

async function coldName(browser: Browser, id: string): Promise<string> {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await enterBootApp(page)
    return await stored(page, id)
  } finally { await context.close() }
}

test('a letter typed and erased at once leaves the name as it was', async ({ page, browser }) => {
  const name = await open(page)
  const id = await diagramId(page)
  expect(await typeAndErase(page), 'void-run guard: inside the write delay').toBeLessThan(150)
  await settled(page)
  expect(await shown(page)).toBe(name)
  await reloadBootApp(page)
  await settled(page)
  expect(await stored(page, id), 'after a reload').toBe(name)
  expect(await coldName(browser, id), 'in a cold browser').toBe(name)
})

test('the same offline, then back online', async ({ page, browser }) => {
  const name = await open(page)
  const id = await diagramId(page)
  await goOffline(page)
  expect(await typeAndErase(page), 'void-run guard: inside the write delay').toBeLessThan(150)
  await settled(page)
  expect(await shown(page), 'offline').toBe(name)
  await goOnline(page)
  await settled(page)
  expect(await shown(page), 'back online').toBe(name)
  await reloadBootApp(page)
  await settled(page)
  expect(await stored(page, id), 'after a reload').toBe(name)
  expect(await coldName(browser, id), 'in a cold browser').toBe(name)
})

test('a real rename stays, and the old name typed again later stays too', async ({ page, browser }) => {
  const name = await open(page)
  const id = await diagramId(page)
  const renamed = `${name} bis`
  await page.getByTestId(NAME).fill(renamed)
  await settled(page)
  await reloadBootApp(page)
  await settled(page)
  expect(await stored(page, id)).toBe(renamed)
  expect(await coldName(browser, id)).toBe(renamed)
  await expect(page.getByTestId(NAME)).toBeEditable({ timeout: 20_000 })
  await page.getByTestId(NAME).fill(name)
  await settled(page)
  await reloadBootApp(page)
  await settled(page)
  expect(await stored(page, id)).toBe(name)
  expect(await coldName(browser, id)).toBe(name)
})
