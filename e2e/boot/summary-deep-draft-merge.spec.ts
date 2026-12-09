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
 * the deep-draft merge exit (3) — a DEEP draft merged into its summary parent, in the REAL
 * UI, on a real stack (`scripts/e2e-summary-visibility.mjs --suite=deep-draft-merge`):
 *
 *  1. Marie makes a deep draft of the summary workspace and, inside it, more
 *     than 500 changes: objects created and renamed through her client's own
 *     write path, one object renamed on the Model Objects page, one diagram
 *     created from the Diagrams page.
 *  2. Paul renames the SAME object in the parent (the conflict).
 *  3. Marie opens the draft's Changes: the review lists her changes (≥ 500)
 *     and the conflict; she resolves it ("keep mine") in the merge dialog and
 *     merges — while Paul keeps editing other objects of the parent through
 *     his client until the merge has answered.
 *  4. None of Paul's edits is lost, the conflict carries Marie's choice, and a
 *     COLD profile (a fresh browser context) sees the merged state in the
 *     parent: Marie's objects, her diagram, Paul's last names.
 *  5. The snapshot the merge took BEFORE writing is published and opens: it
 *     holds Paul's pre-merge name for the conflicted object and none of
 *     Marie's objects.
 *
 * The harness judges the server half afterwards (`E2E_DEEP_MERGE_RESULT_FILE`):
 * rows of the parent, the draft merged, the snapshot active, and the parent's
 * BASELINE documents byte-identical across the run.
 */

import { writeFileSync } from 'node:fs'
import { test, expect, type Page } from '@playwright/test'
import { syncBar as syncBarOf } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const LANDSCAPE = process.env.E2E_SUMMARY_LANDSCAPE ?? ''
const VERSION = process.env.E2E_SUMMARY_VERSION ?? ''
const API_BASE = process.env.E2E_BOOT_API ?? ''
const RESULT_FILE = process.env.E2E_DEEP_MERGE_RESULT_FILE ?? null
const OBSERVATIONS = process.env.E2E_DEEP_MERGE_OBSERVATIONS ?? null
/** Objects Marie creates in the draft; with her renames, the diagram and the
 * conflict the review lists more than 500 changes. */
const CREATED = 495
const RENAMED = 4

type StoreObject = { id: string; name: string }
type Store = {
  objects: StoreObject[]
  currentDiagramId: string | null
  updateObject: (id: string, data: { name: string }) => void
  addObjectToModel: (object: Record<string, unknown>) => string
}
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean }
  __modelStore?: { getState: () => Store }
  __paulEditing?: { stop: boolean; finals: Record<string, string>; rounds: number }
}

const observations: Record<string, unknown> = {}
const observe = (key: string, value: unknown) => {
  observations[key] = value
  if (OBSERVATIONS) writeFileSync(OBSERVATIONS, JSON.stringify(observations, null, 2))
}

async function signInAs(page: Page, emailAddress: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const email = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    email.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await email.fill(emailAddress)
    await email.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function enterWorkspace(page: Page, versionId: string): Promise<void> {
  await page.goto(`/app/landscape/${LANDSCAPE}/version/${versionId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state && !!state.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null),
    { timeout: 90_000, message: `${versionId} is not a summary workspace` }).toBe(true)
}

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

/** Rename the first object row of the Model Objects page, as a user does. */
async function renameFirstObject(page: Page, name: string): Promise<{ id: string; previousName: string }> {
  await openNav(page, 'nav-model-objects')
  await page.getByTestId('nav-model-objects').click({ timeout: 30_000 })
  await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
  const row = page.locator('tr[data-testid^="mo-row-"][draggable="true"]').first()
  await expect(row).toBeVisible({ timeout: 60_000 })
  const id = (await row.getAttribute('data-testid'))!.replace(/^mo-row-/, '')
  await row.click()
  const field = page.getByTestId('object-name')
  await expect(field).toBeVisible({ timeout: 30_000 })
  const previousName = await field.inputValue()
  await field.fill(name)
  await field.blur()
  await expect(field).toHaveValue(name)
  await page.keyboard.press('Escape').catch(() => {})
  return { id, previousName }
}

/** The text of the Model Objects row of `id`, searched by `query`; null when
 * no such row shows up within `timeoutMs`. */
async function objectRow(page: Page, id: string, query: string, timeoutMs = 90_000): Promise<string | null> {
  await openNav(page, 'nav-model-objects')
  await page.getByTestId('nav-model-objects').click({ timeout: 30_000 })
  const search = page.getByTestId('mo-search')
  await expect(search).toBeVisible({ timeout: 60_000 })
  await search.fill(query)
  const row = page.getByTestId(`mo-row-${id}`)
  const shown = await row.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => true, () => false)
  return shown ? row.innerText() : null
}

async function draftStatus(page: Page, draftId: string): Promise<string | null> {
  return page.evaluate(async ({ api, landscape, draft }) => {
    const res = await fetch(`${api}/api/landscapes/${landscape}/drafts`, { credentials: 'include' }).catch(() => null)
    if (!res?.ok) return null
    const body = await res.json() as { drafts?: Array<{ id: string; status: string }> }
    return body.drafts?.find((d) => d.id === draft)?.status ?? null
  }, { api: API_BASE, landscape: LANDSCAPE, draft: draftId })
}

async function versionStatus(page: Page, versionId: string): Promise<string | null> {
  return page.evaluate(async ({ api, landscape, version }) => {
    const res = await fetch(`${api}/api/landscapes`, { credentials: 'include' }).catch(() => null)
    if (!res?.ok) return null
    const body = await res.json() as { landscapes?: Array<{ id: string; versions: Array<{ id: string; status?: string }> }> }
    return body.landscapes?.find((l) => l.id === landscape)?.versions.find((v) => v.id === version)?.status ?? null
  }, { api: API_BASE, landscape: LANDSCAPE, version: versionId })
}

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) })
  await test.info().attach(name, { path: test.info().outputPath(`${name}.png`), contentType: 'image/png' })
}

test('the deep-draft merge: Marie merges a 500-change DEEP draft while Paul edits the parent — nothing of Paul lost, the snapshot opens, a cold profile sees the merge', async ({ browser }) => {
  test.setTimeout(1_500_000)
  expect(LANDSCAPE, 'the harness declared no summary workspace').toBeTruthy()
  const baseURL = test.info().project.use.baseURL
  const stamp = Date.now()
  const marieContext = await browser.newContext({ baseURL })
  const paulContext = await browser.newContext({ baseURL })
  try {
    const marie = await marieContext.newPage()
    const paul = await paulContext.newPage()
    await signInAs(marie, MARIE)
    await signInAs(paul, PAUL)
    await enterWorkspace(marie, VERSION)

    // ── 1. The deep draft, and Marie's 500+ changes in it ──────────────────
    const created = await marie.evaluate(async ({ api, landscape }) => {
      const res = await fetch(`${api}/api/landscapes/${landscape}/drafts`, {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Marie deep draft (e2e merge)', deep: true }),
      })
      return { status: res.status, body: await res.json() as { draft?: { id: string; status: string } } }
    }, { api: API_BASE, landscape: LANDSCAPE })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const draftId = created.body.draft!.id
    await expect.poll(() => draftStatus(marie, draftId), { timeout: 600_000, intervals: [2_000] }).toBe('active')
    await enterWorkspace(marie, draftId)
    await expect(syncBarOf(marie), 'the deep draft never settled').toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

    const conflictName = `Marie's name ${stamp}`
    const conflict = await renameFirstObject(marie, conflictName)
    // Renames of objects of her window, and creations, through her client.
    const marieWork = await marie.evaluate(({ count, renamed, skip, stampValue }) => {
      const state = (window as ProbeWindow).__modelStore!.getState()
      const renames: Record<string, string> = {}
      for (const object of state.objects.filter((o) => o.id !== skip).slice(0, renamed)) {
        const name = `Marie renamed ${object.id} ${stampValue}`
        state.updateObject(object.id, { name })
        renames[object.id] = name
      }
      const createdIds: string[] = []
      for (let index = 0; index < count; index += 1) {
        createdIds.push(state.addObjectToModel({
          type: 'app', name: `Marie object ${String(index).padStart(3, '0')} ${stampValue}`,
          position: { x: 0, y: 0 }, size: { width: 160, height: 90 },
          scope: 'internal', status: 'live', properties: {},
        }))
      }
      return { renames, createdIds }
    }, { count: CREATED, renamed: RENAMED, skip: conflict.id, stampValue: stamp })
    expect(Object.keys(marieWork.renames).length).toBeGreaterThan(0)
    // A diagram, from the Diagrams page.
    await openNav(marie, 'nav-diagrams')
    await marie.getByTestId('nav-diagrams').click({ timeout: 30_000 })
    const currentDiagram = () => marie.evaluate(() => (window as ProbeWindow).__modelStore?.getState().currentDiagramId ?? null)
    const before = await currentDiagram()
    await marie.getByTestId('create-diagram-button').click({ timeout: 30_000 })
    await marie.getByTestId('create-blank').click({ timeout: 30_000 })
    await expect.poll(currentDiagram, { timeout: 30_000 }).not.toBe(before)
    const marieDiagramId = (await currentDiagram())!
    await expect(syncBarOf(marie), 'Marie\'s changes never synced').toHaveAttribute('data-status', 'ready', { timeout: 240_000 })
    observe('draft', { draftId, conflict, renamed: Object.keys(marieWork.renames).length, created: marieWork.createdIds.length, marieDiagramId })

    // ── 2. Paul renames the SAME object in the parent: the conflict ────────
    await enterWorkspace(paul, VERSION)
    const paulConflictName = `Paul's name ${stamp}`
    const paulConflict = await renameFirstObject(paul, paulConflictName)
    expect(paulConflict.id, 'Paul and Marie must rename the same object for the conflict').toBe(conflict.id)
    await expect(syncBarOf(paul)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

    // ── 3. Marie reviews and merges, the conflict resolved "keep mine" ─────
    // The review is read on the draft (its Changes pill).
    await marie.getByTestId('nav-menu').press('Escape').catch(() => {})
    await marie.goto(`/app/landscape/${LANDSCAPE}/version/${draftId}/diagram/${marieDiagramId}`, { waitUntil: 'domcontentloaded' })
    await marie.waitForFunction(() => !!(window as ProbeWindow).__modelStore?.getState().currentDiagramId, undefined, { timeout: 120_000 })
    type Review = { changes: unknown[]; conflicts: Array<{ id: string; collection: string }> }
    let review = null as Review | null
    for (let attempt = 0; attempt < 30 && !review?.conflicts.length; attempt += 1) {
      const answer = marie.waitForResponse((r) => r.url().includes(`/drafts/${draftId}/changes`) && r.request().method() === 'GET', { timeout: 60_000 })
      const trigger = marie.getByTestId('changes-dropdown-trigger')
      await expect(trigger).toBeEnabled({ timeout: 120_000 })
      await trigger.click()
      const response = await answer
      expect(response.status(), await response.text()).toBe(200)
      review = await response.json() as Review
      if (!review?.conflicts.length) {
        // Paul's rename not projected yet: close and ask again.
        await trigger.click()
        await marie.waitForTimeout(2_000)
      }
    }
    expect(review!.conflicts.map((c) => `${c.collection}:${c.id}`)).toEqual([`object:${conflict.id}`])
    expect(review!.changes.length, 'the review must list the 500+ changes').toBeGreaterThanOrEqual(500)
    observe('review', { changes: review!.changes.length, conflicts: review!.conflicts.length })
    await shot(marie, '1-deep-draft-changes')
    await marie.getByTestId('review-merge-button').click()
    const keepMine = marie.getByTestId(`resolve-mine-object:${conflict.id}:`)
    await expect(keepMine).toBeVisible({ timeout: 30_000 })
    await shot(marie, '2-merge-dialog-conflict')
    await keepMine.click()
    const mergeButton = marie.getByTestId('merge-button')
    await expect(mergeButton).toBeEnabled({ timeout: 30_000 })

    // Paul edits the parent CONTINUOUSLY until the merge has answered.
    const paulWindow = await paul.evaluate(({ avoid }) => {
      const state = (window as ProbeWindow).__modelStore!.getState()
      return { size: state.objects.length, ids: state.objects.map((o) => o.id).filter((id) => !avoid.includes(id)).slice(0, 8) }
    }, { avoid: [conflict.id, ...Object.keys(marieWork.renames)] })
    observe('paulWindow', paulWindow)
    const paulIds = paulWindow.ids
    expect(paulIds.length, 'Paul needs objects of his own to edit').toBeGreaterThan(2)
    const paulLoop = paul.evaluate(async ({ ids, stampValue }) => {
      const w = window as ProbeWindow
      w.__paulEditing = { stop: false, finals: {}, rounds: 0 }
      const state = () => w.__modelStore!.getState()
      while (!w.__paulEditing.stop) {
        w.__paulEditing.rounds += 1
        for (const id of ids) {
          const name = `Paul during merge ${id} r${w.__paulEditing.rounds} ${stampValue}`
          state().updateObject(id, { name })
          w.__paulEditing.finals[id] = name
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      return w.__paulEditing
    }, { ids: paulIds, stampValue: stamp })
    await paul.waitForFunction(() => ((window as ProbeWindow).__paulEditing?.rounds ?? 0) >= 2, undefined, { timeout: 30_000 })

    const merged = marie.waitForResponse((r) => r.url().includes(`/drafts/${draftId}/merge`) && r.request().method() === 'POST', { timeout: 300_000 })
    const mergeClickedAt = Date.now()
    await mergeButton.click()
    const mergeResponse = await merged
    const mergeMs = Date.now() - mergeClickedAt
    const mergeBody = await mergeResponse.json() as { versionId?: string; error?: string }
    expect(mergeResponse.status(), JSON.stringify(mergeBody)).toBe(200)
    // Paul goes on a little after the answer, then stops.
    await paul.waitForTimeout(1_000)
    await paul.evaluate(() => { (window as ProbeWindow).__paulEditing!.stop = true })
    const paulEditing = await paulLoop
    expect(paulEditing.rounds, 'Paul must have edited DURING the merge').toBeGreaterThan(2)
    await expect(syncBarOf(paul), 'Paul\'s edits never synced').toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
    const snapshotId = mergeBody.versionId!
    expect(snapshotId).toBeTruthy()
    await expect.poll(() => draftStatus(paul, draftId), { timeout: 60_000 }).toBe('merged')
    observe('merge', { mergeMs, snapshotId, paulRounds: paulEditing.rounds, paulEdited: Object.keys(paulEditing.finals).length })
    // Marie is back on the live workspace (the client leaves a merged draft).
    await marie.waitForURL(new RegExp(`/version/(?!${draftId})`), { timeout: 90_000 }).catch(() => undefined)
    await shot(marie, '3-merged-back-on-live')

    if (RESULT_FILE) {
      writeFileSync(RESULT_FILE, JSON.stringify({
        landscapeId: LANDSCAPE, parentVersionId: VERSION, draftId, snapshotId,
        conflict: { id: conflict.id, marie: conflictName, paul: paulConflictName, before: conflict.previousName },
        marieRenames: marieWork.renames, marieCreated: marieWork.createdIds, marieDiagramId,
        paulFinals: paulEditing.finals,
      }))
    }

    // ── 4. A COLD profile sees the merged parent ───────────────────────────
    const cold = await browser.newContext({ baseURL })
    try {
      const reader = await cold.newPage()
      await signInAs(reader, PAUL)
      await enterWorkspace(reader, VERSION)
      const firstCreated = marieWork.createdIds[0]!
      expect(await objectRow(reader, firstCreated, `Marie object 000 ${stamp}`), 'the cold profile never saw Marie\'s object')
        .toContain('Marie object 000')
      expect(await objectRow(reader, conflict.id, conflictName), 'the conflict must carry Marie\'s choice').toContain(conflictName)
      for (const [id, name] of Object.entries(paulEditing.finals).slice(0, 3)) {
        expect(await objectRow(reader, id, name), `Paul's last edit of ${id} was lost`).toContain(name)
      }
      await shot(reader, '4-cold-profile-merged-objects')
      await openNav(reader, 'nav-diagrams')
      await reader.getByTestId('nav-diagrams').click({ timeout: 30_000 })
      await reader.getByTestId('diagrams-search').fill('New context diagram')
      await expect(reader.getByTestId(`diagram-card-${marieDiagramId}`), 'the cold profile never saw Marie\'s diagram')
        .toBeVisible({ timeout: 120_000 })
      await shot(reader, '5-cold-profile-merged-diagram')
      observe('coldProfile', { sawObject: true, sawConflictChoice: true, sawPaulEdits: 3, sawDiagram: true })

      // ── 5. The snapshot taken before the merge: published, and it opens ──
      await expect.poll(() => versionStatus(reader, snapshotId), { timeout: 600_000, intervals: [2_000] }).toBe('active')
      await enterWorkspace(reader, snapshotId)
      expect(await objectRow(reader, conflict.id, paulConflictName), 'the snapshot must hold Paul\'s pre-merge name')
        .toContain(paulConflictName)
      expect(await objectRow(reader, firstCreated, `Marie object 000 ${stamp}`, 8_000),
        'the snapshot must not hold Marie\'s merged objects').toBeNull()
      await shot(reader, '6-snapshot-before-merge-open')
      observe('snapshot', { snapshotId, opened: true })
    } finally {
      await cold.close()
    }
  } finally {
    await marieContext.close()
    await paulContext.close()
  }
})
