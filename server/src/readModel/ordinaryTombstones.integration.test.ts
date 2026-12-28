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
 * Ordinary plane: an entity deleted by a ModelMeta tombstone while its
 * shard still holds it must stay out of the rows whatever that shard projects
 * next, and must come back when the tombstone is lifted.
 *
 * Every wait is on a SENTINEL written by the pass under test (the neighbour's
 * name, in the same shard and so in the same transaction), never on a delay:
 * "still absent" is read after that pass has committed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Repo, type DocHandle } from '@automerge/automerge-repo'
import { createModelEntities, deleteModelEntities } from '../ai/core/modelOps.js'
import { applyChangeset } from '../draft/applyMerge.js'
import { createIsolatedSchemaDb, type IsolatedSchemaDb } from '../testing/isolatedSchema.js'
import { envNumber } from '../envNumber.js'
import { compactOverlay } from './compaction.js'
import { ensureReadModelSchema } from './schema.js'
import { startReadModelProjector } from './projectorService.js'
import type { WorkspaceKey } from './projector.js'

const connection = process.env.TEST_DATABASE_URL
const suite = describe.skipIf(!connection)
const WS: WorkspaceKey = { landscapeId: 'ls-ordinary-tombstones', versionId: 'v1' }
let db: IsolatedSchemaDb

type Row = { id: string; [field: string]: unknown }
type Shard = Record<string, Record<string, Row>>
type Meta = Record<string, unknown>

/** The two collections are built the same way: every arm runs on both. */
const KINDS = [
  {
    kind: 'connection', field: 'connections', table: 'ro_connections', tombstones: 'deletedConnectionIds', text: 'label',
    entity: (id: string, value: string): Row => ({ id, fromId: 'x', toId: 'y', label: value }),
  },
  {
    kind: 'object', field: 'objects', table: 'ro_objects', tombstones: 'deletedObjectIds', text: 'name',
    entity: (id: string, value: string): Row => ({ id, type: 'system', name: value }),
  },
] as const
type Kind = (typeof KINDS)[number]
/** Every step of the sweep: `RC55_SWEEP_STRIDE=1`. In the suite, one step in fifteen. */
const SWEEP_STRIDE = envNumber('RC55_SWEEP_STRIDE', { fallback: 15, minimum: 1, maximum: 50, integer: true })

async function until<T>(fn: () => Promise<T>, ok: (value: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (ok(value) || Date.now() - start > ms) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** The served text of an entity; undefined: no row. */
const served = async (k: Kind, id: string): Promise<unknown> => (await db.pool.query<{ data: Row }>(
  `SELECT data FROM ${k.table} WHERE landscape_id = $1 AND version_id = $2 AND id = $3`,
  [WS.landscapeId, WS.versionId, id])).rows[0]?.data[k.text]

const becomes = async (k: Kind, id: string, value: unknown): Promise<void> => {
  expect(await until(() => served(k, id), (now) => now === value), `${k.kind} ${id}`).toBe(value)
}

/** The pool, `run` called ONCE, just before the first statement `at` accepts,
 * and awaited: a change that lands in the middle of a pass. */
function poolWithHook(at: (text: string, params: string) => boolean, run: () => void) {
  const hook = { fired: false }
  const before = (args: unknown[]) => {
    const text = typeof args[0] === 'string' ? args[0] : ''
    if (hook.fired || !at(text, JSON.stringify(args[1] ?? null))) return
    hook.fired = true
    run()
  }
  const wrap = (target: object): object => new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown
      if (prop === 'query') return (...args: unknown[]) => { before(args); return (value as (...a: unknown[]) => unknown).apply(t, args) }
      if (prop === 'connect') return async () => wrap(await (value as () => Promise<object>).call(t))
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value
    },
  })
  return { pool: wrap(db.pool) as IsolatedSchemaDb['pool'], hook }
}

/** The pool, `before` awaited ahead of every statement: it may hold it or throw. */
function poolBefore(before: (text: string, params: string) => Promise<void> | void) {
  const wrap = (target: object): object => new Proxy(target, {
    get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown
      if (prop === 'query') {
        return async (...args: unknown[]) => {
          await before(typeof args[0] === 'string' ? args[0] : '', JSON.stringify(args[1] ?? null))
          return (value as (...a: unknown[]) => unknown).apply(t, args)
        }
      }
      if (prop === 'connect') return async () => wrap(await (value as () => Promise<object>).call(t))
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value
    },
  })
  return wrap(db.pool) as IsolatedSchemaDb['pool']
}

/** A client of THIS pool is out: a statement or a transaction has not ended (other files share the database). */
const writing = () => db.pool.totalCount > db.pool.idleCount || db.pool.waitingCount > 0
/** `stop()` does not wait for the write in flight: the last pass would deadlock with a TRUNCATE, or write after it. */
async function writesEnded(): Promise<void> {
  for (let quiet = 0; quiet < 3;) {
    quiet = writing() ? 0 : quiet + 1
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** `gone` is the entity deleted and `kept` its neighbour, in one base shard. */
async function workspace(k: Kind) {
  const repo = new Repo({})
  const fill = (field: Kind['field']): Shard => ({
    [field]: field === k.field ? { gone: k.entity('gone', 'Gone'), kept: k.entity('kept', 'Kept') } : {},
  })
  const objects = repo.create<Shard>(fill('objects'))
  const connections = repo.create<Shard>(fill('connections'))
  const objectHead = repo.create<Shard>({ objects: {} })
  const connectionHead = repo.create<Shard>({ connections: {} })
  const meta = repo.create<Meta>({
    objectShardUrls: [objects.url, objectHead.url], connectionShardUrls: [connections.url, connectionHead.url],
    editsObjectShardUrls: [objectHead.url], editsConnectionShardUrls: [connectionHead.url],
    editsObjectShardUrl: objectHead.url, editsConnectionShardUrl: connectionHead.url,
    groups: { g: { id: 'g', name: 'G', objectIds: [] } }, deletedObjectIds: [], deletedConnectionIds: [],
  })
  const registry = repo.create({ diagrams: {} })
  const root = repo.create({ modelMetaUrl: meta.url, modelUrl: '', shardUrls: [registry.url] })
  await Promise.all([objects, connections, objectHead, connectionHead, meta, registry, root].map((h) => h.whenReady()))
  const [base, head] = k.field === 'objects' ? [objects, objectHead] : [connections, connectionHead]
  return { repo, root, base, head, meta }
}

const write = (shard: DocHandle<Shard>, k: Kind, id: string, value: string) =>
  shard.change((d) => { d[k.field]![id] = k.entity(id, value) })
const bury = (meta: DocHandle<Meta>, k: Kind, id: string) =>
  meta.change((d) => { (d[k.tombstones] as string[]).push(id) })
const lift = (meta: DocHandle<Meta>, k: Kind, id: string) =>
  meta.change((d) => {
    const list = d[k.tombstones] as string[]
    list.splice(list.indexOf(id), 1)
  })
const renameGroup = (meta: DocHandle<Meta>, name: string) =>
  meta.change((d) => { (d.groups as Record<string, { name: string }>).g!.name = name })
const groupBecomes = async (name: string): Promise<void> => {
  const read = async () => (await db.pool.query<{ name: string }>(
    `SELECT data->>'name' AS name FROM ro_groups WHERE landscape_id = $1 AND version_id = $2 AND id = 'g'`,
    [WS.landscapeId, WS.versionId])).rows[0]?.name
  expect(await until(read, (now) => now === name)).toBe(name)
}

suite('ordinary plane: a tombstoned entity still held by its shard', () => {
  beforeAll(async () => {
    db = await createIsolatedSchemaDb(connection!, 'ordinary_tombstones')
    await ensureReadModelSchema(db.pool)
  })
  afterAll(async () => { await db?.teardown() })
  beforeEach(async () => {
    await writesEnded()
    await db.pool.query('TRUNCATE ro_objects, ro_connections, ro_groups, ro_diagrams, read_model_overlay_entity_bases, read_model_projection_state, read_model_change_events')
  })

  describe.each(KINDS)('$kind', (k) => {
    const run = async (body: (ws: Awaited<ReturnType<typeof workspace>>) => Promise<void>) => {
      const ws = await workspace(k)
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        await becomes(k, 'gone', 'Gone')
        await body(ws)
      } finally { stop() }
    }

    it('the shard pass LAST: a later edit of its neighbour does not bring the deleted row back', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        write(ws.base, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        expect(await served(k, 'gone')).toBeUndefined()
      })
    })

    it('the metadata pass LAST: the row goes, and stays gone', async () => {
      await run(async (ws) => {
        write(ws.base, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        expect(await served(k, 'gone')).toBeUndefined()
      })
    })

    it('a new shard holding a deleted entity does not serve it when it is attached', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        const late = ws.repo.create<Shard>({ [k.field]: { gone: k.entity('gone', 'Old'), extra: k.entity('extra', 'Extra') } })
        await late.whenReady()
        ws.meta.change((d) => {
          (d[k.kind === 'object' ? 'objectShardUrls' : 'connectionShardUrls'] as string[]).splice(1, 0, late.url)
        })
        await becomes(k, 'extra', 'Extra')
        expect(await served(k, 'gone')).toBeUndefined()
      })
    })

    // The client's own order: `writeEditsShards`, then `writeTombstones` (bridge.ts).
    it('restored, the entity projected BEFORE its tombstone is lifted: the row comes back', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Restored')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'witness', 'Witness')
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Restored')
      })
    })

    it('the same with another ModelMeta change between the two: the row comes back', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Restored')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'witness', 'Witness')
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Restored')
      })
    })

    it('restored, the tombstone lifted BEFORE the entity is projected: the row comes back', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        lift(ws.meta, k, 'gone')
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        write(ws.head, k, 'gone', 'Restored')
        await becomes(k, 'gone', 'Restored')
      })
    })

    it('a tombstone lifted with nothing rewritten: the shard\'s own copy is served again', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Gone')
      })
    })

    it('a tombstone set before the projector started, then lifted: the row comes back', async () => {
      const ws = await workspace(k)
      bury(ws.meta, k, 'gone')
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        await becomes(k, 'kept', 'Kept')
        expect(await served(k, 'gone')).toBeUndefined()
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Gone')
      } finally { stop() }
    })

    // ---- the two passes crossing: the tombstones a pass read are no longer the document's when it writes.
    it('lifted WHILE the shard pass that left it out is writing: the row comes back with no further change', async () => {
      const ws = await workspace(k)
      const { pool, hook } = poolWithHook(
        (text, params) => new RegExp(`INSERT INTO ${k.table} `).test(text) && params.includes('Witness'), () => lift(ws.meta, k, 'gone'))
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Restored')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'gone', 'Restored')
        expect(hook.fired).toBe(true)
      } finally { stop() }
    })

    it('lifted WHILE the ModelMeta pass is deleting it: the row comes back with no further change', async () => {
      const ws = await workspace(k)
      let armed = false
      const { pool, hook } = poolWithHook(
        (text, params) => armed && text.includes(`DELETE FROM ${k.table}`) && params.includes('"gone"'), () => lift(ws.meta, k, 'gone'))
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        armed = true
        bury(ws.meta, k, 'gone')
        expect(await until(async () => hook.fired, (fired) => fired)).toBe(true)
        await becomes(k, 'gone', 'Gone')
        // The pass that deleted it is over: it stays.
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        expect(await served(k, 'gone')).toBe('Gone')
      } finally { stop() }
    })

    it('deleted again WHILE its row is being given back, then lifted again: gone, then back', async () => {
      const ws = await workspace(k)
      let armed = false
      const { pool, hook } = poolWithHook(
        (text, params) => new RegExp(`INSERT INTO ${k.table} `).test(text) && params.includes('"gone"') && armed,
        () => bury(ws.meta, k, 'gone'))
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        expect(await until(async () => hook.fired, (fired) => fired)).toBe(true)
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        await becomes(k, 'gone', undefined)
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Gone')
      } finally { stop() }
    })

    it('its copy changed WHILE its row is being given back: the last value is served', async () => {
      const ws = await workspace(k)
      let armed = false
      const { pool, hook } = poolWithHook(
        (text) => armed && text.includes('INSERT INTO ro_groups '), () => write(ws.head, k, 'gone', 'Later'))
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Later')
        expect(hook.fired).toBe(true)
      } finally { stop() }
    })

    // `doc()` gives nothing: ModelMeta not loaded here. The shard pass can neither wait for it nor guess.
    it('ModelMeta unreadable during a shard pass: the edit is served, and ModelMeta\'s own pass settles the rest', async () => {
      await run(async (ws) => {
        const unreadable = vi.spyOn(ws.meta, 'doc').mockReturnValue(undefined as never)
        write(ws.base, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        expect(await served(k, 'gone')).toBe('Gone')
        expect(unreadable).toHaveBeenCalled()
        unreadable.mockRestore()
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Gone')
      })
    })

    it('edited by a colleague after its deletion: it stays gone, and comes back with that edit', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Colleague')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'witness', 'Witness')
        expect(await served(k, 'gone')).toBeUndefined()
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Colleague')
      })
    })

    it('random orders of deletes, restores, edits and group changes end on what the documents say, and so does a restart', async () => {
      for (const seed of [1, 2, 3, 4, 5, 6]) {
        await writesEnded()
        await db.pool.query('TRUNCATE ro_objects, ro_connections, ro_groups, read_model_projection_state, read_model_change_events')
        let state = seed * 7919
        const random = (n: number) => { state = (state * 48271) % 2147483647; return state % n }
        const ws = await workspace(k)
        let stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        try {
          for (let i = 0; i < 40; i += 1) {
            const buried = (ws.meta.doc()![k.tombstones] as string[]).includes('gone')
            const step = random(5)
            if (step === 0 && !buried) {
              ws.head.change((d) => { delete d[k.field]!.gone })
              bury(ws.meta, k, 'gone')
            } else if (step === 1 && buried) {
              // The client's order, a pause of its own between the two documents.
              write(ws.head, k, 'gone', `Restored ${i}`)
              if (random(2)) await new Promise((resolve) => setTimeout(resolve, random(25)))
              lift(ws.meta, k, 'gone')
            } else if (step === 2) write(ws.base, k, 'kept', `Kept ${i}`)
            else if (step === 3) write(ws.head, k, 'extra', `Extra ${i}`)
            else renameGroup(ws.meta, `G${i}`)
            if (random(3)) await new Promise((resolve) => setTimeout(resolve, random(20)))
          }
          const merged: Record<string, Row> = { ...ws.base.doc()![k.field], ...ws.head.doc()![k.field] }
          for (const id of ws.meta.doc()![k.tombstones] as string[]) delete merged[id]
          const expected = Object.values(merged).map((row) => [row.id, row[k.text]]).sort()
          const rows = async () => (await db.pool.query<{ id: string; data: Row }>(
            `SELECT id, data FROM ${k.table} WHERE landscape_id = $1 AND version_id = $2 ORDER BY id`,
            [WS.landscapeId, WS.versionId])).rows.map((row) => [row.id, row.data[k.text]])
          const same = (now: unknown) => JSON.stringify(now) === JSON.stringify(expected)
          expect(await until(rows, same), `seed ${seed}`).toEqual(expected)
          stop()
          stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
          expect(await rows(), `seed ${seed}, restarted`).toEqual(expected)
        } finally { stop() }
      }
    }, 60_000)

    // ---- the server gone between the two writes. READ_MODEL_ADOPT off, the
    // default: the next owner rebuilds. On: adoptTakeover.integration.test.ts.
    it('the server stopped after it left the entity out, the tombstone lifted meanwhile: an ordinary restart serves it', async () => {
      const ws = await workspace(k)
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Restored')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'witness', 'Witness')
      } finally { stop() }
      lift(ws.meta, k, 'gone')
      expect(await served(k, 'gone')).toBeUndefined()
      const again = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try { expect(await served(k, 'gone')).toBe('Restored') } finally { again() }
    })

    // ---- the pass that gives the row back FAILS. Its shard's pass is over: nothing else would serve it.
    it('the pass giving the row back fails TWICE: it is retried until the row is back, with no further change', async () => {
      const ws = await workspace(k)
      let armed = false
      let failed = 0
      const pool = poolBefore((text, params) => {
        if (!armed || failed >= 2 || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        failed += 1
        throw new Error('injected test: refused')
      })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        expect(await until(() => served(k, 'gone'), (now) => now === 'Gone', 20_000)).toBe('Gone')
        expect(failed).toBe(2)
      } finally { stop() }
    }, 40_000)

    it('stopped while that pass is still failing: no pass after the stop, and the next owner serves the row', async () => {
      const ws = await workspace(k)
      let armed = false
      let failed = 0
      const pool = poolBefore((text, params) => {
        if (!armed || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        failed += 1
        throw new Error('injected test: refused')
      })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        await until(async () => failed, (n) => n >= 1)
      } finally { stop() }
      const atStop = failed
      await new Promise((resolve) => setTimeout(resolve, 1_600)) // the first retry is due at 1 s
      expect(failed).toBe(atStop)
      expect(await served(k, 'gone')).toBeUndefined()
      const again = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try { expect(await served(k, 'gone')).toBe('Gone') } finally { again() }
    })

    // The registry, then the entity, then the tombstone: documents arrive in any order.
    it('restored after its diagram listed it again: the diagram still lists it', async () => {
      const ws = await workspace(k)
      const field = k.kind === 'object' ? 'objectIds' : 'connectionIds'
      const registry = await ws.repo.find<{ diagrams: Record<string, Record<string, unknown>> }>(ws.root.doc()!.shardUrls[0]!)
      registry.change((d) => { d.diagrams.d = { id: 'd', name: 'D', objectIds: [], connectionIds: [], [field]: ['gone', 'kept'] } })
      const listed = async () => (await db.pool.query<{ ids: string[] }>(
        `SELECT data->'${field}' AS ids FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = 'd'`,
        [WS.landscapeId, WS.versionId])).rows[0]?.ids
      const lists = async (...ids: string[]) =>
        expect(await until(listed, (now) => JSON.stringify(now) === JSON.stringify(ids))).toEqual(ids)
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        await lists('gone', 'kept')
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        await lists('kept')
        registry.change((d) => { d.diagrams.d!.name = 'D2' })
        await lists('gone', 'kept')
        ws.head.change((d) => {
          d[k.field]!.gone = k.entity('gone', 'Restored')
          d[k.field]!.witness = k.entity('witness', 'Witness')
        })
        await becomes(k, 'witness', 'Witness')
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Restored')
        expect(await listed()).toEqual(['gone', 'kept'])
      } finally { stop() }
    })

    it('its diagram lists it again, then its shard projects while it is still deleted: the diagram keeps it', async () => {
      const ws = await workspace(k)
      const field = k.kind === 'object' ? 'objectIds' : 'connectionIds'
      const registry = await ws.repo.find<{ diagrams: Record<string, Record<string, unknown>> }>(ws.root.doc()!.shardUrls[0]!)
      registry.change((d) => { d.diagrams.d = { id: 'd', name: 'D', objectIds: [], connectionIds: [], [field]: ['gone', 'kept'] } })
      const listed = async () => (await db.pool.query<{ ids: string[] }>(
        `SELECT data->'${field}' AS ids FROM ro_diagrams WHERE landscape_id = $1 AND version_id = $2 AND id = 'd'`,
        [WS.landscapeId, WS.versionId])).rows[0]?.ids
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        await becomes(k, 'gone', 'Gone')
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        registry.change((d) => { d.diagrams.d!.name = 'D2' })
        expect(await until(listed, (ids) => ids?.length === 2)).toEqual(['gone', 'kept'])
        write(ws.base, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        lift(ws.meta, k, 'gone')
        await becomes(k, 'gone', 'Gone')
        expect(await listed()).toEqual(['gone', 'kept'])
      } finally { stop() }
    })

    it('an entity stored under another key than its id comes back too', async () => {
      const ws = await workspace(k)
      ws.base.change((d) => { d[k.field]!.key = k.entity('inner', 'Inner') })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
      try {
        await becomes(k, 'inner', 'Inner')
        bury(ws.meta, k, 'inner')
        await becomes(k, 'inner', undefined)
        write(ws.base, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        lift(ws.meta, k, 'inner')
        await becomes(k, 'inner', 'Inner')
      } finally { stop() }
    })

    // The base a concurrent first write is healed against (`captureOverlayEntityBases`).
    it('given back before the pass of its head has run: the value recorded under the head is still "nothing"', async () => {
      const ws = await workspace(k)
      let release = () => {}
      let held = false
      const pool = poolBefore(async (text, params) => {
        if (held || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('First')) return
        held = true
        await new Promise<void>((resolve) => { release = resolve })
      })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        write(ws.head, k, 'witness', 'First')
        await until(async () => held, Boolean)
        write(ws.head, k, 'gone', 'Restored')
        lift(ws.meta, k, 'gone')
        await new Promise((resolve) => setTimeout(resolve, 200))
        release()
        await becomes(k, 'gone', 'Restored')
        const bases = async () => (await db.pool.query<{ existed: boolean }>(
          `SELECT existed FROM read_model_overlay_entity_bases
            WHERE landscape_id = $1 AND version_id = $2 AND document_id = $3 AND entity_id = 'gone'`,
          [WS.landscapeId, WS.versionId, ws.head.documentId])).rows
        expect(await until(bases, (rows) => rows.length > 0)).toEqual([{ existed: false }])
      } finally { release(); stop() }
    })

    // ---- EVERY point of a pass. A change of the documents at each SQL statement and each save that follows
    // a gesture, one after the other: whatever the crossing, the row ends on what the documents say.
    it('a change at every step of the passes a gesture starts ends on what the documents say', async () => {
      const ws = await workspace(k)
      let countdown = -1
      let event: () => void = () => {}
      let lastStep = 0
      const step = () => { lastStep = Date.now(); if (countdown >= 0 && countdown-- === 0) event() }
      const pool = poolBefore(step)
      const flush = ws.repo.flush.bind(ws.repo)
      ws.repo.flush = async (ids) => { step(); return flush(ids) }
      const set = (id: string, buried: boolean) => {
        if ((ws.meta.doc()![k.tombstones] as string[]).includes(id) !== buried) (buried ? bury : lift)(ws.meta, k, id)
      }
      const expected = (id: string) => (ws.meta.doc()![k.tombstones] as string[]).includes(id)
        ? undefined : (ws.head.doc()![k.field]![id] ?? ws.base.doc()![k.field]![id])?.[k.text]
      // Counted from the END of the last statement, not from its start: a COMMIT open for longer than the stillness
      // let the check read the row before it landed (right 54 ms later; 1 check in 10 530, replayed under load on 2026-12-27).
      const quiet = async () => {
        const deadline = Date.now() + 30_000
        for (;;) {
          if (Date.now() > deadline) throw new Error('the projector never fell quiet: a client of its pool is still out, or it never stops writing')
          if (writing()) lastStep = Date.now()
          if (Date.now() - lastStep >= 25) return
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      const gestures: Record<string, { buried: boolean; run: (id: string) => void }> = {
        lift: { buried: true, run: (id) => set(id, false) },
        bury: { buried: false, run: (id) => set(id, true) },
        'edit beside': { buried: true, run: (id) => write(ws.head, k, 'kept', `beside ${id}`) },
        'restore, then lift': { buried: true, run: (id) => { write(ws.head, k, id, 'restored'); set(id, false) } },
      }
      const events: Record<string, (id: string) => void> = {
        bury: (id) => set(id, true),
        lift: (id) => set(id, false),
        'bury, lift': (id) => { set(id, true); set(id, false) },
        'lift, bury': (id) => { set(id, false); set(id, true) },
        change: (id) => write(ws.head, k, id, 'changed'),
        'leave the head': (id) => ws.head.change((d) => { delete d[k.field]![id] }),
      }
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      let crossings = 0
      try {
        for (const [gesture, { buried, run: act }] of Object.entries(gestures)) {
          for (const [what, change] of Object.entries(events)) {
            for (let at = 0; ; at += SWEEP_STRIDE) {
              const id = `s${crossings}`
              write(ws.head, k, id, 'first')
              set(id, buried)
              await until(() => served(k, id), (now) => now === expected(id))
              await quiet()
              event = () => change(id)
              countdown = at
              act(id)
              lastStep = Date.now()
              await quiet()
              const reached = countdown < 0
              countdown = -1
              const label = `${gesture} / ${what} at step ${at}`
              expect(await until(() => served(k, id), (now) => now === expected(id), 8_000), label).toBe(expected(id))
              await quiet()
              expect(await served(k, id), `${label}, settled`).toBe(expected(id))
              if (!reached) break
              crossings += 1
            }
          }
        }
        expect(crossings).toBeGreaterThan(40)
      } finally { stop() }
    }, 600_000)

    it('a restored row PostgreSQL refuses does not hold back the deletions', async () => {
      const ws = await workspace(k)
      let armed = false
      const pool = poolBefore((text, params) => {
        if (armed && text.includes(`INSERT INTO ${k.table} `) && params.includes('"gone"')) throw new Error('injected test: refused')
      })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        bury(ws.meta, k, 'kept')
        await becomes(k, 'kept', undefined)
        armed = false
        expect(await until(() => served(k, 'gone'), (now) => now === 'Gone', 20_000)).toBe('Gone')
      } finally { stop() }
    }, 40_000)

    it('nothing deleted: a refused edit, then a refused ModelMeta change, are written with no further change', async () => {
      const ws = await workspace(k)
      let refuse = ''
      let refused = 0
      const pool = poolBefore((text, params) => {
        if (!refuse || !text.includes(refuse) || !params.includes('2')) return
        refuse = ''
        refused += 1
        throw new Error('injected test: refused')
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        refuse = `INSERT INTO ${k.table} `
        write(ws.head, k, 'kept', 'Kept 2')
        await becomes(k, 'kept', 'Kept 2')
        refuse = 'INSERT INTO ro_groups'
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        expect(refused).toBe(2)
      } finally { stop(); errors.mockRestore() }
    })

    it('nothing deleted: stopped while a refused edit waits for its retry, nothing is written any more', async () => {
      const ws = await workspace(k)
      let armed = false
      let asked = 0
      const pool = poolBefore((text, params) => {
        if (!armed || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('Kept 2')) return
        asked += 1
        if (asked === 1) throw new Error('injected test: refused')
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        armed = true
        write(ws.head, k, 'kept', 'Kept 2')
        expect(await until(async () => asked, (n) => n >= 1)).toBe(1)
        await new Promise((resolve) => setTimeout(resolve, 200)) // refused, its retry armed
      } finally { stop() }
      await new Promise((resolve) => setTimeout(resolve, 1_400)) // that retry was due at 1 s
      errors.mockRestore()
      expect(asked).toBe(1)
      expect(await served(k, 'kept')).toBe('Kept')
    })

    it('a row still owed after a second is a DEGRADED workspace, asked for on the backoff; served, it is healthy again', async () => {
      const ws = await workspace(k)
      let refuse = false
      let refused = 0
      const pool = poolBefore((text, params) => {
        if (!refuse || !new RegExp(`INSERT INTO ${k.table} `).test(text) || !params.includes('"gone"')) return
        refused += 1
        throw new Error('injected test: refused')
      })
      const degraded = async () => (await db.pool.query<{ since: unknown }>(
        'SELECT degraded_since AS since FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2',
        [WS.landscapeId, WS.versionId])).rows[0]?.since ?? null
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        expect(await degraded()).toBeNull()
        refuse = true
        lift(ws.meta, k, 'gone')
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        // Another shard's pass that succeeds does not make it healthy.
        write(ws.head, k, 'beside', 'Beside')
        await becomes(k, 'beside', 'Beside')
        expect(await degraded()).not.toBeNull()
        expect(refused, 'never at once').toBeLessThanOrEqual(4)
        refuse = false
        await becomes(k, 'gone', 'Gone')
        expect(await until(degraded, (since) => since === null)).toBeNull()
      } finally { stop(); errors.mockRestore() }
    })

    it('another owner took the workspace while a row was owed: this one neither writes nor retries', async () => {
      const ws = await workspace(k)
      let armed = false
      let tried = 0
      const pool = poolBefore((text, params) => {
        if (!armed || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        tried += 1
        throw new Error('injected test: refused')
      })
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      let next: (() => void) | null = null
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        await until(async () => tried, (n) => n >= 1)
        next = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        expect(await served(k, 'gone')).toBe('Gone')
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          await new Promise((resolve) => setTimeout(resolve, 8_000)) // 1 s, then 5 s, were due
          // The pass in flight when the other owner came can still end on this test's own refusal.
          const refused = errors.mock.calls.filter((call) => /shard delta failed|owed rows failed/.test(String(call[0]))
            && !String(call[1]).includes('injected test')).map((call) => String(call[1]))
          expect(refused.length, `refused once at most, then silent: ${refused.join(' | ')}`).toBeLessThanOrEqual(1)
        } finally { errors.mockRestore() }
        expect(await served(k, 'gone')).toBe('Gone')
      } finally { stop(); next?.() }
    }, 30_000)

    // KNOWN LIMIT, not covered, expected to fail: a
    // tombstone lifted with nothing rewritten, after the head dropped its copy in
    // a pass that failed. No writer of the application does this. A setup that
    // goes wrong returns, and so turns this test red: only the last line may throw.
    it.fails('the head\'s failed drop, retried after the base gave the row back, does not delete it', async () => {
      const ws = await workspace(k)
      let refuse = false
      let refused = 0
      const pool = poolBefore((_text, params) => {
        if (!refuse || !params.includes('"gone"')) return
        refuse = false
        refused += 1
        throw new Error('injected test: refused')
      })
      const reaches = async (id: string, value: unknown) => await until(() => served(k, id), (now) => now === value, 5_000) === value
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      let last: unknown
      try {
        write(ws.head, k, 'gone', 'Head')
        if (!await reaches('gone', 'Head')) return
        refuse = true
        ws.head.change((d) => { delete d[k.field]!.gone })
        if (!await until(async () => refused, Boolean)) return
        bury(ws.meta, k, 'gone')
        if (!await reaches('gone', undefined)) return
        lift(ws.meta, k, 'gone')
        write(ws.base, k, 'kept', 'Kept 2')
        if (!await reaches('kept', 'Kept 2') || !await reaches('gone', 'Gone')) return
        await new Promise((resolve) => setTimeout(resolve, 2_000)) // the head's retry is due at 1 s
        last = await served(k, 'gone')
      } finally { stop(); errors.mockRestore() }
      expect(last).toBe('Gone')
    }, 40_000)

    const degradedSince = async () => (await db.pool.query<{ since: unknown }>(
      'SELECT degraded_since AS since FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2',
      [WS.landscapeId, WS.versionId])).rows[0]?.since ?? null
    /** P1 owes a row its pool refuses; `body` runs with P1 still up, unaware of what comes. */
    const owedToRefusing = async (body: (ws: Awaited<ReturnType<typeof workspace>>, stopP1: () => void) => Promise<void>) => {
      const ws = await workspace(k)
      let armed = false
      let tried = 0
      const pool = poolBefore((text, params) => {
        if (!armed || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        tried += 1
        throw new Error('injected test: refused')
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        expect(await until(async () => tried, (n) => n >= 1)).toBeGreaterThan(0)
        await body(ws, stop)
      } finally { stop(); errors.mockRestore() }
    }

    it('another owner took the workspace before the first look at the owed rows: its workspace is not marked degraded', async () => {
      await owedToRefusing(async (ws) => {
        const next = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        try {
          expect(await served(k, 'gone')).toBe('Gone')
          expect(await until(degradedSince, (since) => since === null)).toBeNull()
          const seen: unknown[] = []
          for (const end = Date.now() + 2_000; Date.now() < end;) { // P1 looks at 1 s
            seen.push(await degradedSince())
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          expect(seen.filter(Boolean)).toEqual([])
        } finally { next() }
      })
    }, 30_000)

    it('degraded by its owner, then taken over: the next owner lifts the mark', async () => {
      await owedToRefusing(async (ws, stopP1) => {
        expect(await until(degradedSince, Boolean)).not.toBeNull()
        stopP1()
        const next = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        try {
          expect(await served(k, 'gone')).toBe('Gone')
          expect(await until(degradedSince, (since) => since === null)).toBeNull()
        } finally { next() }
      })
    }, 30_000)

    it('degraded by its owner, then taken over unnoticed: that owner does not lift the next one\'s mark', async () => {
      await owedToRefusing(async (ws) => {
        expect(await until(degradedSince, Boolean)).not.toBeNull()
        const next = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        try {
          expect(await until(degradedSince, (since) => since === null)).toBeNull()
          await db.pool.query(
            `UPDATE read_model_projection_state SET degraded_since = now(), degraded_kind = 'registry' WHERE landscape_id = $1 AND version_id = $2`,
            [WS.landscapeId, WS.versionId])
          bury(ws.meta, k, 'gone') // nothing is owed to P1 any more
          await becomes(k, 'gone', undefined)
          await new Promise((resolve) => setTimeout(resolve, 1_500)) // a health beat of each
          expect(await degradedSince()).not.toBeNull()
        } finally { next() }
      })
    }, 30_000)

    it('a shard\'s mark the database refused, written again once rows are owed: not on the next owner\'s workspace', async () => {
      const ws = await workspace(k)
      const late = ws.repo.create<Shard>({ objects: { extra: { id: 'extra', type: 'system', name: 'Extra' } } })
      await late.whenReady()
      let refuseExtra = true
      let refuseGone = false
      let refuseMarks = true
      let marks = 0
      let owed = 0
      const pool = poolBefore((text, params) => {
        if (/^\s*(INSERT INTO|UPDATE) read_model_projection_state/.test(text) && text.includes('degraded_kind') && params.includes('_shard"')) {
          marks += 1
          if (refuseMarks) throw new Error('injected test: mark refused')
        }
        if (refuseExtra && text.includes('INSERT INTO ro_objects ') && params.includes('"extra"')) throw new Error('injected test: refused')
        if (!refuseGone || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        owed += 1
        throw new Error('injected test: refused')
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, pool, WS)
      let next: (() => void) | null = null
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.meta.change((d) => { (d.objectShardUrls as string[]).push(late.url) })
        expect(await until(async () => marks, Boolean), 'the shard\'s own mark, refused').toBeGreaterThan(0)
        refuseGone = true
        lift(ws.meta, k, 'gone')
        expect(await until(async () => owed, Boolean)).toBeGreaterThan(0)
        await new Promise((resolve) => setTimeout(resolve, 1_300)) // the owed rows are outstanding too
        refuseExtra = false
        const extra = async () => (await db.pool.query(
          `SELECT 1 FROM ro_objects WHERE landscape_id = $1 AND version_id = $2 AND id = 'extra'`, [WS.landscapeId, WS.versionId])).rowCount
        expect(await until(extra, Boolean, 20_000), 'the shard recovers').toBe(1)
        next = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
        expect(await degradedSince()).toBeNull()
        const before = marks
        refuseMarks = false
        const seen: unknown[] = []
        for (const end = Date.now() + 2_500; Date.now() < end;) {
          seen.push(await degradedSince())
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expect(marks, 'the previous owner did try').toBeGreaterThan(before)
        expect(seen.filter(Boolean)).toEqual([])
      } finally { stop(); next?.(); errors.mockRestore() }
    }, 50_000)

    it('the previous owner\'s retry fails while the next one builds: the workspace does not stay failed', async () => {
      const state = async () => (await db.pool.query<{ behind: boolean; failed: boolean }>(
        `SELECT observed_generation > projected_generation AS behind, last_error_generation IS NOT NULL AS failed
           FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])).rows[0]
      const ws = await workspace(k)
      let armed = false
      let tried = 0
      const failing = poolBefore((text, params) => {
        if (!armed || !text.includes(`INSERT INTO ${k.table} `) || !params.includes('"gone"')) return
        tried += 1
        throw new Error('injected test: refused')
      })
      let building = false
      let during = 0
      let inherited = false
      const slow = poolBefore(async (text, params) => {
        if (building && !during) { // held between its generation and its claim
          const was = tried
          // Its failure recorded, above this build's generation.
          const last = async () => (await db.pool.query<{ failed: boolean }>(
            `SELECT last_error_generation = observed_generation AS failed
               FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2`, [WS.landscapeId, WS.versionId])).rows[0]?.failed
          inherited = await until(last, Boolean) === true
          during = tried - was
        }
        if (text.includes('INSERT INTO read_model_projection_state') && params.includes('cold_build')) building = true
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      const stop = await startReadModelProjector(ws.repo, ws.root.url, failing, WS)
      let next: (() => void) | null = null
      try {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        armed = true
        lift(ws.meta, k, 'gone')
        expect(await until(async () => tried, Boolean)).toBeGreaterThan(0)
        next = await startReadModelProjector(ws.repo, ws.root.url, slow, WS)
        expect({ retried: during > 0, inherited }, 'the scenario').toEqual({ retried: true, inherited: true })
        expect(await served(k, 'gone')).toBe('Gone')
        expect(await until(state, (now) => !now?.behind && !now?.failed, 5_000)).toEqual({ behind: false, failed: false })
      } finally { stop(); next?.(); errors.mockRestore() }
    }, 40_000)

    // ---- the cost: a ModelMeta change that lifts nothing reads no shard.
    it('only a lifted tombstone makes the ModelMeta pass ask the shards', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        const reads = vi.spyOn(ws.base, 'doc')
        try {
          renameGroup(ws.meta, 'G2')
          await groupBecomes('G2')
          expect(reads.mock.calls.length, 'nothing lifted').toBe(0)
          lift(ws.meta, k, 'gone')
          await becomes(k, 'gone', 'Gone')
          expect(reads.mock.calls.length, 'the control: a lift does').toBeGreaterThan(0)
          renameGroup(ws.meta, 'G3')
          await groupBecomes('G3')
          reads.mockClear()
          renameGroup(ws.meta, 'G4')
          await groupBecomes('G4')
          expect(reads.mock.calls.length, 'given back once').toBe(0)
        } finally { reads.mockRestore() }
      })
    })

    // ---- the other writers that restore, through their real code.
    it('deleted then created again by the AI writer: the row comes back', async () => {
      await run(async (ws) => {
        await deleteModelEntities(ws.repo as never, ws.root.url, k.field, ['gone'])
        await becomes(k, 'gone', undefined)
        await createModelEntities(ws.repo as never, ws.root.url, k.field, { gone: k.entity('gone', 'By the AI') }, WS)
        await becomes(k, 'gone', 'By the AI')
      })
    })

    it('restored by a draft merge: the row comes back', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        const empty = { objects: {}, connections: {}, groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {}, diagrams: {} }
        const theirs = { ...empty, [k.field]: { gone: k.entity('gone', 'By the draft') } }
        await applyChangeset(ws.repo, ws.root.url, theirs as never, empty as never,
          [{ collection: k.kind, id: 'gone', kind: 'added' }] as never)
        await becomes(k, 'gone', 'By the draft')
      })
    })

    it('the nightly fold: a deleted entity stays gone, a restored one stays served', async () => {
      await run(async (ws) => {
        write(ws.head, k, 'other', 'Other')
        await becomes(k, 'other', 'Other')
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        bury(ws.meta, k, 'kept')
        await becomes(k, 'kept', undefined)
        write(ws.head, k, 'kept', 'Restored')
        lift(ws.meta, k, 'kept')
        await becomes(k, 'kept', 'Restored')
        await compactOverlay(ws.repo, ws.root.url, {} as never)
        expect(ws.meta.doc()![k.tombstones], 'the fold cleared the tombstones').toEqual([])
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        await becomes(k, 'gone', undefined)
        await becomes(k, 'kept', 'Restored')
        await becomes(k, 'other', 'Other')
      })
    })

    // The nightly fold: the entity leaves its shard, then the tombstone is cleared.
    it('a tombstone cleared once no shard holds the entity serves nothing', async () => {
      await run(async (ws) => {
        bury(ws.meta, k, 'gone')
        await becomes(k, 'gone', undefined)
        ws.base.change((d) => { delete d[k.field]!.gone; d[k.field]!.kept = k.entity('kept', 'Kept 2') })
        await becomes(k, 'kept', 'Kept 2')
        lift(ws.meta, k, 'gone')
        renameGroup(ws.meta, 'G2')
        await groupBecomes('G2')
        expect(await served(k, 'gone')).toBeUndefined()
      })
    })
  })

  // One kind: the wait is the shard's arrival budget, about 20 s.
  it('a listed shard that never arrives: a restored row is served from the copy that is known, written ONCE', async () => {
    const k = KINDS[1]
    const ws = await workspace(k)
    const elsewhere = new Repo({})
    const late = elsewhere.create<Shard>({ objects: { extra: k.entity('extra', 'Extra') } })
    await late.whenReady()
    const failures = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = async () => failures.mock.calls.filter((call) => String(call[0]).includes('new object shard initial apply failed')).length
    const stop = await startReadModelProjector(ws.repo, ws.root.url, db.pool, WS)
    try {
      bury(ws.meta, k, 'gone')
      await becomes(k, 'gone', undefined)
      // ONE change: a second one would make a second pass take the shard itself, as it always has.
      ws.meta.change((d) => {
        (d.objectShardUrls as string[]).push(late.url)
        const buried = d[k.tombstones] as string[]
        buried.splice(buried.indexOf('gone'), 1)
      })
      await becomes(k, 'gone', 'Gone')
      const generation = async () => (await db.pool.query<{ g: string }>(
        'SELECT projected_generation::text AS g FROM read_model_projection_state WHERE landscape_id = $1 AND version_id = $2',
        [WS.landscapeId, WS.versionId])).rows[0]!.g
      await new Promise((resolve) => setTimeout(resolve, 300))
      const once = await generation()
      await new Promise((resolve) => setTimeout(resolve, 7_000)) // the retries at 1 s and 5 s would be past
      expect(await generation(), 'no second write').toBe(once)
      expect(await until(failed, (n) => n >= 1, 60_000), 'the shard is still missing').toBeGreaterThan(0)
      ws.repo.import(await elsewhere.export(late.url) as Uint8Array, { docId: late.documentId })
      expect(await until(() => served(k, 'extra'), (now) => now === 'Extra', 60_000)).toBe('Extra')
      expect(await served(k, 'gone')).toBe('Gone')
    } finally { stop(); failures.mockRestore() }
  }, 180_000)
})
