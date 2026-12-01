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
 * T-ORD-CREATE-LOSS: two concurrent writers on an ORDINARY workspace (an
 * org-demo landscape, never promoted) lose no creation.
 *
 * Paul and Marie, two Chromium profiles, each create and rename 20 diagrams
 * through the interface, at the same time. Measured before the fix (T-SUM-1c's
 * probe on an ordinary workspace): only 9 and 16 of the
 * 40 reached the server's registry and `ro_diagrams`, and both writers' own
 * stores ended with 16 of 40, sync bar "ready", nothing pending.
 *
 * Oracles, every one required, each polled to a deadline:
 *  - each WRITER's store holds all 40 ids (its own and the colleague's);
 *  - the registry the workspace's ROOT names (`versions.root_url` → the root
 *    document's `shardUrls`, read from `automerge_storage`) lists all 40;
 *  - `ro_diagrams` holds the 40 rows, each with the name its writer typed;
 *  - a THIRD, cold profile's store holds all 40 ids.
 *
 * The observation file classifies every id still missing at a deadline
 * (who created it, where it is and is not).
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=ordinary-concurrency`
 * (it gives the spec the workspace and the database). Without them it fails;
 * it never skips.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { waitForWorkspaceProjected } from '../support/workspaceReady'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const OBSERVATIONS = process.env.E2E_ORDINARY_OBSERVATIONS ?? null
const WORKSPACE = JSON.parse(process.env.E2E_ORDINARY_WORKSPACE ?? 'null') as Workspace | null
const PER_WRITER = 20
const EXPECTED = PER_WRITER * 2

interface Workspace { landscapeId: string; versionId: string }
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean; registryMetaIds?: string[]; bfsActive?: boolean; pendingIntentsByKind?: unknown }
  __modelStore?: { getState: () => { currentDiagramId: string | null; diagrams: Array<{ id: string }> } }
}
type Pg = { Client: new (options: { connectionString: string }) => {
  connect(): Promise<void>; end(): Promise<void>
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>
} }
const serverRequire = createRequire(path.join(process.cwd(), 'server', 'package.json'))
const pg = serverRequire('pg') as Pg
type AutomergeDoc = Record<string, unknown>
const automerge = serverRequire('@automerge/automerge') as {
  init: () => AutomergeDoc
  loadIncremental: (doc: AutomergeDoc, data: Uint8Array) => AutomergeDoc
}

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

async function withDb<T>(work: (db: InstanceType<Pg['Client']>) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

/** One document straight from `automerge_storage` (the harness's `loadStoredDocument`). */
async function storedDocument(db: InstanceType<Pg['Client']>, documentId: string): Promise<AutomergeDoc | null> {
  const { rows } = await db.query(
    `SELECT data FROM automerge_storage
      WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental')
      ORDER BY split_part(key, '/', 2) DESC, key`,
    [documentId],
  ) as { rows: Array<{ data: Uint8Array }> }
  if (rows.length === 0) return null
  let doc = automerge.init()
  for (const row of rows) doc = automerge.loadIncremental(doc, row.data)
  return doc
}

const documentIdOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]

/** Every diagram id the registry reachable from the workspace's root lists, by shard. */
async function rootRegistry(ws: Workspace): Promise<{ shards: number; ids: Map<string, string[]>; names: Map<string, string> }> {
  return withDb(async (db) => {
    const { rows } = await db.query('SELECT root_url FROM versions WHERE landscape_id = $1 AND id = $2', [ws.landscapeId, ws.versionId]) as { rows: Array<{ root_url: string }> }
    if (!rows[0]?.root_url) throw new Error(`no versions.root_url for ${ws.landscapeId}/${ws.versionId}`)
    const root = await storedDocument(db, documentIdOf(rows[0].root_url))
    const shardUrls = (root?.shardUrls as string[] | undefined) ?? []
    const ids = new Map<string, string[]>()
    const names = new Map<string, string>()
    for (const url of shardUrls) {
      const shard = await storedDocument(db, documentIdOf(url))
      for (const [id, meta] of Object.entries((shard?.diagrams as Record<string, { name?: unknown }> | undefined) ?? {})) {
        ids.set(id, [...(ids.get(id) ?? []), documentIdOf(url)])
        if (typeof meta?.name === 'string') names.set(id, meta.name)
      }
    }
    return { shards: shardUrls.length, ids, names }
  })
}

async function rowsOfRun(ws: Workspace, ids: string[]): Promise<Map<string, string>> {
  return withDb(async (db) => {
    const { rows } = await db.query(
      `SELECT id, data->>'name' AS name FROM ro_diagrams
        WHERE landscape_id = $1 AND version_id = $2 AND id = ANY($3::text[])`,
      [ws.landscapeId, ws.versionId, ids],
    ) as { rows: Array<{ id: string; name: string }> }
    return new Map(rows.map((row) => [row.id, row.name]))
  })
}

/** Every stored document, scanned for this run's DiagramDocs and for registry
 * entries of its ids wherever they are (reachable from the root or not). */
async function storageScan(ids: Set<string>, tag: string): Promise<{ diagramDocsNamed: number; registryCarriers: Record<string, string[]> }> {
  return withDb(async (db) => {
    const { rows } = await db.query(
      `SELECT DISTINCT split_part(key, '/', 1) AS id FROM automerge_storage WHERE split_part(key, '/', 2) IN ('snapshot', 'incremental')`,
    ) as { rows: Array<{ id: string }> }
    let diagramDocsNamed = 0
    const registryCarriers: Record<string, string[]> = {}
    for (const { id } of rows) {
      const doc = await storedDocument(db, id).catch(() => null)
      if (!doc) continue
      const diagrams = doc.diagrams as Record<string, unknown> | undefined
      if (diagrams && typeof diagrams === 'object') {
        for (const diagramId of Object.keys(diagrams)) {
          if (ids.has(diagramId)) registryCarriers[diagramId] = [...(registryCarriers[diagramId] ?? []), id]
        }
      } else if (typeof doc.name === 'string' && doc.layouts !== undefined && doc.name.startsWith(tag)) {
        diagramDocsNamed += 1
      }
    }
    return { diagramDocsNamed, registryCarriers }
  })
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
    return !!state?.currentDiagramId && !!(window as ProbeWindow).__bridgeDebug
  }, undefined, { timeout: 120_000 })
}

const contract = (page: Page) => page.evaluate(() => (window as ProbeWindow).__bridgeDebug?.().registrySummaryOnly ?? null).catch(() => null)

async function openNav(page: Page, testId: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (await page.getByTestId(testId).isVisible().catch(() => false)) return
    await page.getByTestId('nav-menu').click({ timeout: 30_000 }).catch(() => {})
    if (await page.getByTestId(testId).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) return
    await page.waitForTimeout(300)
  }
  throw new Error(`the nav menu never showed ${testId}`)
}

async function profile(browser: Browser, email: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL })
  const page = await context.newPage()
  await page.addInitScript(() => {
    localStorage.removeItem('maplespire:bootFromServer')
    localStorage.removeItem('maplespire:serverReadModel')
    localStorage.removeItem('maplespire:modelPaging')
  })
  await signIn(page, email)
  return { context, page }
}

async function enterOrdinary(page: Page, ws: Workspace): Promise<void> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
  await booted(page)
  await waitForWorkspaceProjected(page, ws)
  expect(await contract(page), 'the workspace must stay ORDINARY: VOID').toBe(false)
}

const routeDiagram = (page: Page) => new URL(page.url()).pathname.match(/\/diagram\/([^/?#]+)/)?.[1] ?? null

/** One creation through the interface, then its name (the T-SUM-1 spec's gesture). */
async function createDiagram(page: Page, name: string): Promise<string> {
  const before = routeDiagram(page)
  await openNav(page, 'create-diagram-context')
  await page.getByTestId('create-diagram-context').click({ timeout: 30_000 })
  await page.waitForURL((url) => /\/diagram\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(`/diagram/${before}`), { timeout: 90_000 })
  const id = routeDiagram(page)!
  await page.waitForFunction((wanted) => (window as ProbeWindow).__modelStore?.getState().currentDiagramId === wanted, id, { timeout: 30_000 })
  const field = page.getByTestId('diagram-name')
  let held = false
  for (let attempt = 0; attempt < 3 && !held; attempt += 1) {
    await field.fill(name)
    await field.press('Enter').catch(() => {})
    await field.blur().catch(() => {})
    held = await expect(field).toHaveValue(name, { timeout: 4_000 }).then(() => true, () => false)
  }
  return id
}

async function writer(page: Page, who: string, tag: string, created: Map<string, string>): Promise<void> {
  for (let index = 0; index < PER_WRITER; index += 1) {
    const name = `${tag} ${who} ${String(index).padStart(2, '0')}`
    const id = await createDiagram(page, name)
    expect(created.has(id), `${who}: creation ${name} landed on an id already used (${id})`).toBe(false)
    created.set(id, name)
  }
}

/** What a page's store and loaded registry hold of `ids`. */
async function pageHolds(page: Page, ids: string[]): Promise<{ store: string[]; registry: string[]; bfsActive: unknown; pending: unknown; status: string | null }> {
  return page.evaluate((wanted) => {
    const debug = (window as ProbeWindow).__bridgeDebug?.() ?? {}
    const meta = new Set(debug.registryMetaIds ?? [])
    const store = new Set((window as ProbeWindow).__modelStore?.getState().diagrams.map((d) => d.id) ?? [])
    return {
      store: wanted.filter((id) => store.has(id)),
      registry: wanted.filter((id) => meta.has(id)),
      bfsActive: debug.bfsActive,
      pending: debug.pendingIntentsByKind,
      status: document.querySelector('[data-testid="ws-sync-status"], #sync-status')?.getAttribute('data-status') ?? null,
    }
  }, ids)
}

/** Poll `probe` until it returns an empty list or the deadline passes; the last list. */
async function untilNoneMissing(probe: () => Promise<string[]>, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let missing = await probe()
  while (missing.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    missing = await probe()
  }
  return missing
}

test('T-ORD-CREATE-LOSS: Paul and Marie each create and rename 20 diagrams on an ordinary workspace, and none is lost', async ({ browser }) => {
  test.setTimeout(1_200_000)
  if (!WORKSPACE || !DATABASE_URL) {
    throw new Error('E2E_ORDINARY_WORKSPACE and DATABASE_URL are required: '
      + 'run it through `node scripts/e2e-summary-visibility.mjs --suite=ordinary-concurrency`')
  }
  const ws = WORKSPACE
  const tag = `ORD${Date.now().toString(36)}`
  const paul = await profile(browser, PAUL)
  const marie = await profile(browser, MARIE)
  const created = { paul: new Map<string, string>(), marie: new Map<string, string>() }
  const all = new Map<string, string>()
  const ids: string[] = []
  const creator = (id: string) => (created.paul.has(id) ? 'paul' : 'marie')
  const verdicts: Record<string, string[]> = {}
  try {
    await Promise.all([enterOrdinary(paul.page, ws), enterOrdinary(marie.page, ws)])
    observe({ event: 'start', tag })
    await Promise.all([
      writer(paul.page, 'paul', tag, created.paul),
      writer(marie.page, 'marie', tag, created.marie),
    ])
    for (const [id, name] of [...created.paul, ...created.marie]) all.set(id, name)
    ids.push(...all.keys())
    expect(all.size, 'the two writers created distinct ids').toBe(EXPECTED)
    observe({ event: 'created', tag, ids: Object.fromEntries(all) })

    // ── each writer's own store: every id, its own and the colleague's ──
    for (const [who, page] of [['paul', paul.page], ['marie', marie.page]] as const) {
      verdicts[`store-${who}`] = await untilNoneMissing(async () => {
        const held = new Set((await pageHolds(page, ids)).store)
        return ids.filter((id) => !held.has(id))
      }, 180_000)
      const state = await pageHolds(page, ids)
      observe({ event: 'writer-state', who, store: state.store.length, registry: state.registry.length, bfsActive: state.bfsActive, pending: state.pending, status: state.status,
        missing: verdicts[`store-${who}`].map((id) => ({ id, createdBy: creator(id), inLoadedRegistry: state.registry.includes(id) })) })
    }
  } finally {
    await paul.context.close().catch(() => undefined)
    await marie.context.close().catch(() => undefined)
  }

  // ── the server: the registry the root names, and ro_diagrams with names ──
  verdicts.rootRegistry = await untilNoneMissing(async () => {
    const { ids: listed } = await rootRegistry(ws)
    return ids.filter((id) => !listed.has(id))
  }, 120_000)
  const registry = await rootRegistry(ws)
  const doubled = ids.filter((id) => (registry.ids.get(id)?.length ?? 0) > 1)
  // The registry's own copy of each name: a writer whose store held a
  // colleague's diagram under an older name must not write that name back.
  verdicts.registryMisnamed = await untilNoneMissing(async () => {
    const { names } = await rootRegistry(ws)
    return ids.filter((id) => names.has(id) && names.get(id) !== all.get(id))
  }, 90_000)
  verdicts.roDiagrams = await untilNoneMissing(async () => {
    const rows = await rowsOfRun(ws, ids)
    return ids.filter((id) => !rows.has(id))
  }, 120_000)
  verdicts.misnamed = await untilNoneMissing(async () => {
    const rows = await rowsOfRun(ws, ids)
    return ids.filter((id) => rows.has(id) && rows.get(id) !== all.get(id))
  }, 90_000)

  // ── a third, cold profile ──
  const cold = await profile(browser, MARIE)
  try {
    await enterOrdinary(cold.page, ws)
    verdicts.cold = await untilNoneMissing(async () => {
      const held = new Set((await pageHolds(cold.page, ids)).store)
      return ids.filter((id) => !held.has(id))
    }, 90_000)
  } finally {
    await cold.context.close().catch(() => undefined)
  }

  const lost = new Set(Object.entries(verdicts).filter(([key]) => key !== 'misnamed' && key !== 'registryMisnamed').flatMap(([, missing]) => missing))
  const scan = lost.size > 0 ? await storageScan(lost, tag) : null
  observe({
    event: 'verdict', tag, created: ids.length, rootRegistryShards: registry.shards, doubled,
    missing: Object.fromEntries(Object.entries(verdicts).map(([key, missing]) => [key, missing.length])),
    lost: [...lost].map((id) => ({
      id, createdBy: creator(id),
      missingFrom: Object.entries(verdicts).filter(([, missing]) => missing.includes(id)).map(([key]) => key),
      storedRegistryCarriers: scan?.registryCarriers[id] ?? [],
    })),
    diagramDocsNamedInStorage: scan?.diagramDocsNamed ?? null,
  })
  for (const [key, missing] of Object.entries(verdicts)) {
    expect(missing, `${key}: every created diagram (${missing.length} of ${EXPECTED} missing)`).toEqual([])
  }
  expect(doubled, 'no id is listed by two registry shards').toEqual([])
})
