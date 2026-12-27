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

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import { StaleSyncCellWriteError, StoragePoolExhaustedError } from '../../automergeStorageErrors.js'
import { PartialWriteError, runConfirmed, UnconfirmedWriteError } from '../../durableWrites.js'
import { holdEntities, newEntityId, type HeldCollection } from './modelOps.js'
import { OperationAlreadyPublishedError, type OperationKey } from './schema.js'
import { AiToolError, type AiToolCtx } from './toolContext.js'

/**
 * `operationId`, an optional name the caller gives to ONE creation, so
 * that repeating a call whose answer was an error, or never came, creates
 * nothing twice. A call without it takes none of the paths below.
 *
 * - Every id the operation creates in the model is derived from the operation,
 *   so a repeat names the same entities and only adds the missing ones.
 * - A draft or a version has an id drawn at random by each call. The statement
 *   that publishes it writes the id in the operation's row, once: the other
 *   calls find it there. A deleted one is never made again under its id, which
 *   several tables still know.
 * - A row in `ai_operations` is written BEFORE the first change, with a digest
 *   of the arguments: the same name with other arguments is refused. The
 *   result is added once everything is stored; from then on a repeat returns
 *   it and writes nothing, even if somebody deleted the entity since.
 *
 * The row is per workspace and per user, and forgotten `KEPT_DAYS` after the
 * last call that worked on it began, so never under a call that runs: a repeat
 * after that creates again. It holds nothing the caller wrote in clear:
 * the name and the arguments as digests, the result sealed with a key made from
 * the name, which only the caller has.
 *
 * Calls that bear one name run one after the other in this process. That is
 * enough: a write runs on the cell that holds the workspace (`aiToolCallRelay.ts`),
 * and one that lost it is refused by storage. The derived ids and the row make
 * the two agree in between.
 */

const KEPT_DAYS = 7

export const operationIdParam = z.string().trim().min(8).max(128).optional().describe(
  'Optional. A unique value you choose for this one operation, e.g. a UUID. If the call fails or its answer is lost, repeat it with the same arguments and the same operationId: nothing is done twice. Remembered for 7 days; a repeat after that may create again.',
)

export type CreatedKind = HeldCollection | 'replies'

export interface AiOperation {
  /** The operation was started before, by a call that did not finish or is still running. */
  readonly replay: boolean
  /** The id of what the operation creates under `key`; `key` is unique per kind. */
  id(kind: CreatedKind, key?: string): string
  /** Whether `id` is the one this operation gives to `key`: found on a repeat, it is no collision. */
  owns(kind: CreatedKind, key: string, id: string): boolean
  /** The draft or version this operation makes: `create` publishes it with the
   *  key it is given, `find` reads, and finishes, one published by an earlier call. */
  version<T extends { id: string }>(
    create: (operation?: OperationKey) => Promise<T | null>, find: (id: string) => Promise<T | null>,
  ): Promise<T | null>
  /** Those of `entities` that remain to be written. Refuses if one was deleted since. */
  missing<T>(kind: HeldCollection, entities: Record<string, T>): Promise<Record<string, T>>
}

/** `JSON.stringify` with the keys sorted, so that their order does not count. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v
  ))
}

const digest = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex')

export const operationDigest = (scope: string[], operationId: string): string => digest([...scope, operationId])

const UNNAMED: AiOperation = {
  replay: false,
  id: () => newEntityId(),
  owns: () => false,
  version: (create) => create(),
  missing: async (_kind, entities) => entities,
}

type Created = Partial<Record<CreatedKind | 'versions', string[]>>
interface Outcome { result: Record<string, unknown>; created: Created }

const sealingKey = (scope: string[], operationId: string) =>
  Buffer.from(hkdfSync('sha256', operationId, JSON.stringify(scope), 'ai-operation-result', 32))

function seal(key: Buffer, outcome: Outcome): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  const body = Buffer.concat([cipher.update(JSON.stringify(outcome), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

function unseal(key: Buffer, sealed: Buffer): Outcome {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 }).setAuthTag(sealed.subarray(12, 28))
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')) as Outcome
}

const notKept = (error: unknown): void => {
  console.warn(JSON.stringify({ event: 'ai.operations.outcome_not_kept', error: String(error) }))
}

const running = new Map<string, Promise<unknown>>()

/** Runs `body` once every earlier call with this `name` is over, however it ended. */
async function inTurn<T>(name: string, body: () => Promise<T>): Promise<T> {
  const turn = (running.get(name) ?? Promise.resolve()).then(body)
  const over = turn.catch(() => undefined)
  running.set(name, over)
  try {
    return await turn
  } finally {
    if (running.get(name) === over) running.delete(name)
  }
}

const PRUNE_BATCH = 1_000
const PRUNE_BATCHES = 100
const PRUNE_EVERY_MS = 10 * 60_000

/** Drop the rows past `KEPT_DAYS`, and those of a deleted version, in short transactions. Any number of cells
 *  may run it at once: each skips the rows another one is deleting. */
export async function pruneOperations(db: Pick<Pool, 'query'>, batch = PRUNE_BATCH, batches = PRUNE_BATCHES): Promise<number> {
  let dropped = 0
  for (let i = 0; i < batches; i += 1) {
    const { rowCount } = await db.query(
      `DELETE FROM ai_operations WHERE ctid = ANY(ARRAY(
         SELECT o.ctid FROM ai_operations o
          WHERE o.created_at < NOW() - make_interval(days => $1)
             OR NOT EXISTS (SELECT 1 FROM versions v WHERE v.landscape_id = o.landscape_id AND v.id = o.version_id)
          LIMIT $2 FOR UPDATE OF o SKIP LOCKED))`,
      [KEPT_DAYS, batch],
    )
    dropped += rowCount ?? 0
    if ((rowCount ?? 0) < batch) break
  }
  return dropped
}

/** On every cell, from its start and then every ten minutes. */
export function startOperationPruning(db: Pick<Pool, 'query'>): NodeJS.Timeout {
  let busy = false
  const prune = async () => {
    if (busy) return
    busy = true
    try { await pruneOperations(db) } catch (error) {
      console.warn(JSON.stringify({ event: 'ai.operations.prune_failed', error: String(error) }))
    } finally { busy = false }
  }
  void prune()
  return setInterval(() => { void prune() }, PRUNE_EVERY_MS).unref()
}

/** What a finished operation created and that is no longer there. */
async function deletedSince(ctx: AiToolCtx, created: Created): Promise<Created> {
  const gone: Created = {}
  const { versions = [], replies: _replies, ...inModel } = created
  if (versions.length) {
    const { rows } = await ctx.db.query<{ id: string }>('SELECT id FROM versions WHERE id = ANY($1::text[])', [versions])
    const missing = versions.filter((id) => !rows.some((row) => row.id === id))
    if (missing.length) gone.versions = missing
  }
  if (Object.keys(inModel).length) {
    const model = await ctx.session.snapshot()
    // A document that could not be read says nothing about what it held.
    if (model.missing.length) return gone
    for (const [kind, ids] of Object.entries(inModel) as Array<[HeldCollection, string[]]>) {
      const missing = ids.filter((id) => !model[kind][id])
      if (missing.length) gone[kind] = missing
    }
  }
  return gone
}

/** The answer to a repeat that would otherwise make a second one. */
const NOT_THERE = 'this operation was started earlier and the draft or version it made is not there: it was deleted since, or its copy was interrupted. '
  + 'It is not created again and repeating this call will not help. If the first call was made less than a minute ago, wait one minute: a copy may still appear. '
  + 'Then look at list_drafts and list_versions, and only if it is not there choose a new operationId to create it anew'

/** Run a creation, once per `operationId`. `content` is the rest of the input. */
export async function runOperation(
  ctx: AiToolCtx,
  tool: string,
  { operationId, ...content }: { operationId?: string } & Record<string, unknown>,
  body: (operation: AiOperation) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (operationId === undefined) return body(UNNAMED)
  const scope = [ctx.workspace.landscapeId, ctx.workspace.versionId, ctx.userId ?? '']
  return inTurn(JSON.stringify([...scope, operationId]), () => runNamed(ctx, tool, scope, operationId, content, body))
}

async function runNamed(
  ctx: AiToolCtx,
  tool: string,
  scope: string[],
  operationId: string,
  content: Record<string, unknown>,
  body: (operation: AiOperation) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const key: OperationKey = [ctx.workspace.landscapeId, ctx.workspace.versionId, ctx.userId ?? '', operationDigest(scope, operationId)]
  const fingerprint = digest([operationId, tool, content])
  const sealing = sealingKey(scope, operationId)
  // A call that takes the operation up counts itself and starts the seven days again.
  const { rows: [row] } = await ctx.db.query<{ fingerprint: string; outcome: Buffer | null; calls: number }>(
    `INSERT INTO ai_operations AS o (landscape_id, version_id, user_id, operation_digest, fingerprint)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (landscape_id, version_id, user_id, operation_digest) DO UPDATE SET
       calls = o.calls + (o.outcome IS NULL AND o.fingerprint = EXCLUDED.fingerprint)::int,
       created_at = CASE WHEN o.outcome IS NULL AND o.fingerprint = EXCLUDED.fingerprint THEN NOW() ELSE o.created_at END
     RETURNING o.fingerprint, o.outcome, o.calls`,
    [...key, fingerprint],
  )
  if (row!.fingerprint !== fingerprint) {
    throw new AiToolError(
      'this operationId was already used for a different call — repeat the call with exactly the same arguments, or choose a new operationId; nothing was written', 409,
    )
  }
  if (row!.outcome) {
    const done = unseal(sealing, row!.outcome)
    const gone = await deletedSince(ctx, done.created)
    return {
      ...done.result,
      replayed: true,
      ...(Object.keys(gone).length
        ? { deletedSince: gone, note: 'this operation was done earlier and part of what it created was deleted since; it was not created again' }
        : {}),
    }
  }
  const replay = row!.calls > 1

  const created: Created = {}
  const derive = (kind: CreatedKind, name: string): string =>
    digest([operationId, key, kind, name]).slice(0, 10) // the shape of `newEntityId`
  /** The draft or version already published. Refuses if it is not there any more. */
  const published = async <T>(find: (id: string) => Promise<T | null>): Promise<T | null> => {
    const { rows } = await ctx.db.query<{ made_version_id: string | null }>(
      `SELECT made_version_id FROM ai_operations
        WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3 AND operation_digest = $4`, [...key])
    if (rows[0] && !rows[0].made_version_id) return null
    const version = rows[0] ? await find(rows[0].made_version_id!) : null
    if (!version) throw new AiToolError(NOT_THERE, 409)
    return version
  }
  const operation: AiOperation = {
    replay,
    id: (kind, name = '') => {
      const id = derive(kind, name)
      const ids = created[kind] ?? []
      if (!ids.includes(id)) created[kind] = [...ids, id]
      return id
    },
    owns: (kind, name, id) => id === derive(kind, name),
    version: async (create, find) => {
      const version = (replay ? await published(find) : null) ?? await create(key).catch((error: unknown) => {
        if (error instanceof OperationAlreadyPublishedError) return published(find)
        throw error
      })
      if (version) created.versions = [version.id]
      return version
    },
    missing: async (kind, entities) => {
      if (!replay) return entities
      const { present, deleted } = await holdEntities(ctx.repo, ctx.rootUrl, kind, Object.keys(entities))
      if (deleted.size) {
        throw new AiToolError(
          `this operation was started earlier and what it created was deleted since (${[...deleted].join(', ')}) — it is not created again; use a new operationId to create it anew`, 409,
        )
      }
      return Object.fromEntries(Object.entries(entities).filter(([id]) => !present.has(id)))
    },
  }

  let result: Record<string, unknown>
  try {
    result = await runConfirmed(ctx.repo, () => body(operation))
  } catch (error) {
    // Refused before any change: the name is free again for the corrected call,
    // unless another call has taken the operation up meanwhile.
    if (!replay && error instanceof AiToolError) {
      await ctx.db.query(
        `DELETE FROM ai_operations
          WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3 AND operation_digest = $4 AND outcome IS NULL AND calls = 1`, [...key],
      ).catch(notKept)
    }
    // Refused while a new document was being stored, before anything named it.
    const failure = error instanceof StaleSyncCellWriteError || error instanceof StoragePoolExhaustedError
      ? new UnconfirmedWriteError('refused', [], { cause: error })
      : error
    if (failure instanceof UnconfirmedWriteError || failure instanceof PartialWriteError) failure.repeatable = true
    throw failure
  }
  // The write is stored, so it is announced. Without its row a repeat is a call
  // that stopped half-way: it finds everything there and writes nothing.
  await ctx.db.query(
    `UPDATE ai_operations SET outcome = $5
      WHERE landscape_id = $1 AND version_id = $2 AND user_id = $3 AND operation_digest = $4`,
    [...key, seal(sealing, { result, created })],
  ).catch(notKept)
  return result
}
