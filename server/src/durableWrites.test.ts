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

import { getHeads } from '@automerge/automerge'
import { Repo, type Chunk, type DocHandle, type StorageAdapterInterface, type StorageKey } from '@automerge/automerge-repo'
import { describe, expect, it, vi } from 'vitest'
import { acknowledgeDurableHeads } from './durableHeads.js'
import {
  changeNoted, changeStoredFirst, PartialWriteError, runConfirmed, UnconfirmedWriteError, withWriteLedger, WriteLedger,
} from './durableWrites.js'

type Value = { list: string[]; other?: string }

/** Every save waits for `gate()`; `held` false refuses it, as the fence does. */
class Storage implements StorageAdapterInterface {
  readonly entries = new Map<string, { key: StorageKey; data: Uint8Array }>()
  held = true
  saves = 0
  gate: () => Promise<void> = async () => {}
  async load(key: StorageKey) { return this.entries.get(key.join('/'))?.data.slice() }
  async save(key: StorageKey, data: Uint8Array) {
    this.saves += 1
    await this.gate()
    if (!this.held) throw new Error('refused by the fence')
    this.entries.set(key.join('/'), { key: [...key], data: data.slice() })
  }
  async remove(key: StorageKey) { this.entries.delete(key.join('/')) }
  async loadRange(prefix: StorageKey): Promise<Chunk[]> {
    return [...this.entries.values()].filter(({ key }) => prefix.every((part, i) => key[i] === part))
      .map(({ key, data }) => ({ key: [...key], data: data.slice() }))
  }
  async removeRange(prefix: StorageKey) {
    for (const [text, { key }] of this.entries) if (prefix.every((part, i) => key[i] === part)) this.entries.delete(text)
  }
}

async function open(saveDebounceRate = 60_000) {
  const storage = new Storage()
  const repo = new Repo({ storage, network: [], saveDebounceRate })
  const handle = repo.create<Value>({ list: ['a'] })
  await repo.flush()
  storage.saves = 0
  const stored = async () => (await new Repo({ storage, network: [] }).find<Value>(handle.url)).doc()
  const push = (value: string) => runConfirmed(repo, async () => { changeNoted(handle, (d) => { d.list.push(value) }) })
  return { storage, repo, handle, stored, push }
}

/** Gates that open one save at a time, in the order the saves were asked. */
function gates(storage: Storage) {
  const waiting: Array<() => void> = []
  storage.gate = () => new Promise((resolve) => { waiting.push(resolve) })
  return { waiting, openNext: async () => { waiting.shift()!(); await settle() } }
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 10) })
function outcome(promise: Promise<unknown>) {
  const state: { value: string } = { value: 'waiting' }
  promise.then(() => { state.value = 'done' }, () => { state.value = 'refused' })
  return state
}

describe('a write is confirmed once it is stored', () => {
  it('returns the result after the save, not before', async () => {
    const { storage, handle, stored, repo } = await open()
    const { openNext } = gates(storage)
    const answer = runConfirmed(repo, async () => { changeNoted(handle, (d) => { d.list.push('b') }); return 'result' })
    const state = outcome(answer)
    await settle()
    expect(state.value).toBe('waiting')
    await openNext()
    await expect(answer).resolves.toBe('result')
    expect((await stored()).list).toEqual(['a', 'b'])
  })

  it('an operation that changed nothing waits for nothing', async () => {
    const { storage, repo } = await open()
    gates(storage)
    await expect(runConfirmed(repo, async () => 1)).resolves.toBe(1)
    expect(storage.saves).toBe(0)
  })

  it('a change that alters nothing still waits for the value it found', async () => {
    const { storage, repo, handle } = await open()
    handle.change((d) => { d.other = 'not stored yet' })
    storage.held = false
    await expect(runConfirmed(repo, async () => { changeNoted(handle, () => {}) })).rejects.toBeInstanceOf(UnconfirmedWriteError)
  })

  it('a refused save is an error that keeps its cause, and claims nothing about what was written', async () => {
    const { storage, push } = await open()
    storage.held = false
    const error = await push('b').catch((e: unknown) => e) as UnconfirmedWriteError
    expect(error).toBeInstanceOf(UnconfirmedWriteError)
    expect(error.reason).toBe('refused')
    expect((error.cause as Error).message).toBe('refused by the fence')
    expect(error.message).toMatch(/may still appear/)
  })

  it('parallel operations have separate ledgers', async () => {
    const { storage, repo, handle } = await open()
    const second = repo.create<Value>({ list: [] })
    await repo.flush()
    const { waiting } = gates(storage)
    const write = outcome(runConfirmed(repo, async () => { changeNoted(handle, (d) => { d.list.push('b') }) }))
    const read = outcome(runConfirmed(repo, async () => { await settle(); return second.doc() }))
    await settle(); await settle()
    expect([write.value, read.value]).toEqual(['waiting', 'done'])
    while (waiting.length) { waiting.shift()!(); await settle() }
  })
})

describe('saves are shared', () => {
  it('a write that arrives while a flush runs is confirmed by the next one only', async () => {
    const { storage, push, stored } = await open()
    const { waiting, openNext } = gates(storage)
    const first = outcome(push('b'))
    await settle()
    const [second, third] = [outcome(push('c')), outcome(push('d'))]
    await settle()
    expect(waiting).toHaveLength(1)
    await openNext()
    expect([first.value, second.value, third.value]).toEqual(['done', 'waiting', 'waiting'])
    expect((await stored()).list).toEqual(['a', 'b'])
    expect(waiting).toHaveLength(1) // one flush for the two that waited
    await openNext()
    expect([second.value, third.value]).toEqual(['done', 'done'])
    expect((await stored()).list).toEqual(['a', 'b', 'c', 'd'])
    expect(storage.saves).toBe(2)
  })

  it('a failed flush reaches every caller that waited for it, and the next one starts', async () => {
    const { storage, push, stored } = await open()
    const { openNext } = gates(storage)
    const running = outcome(push('b'))
    await settle()
    const joined = [outcome(push('c')), outcome(push('d')), outcome(push('e'))]
    await openNext()
    expect(running.value).toBe('done')
    storage.held = false
    await openNext()
    expect(joined.map(({ value }) => value)).toEqual(['refused', 'refused', 'refused'])
    storage.held = true
    const after = outcome(push('f'))
    await settle()
    await openNext()
    expect(after.value).toBe('done')
    // What was refused is stored with the next change: it was only in memory.
    expect((await stored()).list).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })

  it('a failed flush does not fail those that wait for the next one', async () => {
    const { storage, push, stored } = await open()
    const { openNext } = gates(storage)
    const running = outcome(push('b'))
    await settle()
    const joined = outcome(push('c'))
    storage.held = false
    await openNext()
    expect([running.value, joined.value]).toEqual(['refused', 'waiting'])
    storage.held = true
    await openNext()
    expect(joined.value).toBe('done')
    expect((await stored()).list).toEqual(['a', 'b', 'c'])
  })

  it('80 writes at once cost two saves at most', async () => {
    const { storage, push, stored } = await open()
    storage.gate = settle as () => Promise<void>
    await Promise.all(Array.from({ length: 80 }, (_, i) => push(`w${i}`)))
    expect((await stored()).list).toHaveLength(81)
    expect(storage.saves).toBeLessThanOrEqual(2)
  })
})

describe('what is already stored', () => {
  const workspace = { landscapeId: 'l', versionId: 'v' }
  it('a browser acknowledgement does not wait for a slow write that came after', async () => {
    const { storage, repo, handle, push } = await open()
    const wanted = getHeads(handle.doc())
    const { waiting, openNext } = gates(storage)
    const slow = outcome(push('b'))
    await settle()
    expect(waiting).toHaveLength(1)
    const db = { query: vi.fn(async () => ({ rows: [{ document_id: handle.documentId }] })) }
    const ask = (heads: string[]) => acknowledgeDurableHeads(repo, db as never, workspace, [{ documentId: handle.documentId, heads }])
    await expect(Promise.race([ask(wanted), settle().then(settle)])).resolves.toEqual([{ documentId: handle.documentId, durable: true }])
    // Control: heads that are NOT stored wait.
    const pending = outcome(ask(getHeads(handle.doc())))
    await settle()
    expect([slow.value, pending.value]).toEqual(['waiting', 'waiting'])
    await openNext()
    while (waiting.length) await openNext()
    expect([slow.value, pending.value]).toEqual(['done', 'done'])
  })
})

describe('a document dropped from the cache', () => {
  const drop = async (repo: Repo, handle: DocHandle<Value>) => {
    handle.removeAllListeners('heads-changed')
    await repo.removeFromCache(handle.documentId)
  }
  it('with the change only in it: refused, although a flush succeeds', async () => {
    const { repo, handle, stored } = await open()
    const error = await runConfirmed(repo, async () => {
      changeNoted(handle, (d) => { d.list.push('b') })
      await drop(repo, handle)
    }).catch((e: unknown) => e) as UnconfirmedWriteError
    expect(error).toBeInstanceOf(UnconfirmedWriteError)
    expect(error.reason).toBe('lost')
    expect((await stored()).list).toEqual(['a'])
    await expect(repo.flush([handle.documentId])).resolves.toBeUndefined()
  })
  it('after its change was stored: confirmed', async () => {
    const { repo, handle } = await open()
    await expect(runConfirmed(repo, async () => {
      changeNoted(handle, (d) => { d.list.push('b') })
      await repo.flush([handle.documentId])
      await drop(repo, handle)
    })).resolves.toBeUndefined()
  })
})

describe('an operation that fails half-way', () => {
  it('says that part of it was applied', async () => {
    const { repo, handle } = await open()
    const cause = new Error('unknown element "Shop"')
    const error = await runConfirmed(repo, async () => {
      changeNoted(handle, (d) => { d.list.push('b') })
      throw cause
    }).catch((e: unknown) => e) as PartialWriteError
    expect(error).toBeInstanceOf(PartialWriteError)
    expect(error.cause).toBe(cause)
    expect(error.message).toMatch(/unknown element "Shop".*already applied/)
  })
  it('keeps its own error when it had changed nothing', async () => {
    const { repo, handle } = await open()
    const cause = new Error('not found')
    await expect(runConfirmed(repo, async () => { changeNoted(handle, () => {}); throw cause })).rejects.toBe(cause)
  })
  it('is said once, by the innermost operation', async () => {
    const { repo, handle } = await open()
    const cause = new Error('no such element')
    const error = await runConfirmed(repo, () => runConfirmed(repo, async () => {
      changeNoted(handle, (d) => { d.list.push('b') })
      throw cause
    })).catch((reason: unknown) => reason)
    expect(error).toMatchObject({ name: 'PartialWriteError', cause })
  })

  it('an inner operation counts for the outer one', async () => {
    const { repo, handle } = await open()
    await expect(runConfirmed(repo, async () => {
      await withWriteLedger(repo, async (confirm) => { changeNoted(handle, (d) => { d.list.push('b') }); await confirm() })
      throw new Error('later')
    })).rejects.toBeInstanceOf(PartialWriteError)
  })
})

describe('what an inner operation confirmed', () => {
  it('costs the outer one nothing more, even with the document dropped and storage down since', async () => {
    const { storage, repo, handle, stored } = await open()
    await expect(runConfirmed(repo, async () => {
      await withWriteLedger(repo, async (confirm) => { changeNoted(handle, (d) => { d.list.push('b') }); await confirm() })
      await repo.removeFromCache(handle.documentId)
      storage.loadRange = async () => { throw new Error('storage is down') }
      return 'done'
    })).resolves.toBe('done')
    delete (storage as { loadRange?: unknown }).loadRange
    expect((await stored()).list).toEqual(['a', 'b'])
  })
  it('does not cover what the outer one changed before or after', async () => {
    const { repo, handle, stored } = await open()
    await runConfirmed(repo, async () => {
      await withWriteLedger(repo, async (confirm) => {
        changeNoted(handle, (d) => { d.list.push('b') })
        const confirming = confirm()
        changeNoted(handle, (d) => { d.list.push('c') })
        await confirming
      })
    })
    expect((await stored()).list).toEqual(['a', 'b', 'c'])
  })
})

describe('a lease that goes away while the operation reads', () => {
  const lost = new Error('lease lost')
  const guarded = (repo: Repo, held: () => boolean, body: () => Promise<void>) =>
    runConfirmed(repo, body, { beforeChange: () => { if (!held()) throw lost } })
  it('before the first change: nothing is touched, and the error is the lease\'s own', async () => {
    const { repo, handle } = await open()
    let held = true
    await expect(guarded(repo, () => held, async () => {
      await settle()
      held = false
      changeNoted(handle, (d) => { d.list.push('b') })
    })).rejects.toBe(lost)
    await expect(guarded(repo, () => held, () => changeStoredFirst(repo, handle, (d) => { d.list.push('c') }))).rejects.toBe(lost)
    expect(handle.doc().list).toEqual(['a'])
  })
  it('between two changes: the second is not made, and the answer says part was applied', async () => {
    const { repo, handle } = await open()
    let held = true
    await expect(guarded(repo, () => held, async () => {
      changeNoted(handle, (d) => { d.list.push('b') })
      held = false
      await withWriteLedger(repo, async () => { changeNoted(handle, (d) => { d.list.push('c') }) })
    })).rejects.toMatchObject({ name: 'PartialWriteError', cause: lost })
    expect(handle.doc().list).toEqual(['a', 'b'])
  })
})

describe('storage that does not answer', () => {
  it('the caller is told the outcome is unknown; the save goes on and nothing is kept', async () => {
    const { storage, repo, handle, stored } = await open()
    const { waiting, openNext } = gates(storage)
    const error = await runConfirmed(repo, async () => { changeNoted(handle, (d) => { d.list.push('b') }) }, { timeoutMs: 30 })
      .catch((e: unknown) => e) as UnconfirmedWriteError
    expect([error.reason, error.documentIds]).toEqual(['timeout', [handle.documentId]])
    await openNext()
    expect((await stored()).list).toEqual(['a', 'b'])
    // Nothing is left waiting: the next write starts its own save at once.
    const next = outcome(runConfirmed(repo, async () => { changeNoted(handle, (d) => { d.list.push('c') }) }))
    await settle()
    expect(waiting).toHaveLength(1)
    await openNext()
    expect(next.value).toBe('done')
  })
  it('a caller that stopped listening leaves no timer behind', async () => {
    const { storage, push } = await open()
    const { openNext } = gates(storage)
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    void push('b')
    await settle()
    const before = cleared.mock.calls.length
    await openNext()
    expect(cleared.mock.calls.length).toBe(before + 1)
    cleared.mockRestore()
  })
  it('work left running after the answer records nothing any more', async () => {
    const { repo, handle } = await open()
    let late!: Promise<void>
    await runConfirmed(repo, async () => {
      late = settle().then(() => { changeNoted(handle, (d) => { d.list.push('late') }) })
    })
    await late
    expect(handle.doc().list).toEqual(['a', 'late'])
    const ledger = new WriteLedger()
    ledger.note(handle as never, true)
    expect(ledger.entries()).toHaveLength(1)
    ledger.close()
    ledger.note(handle as never, true)
    expect(ledger.entries()).toEqual([])
  })
})

describe('a change stored first', () => {
  const name = (handle: DocHandle<Value>, repo: Repo, value: string) => changeStoredFirst(repo, handle, (d) => { d.list.push(value) })
  it('refused: neither memory nor storage has it, and it never comes back', async () => {
    const { storage, repo, handle, stored, push } = await open()
    storage.held = false
    await expect(name(handle, repo, 'refused')).rejects.toThrow('refused by the fence')
    expect(handle.doc().list).toEqual(['a'])
    storage.held = true
    await push('b')
    expect((await stored()).list).toEqual(['a', 'b'])
  })
  it('accepted: both have it, through the compactions that follow', async () => {
    const { repo, handle, stored, push, storage } = await open()
    await name(handle, repo, 'first')
    expect(handle.doc().list).toEqual(['a', 'first'])
    expect((await stored()).list).toEqual(['a', 'first'])
    for (let i = 0; i < 60; i += 1) await push(`w${i}`)
    expect((await stored()).list).toHaveLength(62)
    expect(storage.entries.size, 'compacted').toBeLessThan(40)
  })
  it('carries what the live document had not stored, so a cold reader can apply it', async () => {
    const { repo, handle, stored } = await open()
    handle.change((d) => { d.list.push('unsaved') })
    await name(handle, repo, 'first')
    expect((await stored()).list).toEqual(['a', 'unsaved', 'first'])
  })
  it('keeps a change made while it was being stored', async () => {
    const { storage, repo, handle, push, stored } = await open()
    const { waiting, openNext } = gates(storage)
    const naming = name(handle, repo, 'first')
    await settle()
    handle.change((d) => { d.other = 'meanwhile' })
    await openNext()
    await naming
    expect(handle.doc()).toMatchObject({ list: ['a', 'first'], other: 'meanwhile' })
    const saved = outcome(push('b'))
    await settle()
    while (waiting.length) await openNext()
    expect(saved.value).toBe('done')
    expect(await stored()).toMatchObject({ list: ['a', 'first', 'b'], other: 'meanwhile' })
  })
})
