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
 * Random histories of deletions and restores, played on the REAL
 * projector: its own rotations and folds, residency leases, a Repo over the
 * PostgreSQL storage adapter. Whatever the order, the row ends on what the
 * documents say: absent if tombstoned, else the copy of the highest listed
 * shard.
 *
 * `history` is the generator of the design's model (the gestures of the
 * application), draw for draw: seed n here is seed n there. `fail` refuses the next write of
 * ModelMeta's or a shard's pass. One thing of the model is not played: a shard
 * that is listed and never arrives (`ordinaryTombstones.integration.test.ts`
 * has it).
 *
 * `RC55_HISTORIES=<n>` and `RC55_SEED=<first>` play more.
 */

import * as A from '@automerge/automerge'
import { Repo, type AutomergeUrl, type DocHandle } from '@automerge/automerge-repo'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AutomergeResidencyLeases } from '../automergeResidency.js'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { envNumber } from '../envNumber.js'
import { setWorkspaceDocumentsRegistrationForTest } from '../rbac/docScope.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import type { OrdinaryHeadRotationConfig } from './ordinaryHeadRotation.js'
import type { WorkspaceKey } from './projector.js'
import { startReadModelProjector } from './projectorService.js'
import { ensureReadModelSchema } from './schema.js'

const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const HISTORIES = envNumber('RC55_HISTORIES', { fallback: 48, minimum: 1, maximum: 100_000, integer: true })
const FIRST = envNumber('RC55_SEED', { fallback: 1, minimum: 0, maximum: 1_000_000_000, integer: true })
const AT_ONCE = 6
/** One unit of the model's time. */
const UNIT_MS = 3
/** Changes that make a head due. */
const DUE = 40

let db: IsolatedSchemaDb

type Event = { t: number; k: string; v?: number; i?: number; w?: string }
type History = { seed: number; adopt: boolean; start: { B?: number; S?: number; P?: number; H?: number; tomb: boolean }; events: Event[] }

const rng = (seed: number) => () => {
  let s = seed
  s = (s + 0x6D2B79F5) | 0
  seed = s
  let t = Math.imul(s ^ (s >>> 15), 1 | s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Deliberately the model's, line for line: every draw is in its order. */
export function history(seed: number): History {
  const r = rng(seed)
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!
  const adopt = r() < .5
  const start = { B: r() < .7 ? 1 : undefined, S: r() < .4 ? 2 : undefined, P: r() < .25 ? 3 : undefined, H: r() < .5 ? 4 : undefined, tomb: r() < .3 }
  r() // the model's `arrives`
  const events: Event[] = []
  let t = 5
  let v = 10
  const n = 3 + Math.floor(r() * 7)
  let buried = start.tomb
  for (let i = 0; i < n; i += 1) {
    t += pick([0, 1, 2, 3, 5, 8, 20, 60])
    const gap = pick([0, 1, 2, 4, 9, 30])
    const k = pick(['delete', 'delete', 'restore', 'restore', 'edit', 'late', 'beside', 'group', 'list', 'fail', 'stop', 'rotate', 'fold'])
    if (k === 'delete' && !buried) {
      const a = r() < .5
      events.push({ t, k: a ? 'bury' : 'dropHead' }, { t: t + gap, k: a ? 'dropHead' : 'bury' })
      t += gap
      buried = true
    } else if (k === 'restore' && buried) {
      const a = r() < .8
      events.push({ t, k: a ? 'edit' : 'lift', v: v++ }, { t: t + gap, k: a ? 'lift' : 'edit', v: v++ })
      if (r() < .25) for (const e of events.slice(-2)) if (e.k === 'edit') e.k = 'editOld'
      if (gap > 1 && r() < .6) {
        const at = t + 1 + Math.floor(r() * (gap - 1))
        events.push({ t: at, k: pick(['rotate', 'rotate', 'group', 'beside', 'fail', 'list']), v: v++, w: pick(['meta', 'shard', 'any']) })
      }
      if (gap > 3 && r() < .4) {
        const m = events.filter((e) => e.k === 'rotate').at(-1)
        if (m && m.t > t && m.t < t + gap - 1) events.push({ t: m.t + 1 + Math.floor(r() * (t + gap - m.t - 1)), k: 'fold', v: v++ })
      }
      t += gap
      buried = false
    } else if ((k === 'edit' && !buried) || (k === 'late' && buried)) events.push({ t, k: 'edit', v: v++ })
    else if (k === 'stop') { events.push({ t, k: 'stop' }); t += gap; events.push({ t, k: 'start' }) }
    else if (['beside', 'group', 'list', 'fail', 'rotate', 'fold'].includes(k)) {
      events.push({ t, k, v: v++, w: pick(['meta', 'shard', 'any']) })
    }
  }
  events.forEach((e, i) => { e.i = i })
  events.sort((x, y) => x.t - y.t || x.i! - y.i!)
  return { seed, adopt, start, events }
}

type Entity = { id: string; [field: string]: unknown }
type Shard = Record<string, Record<string, Entity>>
type Meta = Record<string, unknown> & { groups: Record<string, { name: string }> }
const KINDS = {
  object: {
    field: 'objects', table: 'ro_objects', listed: 'objectShardUrls', overlays: 'editsObjectShardUrls', head: 'editsObjectShardUrl',
    tombstones: 'deletedObjectIds', text: 'name', entity: (id: string, text: string): Entity => ({ id, type: 'system', name: text }),
  },
  connection: {
    field: 'connections', table: 'ro_connections', listed: 'connectionShardUrls', overlays: 'editsConnectionShardUrls', head: 'editsConnectionShardUrl',
    tombstones: 'deletedConnectionIds', text: 'label', entity: (id: string, text: string): Entity => ({ id, fromId: 'p', toId: 'q', label: text }),
  },
} as const

const CONFIG: OrdinaryHeadRotationConfig = {
  mode: 'on', allowlist: 'all', maxActors: 1_000_000, maxChanges: DUE, deferral: { quietMs: 0, maxMs: 0 },
  chainFold: { minChain: 2, budget: 2, retainMs: 86_400_000, segmentCeiling: 4, windowEntities: 16 },
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(ok: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; ;) {
    if (await ok()) return true
    if (Date.now() > end) return false
    await sleep(15)
  }
}

interface Played { seed: number; row: unknown; truth: unknown; trace: string[]; rotated: number; folded: number }

async function play(h: History): Promise<Played> {
  const K = h.seed % 2 ? KINDS.object : KINDS.connection
  const WS: WorkspaceKey = { landscapeId: `ls-hist-${h.seed}`, versionId: 'v1' }
  const repo = new Repo({ storage: new PostgresStorageAdapter({ db: db.pool }), network: [], saveDebounceRate: 5 })
  const shard = (field: string, fill: Record<string, Entity>) => repo.create<Record<string, unknown>>({ [field]: fill, writeBatchIds: [] }) as unknown as DocHandle<Shard>
  const x = (v: number | undefined, more: Record<string, Entity> = {}) => ({ ...(v === undefined ? {} : { x: K.entity('x', `v${v}`) }), ...more })
  const base = shard(K.field, x(h.start.B, { kept: K.entity('kept', 'kept') }))
  const late = shard(K.field, x(h.start.S))
  const head = shard(K.field, x(h.start.P ?? h.start.H))
  const others = K.field === 'objects' ? shard('connections', {}) : shard('objects', {})
  // Asked from the Repo again before every use: a stop gives the leases back, and
  // a handle kept across the eviction is no longer the document's.
  let meta = repo.create<Meta>({
    objectShardUrls: [], connectionShardUrls: [], editsObjectShardUrls: [others.url], editsConnectionShardUrls: [others.url],
    editsObjectShardUrl: others.url, editsConnectionShardUrl: others.url, groups: { g: { name: 'G', id: 'g', objectIds: [] } as never },
    deletedObjectIds: [], deletedConnectionIds: [],
    ...(K.field === 'objects' ? { connectionShardUrls: [others.url] } : { objectShardUrls: [others.url] }),
    [K.listed]: [base.url, head.url], [K.overlays]: [head.url], [K.head]: head.url,
  } as Meta)
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  await repo.flush()
  for (const handle of [base, late, head, others, meta, registry, root]) {
    await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [String(handle.documentId), WS.landscapeId, WS.versionId])
  }
  const residency = new AutomergeResidencyLeases(repo)
  const metaUrl = meta.url
  const refresh = async () => { meta = await repo.find<Meta>(metaUrl); onMeta(); return meta }
  const list = (field: string) => meta.doc()![field] as string[]
  const headUrl = () => String(meta.doc()![K.head]) as AutomergeUrl
  const current = async () => { await refresh(); return await repo.find<Shard>(headUrl()) }
  const heads: string[] = [head.url]
  let folded = 0
  const trace: string[] = []
  const t0 = Date.now()
  const say = (what: string) => trace.push(`${Date.now() - t0} ${what}`)
  let stop: (() => void) | null = null
  let refuse: string | undefined
  const before = (text: string) => {
    if (!refuse || !stop) return
    const pass = text.includes('INSERT INTO ro_groups') ? 'meta' : /INSERT INTO ro_(objects|connections) /.test(text) ? 'shard' : ''
    if (!pass || (refuse !== 'any' && refuse !== pass)) return
    refuse = undefined
    say(`${pass} pass refused`)
    throw new Error('injected test: refused')
  }
  const wrap = (target: object): object => new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown
      if (prop === 'query') {
        return async (...args: unknown[]) => {
          before(typeof args[0] === 'string' ? args[0] : '')
          return (value as (...a: unknown[]) => unknown).apply(t, args)
        }
      }
      if (prop === 'connect') return async () => wrap(await (value as () => Promise<object>).call(t))
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value
    },
  })
  const pool = wrap(db.pool) as IsolatedSchemaDb['pool']
  const start = async () => {
    stop = await startReadModelProjector(repo, root.url, pool, WS, residency, 0, undefined, undefined, undefined, undefined, CONFIG)
    say('started')
  }
  /** Enough changes to make the head due; the projector rotates it, and folds
   * two retired heads as soon as it can. */
  const rotate = async () => {
    const handle = await current()
    const url = handle.url
    const id = `f${heads.length}`
    while (A.stats(handle.doc() as A.Doc<unknown>).numChanges < DUE) {
      handle.change((d) => { d[K.field]![id] = K.entity(id, `${Math.random()}`) })
    }
    return url
  }
  const moved = (url: string) => until(async () => { await refresh(); return headUrl() !== url }, 20_000)
  const onMeta = () => {
    const url = headUrl()
    if (url !== heads.at(-1)) { heads.push(url); say('rotated') }
    const gone = heads.filter((one) => !list(K.listed).includes(one)).length
    if (gone > folded) { folded = gone; say('folded') }
  }
  const truth = async (): Promise<unknown> => {
    await refresh()
    if (list(K.tombstones).includes('x')) return undefined
    const [listed, overlays, now] = [list(K.listed), list(K.overlays), headUrl()]
    const order = [...listed.filter((url) => !overlays.includes(url)), ...overlays.filter((url) => url !== now && listed.includes(url)), now]
    let best: unknown
    for (const url of order) {
      const value = ((await repo.find<Shard>(url as AutomergeUrl)).doc()?.[K.field] as Record<string, Entity> | undefined)?.x
      if (value) best = value[K.text]
    }
    return best
  }
  const row = async (): Promise<unknown> => (await db.pool.query<{ data: Entity }>(
    `SELECT data FROM ${K.table} WHERE landscape_id = $1 AND version_id = $2 AND id = 'x'`, [WS.landscapeId, WS.versionId])).rows[0]?.data[K.text]
  const right = async () => (await row()) === (await truth())
  try {
    if (h.start.P !== undefined) {
      // The model's product: v3 folded away, for real, before the history.
      await start()
      for (let i = 0; i < 2; i += 1) await moved(await rotate())
      await until(async () => { await refresh(); return folded > 0 }, 20_000)
      if (h.start.H !== undefined) (await current()).change((d) => { d[K.field]!.x = K.entity('x', 'v4') })
      if (h.start.tomb) (await refresh()).change((d) => { (d[K.tombstones] as string[]).push('x') })
      await until(right, 5_000)
      say('ready')
    } else {
      if (h.start.tomb) (await refresh()).change((d) => { (d[K.tombstones] as string[]).push('x') })
      await start()
    }
    let now = 0
    let pending: Promise<unknown> = Promise.resolve()
    for (const e of h.events) {
      await sleep((e.t - now) * UNIT_MS)
      now = e.t
      await refresh()
      say(`-- ${e.k} ${e.v ?? ''}`)
      if (e.k === 'edit') (await current()).change((d) => { d[K.field]!.x = K.entity('x', `v${e.v}`) })
      else if (e.k === 'editOld') {
        // A client offline since before the last rotation.
        const old = await repo.find<Shard>((heads.at(-2) ?? heads.at(-1)) as AutomergeUrl)
        old.change((d) => { d[K.field]!.x = K.entity('x', `v${e.v}`) })
      } else if (e.k === 'dropHead') (await current()).change((d) => { delete d[K.field]!.x })
      else if (e.k === 'bury') { if (!list(K.tombstones).includes('x')) meta.change((d) => { (d[K.tombstones] as string[]).push('x') }) }
      else if (e.k === 'lift') {
        if (list(K.tombstones).includes('x')) meta.change((d) => { const ids = d[K.tombstones] as string[]; ids.splice(ids.indexOf('x'), 1) })
      } else if (e.k === 'beside') (await current()).change((d) => { d[K.field]!.beside = K.entity('beside', `v${e.v}`) })
      else if (e.k === 'group') meta.change((d) => { d.groups.g!.name = `G${e.v}` })
      else if (e.k === 'list') { if (!list(K.listed).includes(late.url)) meta.change((d) => { (d[K.listed] as string[]).splice(1, 0, late.url) }) }
      else if (e.k === 'rotate' || e.k === 'fold') pending = rotate()
      else if (e.k === 'fail') refuse = e.w
      else if (e.k === 'stop') { stop?.(); stop = null; await repo.flush() }
      else if (e.k === 'start') {
        if (h.adopt) process.env.READ_MODEL_ADOPT = 'on'
        await start()
      }
    }
    await pending
    if (!stop) await start()
    await until(right, 9_000)
    await sleep(250)
    await until(right, 3_000)
    return { seed: h.seed, row: await row(), truth: await truth(), trace, rotated: heads.length - 1, folded }
  } finally {
    ;(stop as (() => void) | null)?.()
  }
}

suite('ordinary plane: random histories of deletions and restores', () => {
  let restoreRegistration: () => void = () => {}
  beforeAll(async () => {
    process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS = '200'
    db = await createIsolatedSchemaDb(connection!, 'ordinary_tombstone_histories')
    await ensureReadModelSchema(db.pool)
    await db.pool.query(`CREATE TABLE automerge_storage (
      key TEXT PRIMARY KEY, data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      arrival_seq BIGINT DEFAULT nextval('automerge_arrival_seq'))`)
    await db.pool.query(`CREATE TABLE automerge_document_workspace (
      document_id TEXT PRIMARY KEY, landscape_id TEXT NOT NULL, version_id TEXT NOT NULL,
      registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`)
    await db.pool.query('CREATE TABLE scopes (kind TEXT, landscape_id TEXT, version_id TEXT, org_id TEXT)')
    restoreRegistration = setWorkspaceDocumentsRegistrationForTest(async ({ landscapeId, versionId, documentIds }) => {
      for (const documentId of documentIds) {
        await db.pool.query('INSERT INTO automerge_document_workspace (document_id, landscape_id, version_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [documentId, landscapeId, versionId])
      }
      return { claimed: documentIds, alreadyOurs: [], foreign: [], missingVersion: false }
    })
  })
  afterAll(async () => {
    restoreRegistration()
    delete process.env.AM_ORDINARY_FOLD_ARRIVAL_POLL_MS
    delete process.env.READ_MODEL_ADOPT
    await sleep(500)
    await db?.teardown()
  })

  it(`${HISTORIES} histories from seed ${FIRST}: each ends on what the documents say`, async () => {
    const quiet = (['warn', 'log', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    const wrong: Played[] = []
    let rotated = 0
    let folded = 0
    let next = FIRST
    try {
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (next < FIRST + HISTORIES) {
          const played = await play(history(next++))
          rotated += played.rotated
          folded += played.folded
          if (played.row !== played.truth) wrong.push(played)
        }
      }))
    } finally { for (const spy of quiet) spy.mockRestore() }
    for (const one of wrong) console.log(`seed ${one.seed}: row ${String(one.row)}, documents ${String(one.truth)}\n  ${one.trace.join('\n  ')}`)
    console.log(`histories ${HISTORIES}, rotations ${rotated}, folded heads ${folded}, wrong ${wrong.length}: ${wrong.map((one) => one.seed).join(' ')}`)
    expect(rotated).toBeGreaterThan(0)
    expect(folded).toBeGreaterThan(0)
    expect(wrong.map((one) => one.seed)).toEqual([])
  }, 3_600_000)
})
