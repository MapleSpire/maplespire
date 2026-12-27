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

import { randomUUID } from 'node:crypto'
import type { Express, Request, Response } from 'express'
import type { Pool } from 'pg'
import { aiCryptoAvailable, decryptSecret, encryptSecret, keyHint } from '../ai/core/crypto.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { canonicalWorkspaceKey, canWriteVersion, checkWorkspaceAccess, refuseLandscapeMutation, requireLandscapeInOrg, requireOrgAdmin } from '../rbac/workspaceGate.js'
import { bitbucket, isBranch, isPullRequestOf, isSlug, type RepositoryRef } from './bitbucket.js'
import { workspacesIn } from './discover.js'
import { GitSyncError } from './errors.js'
import {
  askGitLink, changeGitLink, changeGitLinks, createGitLinks, deleteGitLink, getGitLink, gitLinkAccess, gitLinksOfRepository, listGitLinks, repositoryToken, type LinkSettingsChange, type Requests,
} from './links.js'
import { parserConfigured } from './parsing.js'
import type { Decision } from './types.js'

/**
 * The Git links of a version: one per Structurizr workspace that it follows. Classified in `syncCells/routeClasses.ts` as
 * `global`: a route reads and writes `git_links`, and the queue of the owner cell
 * does the work.
 *
 *   GET    …/git-links               → { links, configured, mayEdit, mayLink }
 *   POST   …/git-links               { workspace, repository, branch, roots, token?, firstLink, publishMode, autoPublish } → { links }
 *   POST   …/git-links/discover      { workspace, repository, branch, token? } → { workspaces: [{ root, name?, linked }] }
 *   PATCH  …/git-links/:id           { paused?, publishMode?, autoPublish?, firstLink?, token?, workspace? + repository? }
 *   DELETE …/git-links/:id           the model stays, and the repository too
 *   POST   …/git-links/:id/requests  { action: 'sync'|'publish'|'stamp'|'retry'|'accept-history', head? }
 *   POST   …/git-links/:id/decisions { decisions: { <key>: { choice, seen? } } }
 *
 * The links of one repository share its token and its address: a new link may come without a
 * token, and a change of either goes to all of them.
 *
 * Linking gives a repository access to a workspace, and people of the workspace
 * a way to write in the repository: an administrator of the organization does it.
 * Who may edit the workspace may publish and answer the questions. The token goes
 * in and never comes out.
 */

export interface GitSyncRouteDeps {
  pool: Pool
  /** False when no queue runs in this process. */
  queueRunning: () => boolean
  nudge: () => void
}

const MAX_DECISIONS = 5_000
/** Workspaces linked at once. */
const MAX_ROOTS = 100
/** For a gate that is asked and must not answer the request (`canWriteVersion`). */
const SINK = { status: () => SINK, json: () => SINK } as unknown as Response

const keyOf = (req: Request): WorkspaceKey => ({ landscapeId: String(req.params.landscapeId), versionId: String(req.params.versionId) })
const isDslPath = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 400 && value.endsWith('.dsl') && !/[\\\0]/.test(value) && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
const isToken = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{8,1000}$/.test(value)
/** There is no such pull request. Another failure stays one. */
const notFound = (error: unknown): false => {
  if (error instanceof GitSyncError && error.code === 'git-not-found') return false
  throw error
}
const oneOf = <T extends string>(value: unknown, choices: readonly T[]): value is T => choices.includes(value as T)
const PUBLISH = ['pull-request', 'direct'] as const
const FIRST = ['import', 'match'] as const

const ACTIONS: Record<string, (head: unknown) => Requests | undefined> = {
  sync: () => ({ check: randomUUID() }),
  publish: () => ({ publish: randomUUID() }),
  stamp: () => ({ stamp: randomUUID() }),
  retry: () => ({ retry: randomUUID() }),
  // The head that the person saw: a later rewriting is asked about again.
  'accept-history': (head) => (typeof head === 'string' && /^[0-9a-f]{40}$/.test(head) ? { acceptHistory: head } : undefined),
}

export function registerGitSyncRoutes(app: Express, { pool, queueRunning, nudge }: GitSyncRouteDeps): void {
  const route = (work: (req: Request, res: Response, key: WorkspaceKey) => Promise<void>) => async (req: Request, res: Response) => {
    try {
      // The app names the default version by its alias; the link is kept under the real one.
      const key = await canonicalWorkspaceKey(pool, keyOf(req))
      if (key) await work(req, res, key)
      else res.status(404).json({ error: 'Version not found' })
    } catch (error) {
      // Never the body of the request: it may hold the token.
      console.error('[git-sync] route failed:', error)
      if (!res.headersSent) res.status(500).json({ error: 'Failed' })
    }
  }
  const mayWrite = async (req: Request, res: Response, key: WorkspaceKey) =>
    (await refuseLandscapeMutation(pool, req, res, key.landscapeId, key.versionId)) === null
  const mayLink = async (req: Request, res: Response, key: WorkspaceKey) => (await mayWrite(req, res, key)) && requireOrgAdmin(pool, req, res)
  const idOf = (req: Request) => String(req.params.linkId)
  const answer = async (res: Response, key: WorkspaceKey, id: string, status = 200) => {
    const link = await getGitLink(pool, key, id)
    if (link) res.status(status).json({ link })
    else res.status(404).json({ error: 'not-linked' })
  }

  /**
   * Whether the link can go on at this address: its last commit must be there, and its open
   * pull requests. A copy of the repository that holds both does as well as a new name.
   * `state` is what the link was then, for `changeGitLink`.
   */
  const checkAddress = async (key: WorkspaceKey, id: string, ref: RepositoryRef, newToken: string | undefined): Promise<{ state: string } | { status: number; error: string; message?: string }> => {
    const link = await gitLinkAccess(pool, key, id)
    if (!link) return { status: 404, error: 'not-linked' }
    const token = newToken ?? decryptSecret(link.tokenEnc)
    if (!token) return { status: 422, error: 'token-unreadable' }
    try {
      const host = bitbucket(ref, token)
      const head = await host.branchHead(link.branch)
      const holds = async (commit: string) => commit === head || host.isAncestor(commit, head)
      let known = link.commits.length === 0
      for (const commit of link.commits) known ||= await holds(commit)
      for (const { id, branch } of link.pulls) known &&= await host.pullRequest(id).then((pull) => isPullRequestOf(pull, branch), notFound)
      if (!known) return { status: 422, error: 'other-repository' }
      return { state: link.state }
    } catch (error) {
      if (!(error instanceof GitSyncError)) throw error
      return { status: 422, error: error.code, message: error.message }
    }
  }

  app.get('/api/landscapes/:landscapeId/versions/:versionId/git-links', route(async (req, res, key) => {
    if (!(await requireLandscapeInOrg(pool, req, res, key.landscapeId))) return
    if (!(await checkWorkspaceAccess(pool, req, key))) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    const mayEdit = await canWriteVersion(pool, req, key.landscapeId, key.versionId)
    res.json({
      links: await listGitLinks(pool, key), configured: queueRunning() && parserConfigured() && aiCryptoAvailable(),
      mayEdit, mayLink: mayEdit && await requireOrgAdmin(pool, req, SINK),
    })
  }))

  /**
   * The branch that someone who may link names in the body, and its files. Null once refused:
   * a wrong name or token is said now, to the person who typed it.
   */
  const openRepository = async (req: Request, res: Response, key: WorkspaceKey) => {
    const { workspace, repository, branch, token } = (req.body ?? {}) as Record<string, unknown>
    if (!isSlug(workspace) || !isSlug(repository) || !isBranch(branch) || (token !== undefined && !isToken(token))) {
      res.status(400).json({ error: 'invalid' })
      return null
    }
    if (!queueRunning() || !parserConfigured() || !aiCryptoAvailable()) {
      res.status(503).json({ error: 'not-configured' })
      return null
    }
    const { rows: [version] } = await pool.query<{ kind: string; status: string }>(
      'SELECT kind, status FROM versions WHERE id = $1 AND landscape_id = $2', [key.versionId, key.landscapeId])
    if (!version) {
      res.status(404).json({ error: 'Version not found' })
      return null
    }
    if (version.kind === 'draft' || version.status !== 'active') {
      res.status(409).json({ error: version.kind === 'draft' ? 'draft-unsupported' : 'version-not-active' })
      return null
    }
    const kept = token === undefined ? await repositoryToken(pool, key, { workspace, repository }) : null
    if (token === undefined && kept === null) {
      res.status(422).json({ error: 'token-needed' })
      return null
    }
    const used = isToken(token) ? token : decryptSecret(kept!)
    if (!used) {
      res.status(422).json({ error: 'token-unreadable' })
      return null
    }
    try {
      const host = bitbucket({ workspace, repository }, used)
      const head = await host.branchHead(branch)
      const files = (await host.list(head)).filter(isDslPath)
      return { workspace, repository, branch, token: used, files, read: () => host.read(head, files) }
    } catch (error) {
      refuse(res, error)
      return null
    }
  }
  const refuse = (res: Response, error: unknown) => {
    if (!(error instanceof GitSyncError)) throw error
    res.status(422).json({ error: error.code, message: error.message })
  }

  app.post('/api/landscapes/:landscapeId/versions/:versionId/git-links/discover', route(async (req, res, key) => {
    if (!(await mayLink(req, res, key))) return
    const opened = await openRepository(req, res, key)
    if (!opened) return
    const { workspace, repository, branch, read } = opened
    let files: Map<string, Buffer>
    try {
      files = await read()
    } catch (error) {
      refuse(res, error)
      return
    }
    const same = (one: string, other: string) => one.toLowerCase() === other.toLowerCase()
    const linked = new Set((await listGitLinks(pool, key))
      .filter((link) => same(link.workspace, workspace) && same(link.repository, repository) && link.branch === branch).map(({ root }) => root))
    res.json({ workspaces: workspacesIn(files).map((found) => ({ ...found, linked: linked.has(found.root) })) })
  }))

  app.post('/api/landscapes/:landscapeId/versions/:versionId/git-links', route(async (req, res, key) => {
    if (!(await mayLink(req, res, key))) return
    const { roots, token, firstLink, publishMode, autoPublish } = (req.body ?? {}) as Record<string, unknown>
    if (!Array.isArray(roots) || roots.length === 0 || roots.length > MAX_ROOTS || !roots.every(isDslPath)
      || !oneOf(firstLink, FIRST) || !oneOf(publishMode, PUBLISH) || typeof autoPublish !== 'boolean') {
      res.status(400).json({ error: 'invalid' })
      return
    }
    const opened = await openRepository(req, res, key)
    if (!opened) return
    const { workspace, repository, branch, files } = opened
    if (!roots.every((root) => files.includes(root))) {
      res.status(422).json({ error: 'no-such-file', files: files.slice(0, 200) })
      return
    }
    const made = await createGitLinks(pool, {
      key, workspace, repository, branch, roots: [...new Set(roots)], firstLink, publishMode, autoPublish, tokenEnc: encryptSecret(opened.token), tokenHint: keyHint(opened.token),
      createdBy: req.auth?.userId ?? 'anonymous',
    })
    if (made.length === 0) {
      res.status(409).json({ error: 'already-linked' })
      return
    }
    // A new token replaces that of the other workspaces of the repository.
    if (isToken(token)) {
      for (const other of await gitLinksOfRepository(pool, key, made[0])) if (!made.includes(other)) await changeGitLink(pool, key, other, { token: { enc: encryptSecret(token), hint: keyHint(token) } })
    }
    nudge()
    const links = await listGitLinks(pool, key)
    res.status(201).json({ links: made.flatMap((id) => links.find((link) => link.id === id) ?? []) })
  }))

  app.patch('/api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId', route(async (req, res, key) => {
    if (!(await mayLink(req, res, key))) return
    const { paused, publishMode, autoPublish, firstLink, token, workspace, repository } = (req.body ?? {}) as Record<string, unknown>
    const id = idOf(req)
    const invalid = (paused !== undefined && typeof paused !== 'boolean') || (autoPublish !== undefined && typeof autoPublish !== 'boolean')
      || (publishMode !== undefined && !oneOf(publishMode, PUBLISH)) || (firstLink !== undefined && !oneOf(firstLink, FIRST)) || (token !== undefined && !isToken(token))
      || ((workspace !== undefined || repository !== undefined) && (!isSlug(workspace) || !isSlug(repository)))
    if (invalid) {
      res.status(400).json({ error: 'invalid' })
      return
    }
    const shared: LinkSettingsChange = isToken(token) ? { token: { enc: encryptSecret(token), hint: keyHint(token) } } : {}
    const own = { paused, publishMode, autoPublish, firstLink } as LinkSettingsChange
    const ids = shared.token || isSlug(repository) ? await gitLinksOfRepository(pool, key, id) : [id]
    // Every link is checked before the first one changes.
    const states: Record<string, string> = {}
    if (isSlug(workspace) && isSlug(repository)) {
      Object.assign(shared, { workspace, repository })
      for (const other of ids) {
        const checked = await checkAddress(key, other, { workspace, repository }, isToken(token) ? token : undefined)
        if ('error' in checked) {
          const { status, ...refusal } = checked
          res.status(status).json(refusal)
          return
        }
        states[other] = checked.state
      }
    }
    let changed: boolean
    try {
      changed = await changeGitLinks(pool, key, ids.map((other) => [other, { ...shared, ...(other === id ? own : {}), state: states[other] }]))
    } catch (error) {
      // The version follows the same workspace at the new address already.
      if ((error as { code?: string }).code !== '23505') throw error
      res.status(409).json({ error: 'already-linked' })
      return
    }
    nudge()
    if (!changed && (ids.length > 1 || Object.keys(states).length > 0)) {
      res.status(409).json({ error: 'link-changed' })
      return
    }
    await answer(res, key, id)
  }))

  app.delete('/api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId', route(async (req, res, key) => {
    if (!(await mayLink(req, res, key))) return
    await deleteGitLink(pool, key, idOf(req))
    res.status(204).end()
  }))

  app.post('/api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId/requests', route(async (req, res, key) => {
    if (!(await mayWrite(req, res, key))) return
    const { action, head } = (req.body ?? {}) as Record<string, unknown>
    const requests = typeof action === 'string' && Object.hasOwn(ACTIONS, action) ? ACTIONS[action](head) : undefined
    if (!requests) {
      res.status(400).json({ error: 'invalid' })
      return
    }
    await askGitLink(pool, key, idOf(req), { requests })
    nudge()
    await answer(res, key, idOf(req))
  }))

  app.post('/api/landscapes/:landscapeId/versions/:versionId/git-links/:linkId/decisions', route(async (req, res, key) => {
    if (!(await mayWrite(req, res, key))) return
    const decisions = readDecisions((req.body as { decisions?: unknown } | undefined)?.decisions)
    if (!decisions) {
      res.status(400).json({ error: 'invalid' })
      return
    }
    await askGitLink(pool, key, idOf(req), { decisions })
    nudge()
    await answer(res, key, idOf(req))
  }))
}

function readDecisions(given: unknown): Record<string, Decision> | undefined {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return undefined
  const entries = Object.entries(given as Record<string, unknown>)
  if (entries.length === 0 || entries.length > MAX_DECISIONS) return undefined
  const decisions: Record<string, Decision> = {}
  for (const [key, value] of entries) {
    const { choice, seen } = (value ?? {}) as { choice?: unknown; seen?: { git?: unknown; app?: unknown } }
    if (!/^(field|gone|renamed):/.test(key) || typeof choice !== 'string' || choice.length > 100) return undefined
    if (seen !== undefined && (typeof seen?.git !== 'string' || typeof seen.app !== 'string')) return undefined
    decisions[key] = { choice, ...(seen ? { seen: { git: seen.git as string, app: seen.app as string } } : {}) }
  }
  return decisions
}
