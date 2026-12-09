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
 * the pending-durability ledger follows the RESOLVED workspace,
 * not the text of the ref the session was entered by.
 *
 * The defect (`kvStore.ts`, `workspaceKvStore()` keyed on the ref's text): a
 * session entered by a deep link (`/app/landscape/L/version/V`) kept its
 * ledger under `L/V`, one entered from the menu (`…/version/current`, which
 * resolves to V) under `L/current`. Same documents, two ledgers. A debt the
 * first left — a diagram created while the server was down — was neither
 * counted nor re-presented by the second: selective sync shares only the
 * active diagram's document, so nothing presented that DiagramDoc again, the
 * server never received it, and the badge said Synced over it.
 *
 * Each case, through the REAL interface on a stack whose server it stops
 * (one SIGTERM) and restarts:
 *  1. enter the target workspace one way; create a diagram (online, as the
 *     precondition); STOP the server; create a second diagram — the debt;
 *     return to the first diagram, so the second is not the one a later
 *     session opens (it would be presented as the active one, whatever the
 *     ledger says: that would make the case VOID); close the page;
 *  2. START the server; enter the same workspace the OTHER way, in a new page
 *     of the same browser profile;
 *  3. every document the first session's ledger owed must become durable on
 *     the server (`POST /api/automerge/durable-heads`, the endpoint the badge
 *     itself asks), and the badge must never read Synced while one is not.
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=ledger-ref`. It
 * skips nothing: without its stack it fails.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Page } from '@playwright/test'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const API = process.env.E2E_BOOT_API ?? 'http://localhost:3587'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const CONTROL = process.env.E2E_SERVER_CONTROL ?? ''
const OBSERVATIONS = process.env.E2E_LEDGER_REF_OBSERVATIONS ?? null
const WORKSPACES = JSON.parse(process.env.E2E_LEDGER_REF_WORKSPACES ?? '{}') as {
  target?: Workspace
  other?: Workspace
}
/** How long the second session gets to deliver the first one's debt. */
const DRAIN_BUDGET_MS = 60_000
/** After the drain: the badge must have reached Synced within this (anti-void:
 * a badge stuck on Saving would pass the "never Synced early" check). */
const SYNCED_BUDGET_MS = 60_000

interface Workspace { landscapeId: string; versionId: string }
interface LedgerEntry { documentId: string; heads: string[]; workspace?: string | null }
type Entry = 'deep link' | 'menu'
type ProbeWindow = Window & {
  __bridgeDebug?: () => Record<string, unknown>
  __modelStore?: { getState: () => { currentDiagramId: string | null; diagrams: Array<{ id: string }> } }
  __diagramDocUrl?: (id: string) => string | undefined
  __mintedIdSupply?: { available(): number }
}

type Pg = { Client: new (options: { connectionString: string }) => {
  connect(): Promise<void>; end(): Promise<void>
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>
} }
const pg = createRequire(path.join(process.cwd(), 'server', 'package.json'))('pg') as Pg

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

async function diagramRows(ws: Workspace, id: string): Promise<number> {
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  try {
    const { rows } = await client.query(
      'SELECT count(*) AS n FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = $3',
      [ws.landscapeId, ws.versionId, id],
    )
    return Number((rows[0] as { n: string } | undefined)?.n ?? 0)
  } finally {
    await client.end()
  }
}

async function serverControl(action: 'stop' | 'start'): Promise<Record<string, unknown>> {
  const response = await fetch(`${CONTROL}/server/${action}`, { method: 'POST' })
  const body = await response.json() as Record<string, unknown>
  if (!response.ok || body.ok !== true) throw new Error(`server ${action}: ${response.status} ${JSON.stringify(body)}`)
  return body
}

async function pollUntil(probe: () => Promise<boolean>, timeoutMs: number, stepMs = 250): Promise<number | null> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await probe()) return Date.now() - startedAt
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  return null
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  const field = page.getByTestId('dev-login-email')
  const landed = await Promise.race([
    field.waitFor({ state: 'visible', timeout: 20_000 }).then(() => 'form' as const),
    page.waitForURL('**/app/**', { timeout: 20_000 }).then(() => 'app' as const),
  ]).catch(() => 'form' as const)
  if (landed === 'form') {
    const legal = page.getByTestId('legal-acceptance')
    if (await legal.count()) await legal.check().catch(() => {})
    await field.fill(PAUL)
    await field.press('Enter')
    await page.waitForURL('**/app/**', { timeout: 60_000 })
  }
}

async function waitBooted(page: Page, timeout = 120_000): Promise<void> {
  await page.waitForFunction(() => {
    const state = (window as ProbeWindow).__modelStore?.getState()
    return !!state?.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout })
}

async function openByUrl(page: Page, ws: Workspace, versionId: string): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${versionId}`, { waitUntil: 'domcontentloaded' })
  await waitBooted(page)
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null),
    { timeout: 90_000, message: 'the workspace is not on the ordinary contract: VOID' }).toBe(false)
}

async function goNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) break
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) break
  }
  await page.getByTestId(testId).click()
}

/** The REAL workspace menu: the switch lands on `current`. */
async function switchFromMenu(page: Page, ws: Workspace): Promise<void> {
  await page.keyboard.press('Escape')
  await page.getByTestId('nav-menu').click()
  await page.getByTestId('workspace-landscapes').click()
  const row = page.locator(`[data-testid="landscape-switch"][data-landscape-id="${ws.landscapeId}"]`)
  await expect(row).toBeVisible({ timeout: 30_000 })
  await row.click()
  await page.keyboard.press('Escape')
  await expect(page).toHaveURL(new RegExp(`/app/landscape/${ws.landscapeId}/version/current`), { timeout: 60_000 })
  await waitBooted(page)
}

/** Enter `target` by `entry`: a deep link names its concrete version; the
 * menu is reached from `other`, entered first. */
async function enter(page: Page, entry: Entry, target: Workspace, other: Workspace): Promise<void> {
  if (entry === 'deep link') {
    await openByUrl(page, target, target.versionId)
    expect(new URL(page.url()).pathname).toContain(`/version/${target.versionId}`)
  } else {
    await openByUrl(page, other, other.versionId)
    await switchFromMenu(page, target)
  }
}

const currentDiagramId = (page: Page): Promise<string> =>
  page.evaluate(() => (window as ProbeWindow).__modelStore!.getState().currentDiagramId as string)

async function createDiagram(page: Page): Promise<string> {
  const before: string[] = await page.evaluate(() =>
    (window as ProbeWindow).__modelStore!.getState().diagrams.map((d) => d.id))
  await goNav(page, 'nav-diagrams')
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-blank').click()
  let id: string | null = null
  await expect.poll(async () => {
    id = await page.evaluate((prev: string[]) => (window as ProbeWindow).__modelStore!.getState().diagrams
      .find((d) => !prev.includes(d.id))?.id ?? null, before)
    return id
  }, { timeout: 30_000, message: 'no diagram appeared after Create → Blank' }).not.toBeNull()
  return id!
}

/** Back to `id` through the diagram list, the server down or not. */
async function openDiagram(page: Page, id: string): Promise<void> {
  await goNav(page, 'nav-diagrams')
  await page.getByTestId('diagrams-search').fill('New context diagram')
  await page.getByTestId(`diagram-card-${id}`).click()
  await expect.poll(() => currentDiagramId(page), { timeout: 30_000 }).toBe(id)
}

/** Every pending-durability ledger the profile holds, by IndexedDB key — read
 * the same way on the build before the fix and after it. */
function ledgers(page: Page): Promise<Record<string, LedgerEntry[]>> {
  return page.evaluate(async () => {
    const ns = localStorage.getItem('maplespire:accountNamespace')
    return new Promise<Record<string, LedgerEntry[]>>((resolve, reject) => {
      const open = indexedDB.open(ns ? `maplespire-model-index@${ns}` : 'maplespire-model-index')
      open.onerror = () => reject(new Error('the model index database could not be opened'))
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('idx', 'readonly')
        const keys = tx.objectStore('idx').getAllKeys()
        const values = tx.objectStore('idx').getAll()
        tx.oncomplete = () => {
          db.close()
          const out: Record<string, LedgerEntry[]> = {}
          ;(keys.result as IDBValidKey[]).forEach((key, index) => {
            if (typeof key === 'string' && key.endsWith('::pending-durable-heads:v1') && Array.isArray(values.result[index])) {
              out[key] = values.result[index] as LedgerEntry[]
            }
          })
          resolve(out)
        }
      }
    })
  })
}

/** documentId → durable, asked of the server for `ws`. */
async function durability(page: Page, ws: Workspace, entries: LedgerEntry[]): Promise<Record<string, boolean>> {
  const response = await page.request.post(
    `${API}/api/automerge/durable-heads?landscapeId=${encodeURIComponent(ws.landscapeId)}&versionId=${encodeURIComponent(ws.versionId)}`,
    { data: { documents: entries.map(({ documentId, heads }) => ({ documentId, heads })) } },
  )
  if (!response.ok()) throw new Error(`durable-heads answered ${response.status()}`)
  const body = await response.json() as { documents: Array<{ documentId: string; durable: boolean }> }
  return Object.fromEntries(body.documents.map(({ documentId, durable }) => [documentId, durable]))
}

const syncStatus = (page: Page): Promise<string | null> =>
  page.locator('#sync-status, [data-testid="ws-sync-status"]').first().getAttribute('data-status', { timeout: 2_000 }).catch(() => null)

function requireStack(): { target: Workspace; other: Workspace } {
  const { target, other } = WORKSPACES
  if (!target || !other || !DATABASE_URL || !CONTROL) {
    throw new Error('E2E_LEDGER_REF_WORKSPACES, DATABASE_URL and E2E_SERVER_CONTROL are required: '
      + 'run it through `node scripts/e2e-summary-visibility.mjs --suite=ledger-ref`')
  }
  return { target, other }
}

test.afterEach(async () => {
  await serverControl('start').catch(() => undefined)
})

for (const [first, second] of [['deep link', 'menu'], ['menu', 'deep link']] as const) {
  test(`a debt left by a session entered from the ${first} is delivered by one entered from the ${second}`, async ({ page, context }) => {
    test.setTimeout(480_000)
    const { target, other } = requireStack()
    const label = `${first} → ${second}`
    const consoleLines: string[] = []
    page.on('console', (message) => { consoleLines.push(`${message.type()} ${message.text().slice(0, 400)}`) })

    // 1. The first session.
    await signIn(page)
    await enter(page, first, target, other)
    const kept = await createDiagram(page)
    expect(await pollUntil(async () => (await diagramRows(target, kept)) === 1, 60_000),
      `the diagram created online (${kept}) never reached ro_diagrams: the precondition failed`).not.toBeNull()
    // An offline creation names its DiagramDoc from the minted reserve.
    await page.waitForFunction(() => ((window as ProbeWindow).__mintedIdSupply?.available() ?? 0) > 0, undefined, { timeout: 60_000 })
    observe({ test: label, step: 'server stopping', stopped: await serverControl('stop') })
    const owedDiagram = await createDiagram(page)
    const owedDocUrl = await page.evaluate((id) => (window as ProbeWindow).__diagramDocUrl?.(id) ?? null, owedDiagram)
    expect(owedDocUrl, `the diagram created offline (${owedDiagram}) has no DiagramDoc`).toBeTruthy()
    const owedDocId = owedDocUrl!.slice('automerge:'.length)
    await openDiagram(page, kept)
    // The ledger on disk owes the server that DiagramDoc.
    let owed: LedgerEntry[] = []
    // The target landscape's ledgers only (`L/<version>::…`, `L/current::…`):
    // the menu arm entered `other` first, whose documents are asked of
    // another workspace.
    expect(await pollUntil(async () => {
      owed = Object.entries(await ledgers(page))
        .filter(([key]) => key.startsWith(`${target.landscapeId}/`))
        .flatMap(([, entries]) => entries)
      return owed.some((entry) => entry.documentId === owedDocId)
    }, 30_000), 'the first session never persisted its debt: the precondition failed').not.toBeNull()
    observe({ test: label, step: 'debt left', kept, owedDiagram, owedDocId, ledgers: await ledgers(page) })
    await page.close()

    // 2. The server is back; the second session, the other way in.
    observe({ test: label, step: 'server restarted', restarted: await serverControl('start') })
    const next = await context.newPage()
    next.on('console', (message) => { consoleLines.push(`${message.type()} ${message.text().slice(0, 400)}`) })
    await enter(next, second, target, other)
    expect(await currentDiagramId(next),
      'the second session opened the diagram created offline: its document is presented as the active one whatever the ledger says, VOID')
      .not.toBe(owedDiagram)

    // 3. Delivered, and never Synced before it is.
    const samples: Array<{ ms: number; status: string | null; durable: boolean }> = []
    const startedAt = Date.now()
    let allDurable = false
    while (Date.now() - startedAt < DRAIN_BUDGET_MS) {
      // The badge is read BEFORE the server is asked: durability cannot
      // revert, so "Synced, then not durable" is a badge that lied.
      const status = await syncStatus(next)
      const verdicts = await durability(next, target, owed).catch(() => ({} as Record<string, boolean>))
      allDurable = owed.length > 0 && owed.every((entry) => verdicts[entry.documentId] === true)
      samples.push({ ms: Date.now() - startedAt, status, durable: allDurable })
      if (allDurable) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const lied = samples.filter((sample) => sample.status === 'ready' && !sample.durable)
    const syncedMs = await pollUntil(async () => (await syncStatus(next)) === 'ready', SYNCED_BUDGET_MS)
    observe({
      test: label, step: 'second session', allDurable, samples: samples.length, lied: lied.slice(0, 5), syncedMs,
      bridge: await next.evaluate(() => (window as ProbeWindow).__bridgeDebug?.() ?? null).catch(() => null),
      ledgers: await ledgers(next).catch(() => null),
      verdicts: await durability(next, target, owed).catch(() => null),
      console: consoleLines.filter((line) => !/^debug /.test(line)).slice(-60),
    })
    expect(lied, `the badge read Synced while the server lacked the first session's debt (${lied.length} of ${samples.length} samples)`).toEqual([])
    expect(allDurable, `the first session's debt (${owed.map((entry) => entry.documentId).join(', ')}) was not durable on the server ${DRAIN_BUDGET_MS} ms into the second session`).toBe(true)
    expect(syncedMs, 'the badge never reached Synced once the debt was delivered').not.toBeNull()
  })
}
