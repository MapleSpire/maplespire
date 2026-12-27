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

/** The routes of the Git link: who may call which, under which key, and what never comes out. */

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import type { Pool } from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FAKE_TOKEN, FakeBitbucket } from '../testing/fakeBitbucket.js'

type Answer = { status(code: number): { json(body: unknown): void } }
const gate = vi.hoisted(() => ({ write: true, admin: true, access: true, inOrg: true }))
const store = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn(), create: vi.fn(), change: vi.fn(), remove: vi.fn(), ask: vi.fn(), access: vi.fn(), same: vi.fn(), token: vi.fn() }))

vi.mock('../rbac/workspaceGate.js', async (importOriginal) => ({
  canonicalWorkspaceKey: (await importOriginal<typeof import('../rbac/workspaceGate.js')>()).canonicalWorkspaceKey,
  requireLandscapeInOrg: vi.fn(async (_pool: unknown, _req: unknown, res: Answer) => {
    if (!gate.inOrg) res.status(403).json({ error: 'forbidden' })
    return gate.inOrg
  }),
  checkWorkspaceAccess: vi.fn(async () => gate.access),
  canWriteVersion: vi.fn(async () => gate.write),
  // As the real one: null when the caller may write, and it answers otherwise.
  refuseLandscapeMutation: vi.fn(async (_pool: unknown, _req: unknown, res: Answer) => {
    if (gate.write) return null
    res.status(403).json({ error: 'Forbidden' })
    return 403
  }),
  requireOrgAdmin: vi.fn(async (_pool: unknown, _req: unknown, res: Answer) => {
    if (!gate.admin) res.status(403).json({ error: 'forbidden' })
    return gate.admin
  }),
}))
vi.mock('./links.js', () => ({
  getGitLink: store.get, createGitLinks: store.create, changeGitLink: store.change,
  changeGitLinks: async (pool: unknown, key: unknown, changes: Array<[string, unknown]>) => { let all = true; for (const [id, change] of changes) all = await store.change(pool, key, id, change) as boolean && all; return all }, deleteGitLink: store.remove, askGitLink: store.ask, gitLinkAccess: store.access,
  listGitLinks: store.list, gitLinksOfRepository: store.same, repositoryToken: store.token,
}))

const { registerGitSyncRoutes } = await import('./routes.js')
const { decryptSecret, encryptSecret } = await import('../ai/core/crypto.js')

const KEY = { landscapeId: 'ls-1', versionId: 'v-1' }
const SETTINGS = { workspace: 'acme', repository: 'models', branch: 'main', roots: ['shop.dsl'], token: FAKE_TOKEN, firstLink: 'import', publishMode: 'pull-request', autoPublish: false }

describe('Git link routes', () => {
  let server: Server
  let base: string
  let git: FakeBitbucket
  let version: { kind: string; status: string } | undefined
  let nudges: number

  beforeEach(async () => {
    Object.assign(gate, { write: true, admin: true, access: true, inOrg: true })
    for (const mock of Object.values(store)) mock.mockReset()
    store.get.mockResolvedValue({ id: 'link-1' })
    store.list.mockResolvedValue([{ id: 'link-1' }])
    store.create.mockResolvedValue(['link-1'])
    store.change.mockResolvedValue(true)
    store.same.mockResolvedValue(['link-1'])
    store.token.mockResolvedValue(null)
    version = { kind: 'version', status: 'active' }
    nudges = 0
    git = new FakeBitbucket('acme', 'models', { 'shop.dsl': 'workspace {\n}\n' })
    vi.stubEnv('BITBUCKET_API_URL', `${await git.listen()}/2.0`)
    vi.stubEnv('STRUCTURIZR_PARSER_URL', 'http://127.0.0.1:9')
    vi.stubEnv('AI_KEY_SECRET', 'test-only')
    const pool = {
      query: async (sql: string) => ({ rows: sql.includes('default_version_id') ? [{ default_version_id: KEY.versionId }] : version ? [version] : [] }),
    } as unknown as Pool
    const app = express()
    app.use(express.json())
    registerGitSyncRoutes(app, { pool, queueRunning: () => true, nudge: () => { nudges += 1 } })
    server = createServer(app)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/landscapes/ls-1/versions`
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await git.close()
    await new Promise<void>((resolve) => { server.close(() => resolve()) })
  })

  const call = async (method: string, path = '', body?: unknown, versionId = KEY.versionId) => {
    const response = await fetch(`${base}/${versionId}/git-links${path}`, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const text = await response.text()
    return { status: response.status, text, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
  }

  it('keeps the link under the real version when the app names the default one by its alias', async () => {
    expect((await call('GET', '', undefined, 'current')).status).toBe(200)
    expect(store.list).toHaveBeenCalledWith(expect.anything(), KEY)
    expect((await call('POST', '', SETTINGS, 'current')).status).toBe(201)
    expect(store.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ key: KEY }))
  })

  it('says to the screen what the caller may do, and answers once', async () => {
    expect((await call('GET')).body).toMatchObject({ configured: true, mayEdit: true, mayLink: true })
    gate.admin = false
    expect((await call('GET')).body).toMatchObject({ links: [{ id: 'link-1' }], mayEdit: true, mayLink: false })
    gate.write = false
    expect((await call('GET')).body).toMatchObject({ mayEdit: false, mayLink: false })
    gate.access = false
    expect((await call('GET')).status).toBe(403)
  })

  it('takes a link from an administrator only, and questions from who may edit', async () => {
    gate.admin = false
    expect((await call('POST', '', SETTINGS)).status).toBe(403)
    expect((await call('POST', '/discover', SETTINGS)).status).toBe(403)
    expect((await call('PATCH', '/link-1', { paused: true })).status).toBe(403)
    expect((await call('DELETE', '/link-1')).status).toBe(403)
    expect((await call('POST', '/link-1/requests', { action: 'publish' })).status).toBe(200)
    gate.write = false
    expect((await call('POST', '/link-1/requests', { action: 'publish' })).status).toBe(403)
    expect((await call('POST', '/link-1/decisions', { decisions: { 'gone:a': { choice: 'delete' } } })).status).toBe(403)
    expect([store.create, store.change, store.remove].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0])
    expect(store.ask).toHaveBeenCalledTimes(1)
  })

  it('finds the workspaces of a branch, keeps nothing, and links several at once', async () => {
    git.push({ 'shop.dsl': '// ours\nworkspace "Shop" {\n}\n', 'bank/bank.dsl': 'workspace {\n  !include part.dsl\n}\n', 'bank/part.dsl': 'model {\n}\n', 'README.md': 'workspace' })
    store.list.mockResolvedValue([
      { id: 'link-1', workspace: 'Acme', repository: 'Models', branch: 'main', root: 'shop.dsl' }, { id: 'x', workspace: 'acme', repository: 'models', branch: 'next', root: 'bank/bank.dsl' },
    ])
    const { workspace, repository, branch, token } = SETTINGS
    const answer = await call('POST', '/discover', { workspace, repository, branch, token })
    expect(answer).toMatchObject({ status: 200, body: { workspaces: [{ root: 'bank/bank.dsl', linked: false }, { root: 'shop.dsl', name: 'Shop', linked: true }] } })
    expect(answer.text).not.toContain(FAKE_TOKEN)
    expect([store.create, store.change].map((mock) => mock.mock.calls.length)).toEqual([0, 0])
    expect(nudges).toBe(0)
    expect(await call('POST', '/discover', { workspace, repository, branch: 'nowhere', token })).toMatchObject({ status: 422, body: { error: 'git-not-found' } })
    expect(await call('POST', '/discover', { workspace, repository, branch })).toMatchObject({ status: 422, body: { error: 'token-needed' } })
    git.failing = { match: /\/src\/[0-9a-f]+\/bank/, status: 503 }
    expect(await call('POST', '/discover', { workspace, repository, branch, token })).toMatchObject({ status: 422, body: { error: 'git-unavailable' } })
    git.failing = null

    store.create.mockResolvedValue(['link-3', 'link-2'])
    store.same.mockResolvedValue(['link-1', 'link-2', 'link-3'])
    store.list.mockResolvedValue([{ id: 'link-1' }, { id: 'link-2' }, { id: 'link-3' }])
    expect(await call('POST', '', { ...SETTINGS, roots: ['bank/bank.dsl', 'shop.dsl', 'bank/bank.dsl'] })).toMatchObject({ status: 201, body: { links: [{ id: 'link-3' }, { id: 'link-2' }] } })
    expect(store.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ roots: ['bank/bank.dsl', 'shop.dsl'] }))
    // The token goes to the links that were there: the new ones have it.
    expect(store.change.mock.calls.map(([, , id]) => id as string)).toEqual(['link-1'])
  })

  it('encrypts the token and never gives it back', async () => {
    const answer = await call('POST', '', SETTINGS)
    expect(answer.text).not.toContain(FAKE_TOKEN)
    const [, saved] = store.create.mock.calls[0] as [unknown, { tokenEnc: string; tokenHint: string }]
    expect(JSON.stringify(saved)).not.toContain(FAKE_TOKEN)
    expect(nudges).toBe(1)
  })

  it('says at once that a token, a branch or a file is wrong', async () => {
    expect((await call('POST', '', { ...SETTINGS, roots: ['shop.dsl', 'other.dsl'] })).body).toEqual({ error: 'no-such-file', files: ['shop.dsl'] })
    expect(await call('POST', '', { ...SETTINGS, token: 'another-token' })).toMatchObject({ status: 422, body: { error: 'git-access' } })
    expect(await call('POST', '', { ...SETTINGS, branch: 'nowhere' })).toMatchObject({ status: 422, body: { error: 'git-not-found' } })
    expect(store.create).not.toHaveBeenCalled()
  })

  it.each([
    ['a repository with a slash', { repository: 'a/b' }], ['a path that climbs', { roots: ['../shop.dsl'] }], ['another kind of file', { roots: ['shop.dsl', 'README.md'] }],
    ['no file', { roots: [] }], ['a path alone', { roots: 'shop.dsl' }], ['too many files', { roots: Array.from({ length: 101 }, (_, n) => `${n}.dsl`) }],
    ['a token on two lines', { token: 'abcdefgh\nX: y' }], ['an unknown mode', { publishMode: 'force' }], ['no choice', { autoPublish: undefined }],
  ])('refuses %s', async (_name, wrong) => {
    expect(await call('POST', '', { ...SETTINGS, ...wrong })).toMatchObject({ status: 400, body: { error: 'invalid' } })
  })

  it('takes the new address of the same repository, and of no other', async () => {
    const commit = git.branches.get('main')!
    const at = (known: object) => store.access.mockResolvedValue({ branch: 'main', commits: [commit], tokenEnc: encryptSecret(FAKE_TOKEN), pulls: [], state: 's1', ...known })
    const move = async (repository: string) => {
      const { status, body } = await call('PATCH', '/link-1', { workspace: 'acme', repository })
      return [status, body.error]
    }
    at({})
    git.push({ 'shop.dsl': 'workspace "Shop" {\n}\n' })
    git.repository = 'renamed'
    expect(await move('models')).toEqual([422, 'git-not-found'])
    expect(await move('../x')).toEqual([400, 'invalid'])
    expect((await call('PATCH', '/link-1', { workspace: 'acme' })).status).toBe(400)
    at({ commits: ['f'.repeat(40)] })
    expect(await move('renamed')).toEqual([422, 'other-repository'])
    at({ pulls: [{ id: 1, branch: 'maplespire/edits-1' }] })
    expect(await move('renamed')).toEqual([422, 'other-repository'])
    // A pull request of someone else under the same number.
    git.branches.set('feature', commit)
    git.pulls.push({ id: 1, title: 'Theirs', description: '', from: 'feature', into: 'main', state: 'OPEN' })
    expect(await move('renamed')).toEqual([422, 'other-repository'])
    // A failure of Bitbucket is not "another repository".
    git.failing = { match: /pullrequests/, status: 503 }
    expect(await move('renamed')).toEqual([422, 'git-unavailable'])
    git.failing = null
    expect(store.change).not.toHaveBeenCalled()
    // One of the known commits is enough: the history may have been rewritten.
    at({ commits: ['f'.repeat(40), commit] })
    store.change.mockResolvedValueOnce(false)
    expect(await move('renamed')).toEqual([409, 'link-changed'])
    store.change.mockReset().mockResolvedValue(true)
    expect(await move('renamed')).toEqual([200, undefined])
    expect(store.change).toHaveBeenCalledWith(expect.anything(), KEY, 'link-1', { workspace: 'acme', repository: 'renamed', state: 's1' })
  })

  it('takes the token that the version uses for this repository already, when none is given', async () => {
    const { token: _, ...settings } = SETTINGS
    expect(await call('POST', '', settings)).toMatchObject({ status: 422, body: { error: 'token-needed' } })
    store.token.mockResolvedValue(encryptSecret(FAKE_TOKEN))
    const answer = await call('POST', '', settings)
    expect(answer.status).toBe(201)
    expect(answer.text).not.toContain(FAKE_TOKEN)
    expect(store.token).toHaveBeenLastCalledWith(expect.anything(), KEY, { workspace: 'acme', repository: 'models' })
    expect(decryptSecret((store.create.mock.calls[0] as [unknown, { tokenEnc: string }])[1].tokenEnc)).toBe(FAKE_TOKEN)
  })

  it('gives a new token or address to every link of the repository, once each of them was checked', async () => {
    store.same.mockResolvedValue(['link-1', 'link-2'])
    expect((await call('PATCH', '/link-2', { token: 'a-new-token', paused: true })).status).toBe(200)
    const token = { enc: expect.any(String) as string, hint: expect.any(String) as string }
    expect(store.change.mock.calls.map(([, , ...rest]) => rest as unknown[])).toEqual([['link-1', { token }], ['link-2', { token, paused: true }]])
    // What only concerns one link stays with it.
    store.change.mockClear()
    await call('PATCH', '/link-2', { autoPublish: true })
    expect(store.change.mock.calls.map(([, , id]) => id as string)).toEqual(['link-2'])

    store.change.mockClear()
    git.repository = 'renamed'
    const known = { branch: 'main', tokenEnc: encryptSecret(FAKE_TOKEN), pulls: [], state: 's' }
    store.access.mockImplementation(async (_pool: unknown, _key: unknown, id: string) => ({ ...known, commits: [id === 'link-1' ? git.branches.get('main')! : 'f'.repeat(40)] }))
    expect(await call('PATCH', '/link-1', { workspace: 'acme', repository: 'renamed' })).toMatchObject({ status: 422, body: { error: 'other-repository' } })
    expect(store.change).not.toHaveBeenCalled()
    store.access.mockResolvedValue({ ...known, commits: [git.branches.get('main')!] })
    expect((await call('PATCH', '/link-1', { workspace: 'acme', repository: 'renamed' })).status).toBe(200)
    expect(store.change).toHaveBeenCalledTimes(2)
    // It follows the same file at the new address already.
    store.change.mockRejectedValue(Object.assign(new Error('duplicate'), { code: '23505' }))
    expect(await call('PATCH', '/link-1', { workspace: 'acme', repository: 'renamed' })).toMatchObject({ status: 409, body: { error: 'already-linked' } })
  })

  it('refuses a draft, and a second link to the same workspace', async () => {
    version = { kind: 'draft', status: 'active' }
    expect(await call('POST', '', SETTINGS)).toMatchObject({ status: 409, body: { error: 'draft-unsupported' } })
    version = { kind: 'version', status: 'active' }
    store.create.mockResolvedValue([])
    expect(await call('POST', '', SETTINGS)).toMatchObject({ status: 409, body: { error: 'already-linked' } })
  })

  it('reads requests and decisions strictly', async () => {
    for (const body of [{}, { action: 'toString' }, { action: 'accept-history' }, { action: 'accept-history', head: 'main' }]) {
      expect((await call('POST', '/link-1/requests', body)).status).toBe(400)
    }
    for (const decisions of [undefined, [], {}, { other: { choice: 'x' } }, { 'gone:a': null }, { 'field:a:name': { choice: 'git', seen: { git: 1, app: 'x' } } }]) {
      expect((await call('POST', '/link-1/decisions', { decisions })).status).toBe(400)
    }
    expect(store.ask).not.toHaveBeenCalled()
  })

  it('leaves the tokens of the other links alone when none was typed', async () => {
    store.token.mockResolvedValue(encryptSecret(FAKE_TOKEN))
    store.same.mockResolvedValue(['link-1', 'link-9'])
    const { token: _, ...settings } = SETTINGS
    expect((await call('POST', '', settings)).status).toBe(201)
    expect(store.change).not.toHaveBeenCalled()
  })
})
