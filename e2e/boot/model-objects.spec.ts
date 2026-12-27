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

import { test, expect } from '@playwright/test'
import {
  enterBootApp,
  reloadBootApp,
  gotoModelObjects,
  moAddTopLevel,
  moSelectRow,
  moExpandRow,
  moExpectRowsUnder,
  moAddChild,
  moAddChildFromMenu,
  moReveal,
  moRevealRow,
  moDeleteRow,
  sidebarDeleteTreeNode,
  editObjectNameDesc,
  serverObject,
  storeObject,
  serverGroup,
  storeGroup,
  isResident,
  pickOffWindowObject,
} from './helpers'

// Model Objects page (the whole-model table) against the boot-from-server stack. Same
// no-false-positive contract as the canvas suite: real UI → confirm on the server read model
// → reload → re-assert. Note: entities created here are MODEL-ONLY (not in the current
// diagram), so after a reload they may be OFF-WINDOW (not resident) — the server (serverObject
// / serverGroup) is the authoritative post-reload check; storeObject is only asserted when the
// entity is actually resident (isResident).

test.describe('model objects — create + edit', () => {
  test('add a group and rename it, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const gid = await moAddTopLevel(page, 'group')
    await moSelectRow(page, gid, 'New Group') // pin the freshly-created top-level row

    const name = 'E2E-MO-GROUP-' + Date.now()
    await expect(page.getByTestId('group-name')).toBeVisible()
    await page.getByTestId('group-name').fill(name)
    await page.getByTestId('group-name').blur()

    await expect.poll(async () => (await serverGroup(page, gid))?.name, { timeout: 30_000 }).toBe(name)
    await reloadBootApp(page)
    expect((await serverGroup(page, gid))?.name).toBe(name)
    // Groups live in ModelMeta (always resident), so the store readback is valid post-reload.
    await expect.poll(async () => (await storeGroup(page, gid))?.name, { timeout: 15_000 }).toBe(name)
  })

  test('add a top-level STORE (new toolbar button) and edit it, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const id = await moAddTopLevel(page, 'store')
    await moSelectRow(page, id, 'New store') // pin the freshly-created top-level row

    const name = 'E2E-MO-STORE-TOP-' + Date.now()
    await editObjectNameDesc(page, name, 'top-level store')
    await expect.poll(async () => (await serverObject(page, id))?.name, { timeout: 30_000 }).toBe(name)
    expect((await serverObject(page, id))?.type).toBe('store')

    await reloadBootApp(page)
    expect((await serverObject(page, id))?.name).toBe(name)
    expect((await serverObject(page, id))?.type).toBe('store')
  })

  test('add a system shape and edit name + description, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const id = await moAddTopLevel(page, 'system')
    await moSelectRow(page, id, 'New system') // pin the freshly-created top-level row (table is virtualized)

    const name = 'E2E-MO-SYS-' + Date.now()
    const desc = 'E2E-MO-SYS-DESC-' + Date.now()
    await editObjectNameDesc(page, name, desc)

    await expect.poll(async () => (await serverObject(page, id))?.name, { timeout: 30_000 }).toBe(name)
    // The panel's compact field is `shortDescription`; `description` is the detailed one.
    expect((await serverObject(page, id))?.shortDescription).toBe(desc)

    await reloadBootApp(page)
    // Server is authoritative; a model-only object may be off-window after reload.
    expect((await serverObject(page, id))?.name).toBe(name)
    expect((await serverObject(page, id))?.shortDescription).toBe(desc)
    if (await isResident(page, id)) {
      expect((await storeObject(page, id))?.name).toBe(name)
    }
  })

  test('build a System with an App, a Store, and a Component inside it (nested), persists', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)

    // A System (top-level), renamed. It has no child, so no disclosure: the first
    // child comes from its row menu. Search pins the row while it is childless.
    const sysId = await moAddTopLevel(page, 'system')
    const ts = Date.now()
    const sysName = 'E2E-NEST-SYS-' + ts
    await page.getByTestId('mo-search').fill('New system') // narrow to freshly-created systems
    await moSelectRow(page, sysId)
    await editObjectNameDesc(page, sysName, 'system desc')
    // Reload for a fresh tree: a change made during a search is not followed by a
    // tree request once the search is cleared (older than this test).
    await expect.poll(async () => (await serverObject(page, sysId))?.name, { timeout: 30_000 }).toBe(sysName)
    await reloadBootApp(page)
    await gotoModelObjects(page)
    await moRevealRow(page, sysId)
    await expect(page.getByTestId(`mo-expand-${sysId}`)).toHaveCount(0)

    // First App from the menu: the System opens on it.
    const appId = await moAddChildFromMenu(page, sysId, 'app')
    await moRevealRow(page, sysId)
    await expect(page.getByTestId(`mo-expand-${sysId}`)).toHaveAttribute('aria-expanded', 'true')
    await moRevealRow(page, appId)
    await editObjectNameDesc(page, 'E2E-NEST-APP-' + ts, 'app desc')

    // Store from the inline add row, which the System now has.
    await moReveal(page, `mo-inline-add-store-${sysId}`)
    const storeId = await moAddChild(page, sysId, 'store')
    await moSelectRow(page, storeId)
    await editObjectNameDesc(page, 'E2E-NEST-STORE-' + ts, 'store desc')

    // First Component inside the childless App, again from the menu.
    await moRevealRow(page, appId)
    const compId = await moAddChildFromMenu(page, appId, 'component')
    await moRevealRow(page, compId)
    await editObjectNameDesc(page, 'E2E-NEST-COMP-' + ts, 'component desc')

    // The parent/child chain is on the server.
    await expect.poll(async () => (await serverObject(page, appId))?.parentId, { timeout: 30_000 }).toBe(sysId)
    await expect.poll(async () => (await serverObject(page, storeId))?.parentId, { timeout: 30_000 }).toBe(sysId)
    await expect.poll(async () => (await serverObject(page, compId))?.parentId, { timeout: 30_000 }).toBe(appId)

    // Reload → the nesting persists on the server AND re-renders in the table.
    await reloadBootApp(page)
    await gotoModelObjects(page)
    expect((await serverObject(page, appId))?.parentId).toBe(sysId)
    expect((await serverObject(page, storeId))?.parentId).toBe(sysId)
    expect((await serverObject(page, compId))?.parentId).toBe(appId)
    // The expanded state is not kept across a reload: open each level.
    for (const [parent, children] of [[sysId, [appId, storeId]], [appId, [compId]]] as const) {
      await moRevealRow(page, parent)
      const disclosure = page.getByTestId(`mo-expand-${parent}`)
      if ((await disclosure.getAttribute('aria-expanded')) !== 'true') await moExpandRow(page, parent)
      for (const child of children) {
        await moRevealRow(page, child)
        await expect(page.getByTestId(`mo-row-${child}`)).toBeVisible()
      }
    }
  })

  test('search finds a component NESTED inside a System, with its location (BUG 1)', async ({ page }) => {
    // The reported bug: on the Model Objects page, searching a component that lives inside a System
    // returned nothing. Results are flat (no ancestor rows), so the match itself must say where it
    // lives: System › App. Fresh, uniquely named System > App > Component.
    await enterBootApp(page)
    await gotoModelObjects(page)
    const ts = Date.now()
    const sysId = await moAddTopLevel(page, 'system')
    await page.getByTestId('mo-search').fill('New system')
    await moSelectRow(page, sysId)
    const sysName = 'E2E-FIND-SYS-' + ts
    await editObjectNameDesc(page, sysName, 'nested-search parent system')
    await page.getByTestId('mo-search').fill(sysName)

    // Adding from a search result works too: the new child is selected for naming.
    const appId = await moAddChildFromMenu(page, sysId, 'app')
    const appName = 'E2E-FIND-APP-' + ts
    await editObjectNameDesc(page, appName, 'nested-search parent app')
    await page.getByTestId('mo-search').fill(appName)
    await expect(page.getByTestId(`mo-path-${appId}`)).toHaveText(sysName)
    const compId = await moAddChildFromMenu(page, appId, 'component')
    const compName = 'E2E-FIND-COMP-' + ts
    await editObjectNameDesc(page, compName, 'the nested component to find')

    await page.getByTestId('mo-search').fill(compName)
    await expect(page.getByTestId(`mo-row-${compId}`), 'the nested component must be found by search').toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId(`mo-path-${compId}`)).toHaveText(`${sysName} › ${appName}`)

    // And from the server alone, once everything is off the active diagram.
    await expect.poll(async () => (await serverObject(page, compId))?.parentId, { timeout: 30_000 }).toBe(appId)
    await reloadBootApp(page)
    await gotoModelObjects(page)
    await page.getByTestId('mo-search').fill(compName)
    await expect(page.getByTestId(`mo-path-${compId}`)).toHaveText(`${sysName} › ${appName}`)
  })

  test('a childless System that is off the active diagram gets its first Store, persists', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const sysId = await moAddTopLevel(page, 'system')
    const sysName = 'E2E-OFFWIN-SYS-' + Date.now()
    await page.getByTestId('mo-search').fill('New system')
    await moSelectRow(page, sysId)
    await editObjectNameDesc(page, sysName, 'first child while off-window')
    await expect.poll(async () => (await serverObject(page, sysId))?.name, { timeout: 30_000 }).toBe(sysName)

    await reloadBootApp(page)
    await gotoModelObjects(page)
    expect(await isResident(page, sysId), 'the parent must be off-window for this test').toBe(false)
    await page.getByTestId('mo-search').fill(sysName)
    const storeId = await moAddChildFromMenu(page, sysId, 'store')
    await expect.poll(async () => (await serverObject(page, storeId))?.parentId, { timeout: 30_000 }).toBe(sysId)

    await reloadBootApp(page)
    await gotoModelObjects(page)
    await page.getByTestId('mo-search').fill(sysName)
    await expect(page.getByTestId(`mo-row-${sysId}`)).toBeVisible()
    await page.getByTestId('mo-search').fill('')
    await moRevealRow(page, sysId)
    await moExpandRow(page, sysId)
    await moRevealRow(page, storeId)
    await expect(page.getByTestId(`mo-row-${storeId}`)).toBeVisible()
  })

  test('remove a group and a shape, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    // Create fresh entities so their deletion is unambiguous.
    const gid = await moAddTopLevel(page, 'group')
    const sid = await moAddTopLevel(page, 'system')
    // Confirm they exist on the server first (so the delete is a real state change).
    await expect.poll(async () => await serverGroup(page, gid), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => await serverObject(page, sid), { timeout: 30_000 }).toBeTruthy()

    await moDeleteRow(page, gid, 'New Group')
    await moDeleteRow(page, sid, 'New system')

    await expect.poll(async () => await serverGroup(page, gid), { timeout: 30_000 }).toBeFalsy()
    await expect.poll(async () => await serverObject(page, sid), { timeout: 30_000 }).toBeFalsy()

    await reloadBootApp(page)
    await gotoModelObjects(page)
    expect(await serverGroup(page, gid)).toBeFalsy()
    expect(await serverObject(page, sid)).toBeFalsy()
    await expect(page.getByTestId(`mo-row-${gid}`)).toHaveCount(0)
    await expect(page.getByTestId(`mo-row-${sid}`)).toHaveCount(0)
  })

  test('edit an OFF-WINDOW object via the table, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const off = await pickOffWindowObject(page)
    expect(await isResident(page, off.id)).toBe(false) // genuinely off-window

    await gotoModelObjects(page)
    // The table is a virtualized whole-model tree; search to surface the off-window row
    // (with its ancestors) so it's actually rendered before we click it.
    await page.getByTestId('mo-search').fill(off.name)
    await moSelectRow(page, off.id)
    const name = 'E2E-MO-OFFWIN-' + Date.now()
    await editObjectNameDesc(page, name, 'off-window edit')

    // The off-window edit seeds + persists to the server without making it resident.
    await expect.poll(async () => (await serverObject(page, off.id))?.name, { timeout: 30_000 }).toBe(name)

    await reloadBootApp(page)
    expect((await serverObject(page, off.id))?.name).toBe(name)
  })

  test('delete an OFF-WINDOW object via the table ⋯ menu — persists across a reload (BUG 2a)', async ({ page }) => {
    await enterBootApp(page)
    // A pre-existing, persisted object that is NOT in the active window — the whole-model-table case
    // ("delete doesn't work"). deleteObject only splices the resident store, so without
    // an explicit tombstone the off-window delete is a no-op and the row reappears.
    const off = await pickOffWindowObject(page)
    expect(await isResident(page, off.id)).toBe(false) // genuinely off-window
    await expect.poll(async () => await serverObject(page, off.id), { timeout: 30_000 }).toBeTruthy()

    await gotoModelObjects(page)
    await moDeleteRow(page, off.id, off.name) // REAL ⋯ menu → Delete on the off-window row (no store shortcut)

    // Authoritative: the server read model drops it. This FAILS on pre-fix code (no tombstone written).
    await expect.poll(async () => await serverObject(page, off.id), { timeout: 30_000 }).toBeFalsy()
    // The real table no longer renders it (fresh search forces a new seam query).
    await page.getByTestId('mo-search').fill(off.name)
    await expect(page.getByTestId(`mo-row-${off.id}`)).toHaveCount(0)
    // Survives a reload — the tombstone persisted, not just an in-memory removal.
    await reloadBootApp(page)
    expect(await serverObject(page, off.id)).toBeFalsy()
  })

  test('delete an OFF-WINDOW object via the LEFT-SIDEBAR tree ⋯ menu — persists across a reload (BUG 3)', async ({ page }) => {
    await enterBootApp(page)
    // enterBootApp lands in the editor, where the left-sidebar model-objects tree (AddShapePanel)
    // lists the WHOLE model — so its rows are off-window. Same off-window tombstone path as the page.
    const off = await pickOffWindowObject(page)
    expect(await isResident(page, off.id)).toBe(false)
    await expect.poll(async () => await serverObject(page, off.id), { timeout: 30_000 }).toBeTruthy()

    await sidebarDeleteTreeNode(page, off.id, off.name) // REAL left-sidebar tree ⋯ menu → Delete

    await expect.poll(async () => await serverObject(page, off.id), { timeout: 30_000 }).toBeFalsy()
    await reloadBootApp(page)
    expect(await serverObject(page, off.id)).toBeFalsy()
  })

  test('a first child added OFFLINE under an off-window System shows under it at once', async ({ page, context }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const sysId = await moAddTopLevel(page, 'system')
    const sysName = 'E2E-OFFLINE-SYS-' + Date.now()
    await page.getByTestId('mo-search').fill('New system')
    await moSelectRow(page, sysId)
    await editObjectNameDesc(page, sysName, 'first child while offline')
    await expect.poll(async () => (await serverObject(page, sysId))?.name, { timeout: 30_000 }).toBe(sysName)

    await reloadBootApp(page)
    await gotoModelObjects(page)
    expect(await isResident(page, sysId), 'the parent must be off-window for this test').toBe(false)
    await page.getByTestId('mo-search').fill(sysName)
    await expect(page.getByTestId(`mo-row-${sysId}`)).toBeVisible()
    await page.getByTestId('mo-search').fill('')
    await moRevealRow(page, sysId)

    await context.setOffline(true)
    const appId = await moAddChildFromMenu(page, sysId, 'app')
    await moRevealRow(page, sysId)
    await expect(page.getByTestId(`mo-expand-${sysId}`)).toHaveAttribute('aria-expanded', 'true')
    await moRevealRow(page, appId)
    await expect(page.getByTestId(`mo-row-${appId}`)).toBeVisible()
    // A second click on the same menu entry: one more child, and both show.
    await moRevealRow(page, sysId)
    const secondAppId = await moAddChildFromMenu(page, sysId, 'app')
    expect(secondAppId).not.toBe(appId)
    for (const id of [appId, secondAppId]) {
      await moRevealRow(page, id)
      await expect(page.getByTestId(`mo-row-${id}`)).toHaveCount(1)
    }
    const children = await page.evaluate((pid) => (window as any).__modelStore.getState().objects
      .filter((o: any) => o.parentId === pid).map((o: any) => o.id).sort(), sysId)
    expect(children).toEqual([appId, secondAppId].sort())
    await moExpectRowsUnder(page, sysId, [appId, secondAppId])
    // A third child from the inline row the System now has, still offline.
    await moReveal(page, `mo-inline-add-store-${sysId}`)
    const storeId = await moAddChild(page, sysId, 'store')
    await moRevealRow(page, storeId)
    await expect(page.getByTestId(`mo-row-${storeId}`)).toBeVisible()
    await moExpectRowsUnder(page, sysId, [appId, secondAppId, storeId])

    await context.setOffline(false)
    await expect.poll(async () => (await serverObject(page, appId))?.parentId, { timeout: 60_000 }).toBe(sysId)
    await expect.poll(async () => (await serverObject(page, storeId))?.parentId, { timeout: 60_000 }).toBe(sysId)
    await expect.poll(async () => (await serverObject(page, secondAppId))?.parentId, { timeout: 60_000 }).toBe(sysId)
  })

  test('an app grouped then moved OFFLINE shows once, where it now is', async ({ page, context }) => {
    await enterBootApp(page)
    await gotoModelObjects(page)
    const ts = Date.now()
    // Names that sort first, so the three rows sit near the top of the table.
    const named = async (name: string) => {
      const id = await moAddTopLevel(page, 'system')
      await page.getByTestId('mo-search').fill('New system')
      await moSelectRow(page, id)
      await editObjectNameDesc(page, name, 'group and move')
      await page.getByTestId('mo-search').fill('')
      await expect.poll(async () => (await serverObject(page, id))?.name, { timeout: 30_000 }).toBe(name)
      return id
    }
    const fromId = await named(`AAA-FROM-${ts}`)
    const toId = await named(`AAA-TO-${ts}`)
    const groupId: string = await page.evaluate((name) => (window as any).__modelStore.getState()
      .addGroup({ name, color: '#E0DBD2', objectIds: [] }), `AAA-GROUP-${ts}`)
    await expect.poll(async () => await serverGroup(page, groupId), { timeout: 30_000 }).toBeTruthy()
    await reloadBootApp(page)
    await gotoModelObjects(page)
    await moRevealRow(page, fromId)
    const appId = await moAddChildFromMenu(page, fromId, 'app')
    await expect.poll(async () => (await serverObject(page, appId))?.parentId, { timeout: 30_000 }).toBe(fromId)

    await context.setOffline(true)
    await page.evaluate(([app, group, to]) => {
      const state = (window as any).__modelStore.getState()
      state.addObjectToGroup(app, group)
      state.updateObject(app, { parentId: to })
    }, [appId, groupId, toId] as const)
    // Grouped: under the group and nowhere else.
    await moRevealRow(page, fromId)
    await expect(page.getByTestId(`mo-expand-${fromId}`)).toHaveCount(0)
    await moRevealRow(page, toId)
    await expect(page.getByTestId(`mo-expand-${toId}`)).toHaveCount(0)
    await moRevealRow(page, groupId)
    await moExpandRow(page, groupId)
    await moExpectRowsUnder(page, groupId, [appId], { addLine: false })

    // Out of the group: under the parent it was moved to, once.
    await page.evaluate(([app, group]) => (window as any).__modelStore.getState()
      .removeObjectFromGroup(app, group), [appId, groupId] as const)
    await moRevealRow(page, groupId)
    await expect(page.getByTestId(`mo-expand-${groupId}`)).toHaveCount(0)
    await moRevealRow(page, toId)
    await moExpandRow(page, toId)
    await moExpectRowsUnder(page, toId, [appId])
    await moRevealRow(page, fromId)
    await expect(page.getByTestId(`mo-expand-${fromId}`)).toHaveCount(0)

    await context.setOffline(false)
    await expect.poll(async () => (await serverObject(page, appId))?.parentId, { timeout: 60_000 }).toBe(toId)
  })
})
