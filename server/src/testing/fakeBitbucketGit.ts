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

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import type { Commit, FakeBitbucket } from './fakeBitbucket.js'

/**
 * Real Git on the fake Bitbucket: its commits have the hashes that Git gives them,
 * and a bare repository on disk serves `git clone` and `git push` through
 * `git http-backend`. For one person who tries the sync: no password, no lock.
 */

/** Marks a file whose bytes are not UTF-8: each character after it is one byte. */
const BYTES = '\uFFFF'
export const bytesOf = (text: string): Buffer => (text.startsWith(BYTES) ? Buffer.from(text.slice(1), 'latin1') : Buffer.from(text))
export function textOf(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes)
  } catch {
    return BYTES + Buffer.from(bytes).toString('latin1')
  }
}

interface GitObject { hash: string; type: string; content: Buffer }

/** The objects of a commit, itself last. The same commit always gives the same ones. */
export function commitObjects({ files, parents, message, order = 0 }: Commit): { hash: string; objects: GitObject[] } {
  const objects: GitObject[] = []
  const add = (type: string, content: Buffer): string => {
    const hash = createHash('sha1').update(`${type} ${content.length}\0`).update(content).digest('hex')
    objects.push({ hash, type, content })
    return hash
  }
  const tree = (entries: Array<[path: string, text: string]>): string => {
    const folders = new Map<string, Array<[string, string]>>()
    const lines: Array<{ sortedAs: Buffer; line: Buffer }> = []
    const line = (mode: string, name: string, hash: string, sortedAs = name) =>
      lines.push({ sortedAs: Buffer.from(sortedAs), line: Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(hash, 'hex')]) })
    for (const [path, text] of entries) {
      const slash = path.indexOf('/')
      if (slash < 0) line('100644', path, add('blob', bytesOf(text)))
      else folders.set(path.slice(0, slash), [...folders.get(path.slice(0, slash)) ?? [], [path.slice(slash + 1), text]])
    }
    for (const [name, inside] of folders) line('40000', name, tree(inside), `${name}/`)
    return add('tree', Buffer.concat(lines.sort((a, b) => Buffer.compare(a.sortedAs, b.sortedAs)).map((entry) => entry.line)))
  }
  const root = tree(Object.entries(files))
  const by = `Faux Bitbucket <faux@example.test> ${1_766_534_400 + order * 60} +0000`
  const hash = add('commit', Buffer.from([`tree ${root}`, ...parents.map((parent) => `parent ${parent}`), `author ${by}`, `committer ${by}`, '', message, ''].join('\n')))
  return { hash, objects }
}

function git(directory: string, ...args: string[]): Buffer {
  const { status, stdout, stderr } = spawnSync('git', ['--git-dir', directory, ...args], { maxBuffer: 64 * 1024 * 1024 })
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`)
  return stdout
}

const branchesOf = (directory: string) => new Map(git(directory, 'for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads').toString().split('\n').filter(Boolean)
  .map((line) => line.split(' ') as [string, string]))

/** Brings the bare repository to what the fake one holds. */
function write(fake: FakeBitbucket, directory: string): void {
  if (!existsSync(join(directory, 'HEAD'))) {
    mkdirSync(directory, { recursive: true })
    git(directory, 'init', '--quiet', '--bare', '--initial-branch=main')
    for (const [key, value] of [['http.receivepack', 'true'], ['gc.auto', '0'], ['receive.autogc', 'false']]) git(directory, 'config', key, value)
  }
  for (const commit of fake.commits.values()) {
    if (commit.order === undefined) continue
    for (const { hash, type, content } of commitObjects(commit).objects) {
      const file = join(directory, 'objects', hash.slice(0, 2), hash.slice(2))
      if (existsSync(file)) continue
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content])))
    }
  }
  const there = branchesOf(directory)
  for (const name of there.keys()) if (!fake.branches.has(name)) git(directory, 'update-ref', '-d', `refs/heads/${name}`)
  for (const [name, hash] of fake.branches) if (there.get(name) !== hash) git(directory, 'update-ref', `refs/heads/${name}`, hash)
}

/** Takes in what was pushed. */
function read(fake: FakeBitbucket, directory: string): void {
  const pushed = branchesOf(directory)
  for (const name of fake.branches.keys()) if (!pushed.has(name)) fake.branches.delete(name)
  for (const [name, head] of pushed) {
    for (const hash of git(directory, 'rev-list', '--reverse', '--topo-order', head).toString().split('\n').filter(Boolean)) {
      if (fake.commits.has(hash)) continue
      const [parents, ...message] = git(directory, 'show', '--no-patch', '--format=%P%n%B', hash).toString().split('\n')
      const files: Record<string, string> = {}
      for (const entry of git(directory, 'ls-tree', '-r', '-z', hash).toString().split('\0').filter(Boolean)) {
        const [, type, blob, path] = /^\d+ (\w+) (\w+)\t([\s\S]*)$/.exec(entry)!
        if (type === 'blob') files[path] = textOf(git(directory, 'cat-file', 'blob', blob))
      }
      fake.commits.set(hash, { files, parents: parents.split(' ').filter(Boolean), message: message.join('\n').trimEnd() })
    }
    fake.branches.set(name, head)
  }
}

export async function serveGit(fake: FakeBitbucket, directory: string, req: IncomingMessage, res: ServerResponse, path: string, query: string, body: Buffer): Promise<void> {
  write(fake, directory)
  const header = (name: string) => String(req.headers[name] ?? '')
  const child = spawn('git', ['http-backend'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env, GIT_PROJECT_ROOT: directory, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method,
      CONTENT_TYPE: header('content-type'), CONTENT_LENGTH: String(body.length), HTTP_CONTENT_ENCODING: header('content-encoding'),
      GIT_PROTOCOL: header('git-protocol'), REMOTE_USER: 'collegue', REMOTE_ADDR: '127.0.0.1',
    },
  })
  const chunks: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk) })
  child.stdin.on('error', () => {})
  child.stdin.end(body)
  await new Promise<void>((resolve, reject) => { child.on('error', reject).on('close', () => resolve()) })
  if (path === '/git-receive-pack') read(fake, directory)
  const answer = Buffer.concat(chunks)
  const end = answer.indexOf('\r\n\r\n')
  let status = 200
  for (const line of answer.subarray(0, Math.max(end, 0)).toString('latin1').split('\r\n').filter(Boolean)) {
    const at = line.indexOf(':')
    const [name, value] = [line.slice(0, at), line.slice(at + 1).trim()]
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10)
    else res.setHeader(name, value)
  }
  res.writeHead(status).end(answer.subarray(end + 4))
}
