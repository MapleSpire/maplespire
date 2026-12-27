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
import { isPullRequestOf, type GitHost, type PullRequest } from './bitbucket.js'
import { GitSyncError, TRANSIENT } from './errors.js'
import type { Attempt, JournalEntry, LeftAlone, Publication } from './links.js'
import type { Texts } from './types.js'

/** How long an open pull request is believed before it is asked for again, while the followed branch stays. */
const RECHECK_MS = 120_000

export const hashOf = (files: Texts): string =>
  createHash('sha256').update(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))).digest('hex')

type Entry = Pick<JournalEntry, 'kind' | 'url' | 'commit'>

/** Our pull request. One of someone else under its number means that ours is no more. */
async function pullRequestOf(host: GitHost, { id, branch, url }: Pick<Publication, 'id' | 'branch' | 'url'>): Promise<PullRequest> {
  const found = await host.pullRequest(id)
  return isPullRequestOf(found, branch) ? found : { id, branch, into: undefined, commit: undefined, url, state: 'DECLINED' }
}

const isOpen = async (host: GitHost, known: Publication): Promise<boolean> => (await pullRequestOf(host, known)).state === 'OPEN'

/**
 * What became of an attempt that a run could not follow to its end: undefined when nothing of it
 * reached Git, else the publication as it is now. `head`: of the followed branch.
 * `commit`: of a `direct` one, when Bitbucket just gave it.
 * `passed`: `known` made way for it, and was not closed by us.
 */
export async function settle(
  host: GitHost, attempt: Attempt, known: Publication | null, { head, commit: given, checkpoint }: { head: string; commit?: string; checkpoint: () => Promise<void> },
): Promise<{ publication: Publication | null; entries: Entry[]; passed?: boolean } | undefined> {
  const { kind, branch, base, hash, paths, changes } = attempt
  if (kind === 'direct') {
    // After a rewriting of the history, its commit is no longer there: what it wrote may be. The one that it was put on may be gone.
    const commit = given ?? await arrivedIn(host, attempt, head).catch(unlessNotFound(undefined)) ?? (await hashAt(host, head, paths) === hash ? head : undefined)
    if (commit === undefined) return undefined
    await checkpoint()
    const { entries, passed } = await makeWay(host, known)
    return { publication: null, entries: [{ kind: 'direct', commit }, ...entries], passed }
  }
  if (kind === 'open') {
    const found = await host.pullRequestFrom(branch)
    if (!found || found.id <= (attempt.after ?? 0)) return undefined
    await checkpoint()
    const { id, url } = found, { entries, passed } = await makeWay(host, known)
    return { publication: { branch, base, head: attempt.onto, hash, changes, paths, id, url, state: 'OPEN', checkedAt: 0 }, entries: [{ kind: 'published', url }, ...entries], passed }
  }
  if (!known) return undefined
  const { state, commit: brought } = await pullRequestOf(host, known)
  // Closed, it brought what it held then, whatever its branch holds now.
  const commit = await arrivedIn(host, attempt, state === 'OPEN' ? await host.branchExists(branch) : brought)
    // Merged as another commit, the one it brought may no longer be readable. It is not the one that the attempt was put on.
    .catch(unlessNotFound(brought))
  return commit === undefined ? undefined : {
    publication: { ...known, head: commit, hash, changes, paths: [...new Set([...known.paths, ...paths])].sort(), checkedAt: 0 }, entries: [{ kind: 'updated', url: known.url }],
  }
}

const unlessNotFound = <T>(instead: T) => (error: unknown): T => {
  if (error instanceof GitSyncError && error.code === 'git-not-found') return instead
  throw error
}

/** Closes the one that another publication takes the place of. `passed`: it could not, a colleague works on it or closed it, and what it sent may arrive or have arrived. */
async function makeWay(host: GitHost, known: Publication | null): Promise<{ entries: Entry[]; passed: boolean }> {
  if (known?.state !== 'OPEN') return { entries: [], passed: false }
  const entries = await withdraw(host, known) ?? []
  return { entries, passed: entries.length === 0 }
}

/** Those that may still bring something, or have just done. */
export async function followLeftAlone(host: GitHost, left: readonly LeftAlone[], into: string): Promise<LeftAlone[]> {
  const kept: LeftAlone[] = []
  for (const one of left) {
    if (one.merged) kept.push(one)
    else {
      // Absent from a copy of the repository, for one.
      const { state, into: merged = into } = await pullRequestOf(host, one).catch(unlessNotFound({ state: 'DECLINED', into: undefined }))
      if (state === 'OPEN') kept.push(one)
      else if (state === 'MERGED' && merged === into) kept.push({ ...one, merged: true })
    }
  }
  return kept
}

/** The commit of an attempt among those that `tip` holds: someone may have committed on it since. */
async function arrivedIn(host: GitHost, { onto, base, hash }: Attempt, tip: string | undefined): Promise<string | undefined> {
  if (tip === undefined || onto.startsWith(tip)) return undefined
  for (const { hash: commit, parents } of await host.commitsSince(onto, tip)) {
    if (parents.length === 1 && parents[0] === onto && await contentAt(host, base, commit) === hash) return commit
  }
  return undefined
}

/** What became of a pull request of ours since the last run. */
export async function followPublication(
  host: GitHost, known: Publication | null, { into, moved, now }: { into: string; moved: boolean; now: number },
): Promise<{ publication: Publication | null; entries: Entry[]; merged?: boolean }> {
  if (!known || known.state !== 'OPEN' || (!moved && now - known.checkedAt < RECHECK_MS)) return { publication: known, entries: [] }
  const { state, url, into: merged = into } = await pullRequestOf(host, known)
  // Merged into another branch, it brings nothing to this one.
  if (state === 'MERGED' && merged === into) return { publication: null, entries: [{ kind: 'merged', url }], merged: true }
  // Closed, it is no longer the work of someone else: the next edit may go to another one.
  if (state !== 'OPEN') return { publication: { ...known, foreign: undefined, state: 'DECLINED', checkedAt: now }, entries: [{ kind: 'declined', url }] }
  return { publication: { ...known, checkedAt: now }, entries: [] }
}

export interface PublishInput {
  host: GitHost
  known: Publication | null
  /** Someone else commits on the known one, and another is asked for all the same. */
  goPast?: boolean
  /** The branch that the pull request targets, and the commit that `files` edits. */
  into: string
  commit: string
  files: Texts
  /** `Publication.changes`. */
  changes?: string
  /** The text of a file at `commit`, for those that an earlier version of the pull request had edited. */
  original: (path: string) => string | undefined
  /** The start of the name of the branch: `maplespire/edits-1a2b3c`. */
  prefix: string
  title: string
  description: string
  message: string
  now: number
  /** Asked before each call that writes. Throws when this run must stop. */
  checkpoint: () => Promise<void>
  /** Kept before what may arrive although this run hears nothing of it. */
  attempt: (attempt: Pick<Attempt, 'kind' | 'branch' | 'onto' | 'after' | 'base' | 'hash' | 'paths'>) => Promise<void>
}

/**
 * Puts the files on a branch of ours with one pull request, or brings the open one
 * up to date. A branch that someone else committed on is left alone.
 *
 * `closed`: the known one was merged or refused since the last look. Nothing is sent
 * then: the next run must first read what became of it.
 *
 * The name of a new branch comes from its content: a run that stopped before it
 * asked for its pull request finds the branch again.
 */
export async function publish(input: PublishInput): Promise<{ publication: Publication; entries: Entry[]; closed?: true; passed?: boolean }> {
  const { host, commit, files, now, checkpoint, changes } = input
  const known = input.goPast ? null : input.known
  if (known?.state === 'OPEN' && !(await isOpen(host, known))) return { publication: { ...known, checkedAt: 0 }, entries: [], closed: true }
  const hash = hashOf(files)
  const paths = Object.keys(files).sort()
  if (known?.state === 'OPEN') {
    if (known.hash === hash && known.base === commit) return { publication: known, entries: [] }
    const head = await host.branchExists(known.branch)
    // A merge deletes it: just now, maybe.
    if (head === undefined && !(await isOpen(host, known))) return { publication: { ...known, checkedAt: 0 }, entries: [], closed: true }
    if (head !== undefined && head !== known.head) return { publication: { ...known, foreign: true }, entries: [] }
    const elsewhere = known.base === commit ? [] : await host.changedPaths(known.base, commit)
    const ours = new Set([...known.paths, ...paths])
    if (head !== undefined && elsewhere && !elsewhere.some((path) => ours.has(path))) {
      if (known.hash === hash) return { publication: known, entries: [] }
      // A file that an earlier version edited, and this one does not, goes back to what it was.
      const back = Object.fromEntries(known.paths.filter((path) => !Object.hasOwn(files, path)).map((path) => [path, input.original(path) ?? '']))
      await input.attempt({ kind: 'update', branch: known.branch, onto: head, base: known.base, hash, paths })
      await checkpoint()
      const next = await host.commit({ branch: known.branch, parent: head, message: input.message, files: { ...back, ...files } })
      // Closed meanwhile, with this commit or without it: the next run settles it.
      if (!(await isOpen(host, known))) return { publication: { ...known, checkedAt: 0 }, entries: [], closed: true }
      return { publication: { ...known, head: next, hash, paths: [...ours].sort(), checkedAt: now }, entries: [{ kind: 'updated', url: known.url }] }
    }
  }

  // Also when the same files moved on the followed branch: a new branch from there has no conflict to settle.
  const name = `${input.prefix}-${createHash('sha256').update(`${commit}:${hash}`).digest('hex').slice(0, 8)}`
  let branch = name
  let head = await host.branchExists(branch)
  // A branch of that name that holds anything else is someone's work.
  for (let n = 2; head !== undefined && head !== commit && await contentAt(host, commit, head) !== hash; n += 1) {
    branch = `${name}-${n}`
    head = await host.branchExists(branch)
  }
  await checkpoint()
  if (head === undefined) {
    await host.createBranch(branch, commit)
    head = commit
  }
  if (head === commit) head = await host.commit({ branch, parent: commit, message: input.message, files })
  const after = (await host.pullRequestFrom(branch))?.id
  await input.attempt({ kind: 'open', branch, onto: head, after, base: commit, hash, paths })
  await checkpoint()
  const { id, url } = await host.openPullRequest({ title: input.title, description: input.description, from: branch, into: input.into })
  const publication: Publication = { branch, base: commit, head, hash, changes, paths, id, url, state: 'OPEN', checkedAt: now }
  const { entries, passed } = await makeWay(host, input.known?.id === id ? null : input.known)
  return { publication, entries: [{ kind: 'published', url }, ...entries], passed }
}

/** The hash of what `head` changes in `base`; undefined when it deletes a file, which a publication never does. */
async function contentAt(host: GitHost, base: string, head: string): Promise<string | undefined> {
  const paths = await host.changedPaths(base, head)
  return paths && hashAt(host, head, paths)
}

/** The hash of these files at a commit; undefined when one is not there. */
const hashAt = (host: GitHost, commit: string, paths: string[]): Promise<string | undefined> =>
  host.read(commit, paths).then((files) => hashOf(Object.fromEntries([...files].map(([path, content]) => [path, content.toString('utf8')]))), unlessNotFound(undefined))

/** Closes a pull request of ours that has nothing left to bring, with its branch. Undefined when someone else committed on it; no entry when it was closed already. */
export async function withdraw(host: GitHost, known: Publication): Promise<Entry[] | undefined> {
  const head = await host.branchExists(known.branch)
  if (head !== undefined && head !== known.head) return (await isOpen(host, known)) ? undefined : []
  const open = await isOpen(host, known)
  if (open) await host.declinePullRequest(known.id)
  // The pull request is closed: a branch that may not be deleted must not stop the sync.
  if (head !== undefined) await host.deleteBranch(known.branch).catch((error: unknown) => {
    if (!(error instanceof GitSyncError) || TRANSIENT.has(error.code)) throw error
  })
  return open ? [{ kind: 'withdrawn', url: known.url }] : []
}
