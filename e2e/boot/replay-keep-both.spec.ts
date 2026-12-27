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
 * A crash leaves an edit journaled but never written. At reload the
 * replay puts it back as a pending edit on an entity the tab's overlay never
 * held (the colleague's creation was compacted into the base model). The
 * replayed field AND a colleague's field must both reach the server.
 *
 * Bench (ordinary workspace of `--suite=resurrection`, the harness stack):
 *  - Paul creates the entity through the AI tools and compacts it out of the
 *    overlay.
 *  - Marie opens a persistent profile, holds her writes
 *    (`__holdWritesAsByHop`, DEV), edits the replayed field in Model Objects
 *    or Model Connections, sees the intent on disk, and her renderer is
 *    killed (CDP `Page.crash`).
 *  - Case `answers`: Marie reopens holding writes, selects the entity (the
 *    seed), Paul changes the description, Marie edits a third field (still
 *    held), the hold is lifted.
 *  - Case `mute`: the same with the durability witness answering 503 and the
 *    entity read answering 404 (the seed falls back to the local index).
 *  - Case `compacted`: after the crash Paul changes the description and
 *    compacts it into the base model; Marie reopens with the witness at 503
 *    and no hold.
 * Verdict: the server's read model holds Marie's replayed field and Paul's
 * description. Each trial appends one JSON line to `RC15_OBSERVATIONS`.
 *
 * Knobs: `RC15_TRIALS` (10), `RC15_KINDS` (object,connection),
 * `RC15_CASES` (answers,mute,compacted), `RC15_IMAGE` (label in the record).
 */

import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test'
import { envNumber } from '../../server/src/envNumber.ts'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const OBSERVATIONS = process.env.RC15_OBSERVATIONS ?? null
const IMAGE = process.env.RC15_IMAGE ?? 'unlabelled'
const TRIALS = envNumber('RC15_TRIALS', { fallback: 10, minimum: 1, maximum: 30, integer: true })
const KINDS = (process.env.RC15_KINDS ?? 'object,connection').split(',') as Kind[]
const CASES = (process.env.RC15_CASES ?? 'answers,mute,compacted').split(',') as Case[]
const WORKSPACE = (JSON.parse(process.env.E2E_REPLAY_WORKSPACES ?? '[]') as Array<Workspace & { plane: string }>)
  .find((entry) => entry.plane === 'ordinary')
/** How long the server gets to show both fields. */
const VERDICT_MS = 45_000

type Kind = 'object' | 'connection'
type Case = 'answers' | 'mute' | 'compacted'
type Workspace = { landscapeId: string; versionId: string }
type Entity = Record<string, unknown> & { id: string; description?: string }
type JournalEntry = { id?: string; op?: string; snapshot?: Record<string, unknown>; baseline?: Record<string, unknown>; writtenInBatchId?: string }
type ProbeWindow = Window & {
  __holdWritesAsByHop?: (held: boolean) => void
  __modelStore?: { getState: () => { objects: Entity[]; connections: Entity[] } }
  __rc15Held?: boolean
  __rc15Lifted?: boolean
}

/** The field Marie's crashed edit carries, per kind. */
const REPLAYED: Record<Kind, { field: string; testId: string }> = {
  object: { field: 'name', testId: 'object-name' },
  connection: { field: 'label', testId: 'connection-label' },
}

/** The tab's journal and replay state 20 s after a reopen, for a VOID record. */
let lastDiagnostics: unknown = null

function observe(event: Record<string, unknown>): void {
  if (OBSERVATIONS) appendFileSync(OBSERVATIONS, `${JSON.stringify({ at: new Date().toISOString(), image: IMAGE, ...event })}\n`)
}

const base = (ws: Workspace): string =>
  `/app/landscape/${encodeURIComponent(ws.landscapeId)}/version/${encodeURIComponent(ws.versionId)}`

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

async function post<T>(page: Page, url: string, data: unknown): Promise<T> {
  const origin = new URL(page.url()).origin
  const response = await page.request.post(url, { data, headers: { origin, 'content-type': 'application/json' } })
  const body = await response.text()
  expect(response.ok(), `POST ${url} -> ${response.status()} ${body.slice(0, 300)}`).toBe(true)
  return JSON.parse(body) as T
}

async function aiTool<T>(page: Page, ws: Workspace, name: string, input: Record<string, unknown>): Promise<T> {
  return (await post<{ result: T }>(page, `/api/ai/tools/${name}`, { ...ws, input })).result
}

/** The server's read model, unintercepted (`page.request` is not routed). */
async function onServer(page: Page, ws: Workspace, kind: Kind, id: string): Promise<Entity | null> {
  const query = new URLSearchParams(ws as unknown as Record<string, string>)
  const response = await page.request.get(`/api/model/${kind}/${encodeURIComponent(id)}?${query.toString()}`)
  if (response.status() !== 200) return null
  const body = (await response.json()) as { object?: Entity; connection?: Entity }
  return body[kind] ?? null
}

/** Folds the overlay into the base model; a 200 with a skip does not count. */
async function compact(paul: Page, ws: Workspace): Promise<unknown> {
  let last: unknown = null
  await expect.poll(async () => {
    const query = new URLSearchParams(ws as unknown as Record<string, string>)
    const response = await paul.request.post(`/api/model/compact?${query.toString()}`, { headers: { origin: new URL(paul.url()).origin } })
    const body = await response.json().catch(() => null) as { skippedReason?: string; objectsFolded?: number; connectionsFolded?: number } | null
    last = { status: response.status(), body }
    return response.status() === 200 && !body?.skippedReason && ((body?.objectsFolded ?? 0) + (body?.connectionsFolded ?? 0)) >= 1
  }, { timeout: 120_000, intervals: [2_000], message: 'VOID: the compaction never folded the overlay' }).toBe(true)
  return last
}

/** The entity-intent journal records for `id`, read raw from IndexedDB. */
async function journalFor(page: Page, id: string): Promise<JournalEntry[]> {
  return page.evaluate(async (target: string) => new Promise<JournalEntry[]>((resolve) => {
    const ns = localStorage.getItem('maplespire:accountNamespace')
    const open = indexedDB.open(ns ? `maplespire-model-index@${ns}` : 'maplespire-model-index')
    open.onerror = () => resolve([])
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('idx', 'readonly')
        const store = tx.objectStore('idx')
        const keys = store.getAllKeys()
        const values = store.getAll()
        tx.oncomplete = () => {
          db.close()
          const found: JournalEntry[] = []
          ;(keys.result as IDBValidKey[]).forEach((key, index) => {
            if (typeof key !== 'string' || !key.includes('pending-entity-intents:')) return
            const list = values.result[index]
            if (!Array.isArray(list)) return
            for (const entry of list) if ((entry as JournalEntry)?.id === target) found.push(entry as JournalEntry)
          })
          resolve(found)
        }
        tx.onerror = () => { db.close(); resolve([]) }
      } catch {
        db.close()
        resolve([])
      }
    }
  }), id)
}

/** Installed before any app script: holds the tab's writes as soon as the
 *  bridge exposes its DEV hook, before the replay can write. */
function installHold(): void {
  // Re-asserted until lifted: the bridge's start resets the hop latch
  // (`writesPausedByHop = false`), measured — a hold set once at module load
  // let the replay write in 1 of 5 reopens (21/12/2026).
  const timer = setInterval(() => {
    const w = window as unknown as ProbeWindow
    if (w.__rc15Lifted) { clearInterval(timer); return }
    if (!w.__holdWritesAsByHop) return
    w.__holdWritesAsByHop(true)
    w.__rc15Held = true
  }, 1)
}

async function liftHold(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as ProbeWindow
    w.__rc15Lifted = true
    w.__holdWritesAsByHop!(false)
  })
}

async function crash(context: BrowserContext, page: Page): Promise<void> {
  const cdp = await context.newCDPSession(page)
  await Promise.race([cdp.send('Page.crash').catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2_000))])
  await Promise.race([context.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))])
}

function removeProfile(userDataDir: string): void {
  try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* left in tmp */ }
}

/** Model Objects or Model Connections, the entity found by its token and
 *  selected; returns the replayed field's value the panel shows. */
async function openAndSelect(page: Page, ws: Workspace, kind: Kind, id: string, token: string, afterReplay = false): Promise<string | null> {
  await page.goto(`${base(ws)}/${kind === 'object' ? 'model' : 'connections'}`, { waitUntil: 'domcontentloaded' })
  // A reopened tab: the replay must have put the edit back (dirty) before the
  // selection, or the seed is a plain one and the run proves nothing.
  if (afterReplay) {
    lastDiagnostics = null
    setTimeout(() => {
      void page.evaluate(() => {
        const w = window as unknown as {
          __bridgeDebug?: () => Record<string, unknown>
          __maplespireDiagnostics?: { timeline?: () => { entries: Array<{ name: string; details: unknown }> } }
        }
        const debug = w.__bridgeDebug?.()
        return {
          dirtyObj: debug?.dirtyObj, dirtyConn: debug?.dirtyConn, editsConn: debug?.editsConn, editsObj: debug?.editsObj,
          pending: debug?.pendingIntentsByKind,
          marks: w.__maplespireDiagnostics?.timeline?.().entries.filter((e) => e.name.startsWith('entity-intents')).map((e) => [e.name, e.details]),
        }
      }).then((value) => { lastDiagnostics = value }, () => undefined)
    }, 20_000)
    await expect.poll(() => page.evaluate((k) => {
      const debug = (window as unknown as { __bridgeDebug?: () => { dirtyObj: number; dirtyConn: number } }).__bridgeDebug?.()
      return debug ? (k === 'object' ? debug.dirtyObj : debug.dirtyConn) : 0
    }, kind), { timeout: 60_000, message: 'VOID: the replay never put the edit back' }).toBeGreaterThanOrEqual(1)
  }
  const search = page.getByTestId(kind === 'object' ? 'mo-search' : 'connections-search')
  await search.waitFor({ timeout: 120_000 })
  await search.fill(token)
  const row = page.getByTestId(kind === 'object' ? `mo-row-${id}` : `connection-row-${id}`)
  await expect(row).toBeVisible({ timeout: 60_000 })
  // The search filter applies after a delay: until then the row can sit
  // further down the unfiltered list and be unmounted under the click
  // ("Element is not visible" on rows 6 and 12 of a fresh stack, 21/12/2026).
  // The token is unique, so wait until it is the only row left.
  const rows = page.locator(`tr[data-testid^="${kind === 'object' ? 'mo-row-' : 'connection-row-'}"]`)
  await expect.poll(() => rows.count(), { timeout: 30_000, message: 'VOID: the search never filtered down to the entity' }).toBe(1)
  // The virtualised table re-measures while rows arrive ("element is not
  // stable" for 15 s, measured): the panel check below is the guard.
  await row.click({ force: true })
  const field = page.getByTestId(REPLAYED[kind].testId)
  const shown = await field.waitFor({ timeout: 20_000 }).then(() => true, () => false)
  return shown ? field.inputValue() : null
}

/** Marie's second edit, on a third field, to make the tab write. */
async function secondEdit(page: Page, kind: Kind, stamp: string): Promise<void> {
  if (kind === 'object') {
    const field = page.getByTestId('object-description')
    await field.fill(`short ${stamp}`)
    await field.press('Tab')
  } else {
    await page.getByTestId('connection-line-dashed').click()
  }
}

async function storeEntity(page: Page, kind: Kind, id: string): Promise<Entity | null> {
  return page.evaluate(({ kind, id }) => {
    const state = (window as unknown as ProbeWindow).__modelStore?.getState()
    const list = (kind === 'object' ? state?.objects : state?.connections) as Entity[] | undefined
    return list?.find((entity) => entity.id === id) ?? null
  }, { kind, id }) as Promise<Entity | null>
}

test.describe('the replay keeps both fields', () => {
  test.skip(!WORKSPACE, 'E2E_REPLAY_WORKSPACES carries no ordinary workspace')

  for (const kind of KINDS) {
    for (const scenario of CASES) {
      test(`${kind}, ${scenario}`, async ({ browser, baseURL }) => {
        test.setTimeout(TRIALS * 300_000)
        const ws = { landscapeId: WORKSPACE!.landscapeId, versionId: WORKSPACE!.versionId }
        const paulContext = await browser.newContext({ baseURL })
        const paul = await paulContext.newPage()
        await signIn(paul, PAUL)
        const outcomes: boolean[] = []
        try {
          for (let trial = 1; trial <= TRIALS; trial++) {
            const stamp = `${IMAGE}-${kind}-${scenario}-${trial}-${Date.now()}`
            const token = `rc15tok${Date.now().toString(36)}${trial}`
            // ── Paul creates the entity, then compacts it out of the overlay ──
            let id: string
            if (kind === 'object') {
              id = (await aiTool<{ created: { id: string } }>(paul, ws, 'create_model_object', {
                type: 'system', name: `${token} made`, description: 'made by Paul',
              })).created.id
            } else {
              const from = (await aiTool<{ created: { id: string } }>(paul, ws, 'create_model_object', { type: 'system', name: `${token} from` })).created.id
              const to = (await aiTool<{ created: { id: string } }>(paul, ws, 'create_model_object', { type: 'system', name: `${token} to` })).created.id
              id = (await aiTool<{ created: { id: string } }>(paul, ws, 'create_connection', {
                fromId: from, toId: to, label: `${token} made`, description: 'made by Paul',
              })).created.id
            }
            await expect.poll(async () => (await onServer(paul, ws, kind, id))?.description ?? null,
              { timeout: 60_000, message: 'VOID: the creation never reached the read model' }).toBe('made by Paul')
            const folded = await compact(paul, ws)

            // ── Marie edits the replayed field with her writes held, crashes ──
            const replayed = `RC15 Marie ${stamp}`
            const colleague = `RC15 Paul ${stamp}`
            const userDataDir = mkdtempSync(path.join(tmpdir(), 'maplespire-rc15-'))
            const record: Record<string, unknown> = { kind, case: scenario, trial, id, folded }
            try {
              const first = await chromium.launchPersistentContext(userDataDir, { baseURL })
              await first.addInitScript(installHold)
              const marie = first.pages()[0] ?? await first.newPage()
              await signIn(marie, MARIE)
              const before = await openAndSelect(marie, ws, kind, id, token)
              expect(before, 'VOID: the panel never showed the entity before the crash').toBe(`${token} made`)
              expect(await marie.evaluate(() => (window as unknown as ProbeWindow).__rc15Held === true),
                'VOID: the writes were never held (no DEV hook in this build?)').toBe(true)
              const field = marie.getByTestId(REPLAYED[kind].testId)
              await field.fill(replayed)
              await field.press('Tab')
              await expect.poll(async () => (await journalFor(marie, id)).some((entry) =>
                entry.op === 'upsert' && entry.snapshot?.[REPLAYED[kind].field] === replayed && !entry.writtenInBatchId),
              { timeout: 15_000, message: 'VOID: the intent never reached the disk' }).toBe(true)
              const journaled = (await journalFor(marie, id)).find((entry) => entry.op === 'upsert')
              record.journalBaseline = journaled?.baseline ? { [REPLAYED[kind].field]: journaled.baseline[REPLAYED[kind].field], description: journaled.baseline.description } : null
              await crash(first, marie)
              expect((await onServer(paul, ws, kind, id))?.[REPLAYED[kind].field], 'VOID: the crashed edit reached the server')
                .toBe(`${token} made`)

              if (scenario === 'compacted') {
                await aiTool(paul, ws, kind === 'object' ? 'update_model_object' : 'update_connection', { id, description: colleague })
                await expect.poll(async () => (await onServer(paul, ws, kind, id))?.description ?? null,
                  { timeout: 60_000, message: 'VOID: Paul\'s description never reached the read model' }).toBe(colleague)
                record.foldedAfterCrash = await compact(paul, ws)
              }

              // ── Marie reopens the same profile ──
              const second = await chromium.launchPersistentContext(userDataDir, { baseURL })
              if (scenario !== 'compacted') await second.addInitScript(installHold)
              const page = second.pages()[0] ?? await second.newPage()
              const witnessAnswers: number[] = []
              page.on('response', (response) => {
                if (response.url().includes('/api/model/durability-witness')) witnessAnswers.push(response.status())
              })
              if (scenario !== 'answers') {
                await page.route((url) => url.pathname === '/api/model/durability-witness',
                  (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"rc15 mute"}' }))
              }
              if (scenario === 'mute') {
                await page.route((url) => url.pathname === `/api/model/${kind}/${id}`,
                  (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"rc15 mute"}' }))
              }
              try {
                if (scenario === 'compacted') {
                  await page.goto(`${base(ws)}/${kind === 'object' ? 'model' : 'connections'}`, { waitUntil: 'domcontentloaded' })
                } else {
                  record.shown = await openAndSelect(page, ws, kind, id, token, true)
                  record.heldAtReplay = await page.evaluate(() => (window as unknown as ProbeWindow).__rc15Held === true)
                  await aiTool(paul, ws, kind === 'object' ? 'update_model_object' : 'update_connection', { id, description: colleague })
                  await expect.poll(async () => (await onServer(paul, ws, kind, id))?.description ?? null,
                    { timeout: 60_000, message: 'VOID: Paul\'s description never reached the read model' }).toBe(colleague)
                  // Not a VOID: before the fix the tab can show the server's copy
                  // and never take the colleague's field (the defect itself,
                  // measured on the before image). Recorded, then judged on
                  // the server.
                  record.colleagueInTab = await expect.poll(async () => (await storeEntity(page, kind, id))?.description ?? null,
                    { timeout: 30_000 }).toBe(colleague).then(() => true, () => false)
                  const held = await storeEntity(page, kind, id)
                  record.storeBeforeLift = held ? { [REPLAYED[kind].field]: held[REPLAYED[kind].field], description: held.description } : null
                  // Marie's next keystroke comes BEFORE the replay is written
                  // (writes still held): the order in which develop lost the
                  // replayed field. Lifting first, develop
                  // kept both on the server, measured.
                  await secondEdit(page, kind, stamp)
                  await page.waitForTimeout(600)
                  record.editedWhileHeld = true
                  await liftHold(page)
                }
                const both = async () => {
                  const server = await onServer(paul, ws, kind, id)
                  record.server = server ? { [REPLAYED[kind].field]: server[REPLAYED[kind].field], description: server.description } : null
                  return server?.[REPLAYED[kind].field] === replayed && server?.description === colleague
                }
                let pass = await expect.poll(both, { timeout: VERDICT_MS / 3, intervals: [1_000] }).toBe(true).then(() => true, () => false)
                if (!pass) {
                  // No write yet, or a lost field: a second edit makes the tab
                  // write whatever it holds.
                  record.secondEdit = true
                  try {
                    if (scenario === 'compacted') await openAndSelect(page, ws, kind, id, token)
                    await secondEdit(page, kind, stamp)
                  } catch (error) {
                    // The verdict stays the server's; the record says why no
                    // second edit was made.
                    record.secondEditFailed = String(error).slice(0, 300)
                  }
                  pass = await expect.poll(both, { timeout: VERDICT_MS, intervals: [1_000] }).toBe(true).then(() => true, () => false)
                }
                record.witnessAnswers = witnessAnswers
                record.pass = pass
                outcomes.push(pass)
              } finally {
                await second.close().catch(() => undefined)
              }
            } catch (error) {
              record.void = String(error).slice(0, 500)
              record.diagnostics = lastDiagnostics
              throw error
            } finally {
              observe(record)
              removeProfile(userDataDir)
            }
          }
        } finally {
          await paulContext.close().catch(() => undefined)
        }
        const failed = outcomes.filter((ok) => !ok).length
        expect(failed, `${failed} of ${outcomes.length} trials lost a field (records in RC15_OBSERVATIONS)`).toBe(0)
      })
    }
  }
})
