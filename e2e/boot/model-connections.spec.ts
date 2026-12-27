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

import { test, expect } from '@playwright/test'
import {
  enterBootApp,
  reloadBootApp,
  clickConnectionOnCanvas,
  gotoConnections,
  selectConnectionInTable,
  deleteConnectionInTable,
  pickOffWindowConnection,
  serverConnection,
  storeConnection,
  isResident,
  clickUntilStore,
} from './helpers'

// Model Connections page against the boot-from-server stack. We select an EXISTING (persisted)
// connection on the canvas, then edit from the Model Connections table → RightSidebar what every
// diagram shares (label, line type), and prove it persists via the server read model + reload.
// The shape and the anchor lock belong to each diagram: this page shows none, so it offers neither.
//
// GAP (observation, not tested): editing a connection's SOURCE/TARGET (reconnecting endpoints)
// is NOT a capability the app currently has — Sender/Receiver in the connection editor are
// read-only <span>s. A prototype endpoint picker was tried but its endpoint-reconnect did not
// persist under boot-from-server (the fromId/toId write + syncAllLowerConnections roll-up under
// the windowed store needs dedicated work), so it was reverted rather than ship half-working UI.

test.describe('model connections page — edit a connection', () => {
  test('change LABEL and LINE from the table, persists across a reload; no per-diagram control', async ({ page }) => {
    await enterBootApp(page)
    const id = await clickConnectionOnCanvas(page, 0) // an existing, persisted connection
    expect(await serverConnection(page, id)).toBeTruthy()

    await gotoConnections(page)
    await selectConnectionInTable(page, id)

    // Drive the edit with clickUntilStore: selecting via the table re-resolves through the seam,
    // so the editor re-renders between clicks and a click can be dropped under load. clickUntilStore
    // re-clicks ONLY while the store hasn't reflected the change yet, so it's deterministic.
    await clickUntilStore(page, 'connection-line-dashed', async () => (await storeConnection(page, id))?.type === 'dashed')
    await expect(page.getByTestId('connection-shape-straight')).toHaveCount(0)
    await expect(page.getByTestId('connection-anchor-lock')).toHaveCount(0)
    const label = `E2E-TABLE-${Date.now()}`
    await page.getByTestId('connection-label').fill(label)
    await page.getByTestId('connection-label').blur()

    // Poll until the server read model reflects BOTH edits together: they are written into the
    // SAME overlay connection but can flush+project in separate round-trips, so polling one field
    // and reading the other immediately races the tail of the last projection.
    const both = async () => {
      const c = await serverConnection(page, id)
      return { label: c?.label, type: c?.type }
    }
    await expect.poll(both, { timeout: 25_000 }).toEqual({ label, type: 'dashed' })

    await reloadBootApp(page)
    expect(await both()).toEqual({ label, type: 'dashed' })
  })

  test('delete an OFF-WINDOW connection via the table ⋯ menu — persists across a reload', async ({ page }) => {
    await enterBootApp(page)
    // An existing, persisted connection that is NOT in the active window — the whole-model page
    // case ("delete doesn't work" on the Model Connections page). deleteConnection
    // only splices the resident store, so without an explicit tombstone nothing persists.
    const off = await pickOffWindowConnection(page)
    expect(await isResident(page, off.id)).toBe(false) // genuinely off-window
    await expect.poll(async () => await serverConnection(page, off.id), { timeout: 30_000 }).toBeTruthy()

    await gotoConnections(page)
    await deleteConnectionInTable(page, off.id, off.label) // REAL ⋯ menu → Delete (no store shortcut)

    // Authoritative: the server read model drops it. This FAILS on pre-fix code (no tombstone written).
    await expect.poll(async () => await serverConnection(page, off.id), { timeout: 30_000 }).toBeFalsy()
    // The real table no longer renders it.
    await page.getByTestId('connections-search').fill(off.label)
    await expect(page.getByTestId(`connection-row-${off.id}`)).toHaveCount(0)
    // Survives a reload — the tombstone persisted, not just an in-memory removal.
    await reloadBootApp(page)
    expect(await serverConnection(page, off.id)).toBeFalsy()
  })
})
