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
 * the rotated-workspace promotion, exit (3): PROMOTING A WORKSPACE THAT HAS ROTATED, with a writer
 * who was offline across the rotations.
 *
 * Before the rotated-workspace promotion the promotion refused any workspace with an ordinary
 * write-head retirement row, for life (`ordinary-head-retirements`). It now
 * promotes one whose rows are settled, and the static plane carries a late
 * write into a retired head from the row (`staticDeltaProjector.ts`,
 * `forwardOrdinaryRetiredHead`).
 *
 * THE SEQUENCE, per cell, on a server with ordinary head rotation ON for the
 * cell's workspace and a low change threshold
 * (`AM_ORDINARY_HEAD_ROTATION_MAX_CHANGES`, set by the harness):
 *
 *  1. Paul and Marie open the same object of a fresh ordinary org-demo
 *     workspace; Paul's live tab goes OFFLINE and he renames the object (a
 *     field edit of an EXISTING entity, into the head current at that moment).
 *  2. Marie, online, edits the object's short description until the server
 *     has retired the object write head five times. Her first write into each
 *     fresh head is a WHOLE-entity put carrying the OLD name — the entity that
 *     masks Paul's field unless it is forwarded.
 *  3. Marie leaves; the operator promotes through the route.
 *  4. Paul comes back online. The harness waits for the late write to reach
 *     the server (the static queue row of a retired object head moves), then
 *     Paul reloads — with his entity-intent journal kept (`journal-present`)
 *     or deleted first (`journal-absent`: only the CRDT write carries the
 *     edit, so the forward alone decides).
 *  5. The oracle: `ro_objects` holds Paul's name AND Marie's last
 *     description (the merge kept both fields), and Marie, in a COLD profile,
 *     finds the new name in the object's Model Objects row.
 *
 * The mutant that removes the static plane's rerouting must turn
 * `journal-absent` red.
 *
 * Run it through `node scripts/e2e-summary-visibility.mjs --suite=rotated-promotion`.
 *
 * `--suite=rotated-ordinary` runs the SAME sequence with no step 3:
 * the workspace stays ordinary and Paul's late write is carried by the
 * ordinary plane's forwarder. Paul's offline rename is a first whole-entity
 * put into the head current in his view, and Marie's first edit is one too:
 * a `$` conflict in that head, whose JSON winner the actor order decides.
 * When Paul's branch lost, the ordinary forwarder carried nothing before
 * the large-workspace read-model work (the integration witness is deterministic:
 * `server/src/readModel/ordinaryHeadForwardRefinement.integration.test.ts`);
 * here the order is the browsers', so this suite is a qualification on the
 * real stack, not the mutant's witness.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { syncBar, waitForWorkspaceProjected } from '../support/workspaceReady'
import { goOffline, goOnline, installServerRouting, flushLocal } from './helpers'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const API_BASE = process.env.E2E_BOOT_API ?? 'http://localhost:3587'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const OBSERVATIONS = process.env.E2E_ROTATED_OBSERVATIONS ?? null
/** The exit criterion's count of rotations made while Paul is offline. */
const ROTATIONS = 5

type Workspace = { landscapeId: string; versionId: string }
type Cell = 'journal-present' | 'journal-absent'
const CELLS: Cell[] = ['journal-present', 'journal-absent']
const WORKSPACES: Workspace[] = JSON.parse(process.env.E2E_ROTATED_WORKSPACES ?? '[]')
/** `ordinary` runs the same sequence WITHOUT the promotion — Paul's
 * late write is carried by the ORDINARY plane's forwarder
 * (`projectorService.ts`, `forwardInsteadOfProjecting`) — through
 * `--suite=rotated-ordinary`. */
const PLANE: 'summary' | 'ordinary' = process.env.E2E_ROTATED_PLANE === 'ordinary' ? 'ordinary' : 'summary'

type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean; bfsActive?: boolean }
  __modelStore?: { getState: () => { currentDiagramId: string | null } }
}

type Pg = { Client: new (options: { connectionString: string }) => {
  connect(): Promise<void>; end(): Promise<void>
  query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
} }

async function withDb<T>(fn: (db: InstanceType<Pg['Client']>) => Promise<T>): Promise<T> {
  const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as Pg
  const db = new pg.Client({ connectionString: DATABASE_URL })
  await db.connect()
  try {
    return await fn(db)
  } finally {
    await db.end()
  }
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const field = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    field.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await field.fill(email)
    await field.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function booted(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state && !!state.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
}

async function contract(page: Page): Promise<boolean | null> {
  return page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null).catch(() => null)
}

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    const shown = await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true).catch(() => false)
    if (shown) return
    await page.waitForTimeout(400)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

async function cold(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  return { context, page: await context.newPage() }
}

async function enterWorkspace(page: Page, ws: Workspace): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
  await booted(page)
}

/** Model Objects → the object's row → its panel. Returns the object id
 * (the first row when `id` is not given). */
async function openObject(page: Page, id?: string): Promise<string> {
  await openNav(page, 'nav-model-objects')
  await page.getByTestId('nav-model-objects').click()
  await expect(page.getByTestId('mo-search')).toBeVisible({ timeout: 60_000 })
  const row = id ? page.getByTestId(`mo-row-${id}`) : page.locator('[data-testid^="mo-row-"]').first()
  await expect(row).toBeVisible({ timeout: 60_000 })
  const objectId = (await row.getAttribute('data-testid'))!.replace('mo-row-', '')
  await row.click()
  await expect(page.getByTestId('object-name')).toBeVisible({ timeout: 30_000 })
  return objectId
}

/** The operator's gesture, from a context with no page on the workspace. */
async function promote(browser: Browser, ws: Workspace): Promise<{ status: number; body: { blockers?: Array<{ code: string; detail: string }> } }> {
  const admin = await cold(browser)
  try {
    await signIn(admin.page, PAUL)
    await admin.page.goto('about:blank')
    let status = 0
    let body: { blockers?: Array<{ code: string; detail: string }> } = {}
    // Transient: the read model catching up after Marie's last edit, and her
    // session still counted. Anything else is the answer.
    const transient = new Set(['read-model-not-caught-up', 'peers-connected'])
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const response = await admin.context.request.post(`${API_BASE}/api/platform/workspace/promote-summary`, {
        data: { ...ws, apply: true }, timeout: 180_000,
      })
      status = response.status()
      body = await response.json().catch(() => ({}))
      const codes = (body.blockers ?? []).map((blocker) => blocker.code)
      const catchingUp = codes.includes('read-model-not-caught-up')
      if (status !== 409 || codes.length === 0 || (!catchingUp && !codes.every((code) => transient.has(code)))) break
      await new Promise((resolve) => setTimeout(resolve, 3_000))
    }
    return { status, body }
  } finally {
    await admin.context.close()
  }
}

/** Delete the entity-intent journal while NO page of the app runs in the
 * profile (`summary-promotion-offline.spec.ts`, the same helper). */
async function deleteIntentJournal(context: BrowserContext): Promise<number> {
  const page = await context.newPage()
  try {
    await page.goto('/favicon.svg')
    return await page.evaluate(async () => {
      const names = (await indexedDB.databases()).map((db) => db.name ?? '').filter((name) => name.startsWith('maplespire-model-index'))
      let deleted = 0
      for (const name of names) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name)
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        if (!db.objectStoreNames.contains('idx')) { db.close(); continue }
        const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
          const request = db.transaction('idx').objectStore('idx').getAllKeys()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        const doomed = keys.filter((key) => String(key).includes('pending-entity-intents'))
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('idx', 'readwrite')
          for (const key of doomed) tx.objectStore('idx').delete(key)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        deleted += doomed.length
        db.close()
      }
      return deleted
    })
  } finally {
    await page.close()
  }
}

async function marieSeesObjectName(browser: Browser, ws: Workspace, id: string, name: string): Promise<boolean> {
  const marie = await cold(browser)
  try {
    await signIn(marie.page, MARIE)
    await enterWorkspace(marie.page, ws)
    await expect.poll(() => contract(marie.page), { timeout: 90_000 }).toBe(PLANE === 'summary')
    await openNav(marie.page, 'nav-model-objects')
    await marie.page.getByTestId('nav-model-objects').click()
    const search = marie.page.getByTestId('mo-search')
    await expect(search).toBeVisible({ timeout: 60_000 })
    await search.fill(name)
    // The NAME in the object's own row is the oracle, never the row alone.
    const seen = await expect(marie.page.getByTestId(`mo-row-${id}`)).toContainText(name, { timeout: 60_000 })
      .then(() => true).catch(() => false)
    await marie.page.screenshot({ path: test.info().outputPath(`marie-objects-${seen ? 'seen' : 'missing'}.png`) })
    return seen
  } finally {
    await marie.context.close()
  }
}

const retiredObjectHeads = (ws: Workspace) => withDb(async (db) => (await db.query<{
  document_id: string; status: string; forwarded: boolean; forwarded_heads: string | null
}>(
  `SELECT document_id, status, forwarded_heads IS NOT NULL AS forwarded, forwarded_heads::text AS forwarded_heads
     FROM read_model_ordinary_head_retirements
    WHERE landscape_id = $1 AND version_id = $2 AND collection = 'object'
    ORDER BY created_at`,
  [ws.landscapeId, ws.versionId],
)).rows)

/** The static queue rows of the retired object heads. The promotion enrols
 * each one (owed one pass, revision 1 or one past what it had); a storage
 * write into one after that moves its revision again (a late write arrived). */
const retiredHeadQueue = (ws: Workspace) => withDb(async (db) => (await db.query<{
  document_id: string; revision: string; projected_revision: string
}>(
  `SELECT q.document_id, q.revision::text, q.projected_revision::text
     FROM read_model_static_document_queue q
     JOIN read_model_ordinary_head_retirements r
       ON r.landscape_id = q.landscape_id AND r.version_id = q.version_id AND r.document_id = q.document_id
    WHERE q.landscape_id = $1 AND q.version_id = $2 AND r.collection = 'object' AND q.revision > 0`,
  [ws.landscapeId, ws.versionId],
)).rows)

const overlayAckCount = (ws: Workspace) => withDb(async (db) => Number((await db.query<{ count: string }>(
  `SELECT count(*)::text AS count FROM read_model_overlay_batch_acks WHERE landscape_id = $1 AND version_id = $2`,
  [ws.landscapeId, ws.versionId],
)).rows[0]?.count ?? 0))

const servedObject = (ws: Workspace, id: string) => withDb(async (db) => (await db.query<{ name: string | null; data: Record<string, unknown> }>(
  `SELECT name, data FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
  [ws.landscapeId, ws.versionId, id],
)).rows[0] ?? null)

function record(cell: Cell, facts: Record<string, unknown>): void {
  test.info().annotations.push({ type: 'observation', description: JSON.stringify({ cell, ...facts }) })
  if (!OBSERVATIONS) return
  appendFileSync(OBSERVATIONS, `${JSON.stringify({ cell, at: new Date().toISOString(), ...facts })}\n`)
}

test.describe('the rotated-workspace promotion — promotion d’un espace qui a tourné, écriture hors ligne pendant les rotations', () => {
  for (const [index, cell] of CELLS.entries()) {
    test(PLANE === 'summary' ? cell : `${cell} (ordinary plane, no promotion)`, async ({ browser }) => {
      test.setTimeout(900_000)
      const ws = WORKSPACES[index]
      expect(ws, `E2E_ROTATED_WORKSPACES needs ${CELLS.length} fresh ordinary workspaces (got ${WORKSPACES.length})`).toBeTruthy()
      expect(DATABASE_URL, 'DATABASE_URL: the witnesses read the database').toBeTruthy()

      // ── Paul and Marie on the same object of the ORDINARY workspace ───────
      const paul = await cold(browser)
      let page = paul.page
      await installServerRouting(page)
      await signIn(page, PAUL)
      await enterWorkspace(page, ws)
      await waitForWorkspaceProjected(page, ws)
      expect(await contract(page), 'the cell must START on an ordinary workspace').toBe(false)
      const objectId = await openObject(page)
      await expect(syncBar(page)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

      const marie = await cold(browser)
      await signIn(marie.page, MARIE)
      await enterWorkspace(marie.page, ws)
      await waitForWorkspaceProjected(marie.page, ws)
      await openObject(marie.page, objectId)
      const retiredBefore = (await retiredObjectHeads(ws)).length

      // ── Paul OFFLINE, and his field edit ──────────────────────────────────
      await goOffline(page, { live: true })
      const writtenName = `${PLANE === 'summary' ? 'rotated-promotion' : 'ordinary-late-write'} ${cell} ${Date.now()}`
      await page.getByTestId('object-name').fill(writtenName)
      await page.getByTestId('object-name').blur()
      await expect(page.getByTestId('object-name')).toHaveValue(writtenName)
      await flushLocal(page)

      // ── Marie drives FIVE rotations of the object write head ──────────────
      let marieLast = ''
      let edits = 0
      const deadline = Date.now() + 420_000
      while ((await retiredObjectHeads(ws)).length < retiredBefore + ROTATIONS) {
        expect(Date.now() < deadline, `VOID: ${ROTATIONS} rotations within 7 min (${edits} edits made)`).toBe(true)
        for (let burst = 0; burst < 4; burst += 1) {
          edits += 1
          marieLast = `Marie ${edits}`
          await marie.page.getByTestId('object-description').fill(marieLast)
          await marie.page.waitForTimeout(250)
        }
        await marie.page.getByTestId('object-description').blur()
        // The rotator waits for a quiet window (2 s) once a head is due.
        await marie.page.waitForTimeout(3_500)
      }
      await expect(syncBar(marie.page)).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })
      await marie.context.close()
      const rotated = await retiredObjectHeads(ws)
      expect(rotated.length - retiredBefore, 'rotations made while Paul was offline').toBeGreaterThanOrEqual(ROTATIONS)

      // ── the operator promotes the ROTATED workspace (summary plane only) ──
      const promotion: Awaited<ReturnType<typeof promote>> = PLANE === 'summary' ? await promote(browser, ws) : { status: 0, body: {} }
      if (PLANE === 'summary') {
        expect(promotion.status, `promotion of a rotated workspace: ${JSON.stringify(promotion.body)}`).toBe(200)
      }

      // ── Paul comes back ───────────────────────────────────────────────────
      const enrolled = new Map((await retiredHeadQueue(ws)).map((row) => [row.document_id, Number(row.revision)]))
      // Paul's head: the one current when he went offline, i.e. the FIRST
      // object head retired after that (rows ordered by `created_at`).
      const paulsHead = rotated[retiredBefore]?.document_id
      const paulsHeadForwarded = async () => (await retiredObjectHeads(ws)).find((row) => row.document_id === paulsHead)?.forwarded_heads ?? null
      const forwardedBefore = await paulsHeadForwarded()
      const acksBefore = await overlayAckCount(ws)
      await goOnline(page)
      // The late write reaching the server, whatever the projector then does
      // with it. Waited for BEFORE any reload, so the CRDT write is on the
      // server in both cells. Summary: a retired object head's static queue
      // row moves PAST the revision the promotion enrolled it at. Ordinary:
      // PAUL'S head's `forwarded_heads` moves (the forwarder commits it past
      // every change it planned, carried or not) AND a new batch is
      // acknowledged. Not airtight (durability lens, round 1, N1): a forward
      // of a late write of Marie's own into that same head, still pending
      // when the snapshot is taken — four rotations after that head retired —
      // would satisfy both. Still a qualification: whether Paul's branch lost
      // the `$` is the browsers' actor order (see the header).
      await expect.poll(async () => PLANE === 'summary'
        ? (await retiredHeadQueue(ws)).filter((row) => Number(row.revision) > (enrolled.get(row.document_id) ?? 0)).length
        : Number((await paulsHeadForwarded()) !== forwardedBefore && (await overlayAckCount(ws)) > acksBefore), {
        timeout: 120_000, intervals: [1_000, 2_000],
        message: 'Paul\'s late write never reached a retired object head on the server',
      }).toBeGreaterThan(0)
      const banner = PLANE === 'summary'
        ? await page.getByTestId('workspace-contract-banner').waitFor({ state: 'visible', timeout: 90_000 })
          .then(() => true).catch(() => false)
        : false
      let journalKeysDeleted: number | null = null
      if (cell === 'journal-absent') {
        await page.close()
        journalKeysDeleted = await deleteIntentJournal(paul.context)
        page = await paul.context.newPage()
        await enterWorkspace(page, ws)
      } else if (banner) {
        await page.getByTestId('workspace-contract-reload').click()
        await booted(page)
      } else {
        await page.reload()
        await booted(page)
      }
      await expect.poll(() => contract(page), { timeout: 90_000, message: `Paul's reload did not land on the ${PLANE} contract` }).toBe(PLANE === 'summary')
      await paul.context.close()

      // ── the oracle: the row, then a cold profile ──────────────────────────
      const servedName = await expect.poll(async () => (await servedObject(ws, objectId))?.name ?? null, {
        timeout: 60_000, intervals: [1_000, 2_000],
      }).toBe(writtenName).then(() => true).catch(() => false)
      const served = await servedObject(ws, objectId)
      const queue = await retiredHeadQueue(ws)
      const rows = await retiredObjectHeads(ws)
      const seen = await marieSeesObjectName(browser, ws, objectId, writtenName)
      record(cell, {
        plane: PLANE, workspace: ws, objectId, writtenName, marieLast, edits,
        retiredObjectHeads: rows.length, forwardedRows: rows.filter((row) => row.forwarded).length,
        enrolledAtPromotion: Object.fromEntries(enrolled), retiredHeadQueue: queue, promotionBlockers: promotion.body.blockers ?? [],
        banner, journalKeysDeleted, servedName: served?.name ?? null,
        servedKeepsMarieDescription: JSON.stringify(served?.data ?? {}).includes(marieLast),
        marieSees: seen,
      })
      expect(servedName, `ro_objects.${objectId}.name is Paul's late edit (served: ${JSON.stringify(served)})`).toBe(true)
      expect(JSON.stringify(served?.data ?? {}), 'the merge kept Marie\'s field').toContain(marieLast)
      expect(seen, 'Marie, in a cold profile, sees Paul\'s late edit in Model Objects').toBe(true)
    })
  }
})
