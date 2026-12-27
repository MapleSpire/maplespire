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
  enterBootAppSignedIn,
  selectShapeById,
  reloadSignedInBootApp,
  signedInServerObject,
  reloadBootApp,
  clickShapeOnCanvas,
  clickConnectionOnCanvas,
  serverObject,
  storeObject,
  serverConnection,
  storeConnection,
  shapeScreenCenter,
  currentDiagramId,
  serverDiagramRoute,
  storeDiagramRoute,
  diagramRenderObjectIds,
  dragNewShapeToCanvas,
  dragExistingShapeToCanvas,
  pickOffWindowObject,
  dragNewGroupToCanvas,
  serverGroup,
  storeGroup,
  gotoModelObjects,
  moSelectRow,
} from './helpers'

// Canvas CRUD against the boot-from-server stack. Every test acts through the real UI
// (real mouse click to select a shape on the <canvas>, real RightSidebar inputs), proves
// the edit reached the authoritative server read model, then RELOADS and re-asserts the
// value is both still on the server AND read back into the windowed store (the UI's data
// source) — so a pass cannot be a false positive (in-memory only). A different on-screen
// shape is used per test.

// The status picker is read by its English label; without this the app follows the
// browser's language.
test.use({ locale: 'en-US' })

/** A new dev-login identity administers its own empty workspace and organization. */
const freshUser = () => `e2e-canvas-${Date.now()}@example.com`

test.describe('canvas — update an in-diagram shape', () => {
  test('edit name + description, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const id = await clickShapeOnCanvas(page, 0)
    const nameField = page.getByTestId('object-name')
    await expect(nameField).toBeVisible()

    const newName = 'E2E-CANVAS-NAME-' + Date.now()
    const newDesc = 'E2E-CANVAS-DESC-' + Date.now()
    await nameField.fill(newName)
    await page.getByTestId('object-description').fill(newDesc)
    await page.getByTestId('object-description').blur()
    await expect(nameField).toHaveValue(newName)

    // Durable: the edit reaches the server read model (overlay → WS sync → projector).
    await expect.poll(async () => (await serverObject(page, id))?.name, { timeout: 30_000 }).toBe(newName)
    // The panel's compact field is `shortDescription`; `description` is the detailed one.
    expect((await serverObject(page, id))?.shortDescription).toBe(newDesc)

    // Reload → still on the server AND rehydrated into the windowed store (UI reads it back).
    await reloadBootApp(page)
    expect((await serverObject(page, id))?.name).toBe(newName)
    expect((await serverObject(page, id))?.shortDescription).toBe(newDesc)
    await expect.poll(async () => (await storeObject(page, id))?.name, { timeout: 15_000 }).toBe(newName)
    expect((await storeObject(page, id))?.shortDescription).toBe(newDesc)
  })

  test('change status, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const id = await clickShapeOnCanvas(page, 5) // a DIFFERENT shape than the previous test
    await expect(page.getByTestId('object-name')).toBeVisible()
    // Pick a status the shape does not already have on a fresh seed or a re-run.
    const next = (await storeObject(page, id))?.status === 'down' ? 'live' : 'down'
    const label = next === 'down' ? 'Down' : 'Live'

    // Status via the real StatusPicker dropdown.
    await page.getByTestId('status-trigger').click()
    await page.getByTestId(`status-option-${next}`).click()
    await expect(page.getByTestId('status-trigger')).toContainText(label)

    await expect.poll(async () => (await serverObject(page, id))?.status, { timeout: 30_000 }).toBe(next)

    await reloadBootApp(page)
    expect((await serverObject(page, id))?.status).toBe(next)
    await expect.poll(async () => (await storeObject(page, id))?.status, { timeout: 15_000 }).toBe(next)
  })

  test('add a tag, persists across a reload', async ({ page }) => {
    // The tag catalog belongs to an organization, hence the sign-in.
    await enterBootAppSignedIn(page, freshUser())
    // A tag lives in a catalog group and a new organization has none: create one
    // from the bottom bar.
    const groupName = 'e2e-group-' + Date.now()
    await page.getByTestId('bottom-tab-tags').click()
    await page.getByTestId('tag-new-group').click()
    const dialog = page.getByTestId('perspective-new-group')
    await dialog.getByTestId('perspective-new-group-name').fill(groupName)
    await dialog.locator('button[type="submit"]').click()
    await expect(dialog).toBeHidden()
    const id = await dragNewShapeToCanvas(page, 'system')
    await expect(page.getByTestId('object-name')).toBeVisible()

    // Add a unique tag via the real TagPicker: create it in a catalog group, then
    // commit the basket.
    const tag = 'e2e-tag-' + Date.now()
    await page.getByTestId('tag-add').click()
    const picker = page.getByTestId('tag-catalog-picker')
    await picker.getByTestId('tag-group-filter').selectOption({ label: groupName })
    await picker.getByTestId('tag-catalog-search').fill(tag)
    await picker.getByTestId('create-tag-from-search').click()
    await picker.getByTestId('commit-staged').click()
    // The tag name is unique to this run, so it must appear EXACTLY once (not just "visible",
    // which would tolerate an accidental duplicate chip).
    const chip = page.getByTestId('tag-chip').filter({ hasText: tag })
    await expect(chip).toHaveCount(1)

    // `tagAssignments` carries the membership, `tagOrder` only its order: check both.
    const membership = (object: any) => ({
      assigned: Object.keys(object?.tagAssignments ?? {}),
      order: object?.tagOrder ?? [],
    })
    const tagIds: string[] = (await storeObject(page, id))?.tagOrder ?? []
    expect(tagIds).toHaveLength(1)
    const expected = { assigned: tagIds, order: tagIds }
    expect(membership(await storeObject(page, id))).toEqual(expected)

    await expect
      .poll(async () => membership(await signedInServerObject(page, id)), { timeout: 30_000 })
      .toEqual(expected)

    // Reload → it persists (server, rehydrated store, and the chip with its name).
    await reloadSignedInBootApp(page)
    expect(membership(await signedInServerObject(page, id))).toEqual(expected)
    await selectShapeById(page, id)
    await expect(chip).toHaveCount(1)
    expect(membership(await storeObject(page, id))).toEqual(expected)
  })

  test('add a link, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const id = await clickShapeOnCanvas(page, 9) // a different shape again
    await expect(page.getByTestId('object-name')).toBeVisible()

    // Add a link via the real LinksEditor ("Add link" appends an empty row to fill).
    const url = 'https://e2e.example/' + Date.now()
    await page.getByTestId('link-add').click()
    const input = page.getByTestId('link-input').last()
    await input.fill(url)
    await input.blur()

    // A stored link is `{ url, label? }` (older data: a bare string).
    const urls = (links: (string | { url: string })[] | undefined) =>
      (links ?? []).map((link) => (typeof link === 'string' ? link : link.url))
    await expect.poll(async () => urls((await serverObject(page, id))?.links), { timeout: 30_000 }).toContain(url)

    await reloadBootApp(page)
    expect(urls((await serverObject(page, id))?.links)).toContain(url)
    await expect.poll(async () => urls((await storeObject(page, id))?.links), { timeout: 15_000 }).toContain(url)
  })

  test('add a technology, persists across a reload (exact state)', async ({ page }) => {
    // The technology catalog belongs to an organization, hence the sign-in.
    await enterBootAppSignedIn(page, freshUser())
    // Start from a brand-new shape so the EXPECTED technology state is known precisely
    // (exactly 0 → exactly 1).
    const id = await dragNewShapeToCanvas(page, 'system')
    await expect(page.getByTestId('object-name')).toBeVisible()
    const usageNames = (object: any): string[] =>
      Object.values(object?.technologyUsages ?? {}).map((usage: any) => usage.snapshot.name)
    expect(usageNames(await storeObject(page, id))).toHaveLength(0)

    // Pick the first catalog technology (the .first() chooses WHICH row to click), then
    // commit the basket: the picker stages rows and writes them all at once.
    await page.getByTestId('tech-add').click()
    await expect(page.getByTestId('technology-picker')).toBeVisible()
    await page.locator('[data-testid^="technology-option-"]').first().click()
    await page.getByTestId('commit-staged').click()

    const techs = usageNames(await storeObject(page, id))
    expect(techs).toHaveLength(1) // exactly one appended, not two
    const techName = techs[0]
    // The UI renders EXACTLY one technology row, with exactly that name.
    await expect(page.getByTestId('tech-name')).toHaveCount(1)
    await expect(page.getByTestId('tech-name')).toHaveText(techName)

    // Server reflects exactly that one technology (the whole list, not a "contains"); the
    // exact state survives a reload (server + rehydrated store).
    await expect
      .poll(async () => usageNames(await signedInServerObject(page, id)), { timeout: 30_000 })
      .toEqual([techName])

    await reloadSignedInBootApp(page)
    expect(usageNames(await signedInServerObject(page, id))).toEqual([techName])
    await expect
      .poll(async () => usageNames(await storeObject(page, id)), { timeout: 15_000 })
      .toEqual([techName])
  })

  test('change the icon, persists across a reload', async ({ page }) => {
    // The picker opens on the organization's technology catalog, hence the sign-in.
    await enterBootAppSignedIn(page, freshUser())
    const id = await dragNewShapeToCanvas(page, 'system')
    await expect(page.getByTestId('object-name')).toBeVisible()

    // Open the header icon picker, go to the generic artwork catalog, pick the first icon,
    // then read the icon that was ACTUALLY applied from the store (avoids the virtualized
    // read-then-click race). It still round-trips to the server below.
    const before = (await storeObject(page, id))?.icon ?? ''
    await page.getByTestId('object-icon-trigger').click()
    await page.getByTestId('technology-picker').getByRole('button', { name: 'Browse generic icons' }).click()
    await expect(page.getByTestId('icon-picker')).toBeVisible()
    const option = page.getByTestId('icon-option').and(page.locator(`:not([aria-label="${before}"])`)).first()
    await expect(option).toBeVisible()
    await option.click()
    const iconName = await page.evaluate(
      (oid) => (window as any).__modelStore.getState().objects.find((o: any) => o.id === oid)?.icon ?? '',
      id
    )
    expect(iconName.length).toBeGreaterThan(0)
    expect(iconName, 'the click changed the icon').not.toBe(before)

    await expect.poll(async () => (await signedInServerObject(page, id))?.icon, { timeout: 30_000 }).toBe(iconName)

    await reloadSignedInBootApp(page)
    expect((await signedInServerObject(page, id))?.icon).toBe(iconName)
    await expect.poll(async () => (await storeObject(page, id))?.icon, { timeout: 15_000 }).toBe(iconName)
  })
})

test.describe('canvas — edit a connection', () => {
  test('change label + shape + line + anchor-lock, persist across a reload', async ({ page }) => {
    await enterBootApp(page)
    const id = await clickConnectionOnCanvas(page, 0)
    const labelField = page.getByTestId('connection-label')
    await expect(labelField).toBeVisible()

    // lockedToAnchors defaults falsy — capture so we assert the real toggle, not a guess.
    // As drawn on this diagram: its own route, else the shared connection's.
    const diagramId = await currentDiagramId(page)
    const shared = await storeConnection(page, id)
    const wasLocked = ((await storeDiagramRoute(page, diagramId, id)) ?? shared)?.lockedToAnchors === true

    const newLabel = 'E2E-CONN-' + Date.now()
    await labelField.fill(newLabel)
    await labelField.blur()
    await page.getByTestId('connection-shape-straight').click()
    await page.getByTestId('connection-line-dashed').click()
    await page.getByTestId('connection-anchor-lock').click()

    // Server read model confirms all four visual edits (overlay → sync → projector).
    await expect.poll(async () => (await serverConnection(page, id))?.label, { timeout: 30_000 }).toBe(newLabel)
    const srv = await serverConnection(page, id)
    expect(srv?.type).toBe('dashed')
    // Shape and lock went to this diagram; the connection the others draw kept its own.
    const route = async () => {
      const r = await serverDiagramRoute(page, diagramId, id)
      return { shape: r?.shape, locked: r?.lockedToAnchors === true }
    }
    await expect.poll(route, { timeout: 30_000 }).toEqual({ shape: 'straight', locked: !wasLocked })
    expect(srv?.shape).toBe(shared?.shape)
    expect(srv?.lockedToAnchors).toBe(shared?.lockedToAnchors)

    // Reload → all four persist (server + rehydrated store).
    await reloadBootApp(page)
    const srv2 = await serverConnection(page, id)
    expect(srv2?.label).toBe(newLabel)
    expect(srv2?.type).toBe('dashed')
    expect(await route()).toEqual({ shape: 'straight', locked: !wasLocked })
    await expect.poll(async () => (await storeConnection(page, id))?.label, { timeout: 15_000 }).toBe(newLabel)
    const st = await storeConnection(page, id)
    expect(st?.type).toBe('dashed')
    // What the canvas draws, not only what is stored.
    await expect.poll(() => page.evaluate((cid) => (window as any).__canvasEngine?.connectionMap?.get(cid)?.shape, id), { timeout: 15_000 }).toBe('straight')
  })
})

/**
 * The two delete commands, each proved against the SERVER rather than against
 * the store, because the whole point of the split is that they differ in what
 * they persist. The old single button, with the checkbox left unchecked, did
 * what the first test asserts; nothing covered the other outcome at all.
 */
test.describe('canvas — the two delete commands', () => {
  test('"Remove from this diagram" drops it from the diagram and keeps the object', async ({ page }) => {
    await enterBootApp(page)
    const did = await currentDiagramId(page)
    const id = await clickShapeOnCanvas(page, 2)
    await expect(page.getByTestId('object-name')).toBeVisible()

    // Sanity: the server says it IS in this diagram's composition right now.
    expect(await diagramRenderObjectIds(page, did)).toContain(id)

    // The model-level command is a SEPARATE row now, so clicking this one
    // cannot delete the object even by accident.
    const c = await shapeScreenCenter(page, id)
    await page.mouse.click(c.x, c.y, { button: 'right' })
    await page.getByTestId('ctx-object-remove-from-diagram').click()

    // Authoritative: it leaves the diagram composition on the server…
    await expect
      .poll(async () => await diagramRenderObjectIds(page, did), { timeout: 30_000 })
      .not.toContain(id)
    // …but the object itself still exists in the model (removed from diagram, not deleted).
    expect(await serverObject(page, id)).toBeTruthy()

    // Reload → still gone from the diagram, and not rehydrated into the window.
    await reloadBootApp(page)
    expect(await diagramRenderObjectIds(page, did)).not.toContain(id)
    await expect.poll(async () => await storeObject(page, id), { timeout: 15_000 }).toBeFalsy()
  })

  test('"Delete from the model" removes the object itself, and it stays gone', async ({ page }) => {
    await enterBootApp(page)
    const did = await currentDiagramId(page)
    // A brand-new shape: the command is only offered when this diagram is the object's
    // only home, and which seeded shapes are shared depends on the seed.
    const id = await dragNewShapeToCanvas(page, 'system')
    await expect(page.getByTestId('object-name')).toBeVisible()

    await expect.poll(async () => await diagramRenderObjectIds(page, did), { timeout: 30_000 }).toContain(id)
    await expect.poll(async () => await serverObject(page, id), { timeout: 30_000 }).toBeTruthy()

    const c = await shapeScreenCenter(page, id)
    await page.mouse.click(c.x, c.y, { button: 'right' })
    // If the row is absent the gate has changed, and this failing is the point.
    await page.getByTestId('ctx-object-delete-from-model').click()

    await expect
      .poll(async () => await diagramRenderObjectIds(page, did), { timeout: 30_000 })
      .not.toContain(id)
    // The difference from the command above: the object is gone from the MODEL.
    await expect.poll(async () => await serverObject(page, id), { timeout: 30_000 }).toBeFalsy()

    await reloadBootApp(page)
    expect(await diagramRenderObjectIds(page, did)).not.toContain(id)
    await expect.poll(async () => await storeObject(page, id), { timeout: 15_000 }).toBeFalsy()
  })
})

test.describe('canvas — add a shape by drag', () => {
  test('drag a NEW system onto the canvas, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const did = await currentDiagramId(page)
    const id = await dragNewShapeToCanvas(page, 'system')

    // The drop selects it → rename via the real sidebar to a unique marker (proves identity).
    const name = 'E2E-NEW-' + Date.now()
    await expect(page.getByTestId('object-name')).toBeVisible()
    await page.getByTestId('object-name').fill(name)
    await page.getByTestId('object-name').blur()

    // Server: the object exists AND is part of this diagram's composition.
    await expect.poll(async () => (await serverObject(page, id))?.name, { timeout: 30_000 }).toBe(name)
    await expect.poll(async () => await diagramRenderObjectIds(page, did), { timeout: 30_000 }).toContain(id)

    await reloadBootApp(page)
    expect((await serverObject(page, id))?.name).toBe(name)
    expect(await diagramRenderObjectIds(page, did)).toContain(id)
    await expect.poll(async () => (await storeObject(page, id))?.name, { timeout: 15_000 }).toBe(name)
  })

  test('drag an EXISTING off-window shape onto the canvas, persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    const did = await currentDiagramId(page)
    const off = await pickOffWindowObject(page)
    // Sanity: it's not in this diagram yet (off-window ⟹ not in the current composition).
    expect(await diagramRenderObjectIds(page, did)).not.toContain(off.id)

    await dragExistingShapeToCanvas(page, off.id, off.name)

    // Now in the diagram composition on the server, and hydrated into the resident window.
    await expect.poll(async () => await diagramRenderObjectIds(page, did), { timeout: 30_000 }).toContain(off.id)
    await expect.poll(async () => await storeObject(page, off.id), { timeout: 15_000 }).toBeTruthy()

    await reloadBootApp(page)
    expect(await diagramRenderObjectIds(page, did)).toContain(off.id)
    await expect.poll(async () => await storeObject(page, off.id), { timeout: 15_000 }).toBeTruthy()
  })
})

test.describe('canvas — group membership', () => {
  test('add a shape to a group, then remove it — each persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    // Create a fresh group on the canvas so membership is deterministic (and we know its id).
    const gid = await dragNewGroupToCanvas(page)
    // Select a shape (not the group) and add it to the group via the "In groups" editor.
    const sid = await clickShapeOnCanvas(page, 7)
    await expect(page.getByTestId('object-name')).toBeVisible()
    await page.getByTestId('group-add').click()
    await page.getByTestId(`group-option-${gid}`).click()

    // The group was created empty, so its EXACT composition is known: precisely [sid] now
    // (not merely "contains" — that would hide a stray double-add). Survives a reload.
    await expect.poll(async () => (await serverGroup(page, gid))?.objectIds ?? [], { timeout: 30_000 }).toEqual([sid])
    await reloadBootApp(page)
    expect((await serverGroup(page, gid))?.objectIds).toEqual([sid])
    await expect.poll(async () => (await storeGroup(page, gid))?.objectIds ?? [], { timeout: 15_000 }).toEqual([sid])

    // Re-select the same shape via the Model Objects TABLE — a real DOM row click on the whole-model
    // table, search-pinned by name. This is far more robust than a canvas pixel-click for the
    // re-selection: once the shared workspace has accumulated shapes the canvas zooms out (tiny click
    // target) and pollution can drift the boot diagram so the shape isn't even on the active canvas;
    // the table selects from the whole model regardless. Then REMOVE it from the group via the
    // member chip's ✕ in the (view-shared) RightSidebar.
    const sname = (await serverObject(page, sid))?.name as string
    await gotoModelObjects(page)
    await moSelectRow(page, sid, sname)
    await page.getByTestId(`group-remove-${gid}`).click()

    // The group is now EXACTLY empty again; the removal also survives a reload.
    await expect.poll(async () => (await serverGroup(page, gid))?.objectIds ?? [], { timeout: 30_000 }).toEqual([])
    await reloadBootApp(page)
    expect((await serverGroup(page, gid))?.objectIds ?? []).toEqual([])
    await expect.poll(async () => (await storeGroup(page, gid))?.objectIds ?? [], { timeout: 15_000 }).toEqual([])
  })
})
