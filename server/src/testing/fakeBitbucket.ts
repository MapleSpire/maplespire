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

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { bytesOf, commitObjects, serveGit, textOf } from './fakeBitbucketGit.js'

/**
 * The part of Bitbucket Cloud that the Git sync uses, in memory, for the tests
 * and for trying the sync without a real repository (`scripts/fake-bitbucket.ts`).
 * The answers follow what was measured on Bitbucket on 24 December 2026: a stale
 * `parents` is a 400, a branch that is absent a 404.
 *
 * `/` is a page to edit a file and to merge a pull request, as a colleague would. With
 * a `gitDirectory`, `/<workspace>/<repository>.git` can also be cloned and pushed to.
 */

type Files = Record<string, string>
/** `order`: absent from a commit that was pushed with Git, whose objects are in `gitDirectory`. */
export interface Commit { files: Files; parents: string[]; message: string; order?: number }
interface Pull { id: number; title: string; description: string; from: string; into: string; state: 'OPEN' | 'MERGED' | 'DECLINED'; /** What it held when it was closed. */ head?: string }

export const FAKE_TOKEN = 'fake-bitbucket-token'

export class FakeBitbucket {
  readonly commits = new Map<string, Commit>()
  readonly branches = new Map<string, string>()
  readonly pulls: Pull[] = []
  /** `METHOD /path` of every call to the API. */
  readonly calls: string[] = []
  /** Answers these calls with a status, for tests of failures. */
  failing: { match: RegExp; status: number } | null = null
  /** Called after each request, for who keeps the repository in a file. */
  changed = (): void => {}
  /** One request at a time: a push with Git and a commit of the app must not cross. */
  private last: Promise<void> = Promise.resolve()
  private readonly server = createServer((req, res) => {
    void content(req).then((bytes) => {
      this.last = this.last.then(() => this.answer(req, res, bytes)).then(() => this.changed())
        .catch((error: unknown) => send(res, 500, { error: { message: String(error) } }))
    }, () => {})
  })

  constructor(readonly workspace: string, public repository: string, files: Files, private readonly gitDirectory?: string) {
    this.branches.set('main', this.write(files, [], 'first'))
  }

  /** The whole repository, to find it again after a restart. */
  dump(): string {
    return JSON.stringify({ repository: this.repository, commits: [...this.commits], branches: [...this.branches], pulls: this.pulls })
  }

  load(dumped: string): void {
    const { repository = this.repository, commits, branches, pulls } = JSON.parse(dumped) as { repository?: string; commits: Array<[string, Commit]>; branches: Array<[string, string]>; pulls: Pull[] }
    this.repository = repository
    this.commits.clear()
    this.branches.clear()
    for (const [hash, commit] of commits) this.commits.set(hash, commit)
    for (const [name, hash] of branches) this.branches.set(name, hash)
    this.pulls.splice(0, this.pulls.length, ...pulls)
  }

  async listen(port = 0): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', resolve)
    })
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise((resolve) => { this.server.close(resolve) })
  }

  files(branch = 'main'): Files {
    return this.commits.get(this.branches.get(branch) ?? '')?.files ?? {}
  }

  /** What a colleague pushes. `undefined` deletes a file. */
  push(changes: Record<string, string | undefined>, { branch = 'main', message = 'by hand' } = {}): string {
    const parent = this.branches.get(branch)!
    const files = Object.fromEntries(Object.entries({ ...this.files(branch), ...changes }).filter((file): file is [string, string] => file[1] !== undefined))
    this.branches.set(branch, this.write(files, [parent], message))
    return this.branches.get(branch)!
  }

  /** A forced push: the former commits are no longer in the branch. */
  rewrite(files: Files): string {
    this.branches.set('main', this.write(files, [], 'rewritten'))
    return this.branches.get('main')!
  }

  /** False when both sides changed the same file. */
  merge(id: number): boolean {
    const pull = this.pulls.find((candidate) => candidate.id === id)
    const [ours, theirs] = [this.branches.get(pull?.into ?? ''), this.branches.get(pull?.from ?? '')]
    if (!pull || pull.state !== 'OPEN' || !ours || !theirs) return false
    const base = this.files0(this.mergeBase(ours, theirs))
    const [mine, other] = [this.files0(ours), this.files0(theirs)]
    const merged: Files = { ...mine }
    for (const path of new Set([...Object.keys(base), ...Object.keys(other)])) {
      if (other[path] === base[path]) continue
      if (mine[path] !== base[path] && mine[path] !== other[path]) return false
      if (other[path] === undefined) delete merged[path]
      else merged[path] = other[path]
    }
    this.branches.set(pull.into, this.write(merged, [ours, theirs], `Merged #${id}`))
    this.branches.delete(pull.from)
    pull.head = theirs
    pull.state = 'MERGED'
    return true
  }

  decline(id: number): void {
    const pull = this.pulls.find((candidate) => candidate.id === id)
    if (pull?.state === 'OPEN') Object.assign(pull, { state: 'DECLINED', head: this.branches.get(pull.from) })
  }

  private files0 = (commit: string | undefined): Files => this.commits.get(commit ?? '')?.files ?? {}

  private write(files: Files, parents: string[], message: string): string {
    const commit = { files, parents, message, order: this.commits.size }
    const { hash } = commitObjects(commit)
    this.commits.set(hash, commit)
    return hash
  }

  private ancestors(commit: string): Set<string> {
    const seen = new Set<string>()
    const next = [commit]
    for (let hash = next.pop(); hash; hash = next.pop()) {
      if (seen.has(hash)) continue
      seen.add(hash)
      next.push(...this.commits.get(hash)?.parents ?? [])
    }
    return seen
  }

  private mergeBase(a: string, b: string): string | undefined {
    const known = this.ancestors(b)
    return [...this.ancestors(a)].find((hash) => known.has(hash))
  }

  private async answer(req: IncomingMessage, res: ServerResponse, bytes: Buffer): Promise<void> {
    const origin = `http://${req.headers.host}`
    const url = new URL(req.url ?? '/', origin)
    const body = new Response(new Uint8Array(bytes), { headers: { 'content-type': req.headers['content-type'] ?? 'application/json' } })
    const prefix = `/2.0/repositories/${this.workspace}/${this.repository}`
    const clone = `/${this.workspace}/${this.repository}.git`
    if (this.gitDirectory && url.pathname.startsWith(`${clone}/`)) return serveGit(this, this.gitDirectory, req, res, url.pathname.slice(clone.length), url.search.slice(1), bytes)
    if (!url.pathname.startsWith('/2.0/')) return this.page(req, res, url, body)

    const path = decodeURIComponent(url.pathname.slice(prefix.length))
    this.calls.push(`${req.method} ${path}`)
    const fail = (status: number, message: string) => send(res, status, { type: 'error', error: { message } })
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) return fail(401, 'Token is invalid, expired, or not supported for this endpoint.')
    if (!url.pathname.startsWith(`${prefix}/`)) return fail(404, 'Repository not found')
    if (this.failing?.match.test(`${req.method} ${path}`)) return fail(this.failing.status, 'made to fail')
    const pullJson = (pull: Pull) => ({ id: pull.id, state: pull.state, title: pull.title, source: { branch: { name: pull.from }, commit: { hash: (pull.head ?? this.branches.get(pull.from))?.slice(0, 12) } }, destination: { branch: { name: pull.into } }, links: { html: { href: `${origin}/#pull-${pull.id}` } } })

    const [, area, ...rest] = path.split('/')
    if (area === 'refs') {
      const name = rest.slice(1).join('/')
      if (req.method === 'POST') {
        const { name: created, target } = await body.json() as { name: string; target: { hash: string } }
        if (this.branches.has(created) || !this.commits.has(target.hash)) return fail(400, `Branch "${created}" already exists.`)
        this.branches.set(created, target.hash)
        return send(res, 201, { name: created, target })
      }
      if (!this.branches.has(name)) return fail(404, `No such branch: ${name}`)
      if (req.method === 'DELETE') {
        this.branches.delete(name)
        return send(res, 204)
      }
      return send(res, 200, { name, target: { hash: this.branches.get(name) } })
    }
    if (area === 'src' && req.method === 'POST') {
      const form = await body.formData()
      const [branch, parent, message] = ['branch', 'parents', 'message'].map((field) => String(form.get(field) ?? ''))
      if (this.branches.get(branch) !== parent) return fail(400, 'parents does not match the branch')
      const changes: Files = {}
      for (const [field, value] of form) if (typeof value !== 'string') changes[field.replace(/^\//, '')] = textOf(new Uint8Array(await value.arrayBuffer()))
      this.push(changes, { branch, message })
      return send(res, 201)
    }
    if (area === 'src') {
      const [commit, ...file] = rest
      const files = this.commits.get(commit)?.files
      if (!files) return fail(404, 'Commit not found')
      const name = file.join('/')
      if (name === '') return send(res, 200, { values: Object.entries(files).map(([entry, text]) => ({ type: 'commit_file', path: entry, size: bytesOf(text).length })) })
      if (files[name] === undefined) return fail(404, `No such file or directory: ${name}`)
      res.writeHead(200, { 'content-type': 'text/plain' }).end(bytesOf(files[name]))
      return
    }
    if (area === 'commit') {
      const commit = this.commits.get(rest[0])
      return commit ? send(res, 200, { hash: rest[0], parents: commit.parents.map((hash) => ({ hash })) }) : fail(404, 'Commit not found')
    }
    if (area === 'commits') {
      const [now, old] = [rest[0], url.searchParams.get('exclude') ?? ''].map((start) => (start ? [...this.commits.keys()].find((hash) => hash.startsWith(start)) : undefined))
      if (!now || !old) return fail(404, 'Commit not found')
      const known = this.ancestors(old)
      return send(res, 200, { values: [...this.ancestors(now)].filter((hash) => !known.has(hash)).map((hash) => ({ hash, parents: this.commits.get(hash)!.parents.map((parent) => ({ hash: parent })) })) })
    }
    if (area === 'merge-base') {
      const base = this.mergeBase(...rest[0].split('..') as [string, string])
      return base ? send(res, 200, { hash: base }) : fail(404, 'No common ancestor')
    }
    if (area === 'diffstat') {
      const [now, old] = rest[0].split('..').map((commit) => this.files0(commit))
      const side = (files: Files, file: string) => (files[file] === undefined ? null : { path: file })
      const changed = [...new Set([...Object.keys(now), ...Object.keys(old)])].filter((file) => now[file] !== old[file])
      return send(res, 200, { values: changed.map((file) => ({ old: side(old, file), new: side(now, file) })) })
    }
    if (area === 'pullrequests' && req.method === 'POST' && rest.length === 0) {
      const { title, description, source, destination } = await body.json() as { title: string; description: string; source: { branch: { name: string } }; destination: { branch: { name: string } } }
      const [from, into] = [source.branch.name, destination.branch.name]
      if (!this.branches.has(from) || !this.branches.has(into)) return fail(400, 'branch not found')
      const known = this.pulls.find((pull) => pull.state === 'OPEN' && pull.from === from && pull.into === into)
      if (known) return send(res, 201, pullJson(Object.assign(known, { title, description })))
      const pull: Pull = { id: this.pulls.length + 1, title, description, from, into, state: 'OPEN' }
      this.pulls.push(pull)
      return send(res, 201, pullJson(pull))
    }
    if (area === 'pullrequests' && req.method === 'GET' && rest.length === 0) {
      // Only the open ones, unless asked for others.
      const states = url.searchParams.getAll('state'), from = /^source\.branch\.name = "([^"]*)"$/.exec(url.searchParams.get('q') ?? '')?.[1]
      return send(res, 200, { values: this.pulls.filter((pull) => (states.length > 0 ? states : ['OPEN']).includes(pull.state) && (from === undefined || pull.from === from)).map(pullJson) })
    }
    const pull = area === 'pullrequests' ? this.pulls.find(({ id }) => id === Number(rest[0])) : undefined
    if (!pull) return fail(404, 'not found')
    if (rest[1] === 'decline') {
      if (pull.state !== 'OPEN') return fail(400, 'This pull request is already closed.')
      this.decline(pull.id)
    }
    return send(res, 200, pullJson(pull))
  }

  /** The page of the colleague. */
  private async page(req: IncomingMessage, res: ServerResponse, url: URL, body: Response): Promise<void> {
    if (req.method === 'POST') {
      // A page of another origin must not push here.
      if (req.headers.origin && req.headers.origin !== url.origin) return send(res, 403, {})
      const form = new URLSearchParams(await body.text())
      let note = ''
      if (url.pathname === '/save' && form.get('head') !== this.branches.get('main')) note = '?stale'
      else if (url.pathname === '/save') this.push({ [form.get('path')!]: form.get('text')!.replace(/\r\n/g, '\n') })
      if (url.pathname === '/merge' && !this.merge(Number(form.get('id')))) note = '?conflict'
      if (url.pathname === '/rename' && /^[\w.-]*\w$/.test(form.get('name') ?? '')) this.repository = form.get('name')!
      if (url.pathname === '/decline') this.decline(Number(form.get('id')))
      res.writeHead(303, { location: `/${note}` }).end()
      return
    }
    const escape = (text: string) => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`)
    const pulls = [...this.pulls].reverse().map((pull) => {
      const [old, now] = [this.files0(this.mergeBase(this.branches.get(pull.into)!, this.branches.get(pull.from) ?? '')), this.files(pull.from)]
      const diff = pull.state === 'OPEN' ? Object.keys(now).filter((path) => now[path] !== old[path]).map((path) => `${path}\n${lineDiff(old[path] ?? '', now[path])}`).join('\n') : ''
      return `<section id="pull-${pull.id}"><h3>#${pull.id} ${escape(pull.title)} — ${pull.state}</h3><pre>${escape(pull.description)}</pre>${diff && `<pre class="diff">${escape(diff)}</pre>`}
        ${pull.state === 'OPEN' ? `<form method="post"><input type="hidden" name="id" value="${pull.id}"><button formaction="/merge">Fusionner</button> <button formaction="/decline">Refuser</button></form>` : ''}</section>`
    })
    const files = Object.entries(this.files()).map(([path, text]) => (bytesOf(text).toString() !== text ? `<p>${escape(path)} (fichier binaire)</p>` :
      `<details open><summary>${escape(path)}</summary><form method="post" action="/save"><input type="hidden" name="path" value="${escape(path)}"><input type="hidden" name="head" value="${this.branches.get('main')}"><textarea name="text" rows="${Math.min(40, text.split('\n').length + 1)}">\n${escape(text)}</textarea><br><button>Enregistrer un commit sur main</button></form></details>`))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html lang="fr"><title>Faux Bitbucket</title>
      <style>body{font:15px system-ui;max-width:900px;margin:2rem auto;padding:0 1rem}textarea{width:100%;font:13px monospace}pre{white-space:pre-wrap;background:#f4f4f4;padding:.5rem}section{border:1px solid #ccc;padding:0 1rem 1rem;margin:1rem 0}</style>
      <h1>Faux Bitbucket : ${escape(this.workspace)}/${escape(this.repository)}</h1><p>Ce dépôt n’existe que sur cet ordinateur. Il sert à essayer la synchronisation.</p>
      ${this.gitDirectory ? `<pre>git clone ${escape(`${url.origin}/${this.workspace}/${this.repository}.git`)}</pre>` : ''}
      <form method="post" action="/rename"><input name="name" value="${escape(this.repository)}" aria-label="Nom du dépôt"> <button>Renommer le dépôt</button></form>
      ${url.search === '?conflict' ? '<p><b>Fusion impossible : main a changé le même fichier.</b></p>' : ''}
      ${url.search === '?stale' ? '<p><b>Rien n’a été enregistré : main a changé depuis l’ouverture de la page. La voici à jour.</b></p>' : ''}
      <h2>Pull requests</h2>${pulls.join('') || '<p>Aucune.</p>'}<h2>Fichiers de main</h2>${files.join('')}</html>`)
  }
}

async function content(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

function send(res: ServerResponse, status: number, body?: object): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(body && JSON.stringify(body))
}

/** The whole file, with the lines that left and those that came in their place: an added id alone does not say whose it is. */
function lineDiff(old: string, now: string): string {
  const [before, after] = [old.split('\n'), now.split('\n')]
  // common[i][j]: the most lines that before[i…] and after[j…] can share.
  const common = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0))
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      common[i][j] = before[i] === after[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1])
    }
  }
  const lines: string[] = []
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      lines.push(`  ${before[i]}`)
      i += 1
      j += 1
    } else if (i < before.length && (j === after.length || common[i + 1][j] >= common[i][j + 1])) {
      lines.push(`- ${before[i]}`)
      i += 1
    } else {
      lines.push(`+ ${after[j]}`)
      j += 1
    }
  }
  return lines.join('\n')
}
