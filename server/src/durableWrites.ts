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

import { AsyncLocalStorage } from 'node:async_hooks'
import * as A from '@automerge/automerge'
import type { ChangeFn, ChangeOptions, Doc } from '@automerge/automerge'
import type { DocHandle, DocumentId, Repo } from '@automerge/automerge-repo'
import { holdsHeads } from './automergeHeads.js'
import { findReadyDocument, syncedHandle } from './automergeRepoCompat.js'
import type { SealedRepo } from './rbac/sealedRepo.js'

/**
 * A server write is answered "done" only once it is stored.
 *
 * `handle.change` moves memory; the Repo stores it later, and storage can still
 * refuse it (the cell lost the workspace). `repo.flush(ids)` alone is not proof
 * either: it skips a document that left the cache, and one read back from
 * storage has nothing to save. So a write is recorded with the heads it
 * produced (`changeNoted`), and confirmed against those heads
 * (`confirmWrites`): the document that held the change was still the cached one
 * once its save succeeded, or what is stored contains the heads.
 */

/** Longest wait for a confirmation. Below the 15 s default lease and the 45 s
 * deadline of a routed write, so the caller gets this answer, not a cut. */
export const WRITE_CONFIRMATION_TIMEOUT_MS = 10_000

type AnyHandle = DocHandle<unknown>
type Changeable<T> = Pick<DocHandle<T>, 'change'>

/** Asked before each change; throws to stop there. `changed`: the operation has
 * already changed something. For the lease: the operation awaits reads between
 * its admission and its changes, and a change made after the lease is gone is
 * refused by storage yet stays in memory. */
export type BeforeChange = (changed: boolean) => void

/** What one operation changed: for each handle, the heads after its last change. */
export class WriteLedger {
  private readonly heads = new Map<AnyHandle, A.Heads>()
  private open = true
  /** Something was changed, whether or not it is stored. */
  changed = false

  constructor(private readonly parent?: WriteLedger, private readonly beforeChange?: BeforeChange) {}

  /** Throws when the operation may not write any more. */
  assertMayChange(): void {
    this.parent?.assertMayChange()
    if (this.open) this.beforeChange?.(this.changed)
  }

  note(handle: AnyHandle, moved: boolean): void {
    this.parent?.note(handle, moved)
    if (!this.open) return
    if (moved) this.changed = true
    this.heads.set(handle, A.getHeads(handle.doc() as Doc<unknown>))
  }

  /** A change already stored: nothing to confirm, but the operation did write. */
  noteStored(): void {
    this.parent?.noteStored()
    if (this.open) this.changed = true
  }

  entries(): Array<readonly [AnyHandle, A.Heads]> {
    return [...this.heads]
  }

  /** Whatever the operation left running (a timer keeps its async context) must
   * not hold these documents, nor add to an answer already given. */
  close(): void {
    this.open = false
    this.heads.clear()
  }
}

const ledgers = new AsyncLocalStorage<WriteLedger>()

/** For what an operation creates before its first change: a document stored for
 * nothing. Throws when the operation may not write any more. */
export function assertMayChange(): void {
  ledgers.getStore()?.assertMayChange()
}

/** `handle.change`, recorded in the ledger of the running operation, if any. A
 * change that alters nothing is recorded too: the value it found may not be
 * stored yet. */
export function changeNoted<T>(handle: Changeable<T>, change: ChangeFn<T>, options?: ChangeOptions<T>): void {
  const ledger = ledgers.getStore()
  if (!ledger) {
    handle.change(change, options)
    return
  }
  ledger.assertMayChange()
  const noted = handle as unknown as AnyHandle
  const before = A.getHeads(noted.doc() as Doc<unknown>)
  handle.change(change, options)
  ledger.note(noted, !sameHeads(before, A.getHeads(noted.doc() as Doc<unknown>)))
}

function sameHeads(left: A.Heads, right: A.Heads): boolean {
  return left.length === right.length && left.every((head) => right.includes(head))
}

/** What a caller that named its operation is told to do. */
export const REPEAT_OPERATION = 'Repeat the same call with the same operationId: it finishes what is missing and does nothing twice.'

/** The write is not known to be stored. It may be, now or later: the change
 * stays in memory and connected browsers already have it. */
export class UnconfirmedWriteError extends Error {
  readonly code = 'write-not-confirmed'
  /** The call named its operation (`operationId`): repeating it does nothing twice. */
  repeatable = false
  constructor(
    /** `refused`: a save failed. `lost`: the document was dropped with the
     * change in it. `timeout`: no answer from storage in time. */
    readonly reason: 'refused' | 'lost' | 'timeout',
    readonly documentIds: readonly string[],
    options?: { cause?: unknown },
  ) {
    super('The write could not be confirmed as saved. It may still appear: read the workspace before trying again.', options)
    this.name = 'UnconfirmedWriteError'
  }
}

/** The operation failed after it had changed something. `cause` is its error. */
export class PartialWriteError extends Error {
  readonly code = 'partial-write'
  /** As on `UnconfirmedWriteError`. */
  repeatable = false
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`${reason} (part of the operation was already applied: read the workspace before trying again)`, { cause })
    this.name = 'PartialWriteError'
  }
}

function storageOf(repo: SealedRepo): Repo['storageSubsystem'] {
  return (repo as SealedRepo & Pick<Repo, 'storageSubsystem'>).storageSubsystem
}

/** Whether what this process last stored of the document contains `heads`.
 * False means "not known", never "not stored". */
function storedHolds(repo: SealedRepo, handle: AnyHandle, heads: readonly string[]): boolean {
  const stored = storageOf(repo)?.storedHeads(handle.documentId)
  if (!stored?.length || handle.state !== 'ready') return false
  if (heads.every((head) => stored.includes(head))) return true
  const doc = handle.doc() as Doc<unknown>
  if (!holdsHeads(doc, stored) || !holdsHeads(doc, heads)) return false
  return !A.getChangesMetaSince(doc, stored).some(({ hash }) => heads.includes(hash))
}

interface SaveGroup { running: Promise<void> | null; next: Promise<void> | null }
const groups = new WeakMap<SealedRepo, Map<DocumentId, SaveGroup>>()

/**
 * Save the document as it is now, sharing saves: at most one flush running and
 * one waiting per document. A change made while a flush runs is not in it, so
 * its caller waits for the next one. Everybody waiting for a flush gets its
 * failure. One flush per call would make each wait for all the others: at 80
 * writes a second and 25 ms a save, no caller was answered before the burst ended.
 */
function saveGrouped(repo: SealedRepo, documentId: DocumentId): Promise<void> {
  let byDocument = groups.get(repo)
  if (!byDocument) groups.set(repo, byDocument = new Map())
  let group = byDocument.get(documentId)
  if (!group) byDocument.set(documentId, group = { running: null, next: null })
  const { running, next } = group
  if (next) return next
  const start = (): Promise<void> => {
    group.next = null
    // Synchronous up to the save itself: nothing can drop the document between.
    const run = (async () => { await repo.flush([documentId]) })()
    group.running = run
    const settled = (): void => {
      group.running = null
      if (!group.next) byDocument.delete(documentId)
    }
    run.then(settled, settled)
    return run
  }
  if (!running) return start()
  group.next = running.then(start, start)
  return group.next
}

/** Store what `handle` holds. False: the handle left the cache first, so the
 * save may have skipped it. Rejects when the save fails. */
export async function storeHeads(repo: SealedRepo, handle: AnyHandle, heads: readonly string[]): Promise<boolean> {
  if (storedHolds(repo, handle, heads)) return true
  try {
    await saveGrouped(repo, handle.documentId)
  } catch (error) {
    // The failure may be another save's, of a later change.
    if (storedHolds(repo, handle, heads)) return true
    throw error
  }
  // A query made again after a removal has a new handle, so the same handle
  // was there all along and the flush saw it.
  return syncedHandle(repo, handle.documentId) === handle || storedHolds(repo, handle, heads)
}

async function confirmOne(repo: SealedRepo, handle: AnyHandle, heads: readonly string[]): Promise<void> {
  const { documentId } = handle
  try {
    if (await storeHeads(repo, handle, heads)) return
    // Dropped from the cache. Its own delayed save may have landed before.
    const current = await findReadyDocument<unknown>(repo, handle.url)
    if (holdsHeads(current.doc() as Doc<unknown>, heads) && await storeHeads(repo, current, heads)) return
  } catch (error) {
    throw new UnconfirmedWriteError('refused', [documentId], { cause: error })
  }
  throw new UnconfirmedWriteError('lost', [documentId])
}

/** Resolves once every recorded change is stored; otherwise throws
 * `UnconfirmedWriteError`. Giving up cancels nothing: the saves go on. */
export async function confirmWrites(
  repo: SealedRepo,
  ledger: WriteLedger,
  /** Null: no bound, for a job nobody waits on over HTTP. */
  timeoutMs: number | null = WRITE_CONFIRMATION_TIMEOUT_MS,
): Promise<void> {
  const entries = ledger.entries()
  const confirmed = Promise.all(entries.map(([handle, heads]) => confirmOne(repo, handle, heads)))
  if (timeoutMs === null) {
    await confirmed
    return
  }
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const missing = entries.filter(([handle, heads]) => !storedHolds(repo, handle, heads))
      reject(new UnconfirmedWriteError('timeout', missing.map(([handle]) => handle.documentId)))
    }, timeoutMs)
  })
  try {
    await Promise.race([confirmed, expired])
  } finally {
    clearTimeout(timer)
  }
}

/** Run `body` with a ledger of its own; `confirm` waits for what it changed so far. */
export async function withWriteLedger<T>(
  repo: SealedRepo,
  body: (confirm: () => Promise<void>) => Promise<T>,
  timeoutMs?: number | null,
  beforeChange?: BeforeChange,
): Promise<T> {
  const ledger = new WriteLedger(ledgers.getStore(), beforeChange)
  try {
    return await ledgers.run(ledger, () => body(() => confirmWrites(repo, ledger, timeoutMs)))
  } finally {
    ledger.close()
  }
}

export interface ConfirmedRunOptions {
  timeoutMs?: number
  beforeChange?: BeforeChange
}

/** Run `body`, and return its result only once everything it changed is stored. */
export async function runConfirmed<T>(
  repo: SealedRepo, body: () => Promise<T>, { timeoutMs, beforeChange }: ConfirmedRunOptions = {},
): Promise<T> {
  const ledger = new WriteLedger(ledgers.getStore(), beforeChange)
  try {
    let result: T
    try {
      result = await ledgers.run(ledger, body)
    } catch (error) {
      // An operation inside this one already said it.
      if (error instanceof PartialWriteError || error instanceof UnconfirmedWriteError) throw error
      if (ledger.changed) throw new PartialWriteError(error)
      throw error
    }
    await confirmWrites(repo, ledger, timeoutMs)
    return result
  } finally {
    ledger.close()
  }
}

/**
 * Store a change BEFORE the live document has it, for the one change a refused
 * write must not leave behind: a registry named by the root. Kept in memory
 * after a refusal, it came back when the cell saved again, next to the registry
 * the other cell had made meanwhile. Rejects with nothing changed here.
 */
export async function changeStoredFirst<T>(repo: SealedRepo, handle: DocHandle<T>, change: ChangeFn<T>): Promise<void> {
  const storage = storageOf(repo)
  if (!storage) {
    changeNoted(handle, change)
    return
  }
  assertMayChange()
  const branch = A.change(A.clone(handle.doc() as Doc<T>), change)
  await storage.saveBranch(handle.documentId, branch as Doc<unknown>)
  ledgers.getStore()?.noteStored()
  // The document may have been read again while the save ran.
  const live = (syncedHandle(repo, handle.documentId) ?? handle) as DocHandle<T>
  live.update((doc) => A.merge(doc, branch))
}
