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
 * A value written from a model page, then folded into the base model by
 * a compaction, is the one every page shows, and a second edit does not put
 * the old one back. Before the fix the first copy selected came back on screen
 * after the fold, and the second edit wrote it into the document.
 *
 * Both entities are OFF the active diagram when edited, then read on the
 * canvas of a diagram that holds them, on Model Objects or Model Connections
 * and on Dependencies, before and after a reload.
 *
 * Needs a compaction the caller may ask for (AUTH=off, or a platform admin).
 */
import { test, expect, type Page } from '@playwright/test'
import {
  enterBootApp, reloadBootApp, gotoModelObjects, moSelectRow, gotoConnections, selectConnectionInTable,
  openDependenciesView, focusDependency, serverObject, serverConnection, isResident,
} from './helpers'

const API = (process.env.E2E_BOOT_API ?? 'http://localhost:3002').replace(/\/$/, '')
type Pick = { diagramId: string; object: { id: string; name: string }; connection: { id: string; fromName: string; fromId: string } }

/** A diagram that is not the active one, with an object and a connection the window does not hold. */
async function pick(page: Page): Promise<Pick> {
  const found = await page.evaluate(async (base) => {
    const s = (window as any).__modelStore.getState()
    const objects = new Set(s.objects.map((o: any) => o.id))
    const connections = new Set(s.connections.map((c: any) => c.id))
    for (const d of s.diagrams) {
      if (d.id === s.currentDiagramId) continue
      const objectId = (d.objectIds ?? []).find((id: string) => !objects.has(id))
      const connectionId = (d.connectionIds ?? []).find((id: string) => !connections.has(id))
      if (!objectId || !connectionId) continue
      const get = async (kind: string, id: string) => (await (await fetch(`${base}/api/model/${kind}/${encodeURIComponent(id)}`)).json())[kind]
      const connection = await get('connection', connectionId)
      if (!connection || connection.kind === 'lower') continue
      const from = await get('object', connection.fromId)
      const object = await get('object', objectId)
      if (from && object && from.id !== object.id) return { diagramId: d.id, object: { id: objectId, name: object.name }, connection: { id: connectionId, fromId: from.id, fromName: from.name } }
    }
    return null
  }, API)
  expect(found, 'VOID: no diagram with an off-window object and connection').toBeTruthy()
  return found as Pick
}

async function compact(page: Page, kind: 'objectsFolded' | 'connectionsFolded'): Promise<void> {
  await expect.poll(async () => {
    const response = await page.request.post(`${API}/api/model/compact`)
    return response.ok() ? ((await response.json()) as Record<string, number>)[kind] ?? 0 : -1
  }, { timeout: 60_000, intervals: [1_000], message: 'VOID: the compaction never folded the edit' }).toBeGreaterThanOrEqual(1)
  // The fold reaches the tab as a change of its overlay, then a projection.
  await page.waitForTimeout(4_000)
}

/** The breadcrumb menu's own row for the diagram: no reload. */
async function openDiagram(page: Page, id: string): Promise<void> {
  await page.getByTestId('nav-menu').click()
  await page.getByTestId(`nav-diagram-${id}`).click()
}

const drawn = (page: Page, map: 'objectMap' | 'connectionMap', id: string) => page.evaluate(({ map, id }) => {
  const entity = (window as any).__canvasEngine?.[map]?.get(id)
  return entity ? { text: entity.name ?? entity.label, type: entity.type ?? null, description: entity.shortDescription ?? null } : null
}, { map, id })

test('an object written from Model Objects, folded, edited again: every page shows it, before and after a reload', async ({ page }) => {
  await enterBootApp(page)
  const { diagramId, object } = await pick(page)
  expect(await isResident(page, object.id), 'VOID: off-window').toBe(false)
  const written = `RC17 object ${Date.now()}`
  await gotoModelObjects(page)
  await moSelectRow(page, object.id, object.name)
  await page.getByTestId('object-name').fill(written)
  await page.getByTestId('object-name').blur()
  await expect.poll(async () => (await serverObject(page, object.id))?.name, { timeout: 30_000 }).toBe(written)
  await compact(page, 'objectsFolded')
  await expect(page.getByTestId('object-name'), 'the panel after the fold').toHaveValue(written)
  const second = `second ${Date.now()}`
  await page.getByTestId('object-description').fill(second)
  await page.getByTestId('object-description').blur()
  await expect.poll(async () => (await serverObject(page, object.id))?.shortDescription, { timeout: 30_000 }).toBe(second)
  expect((await serverObject(page, object.id))?.name, 'the server after the second edit').toBe(written)

  for (const when of ['before a reload', 'after a reload']) {
    if (when === 'after a reload') await reloadBootApp(page)
    await gotoModelObjects(page)
    await moSelectRow(page, object.id, written)
    await expect(page.getByTestId(`mo-row-${object.id}`), `Model Objects ${when}`).toContainText(written)
    await expect(page.getByTestId('object-name'), `Model Objects panel ${when}`).toHaveValue(written)
    await openDependenciesView(page)
    await focusDependency(page, object.id, written)
    await expect(page.getByTestId('dep-card-focus'), `Dependencies ${when}`).toContainText(written)
    await openDiagram(page, diagramId)
    await expect.poll(() => drawn(page, 'objectMap', object.id), { timeout: 20_000, message: `canvas ${when}` }).toMatchObject({ text: written, description: second })
  }
})

test('a connection written from Model Connections, folded, edited again: every page shows it, before and after a reload', async ({ page }) => {
  await enterBootApp(page)
  const { diagramId, connection } = await pick(page)
  // The seed's labels repeat and the table is virtualized: give the row its own
  // label first, fold it, and start again from a page that never held it.
  const pin = `RC17 pin ${Date.now()}`
  await openDiagram(page, diagramId)
  await expect.poll(() => drawn(page, 'connectionMap', connection.id), { timeout: 20_000 }).toBeTruthy()
  await page.evaluate(({ id, label }) => (window as any).__modelStore.getState().updateConnection(id, { label }), { id: connection.id, label: pin })
  await expect.poll(async () => (await serverConnection(page, connection.id))?.label, { timeout: 30_000 }).toBe(pin)
  await compact(page, 'connectionsFolded')
  await page.goto('/')
  await enterBootApp(page)
  expect(await page.evaluate((id) => (window as any).__modelStore.getState().connections.some((c: any) => c.id === id), connection.id), 'VOID: off-window').toBe(false)
  const written = `RC17 link ${Date.now()}`
  const type = (await serverConnection(page, connection.id))?.type === 'dashed' ? 'dotted' : 'dashed'
  await gotoConnections(page)
  await page.getByTestId('connections-search').fill(pin)
  await selectConnectionInTable(page, connection.id)
  await page.getByTestId('connection-label').fill(written)
  await page.getByTestId('connection-label').blur()
  await expect.poll(async () => (await serverConnection(page, connection.id))?.label, { timeout: 30_000 }).toBe(written)
  await compact(page, 'connectionsFolded')
  await expect(page.getByTestId('connection-label'), 'the panel after the fold').toHaveValue(written)
  await page.getByTestId(`connection-line-${type}`).click()
  await expect.poll(async () => (await serverConnection(page, connection.id))?.type, { timeout: 30_000 }).toBe(type)
  expect((await serverConnection(page, connection.id))?.label, 'the server after the second edit').toBe(written)

  for (const when of ['before a reload', 'after a reload']) {
    if (when === 'after a reload') await reloadBootApp(page)
    await gotoConnections(page)
    await page.getByTestId('connections-search').fill(written)
    await selectConnectionInTable(page, connection.id)
    await expect(page.getByTestId('connection-label'), `Model Connections ${when}`).toHaveValue(written)
    await openDependenciesView(page)
    await focusDependency(page, connection.fromId, connection.fromName)
    await expect(page.getByText(written).first(), `Dependencies ${when}`).toBeVisible()
    await openDiagram(page, diagramId)
    await expect.poll(() => drawn(page, 'connectionMap', connection.id), { timeout: 20_000, message: `canvas ${when}` }).toMatchObject({ text: written, type })
  }
})
