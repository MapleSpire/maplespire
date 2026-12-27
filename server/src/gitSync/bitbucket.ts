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

import { GitSyncError } from './errors.js'

/**
 * Bitbucket Cloud, with a repository access token (scopes: pull requests, write).
 *
 * `BITBUCKET_API_URL` replaces the address of the API, for a fake server
 * (`testing/fakeBitbucket.ts`): everywhere, or for one workspace of Bitbucket with
 * `<workspace>=<address>`. It is never taken from a request: the token goes there.
 */
const BITBUCKET = 'https://api.bitbucket.org/2.0'
function apiUrl(workspace: string): string {
  const [, only, url] = /^(?:([\w.-]+)=)?(.*?)\/?$/.exec(process.env.BITBUCKET_API_URL ?? '') ?? []
  return url && (only === undefined || only === workspace) ? url : BITBUCKET
}
/** The page of a repository. With `.git` after it, the address to clone. */
export function repositoryUrl({ workspace, repository }: RepositoryRef): string {
  const api = apiUrl(workspace)
  return `${api === BITBUCKET ? 'https://bitbucket.org' : new URL(api).origin}/${workspace}/${repository}`
}
const TIMEOUT_MS = 20_000
const PARALLEL_READS = 8
export const MAX_FILES = 500
export const MAX_BYTES = 5 * 1024 * 1024
const MAX_COMMITS = 2_000

export interface RepositoryRef {
  workspace: string
  repository: string
}

export interface PullRequest {
  id: number
  url: string
  state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED'
  /** The branch that it brings. */
  branch: string | undefined
  /** The branch that it goes to: anyone may change it. */
  into: string | undefined
  /** The last commit that it brings, or the start of its hash. The branch may be gone, or have moved since it was closed. */
  commit: string | undefined
}

/** A number says nothing alone: a repository made again gives the same ones to other pull requests. */
export const isPullRequestOf = ({ branch }: PullRequest, ours: string): boolean => branch === undefined || branch === ours

/** A name of Bitbucket, as it goes in a URL. */
export const isSlug = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value) && !/^\.+$/.test(value)
export const isBranch = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(value) && !value.includes('..') && !value.includes('//') && !/(\/|\.|\.lock)$/.test(value)

export function bitbucket({ workspace, repository }: RepositoryRef, token: string) {
  const base = `${apiUrl(workspace)}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repository)}`
  const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

  async function request(method: string, url: string, body?: FormData | object): Promise<Response> {
    let answer: Response
    try {
      answer = await fetch(url, {
        method,
        // The token must not follow a redirect to another host.
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/json',
          ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body instanceof FormData ? body : body && JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      throw new GitSyncError('git-unavailable', `Bitbucket does not answer: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (answer.ok) return answer
    const text = (await answer.text().catch(() => '')).slice(0, 2_000)
    const { message = text } = (parsed(text) as { error?: { message?: string } } | undefined)?.error ?? {}
    const what = `${method} ${new URL(url).pathname.slice(new URL(base).pathname.length) || '/'}: ${answer.status} ${message}`.trim()
    if (answer.status === 401 || answer.status === 403) throw new GitSyncError('git-access', what)
    if (answer.status === 404 || (answer.status >= 300 && answer.status < 400)) throw new GitSyncError('git-not-found', what)
    if (answer.status === 429) throw new GitSyncError('git-rate-limited', what)
    throw new GitSyncError(answer.status >= 500 ? 'git-unavailable' : 'git-refused', what)
  }
  const json = async <T>(method: string, path: string, body?: object): Promise<T> => (await request(method, `${base}${path}`, body)).json() as Promise<T>

  /** Every page of a list, which must stay in this repository. */
  async function* pages<T>(path: string): AsyncGenerator<T[]> {
    for (let url: string | undefined = `${base}${path}`; url;) {
      if (!url.startsWith(`${base}/`)) throw new GitSyncError('git-refused', 'Bitbucket gave a next page outside the repository')
      const page = (await (await request('GET', url)).json()) as { values?: T[]; next?: string }
      yield page.values ?? []
      url = page.next
    }
  }

  const branchHead = async (branch: string) =>
    (await json<{ target: { hash: string } }>('GET', `/refs/branches/${encodePath(branch)}`)).target.hash

  /** The commit that was put on `parent`: someone may have committed on it since. */
  async function madeOn(parent: string, head: string): Promise<string> {
    if (head === parent) return head
    for (let hash: string | undefined = head, steps = 0; hash && steps < 20; steps += 1) {
      const { parents }: { parents: Array<{ hash: string }> } = await json('GET', `/commit/${hash}`)
      if (parents[0]?.hash === parent) return hash
      hash = parents[0]?.hash
    }
    throw new GitSyncError('git-moved', 'the branch moved while the changes were being written')
  }

  return {
    /** The commit at the end of a branch. */
    branchHead,

    async branchExists(branch: string): Promise<string | undefined> {
      try {
        return await branchHead(branch)
      } catch (error) {
        if (error instanceof GitSyncError && error.code === 'git-not-found') return undefined
        throw error
      }
    },

    /** The files of a commit, without the ones of dot folders. */
    async list(commit: string): Promise<string[]> {
      const paths: string[] = []
      let bytes = 0
      for await (const page of pages<{ type: string; path: string; size?: number }>(`/src/${commit}/?pagelen=100&max_depth=20`)) {
        for (const { type, path, size = 0 } of page) {
          if (type !== 'commit_file' || path.split('/').some((part) => part.startsWith('.'))) continue
          paths.push(path)
          bytes += size
          if (paths.length > MAX_FILES || bytes > MAX_BYTES) {
            throw new GitSyncError('too-large', `the repository holds more than ${MAX_FILES} files or ${MAX_BYTES / 1024 / 1024} MB`)
          }
        }
      }
      return paths
    },

    async read(commit: string, paths: readonly string[]): Promise<Map<string, Buffer>> {
      const files = new Map<string, Buffer>()
      let next = 0
      await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, paths.length) }, async () => {
        while (next < paths.length) {
          const path = paths[next++]
          files.set(path, Buffer.from(await (await request('GET', `${base}/src/${commit}/${encodePath(path)}`)).arrayBuffer()))
        }
      }))
      return files
    },

    /** Whether `old` is an ancestor of `now`: a branch that was rewritten is not followed blindly. */
    async isAncestor(old: string, now: string): Promise<boolean> {
      try {
        return (await json<{ hash?: string }>('GET', `/merge-base/${old}..${now}`)).hash === old
      } catch (error) {
        if (error instanceof GitSyncError && error.code === 'git-not-found') return false
        throw error
      }
    },

    /** The commits of `now` that `old` does not hold, the last ones first: past `MAX_COMMITS`, the oldest are missing. */
    async commitsSince(old: string, now: string): Promise<Array<{ hash: string; parents: string[] }>> {
      const commits: Array<{ hash: string; parents: string[] }> = []
      for await (const page of pages<{ hash: string; parents: Array<{ hash: string }> }>(`/commits/${now}?exclude=${old}&pagelen=100`)) {
        for (const { hash, parents } of page) commits.push({ hash, parents: parents.map((parent) => parent.hash) })
        if (commits.length >= MAX_COMMITS) break
      }
      return commits
    },

    /** The paths that differ between two commits, or undefined when there are too many to be worth it. */
    async changedPaths(old: string, now: string): Promise<string[] | undefined> {
      const paths = new Set<string>()
      for await (const page of pages<{ old?: { path: string } | null; new?: { path: string } | null }>(`/diffstat/${now}..${old}?pagelen=100`)) {
        for (const entry of page) {
          if (entry.old) paths.add(entry.old.path)
          if (entry.new) paths.add(entry.new.path)
        }
        if (paths.size > MAX_FILES) return undefined
      }
      return [...paths]
    },

    async createBranch(name: string, commit: string): Promise<void> {
      await json('POST', '/refs/branches', { name, target: { hash: commit } })
    },

    async deleteBranch(name: string): Promise<void> {
      await request('DELETE', `${base}/refs/branches/${encodePath(name)}`)
    },

    /**
     * Commits whole files on a branch, whose head must be `parent`, and gives the
     * new head. Bitbucket answers 400 to a stale parent, as to any other mistake:
     * the head of the branch tells which one it is.
     */
    async commit({ branch, parent, message, files }: { branch: string; parent: string; message: string; files: Record<string, string> }): Promise<string> {
      const form = new FormData()
      form.set('branch', branch)
      form.set('parents', parent)
      form.set('message', message)
      // A leading slash: a file may be called "message".
      for (const [path, text] of Object.entries(files)) form.set(`/${path}`, new Blob([text]), path.slice(path.lastIndexOf('/') + 1))
      try {
        await request('POST', `${base}/src`, form)
      } catch (error) {
        if (error instanceof GitSyncError && error.code === 'git-refused' && (await branchHead(branch)) !== parent) {
          throw new GitSyncError('git-moved', `${branch} moved while the changes were being written`)
        }
        throw error
      }
      return madeOn(parent, await branchHead(branch))
    },

    async openPullRequest({ title, description, from, into }: { title: string; description: string; from: string; into: string }): Promise<PullRequest> {
      return pullRequest(await json('POST', '/pullrequests', {
        title, description, source: { branch: { name: from } }, destination: { branch: { name: into } }, close_source_branch: true,
      }))
    },

    async declinePullRequest(id: number): Promise<void> {
      await json('POST', `/pullrequests/${id}/decline`)
    },

    async pullRequest(id: number): Promise<PullRequest> {
      return pullRequest(await json('GET', `/pullrequests/${id}`))
    },

    /** The last pull request of a branch, whatever became of it. */
    async pullRequestFrom(branch: string): Promise<PullRequest | undefined> {
      let last: PullRequest | undefined
      const query = new URLSearchParams([['q', `source.branch.name = "${branch}"`], ...['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'].map((state) => ['state', state]), ['pagelen', '50']])
      for await (const page of pages<Parameters<typeof pullRequest>[0]>(`/pullrequests?${query.toString()}`)) {
        for (const found of page.map(pullRequest)) if (found.branch === branch && found.id > (last?.id ?? 0)) last = found
      }
      return last
    },
  }
}

export type GitHost = ReturnType<typeof bitbucket>

function pullRequest({ id, state, links, source, destination }: { id: number; state: PullRequest['state']; source?: { branch?: { name?: string }; commit?: { hash?: string } | null }; destination?: { branch?: { name?: string } }; links?: { html?: { href?: string } } }): PullRequest {
  const url = links?.html?.href ?? ''
  // Shown as a link: nothing but the web.
  return { id, state, branch: source?.branch?.name, into: destination?.branch?.name, commit: source?.commit?.hash, url: /^https?:\/\//.test(url) ? url : '' }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
