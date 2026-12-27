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
 * Random histories of a link, against the real `syncPass`: systems without a written id, in
 * two files, keep taking each other's names, while people merge, refuse, push and commit on our
 * branches, the process stops and Bitbucket does not answer. In all of these, each system
 * keeps its own description. Reviews and hand-written cases missed several of these orders.
 *
 * In memory, and with a reader of just this DSL: neither PostgreSQL nor the official
 * parser. Not here: a history that is rewritten, a repository that loses commits or pull
 * requests, a conflict that a colleague settles. A failure names its seed and tells its
 * history; `GIT_SYNC_HISTORIES` and `GIT_SYNC_HISTORIES_FROM` choose the seeds.
 */

import { createHash } from 'node:crypto'
import type { Repo } from '@automerge/automerge-repo'
import { expect, it, vi } from 'vitest'
import { envNumber } from '../envNumber.js'
import { FakeBitbucket } from '../testing/fakeBitbucket.js'
import type { GitHost, PullRequest } from './bitbucket.js'
import { GitSyncError } from './errors.js'
import type { GitLink, GitLinkStore, LinkUpdate } from './links.js'
import type { RunSync } from './parsing.js'
import { runSync } from './structurizrSync.gen.js'
import { syncPass } from './syncPass.js'
import type { ModelChanges, Texts } from './types.js'

type Item = Record<string, unknown> & { id: string; name: string; description: string }
const world = vi.hoisted(() => ({ app: { objects: {}, connections: {}, tagSnapshots: {} } as Record<'objects' | 'connections' | 'tagSnapshots', Record<string, never>> }))
vi.mock('../ai/core/crypto.js', () => ({ decryptSecret: () => 'token' }))
vi.mock('../automergeRepoCompat.js', () => ({ findReadyDocument: async () => ({ doc: () => ({}) }) }))
vi.mock('../draft/materialize.js', () => ({ materializeFullModel: async () => ({ ...structuredClone(world.app), missing: [] }) }))
vi.mock('../import/importQueue.js', () => ({ defaultDomainId: async () => undefined }))
vi.mock('../import/jobs.js', () => ({ enqueueModelImport: vi.fn(), getModelImport: vi.fn() }))
vi.mock('./modelWriter.js', () => ({ confirmModel: async () => {}, writeModelChanges: async ({ changes }: { changes: ModelChanges }) => {
  const objects = world.app.objects as Record<string, Record<string, unknown>>
  for (const [id, { set }] of Object.entries(changes.objects)) for (const [field, value] of Object.entries(set)) objects[id][field] = value ?? undefined
  Object.assign(objects, changes.newObjects)
  Object.assign(world.app.tagSnapshots, Object.fromEntries(Object.values(changes.newTags).map((tag) => [tag.tagId, tag])))
  for (const id of changes.remove) delete objects[id]
} }))

const DESCRIPTIONS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon']
/** The systems of each file, and the names that they take. */
const GROUPS = [{ systems: [0, 1, 2], names: ['A', 'B', 'C', 'E'] }, { systems: [3, 4], names: ['X', 'Y', 'Z'] }]
const NAMES = ['A', 'B', 'C', 'X', 'Y']
const line = (n: number) => `s${n} = softwareSystem "${NAMES[n]}" "${DESCRIPTIONS[n]}"\n`
const FILES = { 'w.dsl': `workspace "W" {\n    model {\n${[0, 1, 2].map((n) => `        ${line(n)}`).join('')}        !include more.dsl\n    }\n}\n`, 'more.dsl': line(3) + line(4), other: '0' }

/** What the official parser makes of it, with the properties that the sync adds. */
function read(files: Texts): { json: string } {
  const text = files['w.dsl'].replace('!include more.dsl', () => files['more.dsl'])
  const softwareSystems: Array<{ id: string; name: string; description: string; tags: string; properties: Record<string, string> }> = []
  for (const line of text.split('\n')) {
    const values = [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, value]) => value)
    if (line.includes('= softwareSystem ')) softwareSystems.push({ id: String(softwareSystems.length + 1), name: values[0], description: values[1], tags: 'Element,Software System', properties: {} })
    else if (softwareSystems.length > 0 && values.length > 0) {
      const [name, value = ''] = values.length > 1 ? values : [line.trim().split(' ')[0], values[0]]
      softwareSystems.at(-1)!.properties[name] = value
    }
  }
  return { json: JSON.stringify({ name: 'W', model: { people: [], softwareSystems }, views: {} }) }
}

/** `bitbucket()` on the commits and pull requests of a fake one, without the network. `around` is called before and after each call. */
function hostOf(git: FakeBitbucket, around: (when: 'before' | 'after', call: string) => void): GitHost {
  const files = (commit: string) => git.commits.get(commit)!.files
  const pull = ({ id, state, from, into, head }: FakeBitbucket['pulls'][number]): PullRequest =>
    ({ id, state, branch: from, into, url: `https://x.test/${id}`, commit: (head ?? git.branches.get(from))?.slice(0, 12) })
  const ancestors = (commit: string): Set<string> => {
    const seen = new Set<string>(), next = [commit]
    for (let hash = next.pop(); hash; hash = next.pop()) if (!seen.has(hash)) next.push(...git.commits.get(seen.add(hash) && hash)!.parents)
    return seen
  }
  const host: Partial<GitHost> = {
    branchHead: async (branch) => git.branches.get(branch)!,
    branchExists: async (branch) => git.branches.get(branch),
    list: async (commit) => Object.keys(files(commit)),
    read: async (commit, paths) => new Map(paths.map((path) => [path, Buffer.from(files(commit)[path])])),
    isAncestor: async (old, now) => ancestors(now).has(old),
    commitsSince: async (old, now) => {
      const known = ancestors(old)
      return [...ancestors([...git.commits.keys()].find((hash) => hash.startsWith(now))!)].filter((hash) => !known.has(hash)).map((hash) => ({ hash, parents: git.commits.get(hash)!.parents }))
    },
    changedPaths: async (old, now) => [...new Set([...Object.keys(files(old)), ...Object.keys(files(now))])].filter((path) => files(old)[path] !== files(now)[path]),
    createBranch: async (name, commit) => { git.branches.set(name, commit) },
    deleteBranch: async (name) => { git.branches.delete(name) },
    commit: async ({ branch, parent, files: changes }) => {
      if (git.branches.get(branch) !== parent) throw new GitSyncError('git-moved', 'moved')
      return git.push(changes, { branch })
    },
    openPullRequest: async ({ title, description, from, into }) => {
      let found = git.pulls.find(({ state, from: branch }) => state === 'OPEN' && branch === from)
      if (!found) git.pulls.push(found = { id: git.pulls.length + 1, title, description, from, into, state: 'OPEN' })
      return pull(found)
    },
    declinePullRequest: async (id) => {
      if (git.pulls[id - 1].state !== 'OPEN') throw new GitSyncError('git-refused', 'closed')
      git.decline(id)
    },
    pullRequest: async (id) => pull(git.pulls[id - 1]),
    pullRequestFrom: async (branch) => { const found = git.pulls.findLast(({ from }) => from === branch); return found && pull(found) },
  }
  return Object.fromEntries(Object.entries(host).map(([name, call]) => [name, async (...given: never[]) => {
    around('before', name)
    const answer = await (call as (...given: never[]) => Promise<unknown>)(...given)
    around('after', name)
    return answer
  }])) as unknown as GitHost
}

/** The same numbers for the same seed. */
const dice = (seed: number) => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
}

const CALLS = ['branchHead', 'branchExists', 'commit', 'createBranch', 'openPullRequest', 'pullRequest', 'declinePullRequest', 'deleteBranch', 'changedPaths']

/** What the histories went through: without it, they would prove nothing. */
const seen = { merged: 0, refused: 0, direct: 0, settled: 0, stopped: 0, failed: 0, leftAlone: 0 }

/** What went wrong, or undefined. */
async function history(seed: number): Promise<string | undefined> {
  const random = dice(seed * 7919), chance = (of: number) => random() < of
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]
  const git = new FakeBitbucket('w', 'r', FILES)
  const surviving = chance(0.3)
  /** The end of the branch, as another link may have read it: late. */
  let lastHead: string | undefined, heard: string | undefined
  let clock = 1e12, count = 0, stopAt = -1, trouble: { when: string; call: string; what: string } | undefined
  world.app = { objects: {}, connections: {}, tagSnapshots: {} }
  let row = {
    id: 'link-1', key: { landscapeId: 'l', versionId: 'v' }, workspace: 'w', repository: 'r', branch: 'main', root: 'w.dsl', firstLink: 'match', publishMode: pick(['pull-request', 'direct']),
    autoPublish: chance(0.5), tokenEnc: 't', paused: false, commit: null, base: null, retired: [], decisions: {}, requests: {}, readCommit: null, importJob: null, edits: null, stamps: null,
    attempt: null, leftAlone: [], review: null, createdBy: 'u', generation: '1', attempts: 0,
  } as GitLink
  let known: Awaited<ReturnType<GitLinkStore['readCommit']>> = { files: new Map(), parsed: {} }
  const store: Partial<GitLinkStore> = {
    save: async (_link, { used, journal = [], ...update }: LinkUpdate) => {
      if (stopAt-- === 0) {
        seen.stopped += 1
        throw new Error('the process stopped here')
      }
      for (const { kind } of journal) if (kind === 'direct') seen.direct += 1
      if (update.leftAlone?.length) seen.leftAlone += 1
      row = { ...row, ...JSON.parse(JSON.stringify(update)) as Partial<GitLink> }
      for (const [asked, value] of Object.entries(used?.requests ?? {})) if (row.requests[asked as 'publish'] === value) delete row.requests[asked as 'publish']
      return true
    },
    siblings: async () => [], filesOf: async () => undefined, readCommit: async () => known,
    saveCommit: async (_link, commit, files, parsed) => {
      known = { files: files ? new Map(files) : known.files, parsed }
      row.readCommit = commit
      return true
    },
  }
  const open = () => git.pulls.findLast(({ state }) => state === 'OPEN')
  const merge = () => {
    const pull = open(), head = pull && git.branches.get(pull.from)
    if (pull && git.merge(pull.id) && surviving) git.branches.set(pull.from, head!)
  }
  const refuse = () => { const pull = open(); if (pull) git.decline(pull.id) }
  const push = () => { git.push({ other: String(count += 1) }) }
  const host = hostOf(git, (when, call) => {
    if (trouble?.when !== when || trouble.call !== call) return
    const { what } = trouble
    trouble = undefined
    if (what === 'fail') seen.failed += 1
    if (what === 'fail') throw new GitSyncError('git-unavailable', 'no answer')
    ;({ merge, refuse, push })[what as 'merge']()
  })
  const sync: RunSync = async (operation, input, start) => JSON.parse(JSON.stringify(
    (runSync as (...given: unknown[]) => unknown)(operation, JSON.parse(JSON.stringify(input)), (key: string) => createHash('sha256').update(start + key).digest('hex').slice(0, 10)) ?? null)) ?? undefined
  const run = async (): Promise<string> => {
    let result = 'ok'
    try {
      const { again } = await syncPass(structuredClone(row), {
        store: store as GitLinkStore, db: { query: async () => ({ rows: [] }) } as never, repo: {} as Repo, rootUrl: 'x', checkpoint: async () => {}, mayChange: () => {}, nudgeImport: () => {}, now: () => clock,
        heads: { recent: () => heard, learned: (_link, _token, head) => { lastHead = head } }, host: () => host, sync,
        parse: async (files, _root, changes: readonly Texts[] = []) => [{}, ...changes].map((laid: Texts) => read({ ...Object.fromEntries([...files].map(([path, text]) => [path, text.toString()])), ...laid })),
      })
      if (again) result = 'again'
    } catch (error) { result = (error as Error).message }
    clock += result === 'again' ? 2_000 : 15_000
    return result
  }

  await run()
  const systems = () => world.app.objects as Record<string, Item>
  const ids = NAMES.map((name) => Object.values(systems()).find((item) => item.name === name)!.id)
  const mixedUp = () => (Object.keys(systems()).length === ids.length && ids.every((id, n) => systems()[id].description === DESCRIPTIONS[n]) ? undefined
    : JSON.stringify(Object.values(systems()).map(({ name, description }) => `${name}: ${description}`)))
  /** Pull requests that hold the work of someone else: these may stay open. */
  const colleagues = new Set<number>()
  const inGit = (): string[] => (JSON.parse(read(git.files()).json) as { model: { softwareSystems: Item[] } }).model.softwareSystems.map(({ name }) => name)
  const told: string[] = [`seed ${seed}`, row.publishMode, row.autoPublish ? 'by itself' : 'when asked']
  for (let step = 0; step < 14; step += 1) {
    const what = pick(['rename', 'rename', 'publish', 'publish', 'merge', 'merge', 'refuse', 'push', 'mode', 'colleague', 'ids', 'nothing'] as const)
    if (what === 'rename') {
      const { systems: group, names } = pick(GROUPS), left = [...names], undone = chance(0.3)
      for (const n of group) systems()[ids[n]].name = undone ? inGit()[n] : left.splice(Math.floor(random() * left.length), 1)[0]
    } else if (what === 'publish') row.requests.publish = String(step)
    else if (what === 'ids' && chance(0.3)) row.requests.stamp = String(step)
    else if (what === 'mode') row.publishMode = row.publishMode === 'direct' ? 'pull-request' : 'direct'
    else if (what === 'colleague') { const pull = open(); if (pull) { git.push({ theirs: String(step) }, { branch: pull.from }); colleagues.add(pull.id) } }
    else if (what === 'merge') merge()
    else if (what === 'refuse') refuse()
    else if (what === 'push') push()
    trouble = chance(0.4) ? { when: pick(['before', 'after']), call: pick(CALLS), what: pick(['merge', 'refuse', 'push', 'fail']) } : undefined
    stopAt = chance(0.2) ? Math.floor(random() * 5) : -1
    heard = chance(0.3) ? lastHead : undefined
    if (row.attempt) seen.settled += 1
    told.push(`${what}${trouble ? ` [${Object.values(trouble).join(' ')}]` : ''}${stopAt >= 0 ? ` [stop at save ${stopAt}]` : ''} -> ${await run()}`)
    const wrong = mixedUp()
    if (wrong) return [...told, wrong].join('\n  ')
  }
  // Left alone, it comes to rest: what MapleSpire holds is what Git holds.
  trouble = undefined
  stopAt = -1
  heard = undefined
  Object.assign(row, { publishMode: 'direct', requests: { publish: 'last' } })
  for (let n = 0; n < 8; n += 1) await run()
  const commits = git.commits.size
  for (const { state } of git.pulls) if (state !== 'OPEN') seen[state === 'MERGED' ? 'merged' : 'refused'] += 1
  await run()
  const [there, here] = [inGit(), ids.map((id) => systems()[id].name)].map(String)
  const { conflicts, renames } = row.review!.totals
  const forgotten = git.pulls.filter(({ id, state, from }) => state === 'OPEN' && !colleagues.has(id) && !from.startsWith('maplespire/ids-')).map(({ id }) => id)
  return forgotten.length > 0 || mixedUp() || git.commits.size !== commits || (there !== here && conflicts + renames === 0) || row.attempt ? [...told, `at rest: Git ${there}, MapleSpire ${here}, ${git.commits.size - commits} more commits, left open: ${forgotten}`].join('\n  ') : undefined
}

const HISTORIES = envNumber('GIT_SYNC_HISTORIES', { fallback: 1_500, minimum: 1, maximum: 1e6, integer: true }), FROM = envNumber('GIT_SYNC_HISTORIES_FROM', { fallback: 1, minimum: 1, maximum: 1e9, integer: true })

it('keeps every system itself, whatever people, stops and failures do', async () => {
  const wrong: string[] = []
  for (let seed = FROM; seed < FROM + HISTORIES; seed += 1) {
    const found = await history(seed)
    if (found) wrong.push(found)
  }
  for (const [what, times] of Object.entries(seen)) expect(times, `histories with: ${what}`).toBeGreaterThan(HISTORIES / 100)
  // The shortest history says the most.
  expect(`${wrong.length} of ${HISTORIES}\n${wrong.sort((a, b) => a.length - b.length)[0] ?? ''}`).toBe(`0 of ${HISTORIES}\n`)
}, 120_000)
