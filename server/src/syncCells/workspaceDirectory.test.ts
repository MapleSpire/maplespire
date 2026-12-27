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

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REPOINT_RESIDUAL_DRAIN_DELAY_MS } from './defaultVersionRepoint.js'
import {
  DIRECTORY_CONCRETE_MAX_AGE_MS,
  DIRECTORY_CURRENT_MAX_AGE_MS,
  DIRECTORY_FULL_RELOAD_MS,
  DIRECTORY_HEARTBEAT_MS,
  WorkspaceDirectory,
  WorkspaceDirectoryLoadingError,
} from './workspaceDirectory.js'
import { MAX_ROUTE_BURST_CACHE_TTL_MS } from './workspaceRoute.js'

interface Landscape { current: string | null; active: string[]; parents?: Record<string, string> }

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** The catalogue plus a commit-ordered NOTIFY. A read takes its snapshot when
 * it is ISSUED and answers when its gate opens, as a slow SELECT does. */
class FakeDatabase {
  readonly options = { max: 10 }
  readonly catalogue = new Map<string, Landscape>()
  readonly listeners = new Set<EventEmitter>()
  readonly released: Array<Error | undefined> = []
  down = false
  failReads = false
  deliver = true
  malformed = false
  full = 0
  targeted: string[][] = []
  heartbeats = 0
  private gates: Array<ReturnType<typeof gate>> = []

  holdNextRead() { const held = gate(); this.gates.push(held); return held }

  async connect() {
    if (this.down) throw new Error('connect ECONNREFUSED')
    const client = Object.assign(new EventEmitter(), {
      query: (config: { text: string }) => this.answer(config, client),
      release: (error?: Error) => { this.released.push(error); this.listeners.delete(client) },
    })
    return client
  }

  query = (config: { text: string; values?: unknown[] }) => this.answer(config, null)

  private async answer(config: { text: string; values?: unknown[] }, client: EventEmitter | null) {
    if (this.down) throw new Error('connect ECONNREFUSED')
    if (config.text.includes('pg_class')) return { rows: [{ schema: 'app' }] }
    if (config.text.startsWith('LISTEN')) { this.listeners.add(client!); return { rows: [] } }
    if (config.text.includes('pg_notify')) {
      this.heartbeats += 1
      this.notify(config.values![0] as string)
      return { rows: [] }
    }
    if (!config.text.includes('FROM landscapes')) throw new Error(`Unexpected SQL: ${config.text}`)
    const ids = config.values?.[0] as string[] | undefined
    if (ids) this.targeted.push(ids)
    else this.full += 1
    const rows: unknown[] = [...this.catalogue]
      .filter(([id]) => !ids || ids.includes(id))
      .map(([id, entry]) => ({ id, default_version_id: entry.current, active: [...entry.active], parents: entry.parents ?? null }))
    if (this.malformed) rows.push({ id: 'broken', default_version_id: null, active: null })
    const fails = this.failReads
    await this.gates.shift()?.promise
    if (fails) throw new Error('read failed')
    return { rows }
  }

  notify(payload: string) {
    if (!this.deliver) return
    for (const client of this.listeners) client.emit('notification', { channel: 'workspace_route_changed', payload })
  }

  commit(id: string, entry: Landscape | null) {
    if (entry) this.catalogue.set(id, entry)
    else this.catalogue.delete(id)
    this.notify(JSON.stringify({ schema: 'app', landscapeId: id }))
  }
}

const key = (landscapeId: string, versionId = 'current') => ({ landscapeId, versionId })
const flush = () => vi.advanceTimersByTimeAsync(0)

describe('router workspace directory', () => {
  let db: FakeDatabase
  let directory: WorkspaceDirectory
  const onError = vi.fn()

  beforeEach(() => {
    // `performance` is faked too: the ages below move with the timers.
    vi.useFakeTimers()
    onError.mockReset()
    db = new FakeDatabase()
    db.catalogue.set('L1', { current: 'V1', active: ['V1', 'V2'] })
    db.catalogue.set('L2', { current: 'W1', active: ['W1'] })
    directory = new WorkspaceDirectory({ db: db as never, onError })
  })
  afterEach(async () => {
    await directory.stop()
    vi.useRealTimers()
  })

  it('pins the bounds, and keeps a served alias inside the repoint drain', () => {
    expect([DIRECTORY_HEARTBEAT_MS, DIRECTORY_CURRENT_MAX_AGE_MS, DIRECTORY_CONCRETE_MAX_AGE_MS, DIRECTORY_FULL_RELOAD_MS])
      .toEqual([1_000, 3_000, 30_000, 300_000])
    expect(DIRECTORY_CURRENT_MAX_AGE_MS).toBeLessThanOrEqual(MAX_ROUTE_BURST_CACHE_TTL_MS)
    expect(DIRECTORY_CURRENT_MAX_AGE_MS).toBeLessThan(REPOINT_RESIDUAL_DRAIN_DELAY_MS)
  })

  it('answers a held key synchronously and without SQL, alias and concrete', async () => {
    await directory.start()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
    expect(directory.resolve(key('L1', 'V2'))).toEqual(key('L1', 'V2'))
    expect(directory.snapshot()).toMatchObject({
      state: 'confirmed', landscapes: 2, activeVersions: 3, misses: { absent: 0, unconfirmed: 0 },
      reads: { full: 1, targeted: 0, failed: 0 },
    })
  })

  it('refuses before the first load, survives a database that is down, and loads when it returns', async () => {
    db.down = true
    expect(() => directory.resolve(key('L1'))).toThrow(WorkspaceDirectoryLoadingError)
    await directory.start()
    expect(directory.loaded).toBe(false)
    expect(() => directory.resolve(key('L1'))).toThrow(WorkspaceDirectoryLoadingError)
    expect(directory.snapshot()).toMatchObject({ state: 'loading', landscapes: 0 })
    expect(onError).toHaveBeenCalled()
    db.down = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
  })

  it('never publishes an empty or partial directory on a failed or malformed first read', async () => {
    db.failReads = true
    await directory.start()
    expect(directory.loaded).toBe(false)
    db.failReads = false
    db.malformed = true
    await vi.advanceTimersByTimeAsync(3_000)
    expect(db.full).toBeGreaterThan(1)
    expect(directory.loaded).toBe(false)
    db.malformed = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(directory.loaded).toBe(true)
    // Every client of a failed attempt was given back, destroyed.
    expect(db.released.length).toBeGreaterThanOrEqual(2)
    expect(db.released.every((error) => error instanceof Error)).toBe(true)
  })

  it('keeps the last complete directory when a periodic full read fails', async () => {
    await directory.start()
    db.failReads = true
    await vi.advanceTimersByTimeAsync(DIRECTORY_FULL_RELOAD_MS * 1.1 + 2_000)
    expect(directory.snapshot().reads.failed).toBeGreaterThan(0)
    expect(directory.snapshot()).toMatchObject({ state: 'confirmed', landscapes: 2 })
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
  })

  it('follows a repoint, a merge and a deletion as soon as the commit is notified', async () => {
    await directory.start()
    db.commit('L1', { current: 'V2', active: ['V2'] })
    // Evicted at once: nothing between the notification and the re-read can
    // be served the old default.
    const during = directory.resolve(key('L1'))
    expect(during).toBeInstanceOf(Promise)
    expect(await during).toEqual(key('L1', 'V2'))
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    expect(await directory.resolve(key('L1', 'V1'))).toBeNull()
    db.commit('L2', null)
    await flush()
    expect(await directory.resolve(key('L2'))).toBeNull()
  })

  it('shares one read between concurrent misses and never remembers a null', async () => {
    await directory.start()
    const answers = await Promise.all(Array.from({ length: 50 }, () => directory.resolve(key('new'))))
    expect(answers.every((answer) => answer === null)).toBe(true)
    expect(db.targeted).toEqual([['new']])
    expect(directory.snapshot().misses.absent).toBe(50)
    // Its NOTIFY has not arrived (and never does here): absent is unknown.
    db.catalogue.set('new', { current: 'N1', active: ['N1'] })
    expect(await directory.resolve(key('new'))).toEqual(key('new', 'N1'))
    expect(directory.resolve(key('new'))).toEqual(key('new', 'N1'))
  })

  it('runs one targeted statement at a time, whatever the number of unknown keys', async () => {
    await directory.start()
    const held = db.holdNextRead()
    const first = directory.resolve(key('a'))
    await flush()
    const rest = Array.from({ length: 200 }, (_, index) => directory.resolve(key(`b${index}`)))
    await flush()
    expect(db.targeted).toHaveLength(1)
    held.open()
    await Promise.all([first, ...rest])
    expect(db.targeted).toHaveLength(2)
  })

  it('does not publish a targeted read issued before an invalidation', async () => {
    await directory.start()
    db.commit('L1', { current: 'V2', active: ['V1', 'V2'] })
    const held = db.holdNextRead()
    await flush()
    expect(db.targeted).toHaveLength(1)
    // The held read saw V2; the catalogue moves on before it answers.
    db.commit('L1', { current: 'V1', active: ['V1'] })
    held.open()
    await flush()
    expect(db.targeted).toHaveLength(2)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
    expect(await directory.resolve(key('L1', 'V2'))).toBeNull()
  })

  it('does not join a waiter that arrives after an invalidation to the older read', async () => {
    await directory.start()
    db.commit('L1', { current: 'V2', active: ['V1', 'V2'] })
    const held = db.holdNextRead()
    await flush()
    db.commit('L1', { current: 'V1', active: ['V1'] })
    const after = directory.resolve(key('L1'))
    held.open()
    expect(await after).toEqual(key('L1', 'V1'))
  })

  it('does not let a full read issued before an invalidation overwrite it', async () => {
    const held = db.holdNextRead()
    const starting = directory.start()
    await flush()
    expect(db.full).toBe(1)
    db.commit('L1', { current: 'V2', active: ['V2'] })
    held.open()
    await starting
    await flush()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    expect(directory.resolve(key('L2'))).toEqual(key('L2', 'W1'))
  })

  it('treats an unreadable or landscape-less notification as a change of everything', async () => {
    await directory.start()
    for (const payload of ['not json', '"text"', JSON.stringify({ schema: 'app', landscapeId: null })]) {
      const before = db.full
      db.catalogue.set('L1', { current: payload, active: [payload] })
      db.notify(payload)
      await flush()
      expect(db.full).toBe(before + 1)
      expect(directory.resolve(key('L1'))).toEqual(key('L1', payload))
    }
    const before = db.full
    db.notify(JSON.stringify({ schema: 'another', landscapeId: 'L1' }))
    await flush()
    expect([db.full, db.targeted.length]).toEqual([before, 0])
  })

  it('reads again when a change of everything lands during a full read', async () => {
    const held = db.holdNextRead()
    const starting = directory.start()
    await flush()
    db.catalogue.set('L1', { current: 'V2', active: ['V2'] })
    db.notify('not json')
    held.open()
    await starting
    expect(db.full).toBe(2)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('stays confirmed for as long as heartbeats come back, without reading anything', async () => {
    await directory.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(db.heartbeats).toBe(60)
    expect(directory.snapshot()).toMatchObject({ state: 'confirmed', reads: { full: 1, targeted: 0 } })
    expect(directory.snapshot().confirmationAgeMs).toBeLessThanOrEqual(DIRECTORY_HEARTBEAT_MS)
  })

  it('stops serving an alias once heartbeats stop coming back, and replaces the silent listener', async () => {
    await directory.start()
    db.deliver = false
    // Committed, and never notified: the half-open LISTEN.
    db.catalogue.set('L1', { current: 'V2', active: ['V1', 'V2'] })
    expect(directory.resolve(key('L1')), 'the stale answer the bound is about').toEqual(key('L1', 'V1'))
    const losses = () => directory.snapshot().listenerLosses
    await vi.advanceTimersByTimeAsync(2_999)
    expect(losses()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    // Third unreceived heartbeat: a new client listens and reads everything.
    expect(losses()).toBe(1)
    expect(db.released).toHaveLength(1)
    expect(db.released[0]?.message).toContain('missed 3 heartbeats')
    await flush()
    expect(await directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('asks PostgreSQL for an alias past its bound, and still serves a concrete version', async () => {
    await directory.start()
    db.down = true
    await vi.advanceTimersByTimeAsync(DIRECTORY_CURRENT_MAX_AGE_MS + 1)
    expect(directory.snapshot().state).toBe('unconfirmed')
    expect(directory.resolve(key('L1', 'V1'))).toEqual(key('L1', 'V1'))
    const alias = directory.resolve(key('L1'))
    expect(alias).toBeInstanceOf(Promise)
    await expect(alias).rejects.toThrow('ECONNREFUSED')
    expect(directory.snapshot().misses).toEqual({ absent: 0, unconfirmed: 1 })
    await vi.advanceTimersByTimeAsync(DIRECTORY_CONCRETE_MAX_AGE_MS)
    await expect(directory.resolve(key('L1', 'V1'))).rejects.toThrow('ECONNREFUSED')
    // PostgreSQL returning is enough; the entries were kept.
    db.down = false
    await vi.advanceTimersByTimeAsync(2_000)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
  })

  it('does not blame the listener for heartbeats PostgreSQL never took', async () => {
    await directory.start()
    db.down = true
    await vi.advanceTimersByTimeAsync(20_000)
    expect(directory.snapshot().listenerLosses).toBe(0)
    expect(db.released).toHaveLength(0)
  })

  it('does not let a heartbeat on a new listener confirm entries read for the old one', async () => {
    await directory.start()
    const [client] = db.listeners
    // Lost between the two listeners: neither received this commit.
    db.catalogue.set('L1', { current: 'V2', active: ['V2'] })
    const held = db.holdNextRead()
    client!.emit('error', new Error('reset'))
    await vi.advanceTimersByTimeAsync(DIRECTORY_CURRENT_MAX_AGE_MS + 1_000)
    expect(directory.snapshot().state).toBe('unconfirmed')
    held.open()
    // The read began four seconds ago, so it confirms nothing newer; the next
    // heartbeat does.
    await vi.advanceTimersByTimeAsync(DIRECTORY_HEARTBEAT_MS)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    expect(db.released).toHaveLength(1)
  })

  it('does not let a targeted read from before a reconnect replace the full read that followed', async () => {
    await directory.start()
    const [client] = db.listeners
    db.commit('L1', { current: 'V1', active: ['V1', 'V2'] })
    const held = db.holdNextRead()
    await flush()
    expect(db.targeted).toHaveLength(1)
    // The listener dies, and THEN the default moves: nobody is notified, and
    // only the reconnect's full read sees it.
    db.listeners.clear()
    db.catalogue.set('L1', { current: 'V2', active: ['V1', 'V2'] })
    client!.emit('error', new Error('reset'))
    await flush()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    held.open()
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(directory.snapshot().state).toBe('confirmed')
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('retries a failed reload of everything once a second, not in a loop', async () => {
    await directory.start()
    db.failReads = true
    db.notify('not json')
    const before = db.full
    await vi.advanceTimersByTimeAsync(5_500)
    expect(db.full - before).toBeGreaterThanOrEqual(4)
    expect(db.full - before).toBeLessThanOrEqual(6)
    db.failReads = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
  })

  it('evicts and answers with the error when a targeted read fails, then asks again', async () => {
    await directory.start()
    db.failReads = true
    db.commit('L1', { current: 'V2', active: ['V2'] })
    await flush()
    expect(directory.snapshot().reads.failed).toBe(1)
    await expect(directory.resolve(key('L1'))).rejects.toThrow('read failed')
    db.failReads = false
    expect(await directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('joins its work on stop, releases the listener once and refuses afterwards', async () => {
    await directory.start()
    const held = db.holdNextRead()
    const running = directory.resolve(key('x'))
    await flush()
    const queued = Promise.resolve(directory.resolve(key('y')))
    const queuedOutcome = expect(queued).rejects.toThrow(WorkspaceDirectoryLoadingError)
    let stopped = false
    const stopping = directory.stop().then(() => { stopped = true })
    await flush()
    await queuedOutcome
    expect(stopped).toBe(false)
    held.open()
    await stopping
    expect(await running).toBeNull()
    expect(db.released).toHaveLength(1)
    expect(() => directory.resolve(key('L1'))).toThrow(WorkspaceDirectoryLoadingError)
    const beats = db.heartbeats
    await vi.advanceTimersByTimeAsync(10_000)
    expect(db.heartbeats).toBe(beats)
  })

  // Chosen by the executing QA lens.
  it('never serves a targeted read older than an invalidation, even until the next read ends', async () => {
    await directory.start()
    db.commit('L1', { current: 'V2', active: ['V1', 'V2'] })
    const first = db.holdNextRead()
    await flush()
    db.commit('L1', { current: 'V1', active: ['V1'] })
    const second = db.holdNextRead()
    first.open()
    await flush()
    expect(directory.resolve(key('L1'))).toBeInstanceOf(Promise)
    second.open()
    await flush()
  })

  it('a failed second read leaves no older answer behind', async () => {
    await directory.start()
    db.commit('L1', { current: 'V2', active: ['V1', 'V2'] })
    const first = db.holdNextRead()
    await flush()
    db.failReads = true
    db.commit('L1', { current: 'V1', active: ['V1'] })
    first.open()
    await flush()
    await vi.advanceTimersByTimeAsync(60_000)
    const answer = directory.resolve(key('L1'))
    expect(answer).toBeInstanceOf(Promise)
    await expect(answer).rejects.toThrow('read failed')
  })

  it('does not publish a full read older than a change of everything', async () => {
    const first = db.holdNextRead()
    const starting = directory.start()
    await flush()
    db.notify('not json')
    const second = db.holdNextRead()
    first.open()
    await flush()
    expect(directory.loaded).toBe(false)
    second.open()
    await starting
  })

  it('keeps a newer targeted publication when the older full read ends', async () => {
    await directory.start()
    const full = db.holdNextRead()
    await vi.advanceTimersByTimeAsync(DIRECTORY_FULL_RELOAD_MS * 1.1 + 1_000)
    expect(db.full).toBe(2)
    db.commit('L1', { current: 'V2', active: ['V2'] })
    await flush()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    full.open()
    await flush()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('another router heartbeat does not confirm this one', async () => {
    await directory.start()
    db.deliver = false
    await vi.advanceTimersByTimeAsync(1_500)
    db.deliver = true
    db.notify(JSON.stringify({ schema: 'app', heartbeat: 'another', sequence: 1 }))
    expect(directory.snapshot().confirmationAgeMs).toBe(1_500)
  })

  it('a connection that ends without an error is replaced', async () => {
    await directory.start()
    const [client] = db.listeners
    client!.emit('end')
    await flush()
    expect(directory.snapshot().listenerLosses).toBe(1)
    expect(db.listeners.size).toBe(1)
  })

  it('a checkout that ends after stop gives its client back', async () => {
    const connect = db.connect.bind(db)
    const held = gate()
    db.connect = async () => { await held.promise; return connect() }
    const starting = directory.start()
    const stopping = directory.stop()
    held.open()
    await Promise.all([starting, stopping])
    expect(db.released).toHaveLength(1)
  })

  it('a waiter does not join a read older than a change of everything', async () => {
    await directory.start()
    const held = db.holdNextRead()
    void directory.resolve(key('x'))
    await flush()
    db.catalogue.set('x', { current: 'X1', active: ['X1'] })
    db.notify('not json')
    const after = directory.resolve(key('x'))
    held.open()
    expect(await after).toEqual(key('x', 'X1'))
  })

  it('a failing periodic read waits for the next period', async () => {
    await directory.start()
    db.failReads = true
    await vi.advanceTimersByTimeAsync(DIRECTORY_FULL_RELOAD_MS * 1.1 + 30_000)
    expect(db.full).toBeLessThanOrEqual(2)
  })

  it('connection attempts back off', async () => {
    db.down = true
    const connect = vi.spyOn(db, 'connect')
    await directory.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connect.mock.calls.length).toBeLessThan(20)
  })

  it('a new client is judged on its own heartbeats', async () => {
    await directory.start()
    db.deliver = false
    await vi.advanceTimersByTimeAsync(5_000)
    expect(directory.snapshot().listenerLosses).toBe(1)
  })

  it('counts active versions after a targeted publication', async () => {
    await directory.start()
    db.commit('L1', { current: 'V1', active: ['V1'] })
    await flush()
    db.catalogue.set('L1', { current: 'V1', active: ['V1', 'V2', 'V3'] })
    db.commit('L1', { current: 'V1', active: ['V1', 'V2', 'V3'] })
    await flush()
    expect(directory.snapshot().activeVersions).toBe(4) // three here, one in L2
  })

  it('a key that misses right after its commit is not answered by the read that predates it', async () => {
    await directory.start()
    // The landscape row is committed and notified; its read is running.
    db.commit('L4', { current: 'N1', active: [] })
    const held = db.holdNextRead()
    await flush()
    // The version is committed, its notification is still on the wire.
    db.catalogue.set('L4', { current: 'N1', active: ['N1'] })
    const answer = directory.resolve(key('L4'))
    held.open()
    await expect(answer).resolves.toEqual(key('L4', 'N1'))
  })

  it('a targeted read older than a change of everything does not overwrite the newer full read', async () => {
    await directory.start()
    const held = db.holdNextRead()
    void directory.resolve(key('L1', 'unknown'))
    await flush()
    db.catalogue.set('L1', { current: 'V2', active: ['V2'] })
    db.notify('not json')
    await flush()
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    held.open()
    await flush()
    expect(await directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
  })

  it('a heartbeat received late confirms its send time', async () => {
    await directory.start()
    const payloads: string[] = []
    const notify = db.notify.bind(db)
    db.notify = (payload) => { payloads.push(payload) }
    await vi.advanceTimersByTimeAsync(1_900)
    notify(payloads[0]!)
    expect(directory.snapshot().confirmationAgeMs).toBe(900)
  })

  it('a slow full read confirms its start, not its end', async () => {
    const held = db.holdNextRead()
    const starting = directory.start()
    await vi.advanceTimersByTimeAsync(2_500)
    held.open()
    await starting
    expect(directory.snapshot().confirmationAgeMs).toBe(2_500)
  })

  it('heartbeats that come back clear the count', async () => {
    await directory.start()
    for (let round = 0; round < 4; round += 1) {
      db.deliver = false
      await vi.advanceTimersByTimeAsync(1_000)
      db.deliver = true
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(directory.snapshot().listenerLosses).toBe(0)
  })

  it('does not publish a targeted read older than a change of everything while the full read runs', async () => {
    await directory.start()
    const targeted = db.holdNextRead()
    void directory.resolve(key('L1', 'unknown'))
    await flush()
    db.catalogue.set('L1', { current: 'V2', active: ['V2'] })
    const full = db.holdNextRead()
    db.notify('not json')
    await flush()
    targeted.open()
    await flush()
    const answer = directory.resolve(key('L1'))
    expect(answer).toBeInstanceOf(Promise)
    full.open()
    await expect(answer).resolves.toEqual(key('L1', 'V2'))
  })

  it('answers the parent of an active draft from memory, and null for anything it does not hold', async () => {
    db.catalogue.set('L1', { current: 'V1', active: ['V1', 'D1', 'D2'], parents: { D1: 'V1', D2: 'V0' } })
    expect(() => directory.draftParent('L1', 'D1')).toThrow(WorkspaceDirectoryLoadingError)
    await directory.start()
    expect(directory.draftParent('L1', 'D1')).toBe('V1')
    // The parent is not filtered: whether it can be placed is resolve()'s answer.
    expect(directory.draftParent('L1', 'D2')).toBe('V0')
    // Unknown, never "no parent": a version, another landscape's draft, a name nobody has.
    for (const [landscape, draft] of [['L1', 'V1'], ['L2', 'D1'], ['L1', 'nope'], ['nope', 'D1'], ['L1', '__proto__'], ['L1', 'constructor']]) {
      expect(directory.draftParent(landscape!, draft!)).toBeNull()
    }
    expect(db.targeted).toEqual([])
  })

  it('forgets a draft with its landscape, and learns a new one from the re-read', async () => {
    db.catalogue.set('L1', { current: 'V1', active: ['V1', 'D1'], parents: { D1: 'V1' } })
    await directory.start()
    const held = db.holdNextRead()
    db.commit('L1', { current: 'V1', active: ['V1', 'D2'], parents: { D2: 'V1' } })
    expect(directory.draftParent('L1', 'D1')).toBeNull()
    await flush()
    held.open()
    await flush()
    expect(directory.draftParent('L1', 'D1')).toBeNull()
    expect(directory.draftParent('L1', 'D2')).toBe('V1')
    await directory.stop()
    expect(() => directory.draftParent('L1', 'D2')).toThrow(WorkspaceDirectoryLoadingError)
  })

  it('takes an unusable parent for an unknown one, and still loads everything else', async () => {
    db.catalogue.set('L1', { current: 'V1', active: ['V1', 'D1', 'D2'], parents: { D1: '', D2: 'V1' } })
    await directory.start()
    expect(directory.loaded).toBe(true)
    expect(directory.draftParent('L1', 'D1')).toBeNull()
    expect(directory.draftParent('L1', 'D2')).toBe('V1')
    expect(directory.resolve(key('L1', 'D1'))).toEqual(key('L1', 'D1'))
  })

  it('re-reads one landscape on demand and publishes it, whatever the age of the entry', async () => {
    await directory.start()
    // A repoint whose NOTIFY never arrived: the entry looks fresh and is wrong.
    db.catalogue.set('L1', { current: 'V2', active: ['V1', 'V2'] })
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V1'))
    await directory.reread('L1')
    expect(db.targeted).toEqual([['L1']])
    expect(directory.resolve(key('L1'))).toEqual(key('L1', 'V2'))
    db.failReads = true
    await expect(directory.reread('L1')).rejects.toThrow('read failed')
    await directory.stop()
    await expect(directory.reread('L1')).rejects.toThrow(WorkspaceDirectoryLoadingError)
  })

  it('refuses a pool that its LISTEN checkout would exhaust', () => {
    expect(() => new WorkspaceDirectory({ db: { options: { max: 1 } } as never, onError })).toThrow('at least 2')
  })
})
