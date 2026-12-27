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

import { createHash } from 'node:crypto'
import type { Repo } from '@automerge/automerge-repo'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { Queryable } from '../readModel/types.js'
import { GitSyncError, TRANSIENT, type GitSyncErrorCode } from './errors.js'
import type { GitLink, GitLinkStore } from './links.js'
import { ModelMovedError } from './modelWriter.js'
import { LinkLostError, syncPass, type BranchHeads, type PassDeps, type PassOutcome } from './syncPass.js'

/**
 * The runner of the Git links, the shape of `import/importQueue.ts`: claimed rows
 * with a renewed lease, one link at a time, on the cell that owns the workspace,
 * every row handed back. A link comes back by itself: there is no webhook, the
 * branch is asked for at each run.
 */

export const GIT_SYNC_LEASE_MS = 60_000
const RENEW_MS = 15_000
export const GIT_SYNC_INTERVAL_MS = 15_000
const SOON_MS = 2_000
const MAX_BACKOFF_MS = 10 * 60_000
/** Someone must act: asking again sooner would only spend the calls that Bitbucket allows. */
const WAITING_MS = 60_000
/** Runs in a row that ask for another one at once, for the same reason. A few are normal: something was sent, or a colleague was typing. */
export const STALLED_AFTER = 10
/** Kept with the commit: asking again costs one call, and the next commit is seen at once. */
const ABOUT_THE_COMMIT: ReadonlySet<GitSyncErrorCode> = new Set(['dsl-refused', 'dsl-unread'])
const DRAIN_BOUND_MS = 10_000

export const gitSyncEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.GIT_SYNC?.trim().toLowerCase() !== 'off'

export interface GitSyncQueueDeps {
  store: GitLinkStore
  db: Queryable
  /** Null while the repo warms up. */
  repo: () => Repo | null
  owns: (workspace: WorkspaceKey) => boolean
  /** False when the process stops. */
  running: () => boolean
  nudgeImport: () => void
  intervalMs?: number
  /** Test seams. */
  seams?: Pick<PassDeps, 'host' | 'parse' | 'sync'>
  now?: () => number
  warn?: (line: string) => void
}

/** Kept for one interval, in this process: each link asks as often as if it were alone, or hears it from another. */
export function branchHeads(intervalMs: number, now: () => number): BranchHeads {
  const heads = new Map<string, { head: string; by: string; at: number }>()
  const nameOf = ({ workspace, repository, branch }: GitLink, token: string) =>
    [workspace.toLowerCase(), repository.toLowerCase(), branch, createHash('sha256').update(token).digest('hex')].join(' ')
  return {
    recent: (link, token) => {
      const known = heads.get(nameOf(link, token))
      return known && known.by !== link.id && now() - known.at < intervalMs ? known.head : undefined
    },
    learned: (link, token, head) => {
      for (const [name, { at }] of heads) if (now() - at >= intervalMs) heads.delete(name)
      heads.set(nameOf(link, token), { head, by: link.id, at: now() })
    },
  }
}

/**
 * Counts, by link, the runs in a row that start again for the same reason, and tells when there are too many.
 * A claim raises the generation by one, and so does a change of the settings, a pause, a run of another server: the row
 * is broken as soon as one is missing. A click breaks it too: ten answers given one by one are ten runs that got somewhere.
 */
function restartsInARow() {
  const known = new Map<string, { generation: bigint; why: string; count: number }>()
  return ({ id, generation, decisions, requests }: GitLink, reason: string): boolean => {
    const last = known.get(id), why = JSON.stringify([reason, decisions, requests])
    const next = { generation: BigInt(generation), why, count: last?.why === why && last.generation + 1n === BigInt(generation) ? last.count + 1 : 1 }
    known.set(id, next)
    return next.count >= STALLED_AFTER
  }
}

/** The run must stop, and that is nobody's fault. */
class YieldError extends Error {}

export function createGitSyncQueue({ store, db, repo, owns, running, nudgeImport, intervalMs = GIT_SYNC_INTERVAL_MS, seams, now = Date.now, warn = console.warn }: GitSyncQueueDeps) {
  const heads = branchHeads(intervalMs, now)
  const tooMany = restartsInARow()
  let inFlight: Promise<number> | null = null
  let stopping = false

  async function run(link: GitLink): Promise<void> {
    const name = `[git-sync] ${link.key.landscapeId}/${link.key.versionId}`
    let lost = false
    const heartbeat = setInterval(() => {
      store.renew(link).then((held) => { lost ||= !held }, (error: unknown) => warn(`${name}: lease renewal failed: ${String(error)}`))
    }, RENEW_MS)
    heartbeat.unref?.()
    const mayChange = () => {
      if (stopping || !running()) throw new YieldError('the server is stopping')
      if (!owns(link.key)) throw new YieldError('ownership moved')
      if (lost) throw new LinkLostError()
    }
    const checkpoint = async () => {
      mayChange()
      if (!(await store.holds(link))) throw new LinkLostError()
    }
    let release: Parameters<GitLinkStore['release']>[1] = { nextRunMs: SOON_MS, counted: false, synced: false }
    /** The next run starts at once, and the screen says nothing of it. Not for ever: past a few, it says so, and they slow down. */
    const startAgain = (why: string, message: string, { code = 'stalled', synced = false, log = message }: { code?: GitSyncErrorCode; synced?: boolean; log?: string } = {}) => {
      if (!tooMany(link, why)) return
      warn(`${name}: ${code}: ${log}`)
      release = { nextRunMs: WAITING_MS, counted: false, synced, error: { code, message } }
    }
    try {
      const outcome = await pass(link, { checkpoint, mayChange })
      if (outcome) release = { nextRunMs: outcome.again ? SOON_MS : intervalMs, counted: false, synced: outcome.state === 'synced', error: null }
      if (outcome?.state === 'synced' && outcome.again) startAgain('again', 'each run changes something, and so does the next one', { synced: true })
      else if (!outcome && repo()) startAgain('version', 'the version is not ready')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof LinkLostError || error instanceof YieldError) return
      if (error instanceof ModelMovedError) return startAgain('model', error.shown, { log: message })
      const code = error instanceof GitSyncError ? error.code : 'internal'
      // The branch got a commit during the run. The next run reads it.
      if (code === 'git-moved') return startAgain(code, message, { code })
      warn(`${name}: ${code}: ${message}`)
      const backoff = Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** Math.min(link.attempts, 10))
      release = { nextRunMs: TRANSIENT.has(code) ? backoff : ABOUT_THE_COMMIT.has(code) ? intervalMs : WAITING_MS, counted: true, synced: false, error: { code, message } }
    } finally {
      clearInterval(heartbeat)
      await store.release(link, release).catch((error: unknown) => warn(`${name}: the hand-back failed (the lease returns the row): ${String(error)}`))
    }
  }

  async function pass(link: GitLink, asked: Pick<PassDeps, 'checkpoint' | 'mayChange'>): Promise<PassOutcome | undefined> {
    const { rows: [version] } = await db.query<{ root_url: string | null; status: string | null }>(
      'SELECT root_url, status FROM versions WHERE id = $1 AND landscape_id = $2', [link.key.versionId, link.key.landscapeId])
    const live = repo()
    if (!live || !version?.root_url || version.status !== 'active') return undefined
    return syncPass(link, { store, db, repo: live, rootUrl: version.root_url, ...asked, nudgeImport, now, heads, ...seams })
  }

  async function tickOnce(): Promise<number> {
    let ran = 0
    for (const { id, key } of await store.candidates(1_000)) {
      if (stopping || !running()) break
      if (!owns(key)) continue
      try {
        const link = await store.claim(id)
        if (!link) continue
        ran += 1
        await run(link)
      } catch (error) {
        warn(`[git-sync] link ${id}: ${String(error)}`)
      }
    }
    return ran
  }

  return {
    /** One at a time in this process. Gives the number of links that ran. */
    tick: (): Promise<number> => (inFlight ??= tickOnce().finally(() => { inFlight = null })),
    resume: () => store.releaseOwnClaims(),
    /** Bounded below the forced exit of the process: past it, the row returns by its lease. */
    drain: async (): Promise<void> => {
      stopping = true
      if (!inFlight) return
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([inFlight.catch(() => 0), new Promise((resolve) => { timer = setTimeout(resolve, DRAIN_BOUND_MS) })])
      clearTimeout(timer)
    },
  }
}
