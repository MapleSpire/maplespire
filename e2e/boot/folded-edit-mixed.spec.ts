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
 * A written limit: two fields that go together, the connection lost and
 * back between their two writes, then the compaction. It RECORDS what the
 * screen and the server hold; it does not judge.
 *
 * The two writes go through the store: no page edits an off-window endpoint or
 * bend (the parent: Model Objects, by drag and drop). An object's position is
 * not a candidate: the store writes it in the diagram, not in the object.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { appendFileSync } from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import {
  enterBootApp, reloadBootApp, gotoModelObjects, moSelectRow, gotoConnections, selectConnectionInTable,
  installServerRouting, goOffline, goOnline, serverObject, serverConnection,
} from './helpers'

const API = (process.env.E2E_BOOT_API ?? 'http://localhost:3002').replace(/\/$/, '')
const OUT = process.env.E2E_MIXED_OBSERVATIONS
const IMAGE = process.env.E2E_MIXED_IMAGE ?? 'unlabelled'
type Kind = 'object' | 'connection'
type Picked = { diagramId: string; id: string; name: string; other: string }

/** An off-window entity of an inactive diagram, and another object of that diagram. */
async function pick(page: Page, kind: Kind): Promise<Picked> {
  const found = await page.evaluate(async ({ base, kind }) => {
    const s = (window as any).__modelStore.getState()
    const held = new Set((kind === 'object' ? s.objects : s.connections).map((e: any) => e.id))
    const get = async (k: string, id: string) => (await (await fetch(`${base}/api/model/${k}/${encodeURIComponent(id)}`)).json())[k]
    for (const d of s.diagrams) {
      if (d.id === s.currentDiagramId) continue
      for (const id of (kind === 'object' ? d.objectIds : d.connectionIds) ?? []) {
        if (held.has(id)) continue
        const entity = await get(kind, id)
        if (!entity || (kind === 'connection' && (entity.kind === 'lower' || entity.waypoints?.length))) continue
        const other = (d.objectIds ?? []).find((o: string) => ![entity.id, entity.parentId, entity.fromId, entity.toId].includes(o))
        if (other) return { diagramId: d.id, id, name: entity.name ?? entity.label ?? '', other }
      }
    }
    return null
  }, { base: API, kind })
  expect(found, 'VOID: no off-window entity').toBeTruthy()
  return found as Picked
}

const update = (page: Page, kind: Kind, id: string, patch: Record<string, unknown>) => page.evaluate(({ kind, id, patch }) => {
  const s = (window as any).__modelStore.getState()
  if (!(kind === 'object' ? s.objects : s.connections).some((e: any) => e.id === id)) throw new Error('VOID: not in the store')
  if (kind === 'object') s.updateObject(id, patch)
  else s.updateConnection(id, patch)
}, { kind, id, patch })

const holds = (page: Page, kind: Kind, id: string) => expect.poll(() => page.evaluate(({ kind, id }) => {
  const s = (window as any).__modelStore.getState()
  return (kind === 'object' ? s.objects : s.connections).some((e: any) => e.id === id)
}, { kind, id }), { timeout: 20_000, message: 'VOID: never in the store' }).toBe(true)

async function fold(page: Page, kind: Kind): Promise<void> {
  await expect.poll(async () => {
    const response = await page.request.post(`${API}/api/model/compact`)
    return response.ok() ? ((await response.json()) as Record<string, number>)[`${kind}sFolded`] ?? 0 : -1
  }, { timeout: 60_000, intervals: [1_000], message: 'VOID: never folded' }).toBeGreaterThanOrEqual(1)
  await page.waitForTimeout(4_000)
}

for (const kind of ['object', 'connection'] as const) {
  test(`${kind}: two fields written on each side of a lost connection, then folded`, async ({ page }, info) => {
    const server = async () => (kind === 'object' ? serverObject(page, picked.id) : serverConnection(page, picked.id))
    await installServerRouting(page)
    await enterBootApp(page)
    const picked = await pick(page, kind)
    const [one, two] = kind === 'object' ? ['parentId', 'type'] : ['toId', 'waypoints']
    const v0 = await server()
    const wanted: Record<string, unknown> = kind === 'object'
      ? { [one]: picked.other, [two]: v0.type === 'store' ? 'app' : 'store' }
      : { [one]: picked.other, [two]: [{ x: 900, y: 700 }] }
    if (kind === 'object') {
      await gotoModelObjects(page)
      await moSelectRow(page, picked.id, picked.name)
    } else {
      // The seed's labels repeat and the table is virtualized: give the row its
      // own label, fold it, and start again from a page that never held it.
      const pin = `RC17 pin ${Date.now()}`
      await page.getByTestId('nav-menu').click()
      await page.getByTestId(`nav-diagram-${picked.diagramId}`).click()
      await holds(page, kind, picked.id)
      await update(page, kind, picked.id, { label: pin })
      await expect.poll(async () => (await server())?.label, { timeout: 30_000 }).toBe(pin)
      await fold(page, kind)
      await page.goto('/')
      await enterBootApp(page)
      await gotoConnections(page)
      await page.getByTestId('connections-search').fill(pin)
      await selectConnectionInTable(page, picked.id)
    }
    await holds(page, kind, picked.id)
    await update(page, kind, picked.id, { [one]: wanted[one] })
    await expect.poll(async () => (await server())?.[one], { timeout: 30_000, message: 'VOID: first write' }).toEqual(wanted[one])
    await goOffline(page, { live: true })
    await page.waitForTimeout(3_000)
    await goOnline(page)
    await page.waitForTimeout(6_000)
    await update(page, kind, picked.id, { [two]: wanted[two] })
    await expect.poll(async () => (await server())?.[two], { timeout: 60_000, message: 'VOID: second write' }).toEqual(wanted[two])
    expect((await server())?.[one], 'VOID: both on the server before the fold').toEqual(wanted[one])
    await fold(page, kind)
    const typed = `RC17 mixed ${Date.now()}`
    const field = page.getByTestId(kind === 'object' ? 'object-name' : 'connection-label')
    await field.fill(typed)
    await field.blur()
    await expect.poll(async () => (await server())?.[kind === 'object' ? 'name' : 'label'], { timeout: 30_000, message: 'VOID: next edit' }).toBe(typed)

    const label = (e: any) => Object.fromEntries([one, two].map((f) => [f, e == null ? null
      : JSON.stringify(e[f] ?? null) === JSON.stringify(wanted[f] ?? null) ? 'new'
        : JSON.stringify(e[f] ?? null) === JSON.stringify(v0[f] ?? null) ? 'old' : JSON.stringify(e[f] ?? null)]))
    const record: Record<string, unknown> = { image: IMAGE, kind, trial: info.repeatEachIndex + 1, server: label(await server()) }
    for (const when of ['before', 'after']) {
      if (when === 'after') await reloadBootApp(page)
      await page.getByTestId('nav-menu').click()
      await page.getByTestId(`nav-diagram-${picked.diagramId}`).click()
      const map = kind === 'object' ? 'objectMap' : 'connectionMap'
      const read = () => page.evaluate(({ map, id }) => {
        const e = (window as any).__canvasEngine?.[map]?.get(id)
        return e ? JSON.parse(JSON.stringify({ parentId: e.parentId, type: e.type, toId: e.toId, waypoints: e.waypoints, text: e.name ?? e.label })) : null
      }, { map, id: picked.id })
      await expect.poll(async () => (await read())?.text, { timeout: 20_000, message: 'VOID: not on the canvas' }).toBe(typed)
      const drawn = await read()
      record[`canvas-${when}-reload`] = { ...label(drawn), raw: { [one]: drawn[one] ?? null, [two]: drawn[two] ?? null } }
      await page.screenshot({ path: info.outputPath(`${IMAGE}-${kind}-${when}.png`) })
    }
    record.serverAfterReload = label(await server())
    if (OUT) appendFileSync(OUT, `${JSON.stringify(record)}\n`)
    console.log('MIXED', JSON.stringify(record))
  })
}
