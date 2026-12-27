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

import { API_BASE } from '../api/base'
import { apiFetch } from '../api/http'
import type { WorkspaceRef } from '../automerge/workspace'

/** The routes of `server/src/gitSync/routes.ts`; the shapes are those of its `links.ts`. */

export type PublishMode = 'pull-request' | 'direct'
export type FirstLink = 'import' | 'match'

export interface GitLinkSettings {
  workspace: string
  repository: string
  branch: string
  root: string
  firstLink: FirstLink
  publishMode: PublishMode
  autoPublish: boolean
}

export interface GitPublication { url: string; state: 'OPEN' | 'DECLINED'; foreign?: boolean; id: number }

export interface GitReview {
  commit: string
  followed: number
  stamped: number
  outbound: Array<{ id: string; field: string; from: string; to: string }>
  refused: Array<{ id: string; field: string; value: string; reason: string }>
  conflicts: Array<{ key: string; id: string; field: string; git: string; app: string }>
  gone: Array<{ key: string; id: string; others: string[]; count: number; signature: string }>
  renames: Array<{ key: string; kind: string; parentId?: string; name: string; candidates: string[] }>
  problems: Array<{ itemId: string; id?: string; expected?: string; reason: string }>
  /** Absent from a review of an earlier server. */
  outside?: Array<{ what: string; count: number; items: Array<{ label: string; count: number }> }>
  notEditable: string[]
  removedInApp: string[]
  onlyInApp: string[]
  moved: Array<{ id: string; name: string }>
  totals: Record<string, number>
  labels: Record<string, string>
  blocked?: string[]
}

export interface GitLink extends GitLinkSettings {
  id: string
  /** The page of the repository; with `.git` after it, the address to clone. */
  url: string
  tokenHint: string
  paused: boolean
  running: boolean
  importing: boolean
  linked: boolean
  commit: string | null
  edits: GitPublication | null
  stamps: GitPublication | null
  /** Pull requests of the sync that another publication went past, and that it did not close. Merged, they still count. */
  leftAlone: Array<Pick<GitPublication, 'id' | 'url'>>
  review: GitReview | null
  journal: Array<{ at: string; kind: string; count?: number; commit?: string; url?: string }>
  error: { code: string; message: string } | null
  lastSyncAt: string | null
  requested: string[]
  decided: number
}

export interface GitLinkState {
  /** One per Structurizr workspace that the version follows, in the order in which they were made. */
  links: GitLink[]
  /** The server has a parser, a queue and a secret to keep tokens with. */
  configured: boolean
  mayEdit: boolean
  mayLink: boolean
}

export type GitLinkAction = 'sync' | 'publish' | 'stamp' | 'retry' | 'accept-history'
export type GitDecisions = Record<string, { choice: string; seen?: { git: string; app: string } }>

/** `code` is translated (`gitSync.errors`); `files` are the DSL files of a branch that lacks the one that was asked for. */
export class GitLinkRequestError extends Error {
  readonly code: string
  readonly files: string[]
  constructor(code: string, message: string, files: string[] = []) {
    super(message)
    this.name = 'GitLinkRequestError'
    this.code = code
    this.files = files
  }
}

export const asRequestError = (cause: unknown): GitLinkRequestError => (cause instanceof GitLinkRequestError ? cause : new GitLinkRequestError('unknown', String(cause)))

async function call<T>({ landscapeId, versionId }: WorkspaceRef, method: string, path = '', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await apiFetch(`${API_BASE}/api/landscapes/${encodeURIComponent(landscapeId)}/versions/${encodeURIComponent(versionId)}/git-links${path}`, {
    method, signal, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  if (response.status === 204) return undefined as T
  const answer = (await response.json().catch(() => ({}))) as T & { error?: string; message?: string; files?: string[] }
  if (!response.ok) throw new GitLinkRequestError(response.status === 403 ? 'forbidden' : (answer.error ?? 'unknown'), answer.message ?? (answer.error ? '' : `HTTP ${response.status}`), answer.files)
  return answer
}

const at = (id: string) => `/${encodeURIComponent(id)}`
export const getGitLinks = (ref: WorkspaceRef, signal?: AbortSignal) => call<GitLinkState>(ref, 'GET', '', undefined, signal)
/** A branch of a repository. */
export interface GitPlace {
  workspace: string
  repository: string
  branch: string
  /** Absent: the one that the version uses for this repository already. */
  token?: string
}
/** One link per workspace DSL of `roots`. */
export const createGitLinks = (ref: WorkspaceRef, settings: GitPlace & Pick<GitLinkSettings, 'firstLink' | 'publishMode' | 'autoPublish'> & { roots: string[] }) => call<{ links: GitLink[] }>(ref, 'POST', '', settings)
export interface FoundWorkspace { root: string; name?: string; linked: boolean }
/** The workspaces of a branch, those that the version follows already included. */
export const findWorkspaces = (ref: WorkspaceRef, place: GitPlace) => call<{ workspaces: FoundWorkspace[] }>(ref, 'POST', '/discover', place)
/** A new token or address goes to every link of the repository. */
export const changeGitLink = (
  ref: WorkspaceRef, id: string, change: Partial<Pick<GitLinkSettings, 'firstLink' | 'publishMode' | 'autoPublish' | 'workspace' | 'repository'>> & { paused?: boolean; token?: string },
) => call<{ link: GitLink }>(ref, 'PATCH', at(id), change)
export const deleteGitLink = (ref: WorkspaceRef, id: string) => call<void>(ref, 'DELETE', at(id))
export const askGitLink = (ref: WorkspaceRef, id: string, action: GitLinkAction, head?: string) => call<{ link: GitLink }>(ref, 'POST', `${at(id)}/requests`, { action, head })
export const decideGitLink = (ref: WorkspaceRef, id: string, decisions: GitDecisions) => call<{ link: GitLink }>(ref, 'POST', `${at(id)}/decisions`, { decisions })

/** The address of the fake Bitbucket of `dev:git-sync` too. `https://bitbucket.org/acme/models/src/main/…`, `git@bitbucket.org:acme/models.git` or `acme/models`. */
export function readRepository(text: string): { workspace: string; repository: string } | null {
  const found = /^(?:https:\/\/(?:[^/@]*@)?bitbucket\.org\/|http:\/\/(?:localhost|127\.0\.0\.1):\d+\/|git@bitbucket\.org:|ssh:\/\/git@bitbucket\.org\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/.exec(text.trim())
  return found ? { workspace: found[1], repository: found[2] } : null
}
