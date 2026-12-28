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

import { type Browser, type Page, expect, test } from '@playwright/test'
import {
  clickConnectionOnCanvas, clickShapeOnCanvas, deleteConnectionInTable, editObjectNameDesc, enterBootApp, goOffline, goOnline,
  gotoConnections, gotoModelObjects, installServerRouting, moDeleteRow, moSelectRow, pickOffWindowConnection,
  pickOffWindowObject, selectConnectionInTable, serverConnection, serverObject,
} from './helpers'

// A colleague offline edits an entity that somebody else deletes. Back
// online, their copy is written in the shard every edit goes to, under the
// deletion that ModelMeta records: the state in which each later edit of that
// shard served the deleted row again. The deletion wins, on every page. And a
// deletion undone gives the row back, whatever was edited in between.

/** The state under test, read from the tab's own documents: without it "no row" proves nothing. */
async function deletedButStillInAShard(page: Page, kind: 'connections' | 'objects', id: string): Promise<boolean> {
  return page.evaluate(async ([field, id]) => {
    const { repo } = await import(/* @vite-ignore */ `${location.origin}/src/lib/automerge/repo.ts`)
    const docs = Object.values(repo.handles).map((h: any) => { try { return h.doc() } catch { return undefined } }).filter(Boolean) as any[]
    const meta = docs.find((d) => d.objectShardUrls && d.connectionShardUrls)
    const tombstones = field === 'connections' ? meta?.deletedConnectionIds : meta?.deletedObjectIds
    return !!tombstones?.includes(id) && docs.some((d) => d !== meta && d.writeHeadVersion && d[field]?.[id])
  }, [kind, id] as const)
}

async function tab(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext({ locale: 'en-US' })).newPage()
  await installServerRouting(page)
  await enterBootApp(page)
  return page
}

/** Rows seen while `during` runs: a row that comes and goes between two polls of an assertion is a defect too. */
async function everServed(read: () => Promise<unknown>, during: () => Promise<void>): Promise<boolean> {
  let seen = false, over = false
  const watch = (async () => { while (!over) { if (await read().catch(() => undefined)) seen = true; await new Promise((r) => setTimeout(r, 50)) } })()
  try { await during() } finally { over = true; await watch }
  return seen
}

test('a deleted CONNECTION edited offline by a colleague does not come back at the next edits', async ({ browser }) => {
  const mine = await tab(browser)
  const theirs = await tab(browser)
  try {
    const target = await pickOffWindowConnection(mine)
    const other = await clickConnectionOnCanvas(theirs, 0)
    await gotoConnections(theirs)
    await theirs.getByTestId('connections-search').fill(target.label)
    await selectConnectionInTable(theirs, target.id)
    await goOffline(theirs, { live: true })
    await theirs.getByTestId('connection-label').fill(`${target.label} by a colleague`)
    await theirs.getByTestId('connection-label').blur()
    await theirs.waitForTimeout(1_500) // the offline edit reaches its document

    await gotoConnections(mine)
    await deleteConnectionInTable(mine, target.id, target.label)
    await expect.poll(() => serverConnection(mine, target.id), { timeout: 30_000 }).toBeFalsy()

    const returned = await everServed(() => serverConnection(mine, target.id), async () => {
      await goOnline(theirs)
      await expect.poll(() => deletedButStillInAShard(mine, 'connections', target.id), { timeout: 60_000 }).toBe(true)
      for (const label of ['After 1', 'After 2']) {
        await theirs.getByTestId('connections-search').fill('')
        await selectConnectionInTable(theirs, other)
        await theirs.getByTestId('connection-label').fill(label)
        await theirs.getByTestId('connection-label').blur()
        await expect.poll(async () => (await serverConnection(mine, other))?.label, { timeout: 30_000 }).toBe(label)
        await mine.waitForTimeout(1_000)
      }
    })
    const cold = await tab(browser)
    await gotoConnections(cold)
    await cold.getByTestId('connections-search').fill(target.label)
    await cold.waitForTimeout(2_000)
    const shown = await cold.getByTestId(`connection-row-${target.id}`).count()
    await cold.screenshot({ path: test.info().outputPath('model-connections.png') })
    await cold.context().close()
    expect({ returned, shown }).toEqual({ returned: false, shown: 0 })
  } finally {
    await mine.context().close()
    await theirs.context().close()
  }
})

test('a deleted OBJECT edited offline by a colleague does not come back at the next edits', async ({ browser }) => {
  const mine = await tab(browser)
  const theirs = await tab(browser)
  try {
    const target = await pickOffWindowObject(mine)
    const other = await clickShapeOnCanvas(theirs, 0)
    const otherName = (await serverObject(theirs, other)).name as string
    await gotoModelObjects(theirs)
    await moSelectRow(theirs, target.id, target.name)
    await goOffline(theirs, { live: true })
    await editObjectNameDesc(theirs, target.name, 'by a colleague')
    await theirs.waitForTimeout(1_500)

    await gotoModelObjects(mine)
    await moDeleteRow(mine, target.id, target.name)
    await expect.poll(() => serverObject(mine, target.id), { timeout: 30_000 }).toBeFalsy()

    const returned = await everServed(() => serverObject(mine, target.id), async () => {
      await goOnline(theirs)
      await expect.poll(() => deletedButStillInAShard(mine, 'objects', target.id), { timeout: 60_000 }).toBe(true)
      for (const text of ['After 1', 'After 2']) {
        await moSelectRow(theirs, other, otherName)
        await editObjectNameDesc(theirs, otherName, text)
        await expect.poll(async () => (await serverObject(mine, other))?.shortDescription, { timeout: 30_000 }).toBe(text)
        await mine.waitForTimeout(1_000)
      }
    })
    const cold = await tab(browser)
    await gotoModelObjects(cold)
    await cold.getByTestId('mo-search').fill(target.name)
    await cold.waitForTimeout(2_000)
    const shown = await cold.getByTestId(`mo-row-${target.id}`).count()
    await cold.screenshot({ path: test.info().outputPath('model-objects.png') })
    await cold.context().close()
    expect({ returned, shown }).toEqual({ returned: false, shown: 0 })
  } finally {
    await mine.context().close()
    await theirs.context().close()
  }
})

test('a connection deleted on the canvas, its shard edited since, comes back on every page when the deletion is undone', async ({ browser }) => {
  const mine = await tab(browser)
  const theirs = await tab(browser)
  try {
    const target = await clickConnectionOnCanvas(mine, 0)
    const other = await clickConnectionOnCanvas(theirs, 1)
    expect(other).not.toBe(target)
    // The pointer is still on it. (The Delete key only takes it off the diagram.)
    await mine.mouse.down({ button: 'right' })
    await mine.mouse.up({ button: 'right' })
    await mine.getByTestId('ctx-connection-delete-from-model').click()
    await expect.poll(() => serverConnection(mine, target), { timeout: 30_000 }).toBeFalsy()

    await gotoConnections(theirs)
    await selectConnectionInTable(theirs, other)
    await theirs.getByTestId('connection-label').fill('Edited since')
    await theirs.getByTestId('connection-label').blur()
    await expect.poll(async () => (await serverConnection(mine, other))?.label, { timeout: 30_000 }).toBe('Edited since')
    expect(await serverConnection(mine, target)).toBeFalsy()

    await mine.getByTestId('toolpill-undo').click()
    await expect.poll(() => serverConnection(mine, target), { timeout: 30_000 }).toBeTruthy()
    const cold = await tab(browser)
    await gotoConnections(cold)
    await selectConnectionInTable(cold, target)
    await cold.screenshot({ path: test.info().outputPath('restored.png') })
    await cold.context().close()
  } finally {
    await mine.context().close()
    await theirs.context().close()
  }
})
