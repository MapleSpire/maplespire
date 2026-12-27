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

// The stack to try the Git sync: PostgreSQL (Docker, its own volume), the official
// Structurizr parser (Docker), a fake Bitbucket, the server and the web app.
//
//   npm run dev:git-sync              then http://localhost:5201
//   npm run dev:git-sync -- --dev     the web app from its sources, to work on it
//
// The workspace `demo` of Bitbucket is the fake one: repository `demo/modele`, token
// `fake-bitbucket-token`, edited at http://127.0.0.1:5203. Any other workspace is the
// real Bitbucket. Ctrl+C stops everything; the data stays in the Docker volume
// `maplespire-git-sync-pg` and in `.cache/maplespire-git-sync` (remove both to start again).

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const PORT = { web: 5201, server: 3121, database: 5641, bitbucket: 5203, parser: 8792 }
const DATABASE = 'maplespire-git-sync-pg'
const WEB = resolve(root, 'node_modules/.cache/maplespire-git-sync/web')
// Not in node_modules, which `npm ci` empties: this history exists nowhere else.
const REPOSITORY = resolve(root, '.cache/maplespire-git-sync/bitbucket.json')
const VITE = 'node_modules/vite/bin/vite.js'
const WEB_ENV = {
  VITE_DEV_PORT: String(PORT.web), VITE_SYNC_API_URL: `http://localhost:${PORT.server}`, VITE_AUTOMERGE_URL: `ws://localhost:${PORT.server}/automerge`,
  VITE_BOOT_FROM_SERVER: 'true', VITE_MODEL_SHARDING: 'true', VITE_SERVER_READ_MODEL: 'true',
}

/** The containers of this stack: a killed `docker run` leaves its container on Windows. */
const removeContainers = () => {
  spawnSync('docker', ['stop', '-t', '10', DATABASE], { stdio: 'ignore' })
  spawnSync('docker', ['rm', '-f', `maplespire-structurizr-parser-${PORT.parser}`], { stdio: 'ignore' })
}

const children = []
let stopping = false
function start(name, command, args, { cwd = root, env = {} } = {}) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    from.on('data', (data) => to.write(String(data).replace(/^(?=.)/gm, `[${name}] `)))
  }
  child.on('error', (error) => stop(`${name}: ${error.message}`))
  child.on('exit', (code) => { if (!stopping) stop(`${name} stopped (${code})`) })
  children.push(child)
}

function stop(reason) {
  if (stopping) return
  stopping = true
  if (reason) console.error(reason)
  for (const child of children) child.kill()
  removeContainers()
  process.exit(reason ? 1 : 0)
}
process.on('SIGINT', () => stop())
process.on('SIGTERM', () => stop())

async function listening(port, name) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const open = await new Promise((done) => {
      const socket = connect(port, 'localhost', () => { socket.destroy(); done(true) }).on('error', () => done(false))
    })
    if (open) return
    await new Promise((done) => { setTimeout(done, 500) })
  }
  stop(`${name} does not answer on port ${port}`)
}

const tsx = resolve(root, 'server/node_modules/tsx/dist/cli.mjs')
removeContainers()
start('database', 'docker', [
  'run', '--rm', '--name', DATABASE, '-p', `127.0.0.1:${PORT.database}:5432`, '-v', `${DATABASE}:/var/lib/postgresql/data`,
  '-e', 'POSTGRES_USER=maplespire', '-e', 'POSTGRES_PASSWORD=maplespire', '-e', 'POSTGRES_DB=maplespire', 'postgres:16-alpine',
])
start('parser', process.execPath, ['scripts/structurizr-parser.mjs', '--port', String(PORT.parser)])
start('bitbucket', process.execPath, [tsx, 'scripts/fake-bitbucket.ts', '--port', String(PORT.bitbucket), '--state', REPOSITORY], { cwd: resolve(root, 'server') })
await listening(PORT.database, 'the database')
// The first start of a volume opens the port, then starts again.
for (let ready = 0; ready < 3;) {
  ready = spawnSync('docker', ['exec', DATABASE, 'pg_isready', '-h', '127.0.0.1', '-U', 'maplespire'], { stdio: 'ignore' }).status === 0 ? ready + 1 : 0
  await new Promise((done) => { setTimeout(done, 700) })
}
start('server', process.execPath, [tsx, 'src/index.ts'], {
  cwd: resolve(root, 'server'),
  env: {
    // This machine only: any address signs in, and a link may lead to a real repository.
    PORT: String(PORT.server), BIND_ADDRESS: '127.0.0.1', DATABASE_URL: `postgres://maplespire:maplespire@localhost:${PORT.database}/maplespire`, REDIS_URL: '',
    READ_MODEL: 'on', AM_SELECTIVE_SYNC: 'on', AUTH: 'on', AUTH_DEV_LOGIN: 'on', ORG_SEED: 'on', AUTH_SECRET: 'dev-secret-git-sync', EMAIL_PROVIDER: 'local',
    PLATFORM_ADMIN_BOOTSTRAP_EMAIL: 'admin@example.test', APP_URL: `http://localhost:${PORT.web}`, AUTH_COOKIE_NAME: `maplespire_session_${PORT.server}`,
    STRUCTURIZR_PARSER_URL: `http://127.0.0.1:${PORT.parser}`, BITBUCKET_API_URL: `demo=http://127.0.0.1:${PORT.bitbucket}/2.0`,
  },
})

const newest = (path) => (statSync(path).isDirectory()
  ? Math.max(0, ...readdirSync(path).map((name) => newest(join(path, name))))
  : statSync(path).mtimeMs)
const fromSources = process.argv.includes('--dev')
if (!fromSources) {
  const built = join(WEB, 'index.html')
  if (!existsSync(built) || statSync(built).mtimeMs < Math.max(...['src', 'index.html', 'vite.config.ts', 'scripts/dev-git-sync.mjs'].map((path) => newest(resolve(root, path))))) {
    console.log('[web] building the app, about a minute…')
    await new Promise((done) => {
      const build = spawn(process.execPath, [VITE, 'build', '--logLevel', 'warn', '--outDir', WEB, '--emptyOutDir'], { cwd: root, env: { ...process.env, ...WEB_ENV }, stdio: 'inherit' })
      children.push(build)
      build.on('exit', (code) => (code === 0 ? done() : stop(`the build failed (${code})`)))
    })
  }
}
await listening(PORT.server, 'the server')
start('web', process.execPath, [VITE, ...(fromSources ? [] : ['preview', '--outDir', WEB]), '--port', String(PORT.web), '--strictPort'], { env: WEB_ENV })
await listening(PORT.web, 'the web app')
console.log(`Ready: http://localhost:${PORT.web} (any e-mail address signs in), and http://127.0.0.1:${PORT.bitbucket} for the repository.`)
