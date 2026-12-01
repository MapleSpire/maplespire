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
 * T-ORD-DOC-FIELDS: two concurrent writers editing the SAME open diagram —
 * its comments, a shared comment's replies, a shared flow's steps, its
 * composition, its layouts and its view settings — lose nothing, on an
 * ORDINARY workspace and on a SUMMARY one.
 *
 * Paul and Marie, two Chromium profiles of the production client
 * (boot-from-server), open the same diagram. Paul seeds a shared comment and
 * a shared flow; once Marie sees them, both write at the same time for
 * ROUNDS rounds, one every 250 ms — so neither store is re-projected from the
 * document while they write (the live refresh waits for 2.5 s without a
 * local edit): each round adds a comment, a reply to the shared comment, a
 * step to the shared flow, an object (composition + layout), and moves the
 * writer's previous object; Paul sets the diagram's description, Marie its
 * default connection shape.
 *
 * Oracles, each polled to a deadline: the DiagramDoc as the SERVER stores it
 * (`automerge_storage`, by the url the writer's bridge holds), a third, cold
 * profile's store, and each writer's own store once quiet. Every one must
 * hold every comment, reply, step and object of both writers, each object at
 * the last position its owner gave it, and both view fields. The
 * observation file lists every edit missing, by oracle.
 *
 * Measured before the fix: edits of the other writer were lost.
 *
 * T-DOC-ATOMIC-ORDER (atomic structs, step order keys) adds a CONFLICT phase once the rounds are
 * written, both writers still open, CONFLICT_ROUNDS rounds every 250 ms:
 * Paul re-picks the shared scene decor's pack, moves the shared box along x
 * through `updateDiagram` (a non-placement layout write) and rotates the
 * second shared flow (moves its last step first); Marie re-picks the same
 * decor's density and seed, moves the same box along y the same way, and
 * edits the description of every step of that flow. Oracles: the decor and
 * the box are each ONE writer's whole value (never his pack with her seed,
 * never his x with her y) and the same on every oracle; every step of that
 * flow is there once, with Marie's last description, in Paul's last order
 * (read by the step order rule, `src/lib/flows/stepOrder.ts`).
 *
 * Run by `node scripts/e2e-summary-visibility.mjs --suite=doc-fields-concurrency`
 * (it gives the spec the workspaces and the database). Without them it
 * fails; it never skips.
 */

import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { waitForWorkspaceProjected } from '../support/workspaceReady'
import { orderedFlowSteps } from '../../src/lib/flows/stepOrder'

const PAUL = process.env.E2E_DEV_EMAIL ?? 'paul@summary.e2e.test'
const MARIE = process.env.E2E_COLD_EMAIL ?? 'marie@summary.e2e.test'
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const OBSERVATIONS = process.env.E2E_DOCFIELDS_OBSERVATIONS ?? null
const WORKSPACES = JSON.parse(process.env.E2E_DOCFIELDS_WORKSPACES ?? 'null') as { ordinary: Workspace | null; fixture: Workspace | null } | null
const ROUNDS = 12
const CONFLICT_ROUNDS = 8
const CONFLICT_STEPS = 6

interface Workspace { landscapeId: string; versionId: string }
interface Snapshot {
  comments: string[]
  replies: string[]
  steps: string[]
  objectIds: string[]
  layouts: Record<string, { x: number; y: number }>
  description: string | null
  defaultConnectionShape: string | null
  /** The conflict phase (T-DOC-ATOMIC-ORDER). */
  decor: unknown
  box: unknown
  orderedSteps: Array<{ id: string; description: string | null }>
}
/** The conflict phase's shared targets. */
interface Conflict { flow: string; box: string }
type StoreState = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type ProbeWindow = Window & {
  __bridgeDebug?: () => { registrySummaryOnly?: boolean; bfsActive?: boolean }
  __modelStore?: { getState: () => StoreState }
  __automergeStatus?: { getState: () => { editReady?: boolean } }
  __diagramDocUrl?: (id: string) => string | undefined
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

async function storedDocument(documentId: string): Promise<AutomergeDoc | null> {
  const client = new pg.Client({ connectionString: DATABASE_URL })
  await client.connect()
  try {
    const { rows } = await client.query(
      `SELECT data FROM automerge_storage
        WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('snapshot', 'incremental')
        ORDER BY split_part(key, '/', 2) DESC, key`,
      [documentId],
    ) as { rows: Array<{ data: Uint8Array }> }
    if (rows.length === 0) return null
    let doc = automerge.init()
    for (const row of rows) doc = automerge.loadIncremental(doc, row.data)
    return doc
  } finally {
    await client.end()
  }
}

const documentIdOf = (url: string) => url.replace(/^automerge:/, '').split('?')[0]

/** The same reading of a DiagramDoc-shaped value (a stored document, or a
 * store's diagram + its comments and flows). */
function snapshotOf(
  diagram: Record<string, any> | null | undefined, // eslint-disable-line @typescript-eslint/no-explicit-any
  comments: Array<Record<string, any>>, // eslint-disable-line @typescript-eslint/no-explicit-any
  flows: Array<Record<string, any>>, // eslint-disable-line @typescript-eslint/no-explicit-any
  sharedComment: string,
  sharedFlow: string,
  conflict: Conflict | null,
): Snapshot {
  const layouts: Snapshot['layouts'] = {}
  for (const [id, entry] of Object.entries((diagram?.layouts ?? {}) as Record<string, { position?: { x: number; y: number } }>)) {
    if (entry?.position) layouts[id] = { x: entry.position.x, y: entry.position.y }
  }
  const conflictSteps = (flows.find((f) => f.id === conflict?.flow)?.steps ?? []) as Array<{ id: string; description?: string; orderKey?: unknown }>
  return {
    decor: diagram?.sceneDecor ?? null,
    box: conflict ? diagram?.layouts?.[conflict.box] ?? null : null,
    orderedSteps: orderedFlowSteps(conflictSteps).map((s) => ({ id: String(s.id), description: typeof s.description === 'string' ? s.description : null })),
    comments: comments.map((c) => String(c.id)),
    replies: (comments.find((c) => c.id === sharedComment)?.replies ?? []).map((r: { text: string }) => r.text),
    steps: (flows.find((f) => f.id === sharedFlow)?.steps ?? []).map((s: { title: string }) => s.title),
    objectIds: [...(diagram?.objectIds ?? [])].map(String),
    layouts,
    description: typeof diagram?.description === 'string' ? diagram.description : null,
    defaultConnectionShape: typeof diagram?.defaultConnectionShape === 'string' ? diagram.defaultConnectionShape : null,
  }
}

async function storedSnapshot(url: string, sharedComment: string, sharedFlow: string, conflict: Conflict | null): Promise<Snapshot | null> {
  const doc = await storedDocument(documentIdOf(url))
  if (!doc) return null
  const plain = JSON.parse(JSON.stringify(doc)) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  return snapshotOf(plain, Object.values(plain.comments ?? {}), Object.values(plain.flows ?? {}), sharedComment, sharedFlow, conflict)
}

async function pageSnapshot(page: Page, diagramId: string, sharedComment: string, sharedFlow: string, conflict: Conflict | null = null): Promise<Snapshot> {
  const raw = await page.evaluate((id) => {
    const state = (window as ProbeWindow).__modelStore!.getState()
    return JSON.parse(JSON.stringify({
      diagram: state.diagrams.find((d: { id: string }) => d.id === id) ?? null,
      comments: state.comments.filter((c: { diagramId: string }) => c.diagramId === id),
      flows: state.flows.filter((f: { diagramId: string }) => f.diagramId === id),
    }))
  }, diagramId)
  return snapshotOf(raw.diagram, raw.comments, raw.flows, sharedComment, sharedFlow, conflict)
}

interface Expected {
  comments: string[]
  replies: string[]
  steps: string[]
  objects: Record<string, { x: number; y: number }>
  description: string
  defaultConnectionShape: string
  /** The conflict phase: every whole value either writer gave the decor and
   * the box, Marie's last description per step, Paul's last order. */
  decors: unknown[]
  boxes: unknown[]
  stepDescriptions: Record<string, string>
  stepOrder: string[]
}

/** Key-order-insensitive JSON (an Automerge map and a store object list
 * their keys in different orders). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Every expected edit the snapshot does not hold. */
function missingFrom(snapshot: Snapshot | null, expected: Expected): string[] {
  if (!snapshot) return ['<no document>']
  const missing: string[] = []
  const has = (list: string[]) => new Set(list)
  const comments = has(snapshot.comments)
  for (const id of expected.comments) if (!comments.has(id)) missing.push(`comment:${id}`)
  const replies = has(snapshot.replies)
  for (const text of expected.replies) if (!replies.has(text)) missing.push(`reply:${text}`)
  const steps = has(snapshot.steps)
  for (const title of expected.steps) if (!steps.has(title)) missing.push(`step:${title}`)
  const members = has(snapshot.objectIds)
  for (const [id, at] of Object.entries(expected.objects)) {
    if (!members.has(id)) missing.push(`member:${id}`)
    const layout = snapshot.layouts[id]
    if (!layout) missing.push(`layout:${id}`)
    else if (layout.x !== at.x || layout.y !== at.y) missing.push(`position:${id}`)
  }
  if (snapshot.description !== expected.description) missing.push('view:description')
  if (snapshot.defaultConnectionShape !== expected.defaultConnectionShape) missing.push('view:defaultConnectionShape')
  // Atomic structs: one writer's whole value, never a mix.
  if (!expected.decors.map(canonical).includes(canonical(snapshot.decor))) missing.push(`decor:mixed:${canonical(snapshot.decor)}`)
  if (!expected.boxes.map(canonical).includes(canonical(snapshot.box))) missing.push(`box:mixed:${canonical(snapshot.box)}`)
  // Step order key: each step once, her last edit, his last order.
  const stepIds = snapshot.orderedSteps.map((s) => s.id)
  for (const [id, description] of Object.entries(expected.stepDescriptions)) {
    const copies = stepIds.filter((sid) => sid === id).length
    if (copies !== 1) missing.push(`conflict-step:${id}:x${copies}`)
    else if (snapshot.orderedSteps.find((s) => s.id === id)!.description !== description) missing.push(`conflict-step-edit:${id}`)
  }
  if (stepIds.join(',') !== expected.stepOrder.join(',')) missing.push(`conflict-order:${stepIds.join(',')}`)
  return missing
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

/** Enter the workspace; open `diagramId` (or the one it boots on); wait until
 * its document is attached and editable. The open diagram's id. */
async function openDiagram(page: Page, ws: Workspace, summary: boolean, diagramId?: string): Promise<string> {
  await page.goto(`/app/landscape/${ws.landscapeId}/version/${ws.versionId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!(window as ProbeWindow).__modelStore?.getState().currentDiagramId && !!(window as ProbeWindow).__bridgeDebug,
    undefined, { timeout: 120_000 })
  await waitForWorkspaceProjected(page, ws)
  const debug = await page.evaluate(() => (window as ProbeWindow).__bridgeDebug!())
  expect(debug.bfsActive, 'the production client boots from the server: VOID otherwise').toBe(true)
  expect(debug.registrySummaryOnly, `the workspace must be ${summary ? 'SUMMARY' : 'ORDINARY'}: VOID`).toBe(summary)
  if (diagramId) await page.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().setCurrentDiagram(id), diagramId)
  const id = diagramId ?? await page.evaluate(() => (window as ProbeWindow).__modelStore!.getState().currentDiagramId as string)
  await page.waitForFunction((wanted) => {
    const w = window as ProbeWindow
    return w.__modelStore!.getState().currentDiagramId === wanted
      && !!w.__automergeStatus?.getState().editReady
      && !!w.__diagramDocUrl?.(wanted)
  }, id, { timeout: 120_000 })
  return id
}

interface RoundResult {
  comment: string
  object: string
  at: { x: number; y: number }
  moved: { id: string; x: number; y: number } | null
  label: string
  shape: string | null
}

/** One writer's rounds. Returns what it wrote, and where its objects ended. */
async function writeRounds(page: Page, who: 'paul' | 'marie', tag: string, diagramId: string, sharedComment: string, sharedFlow: string) {
  const comments: string[] = []
  const replies: string[] = []
  const steps: string[] = []
  const objects: Record<string, { x: number; y: number }> = {}
  let previous: string | null = null
  for (let round = 0; round < ROUNDS; round += 1) {
    const result: RoundResult = await page.evaluate(({ who, tag, round, diagramId, sharedComment, sharedFlow, previous }) => {
      const state = (window as ProbeWindow).__modelStore!.getState()
      const label = `${tag}-${who}-${String(round).padStart(2, '0')}`
      const y0 = who === 'paul' ? 0 : 600
      const comment = state.addComment({
        diagramId, type: 'idea', text: `${label}-c`, position: { x: round * 30, y: y0 - 200 },
        author: who, resolved: false, pinned: false, replies: [],
      }) as string
      state.addReply(sharedComment, `${label}-r`)
      state.addFlowStep(sharedFlow, { type: 'information', title: `${label}-s` })
      const at = { x: 4000 + round * 220, y: y0 }
      const object = state.addObject({
        type: 'app', name: `${label}-o`, position: at, size: { width: 160, height: 90 },
        scope: 'internal', status: 'live', properties: {},
      }) as string
      let moved: { id: string; x: number; y: number } | null = null
      if (previous) {
        moved = { id: previous, x: 4000 + (round - 1) * 220, y: y0 + 137 }
        state.moveObject(previous, { x: moved.x, y: moved.y })
      }
      if (round === 0) {
        if (who === 'paul') state.updateDiagram(diagramId, { description: `${tag} described by paul` })
        else {
          const current = state.diagrams.find((d: { id: string }) => d.id === diagramId)?.defaultConnectionShape
          state.updateDiagram(diagramId, { defaultConnectionShape: current === 'straight' ? 'curved' : 'straight' })
        }
      }
      const shape = state.diagrams.find((d: { id: string }) => d.id === diagramId)?.defaultConnectionShape ?? null
      return { comment, object, at, moved, label, shape }
    }, { who, tag, round, diagramId, sharedComment, sharedFlow, previous })
    comments.push(result.comment)
    replies.push(`${result.label}-r`)
    steps.push(`${result.label}-s`)
    objects[result.object] = result.at
    if (result.moved) objects[result.moved.id] = { x: result.moved.x, y: result.moved.y }
    previous = result.object
    await page.waitForTimeout(250)
  }
  const shape = await page.evaluate((id) => (window as ProbeWindow).__modelStore!.getState().diagrams
    .find((d: { id: string }) => d.id === id)?.defaultConnectionShape ?? null, diagramId)
  return { comments, replies, steps, objects, shape }
}

const DECOR_BASE = { packId: 'maquette-people', density: 'normal' as const, boardStyle: 'wood' as const, seed: 7 }
const BOX_SIZE = { width: 160, height: 90 }
const BOX_AT = { x: 9000, y: 300 }

/** One writer's conflict rounds (see the header). Returns every whole value
 * it gave the decor and the box, Marie's last descriptions, Paul's last order. */
async function writeConflicts(page: Page, who: 'paul' | 'marie', tag: string, diagramId: string, conflict: Conflict) {
  const decors: unknown[] = []
  const boxes: unknown[] = []
  for (let round = 0; round < CONFLICT_ROUNDS; round += 1) {
    const result = await page.evaluate(({ who, tag, round, diagramId, conflict, base, size, at }) => {
      const state = (window as ProbeWindow).__modelStore!.getState()
      const diagram = state.diagrams.find((d: { id: string }) => d.id === diagramId)
      let decor: Record<string, unknown>
      let box: Record<string, unknown>
      if (who === 'paul') {
        decor = { ...base, packId: `${tag}-paul-${round}` }
        box = { position: { x: at.x + 10 * (round + 1), y: at.y }, size }
      } else {
        decor = { ...base, density: round % 2 === 0 ? 'rich' : 'sparse', seed: 1000 + round }
        box = { position: { x: at.x, y: at.y + 10 * (round + 1) }, size }
      }
      state.updateDiagram(diagramId, { sceneDecor: decor, layouts: { ...(diagram?.layouts ?? {}), [conflict.box]: box } } as never)
      if (who === 'marie') {
        const flow = state.flows.find((f: { id: string }) => f.id === conflict.flow)
        for (const s of (flow?.steps ?? []) as Array<{ id: string }>) {
          state.updateFlowStep(conflict.flow, s.id, { description: `${tag}-marie-${round}-${s.id}` })
        }
      }
      return { decor, box }
    }, { who, tag, round, diagramId, conflict, base: DECOR_BASE, size: BOX_SIZE, at: BOX_AT })
    if (who === 'paul') {
      // The order he reads (the step order rule), its last step moved first by the
      // store action the panel's drag calls (`moveFlowSteps`).
      const steps = await page.evaluate((flowId) => JSON.parse(JSON.stringify((window as ProbeWindow).__modelStore!.getState()
        .flows.find((f: { id: string }) => f.id === flowId)?.steps ?? [])), conflict.flow) as Array<{ id: string; orderKey?: unknown }>
      const read = orderedFlowSteps(steps).map((s) => s.id)
      await page.evaluate(({ flowId, id }) => (window as ProbeWindow).__modelStore!.getState().moveFlowSteps(flowId, [id], null),
        { flowId: conflict.flow, id: read[read.length - 1] })
    }
    decors.push(result.decor)
    boxes.push(result.box)
    await page.waitForTimeout(250)
  }
  const steps = await page.evaluate((flowId) => JSON.parse(JSON.stringify((window as ProbeWindow).__modelStore!.getState()
    .flows.find((f: { id: string }) => f.id === flowId)?.steps ?? [])), conflict.flow) as Array<{ id: string; orderKey?: unknown }>
  const stepDescriptions = Object.fromEntries(steps.map((s) => [s.id, `${tag}-marie-${CONFLICT_ROUNDS - 1}-${s.id}`]))
  return { decors, boxes, stepDescriptions, order: orderedFlowSteps(steps).map((s) => s.id) }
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

for (const arm of ['ordinary', 'fixture'] as const) {
  test(`T-ORD-DOC-FIELDS [${arm}]: two writers editing the same open diagram lose no comment, reply, step, member, layout or view field`, async ({ browser }) => {
    test.setTimeout(900_000)
    const ws = WORKSPACES?.[arm]
    if (!ws || !DATABASE_URL) {
      throw new Error('E2E_DOCFIELDS_WORKSPACES and DATABASE_URL are required: '
        + 'run it through `node scripts/e2e-summary-visibility.mjs --suite=doc-fields-concurrency`')
    }
    const summary = arm === 'fixture'
    const tag = `DOC${Date.now().toString(36)}`
    const paul = await profile(browser, PAUL)
    const marie = await profile(browser, MARIE)
    const verdicts: Record<string, string[]> = {}
    let expected: Expected | null = null
    let diagramId = ''
    let docUrl = ''
    let sharedComment = ''
    let sharedFlow = ''
    let conflict: Conflict | null = null
    const finals: Record<string, Snapshot | null> = {}
    try {
      diagramId = await openDiagram(paul.page, ws, summary)
      await openDiagram(marie.page, ws, summary, diagramId)
      docUrl = (await paul.page.evaluate((id) => (window as ProbeWindow).__diagramDocUrl!(id), diagramId))!
      expect(await marie.page.evaluate((id) => (window as ProbeWindow).__diagramDocUrl!(id), diagramId), 'both writers hold the same document').toBe(docUrl)

      // Paul seeds the shared comment and flow; Marie must see them first.
      const shared = await paul.page.evaluate(({ id, tag, steps, base, size, at }) => {
        const state = (window as ProbeWindow).__modelStore!.getState()
        const comment = state.addComment({
          diagramId: id, type: 'idea', text: `${tag}-shared`, position: { x: 0, y: -400 },
          author: 'paul', resolved: false, pinned: false, replies: [],
        }) as string
        const flow = state.addFlow({ name: `${tag}-flow`, diagramId: id, steps: [] }) as string
        // The conflict phase's targets: a second flow of CONFLICT_STEPS steps
        // (list-ordered, as any flow before its first reorder), a decor, a box.
        const conflictFlow = state.addFlow({ name: `${tag}-conflict-flow`, diagramId: id, steps: [] }) as string
        for (let i = 0; i < steps; i += 1) state.addFlowStep(conflictFlow, { type: 'information', title: `${tag}-k${i}` })
        const box = state.addObject({
          type: 'app', name: `${tag}-box`, position: at, size,
          scope: 'internal', status: 'live', properties: {},
        }) as string
        const diagram = state.diagrams.find((d: { id: string }) => d.id === id)
        state.updateDiagram(id, { sceneDecor: base, layouts: { ...(diagram?.layouts ?? {}), [box]: { position: at, size } } })
        return { comment, flow, conflict: { flow: conflictFlow, box } }
      }, { id: diagramId, tag, steps: CONFLICT_STEPS, base: DECOR_BASE, size: BOX_SIZE, at: BOX_AT })
      sharedComment = shared.comment
      sharedFlow = shared.flow
      conflict = shared.conflict
      const seeded = conflict
      await expect.poll(async () => {
        const seen = await pageSnapshot(marie.page, diagramId, sharedComment, sharedFlow, seeded)
        return seen.comments.includes(sharedComment) && seen.orderedSteps.length === CONFLICT_STEPS
          && canonical(seen.decor) === canonical(DECOR_BASE) && canonical(seen.box) === canonical({ position: BOX_AT, size: BOX_SIZE })
          && (await marie.page.evaluate((f) => (window as ProbeWindow).__modelStore!
            .getState().flows.some((flow: { id: string }) => flow.id === f), sharedFlow))
      }, { timeout: 120_000, message: 'Marie never saw the shared comment, flows, decor and box' }).toBe(true)
      observe({ event: 'start', arm, tag, diagramId, docUrl, sharedComment, sharedFlow, conflict })

      const [byPaul, byMarie] = await Promise.all([
        writeRounds(paul.page, 'paul', tag, diagramId, sharedComment, sharedFlow),
        writeRounds(marie.page, 'marie', tag, diagramId, sharedComment, sharedFlow),
      ])
      const [paulConflicts, marieConflicts] = await Promise.all([
        writeConflicts(paul.page, 'paul', tag, diagramId, seeded),
        writeConflicts(marie.page, 'marie', tag, diagramId, seeded),
      ])
      expected = {
        comments: [sharedComment, ...byPaul.comments, ...byMarie.comments],
        replies: [...byPaul.replies, ...byMarie.replies],
        steps: [...byPaul.steps, ...byMarie.steps],
        objects: { ...byPaul.objects, ...byMarie.objects },
        description: `${tag} described by paul`,
        defaultConnectionShape: byMarie.shape ?? '',
        decors: [...paulConflicts.decors, ...marieConflicts.decors],
        boxes: [...paulConflicts.boxes, ...marieConflicts.boxes],
        stepDescriptions: marieConflicts.stepDescriptions,
        stepOrder: paulConflicts.order,
      }
      const total = expected.comments.length + expected.replies.length + expected.steps.length
        + Object.keys(expected.objects).length * 2 + 2
        + CONFLICT_ROUNDS * 2 * 2 + CONFLICT_ROUNDS * (1 + CONFLICT_STEPS)
      observe({ event: 'written', arm, tag, edits: total, expected })

      // ── the document as the server stores it ──
      const target = expected
      verdicts.stored = await untilNoneMissing(async () => missingFrom(await storedSnapshot(docUrl, sharedComment, sharedFlow, seeded), target), 120_000)
      finals.stored = await storedSnapshot(docUrl, sharedComment, sharedFlow, seeded)
      // ── each writer's own store, once quiet ──
      for (const [who, page] of [['paul', paul.page], ['marie', marie.page]] as const) {
        verdicts[`store-${who}`] = await untilNoneMissing(async () => missingFrom(await pageSnapshot(page, diagramId, sharedComment, sharedFlow, seeded), target), 90_000)
        finals[`store-${who}`] = await pageSnapshot(page, diagramId, sharedComment, sharedFlow, seeded)
      }
    } finally {
      await paul.context.close().catch(() => undefined)
      await marie.context.close().catch(() => undefined)
    }

    // ── a third, cold profile ──
    const cold = await profile(browser, MARIE)
    try {
      await openDiagram(cold.page, ws, summary, diagramId)
      verdicts.cold = await untilNoneMissing(async () => missingFrom(await pageSnapshot(cold.page, diagramId, sharedComment, sharedFlow, conflict), expected!), 90_000)
      finals.cold = await pageSnapshot(cold.page, diagramId, sharedComment, sharedFlow, conflict)
    } finally {
      await cold.context.close().catch(() => undefined)
    }
    // Atomic structs: the SAME whole value on every oracle (each is one writer's whole
    // value above; here, they agree on which).
    const agreement: string[] = []
    const reference = finals.stored
    for (const [key, snapshot] of Object.entries(finals)) {
      if (!reference || !snapshot || key === 'stored') continue
      if (canonical(snapshot.decor) !== canonical(reference.decor)) agreement.push(`decor:diverged:${key}`)
      if (canonical(snapshot.box) !== canonical(reference.box)) agreement.push(`box:diverged:${key}`)
    }
    verdicts.agreement = agreement
    observe({
      event: 'conflict-finals', arm, tag,
      finals: Object.fromEntries(Object.entries(finals).map(([key, snapshot]) => [key, snapshot && {
        decor: snapshot.decor, box: snapshot.box, order: snapshot.orderedSteps.map((s) => s.id),
      }])),
    })

    const byKind = (missing: string[]) => missing.reduce<Record<string, number>>((counts, entry) => {
      const kind = entry.split(':')[0]
      counts[kind] = (counts[kind] ?? 0) + 1
      return counts
    }, {})
    observe({
      event: 'verdict', arm, tag,
      missing: Object.fromEntries(Object.entries(verdicts).map(([key, missing]) => [key, { count: missing.length, byKind: byKind(missing), entries: missing }])),
    })
    for (const [key, missing] of Object.entries(verdicts)) {
      expect(missing, `${arm} ${key}: every edit of both writers (${missing.length} missing)`).toEqual([])
    }
  })
}
