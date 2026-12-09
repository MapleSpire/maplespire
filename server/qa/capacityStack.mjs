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
 * the capacity harness — the I/O half of the tier harness: capacity databases on the
 * bench's OWN Postgres (never a live stack's), and a server process started on
 * one of them for one sample.
 *
 * Every DDL statement names a database that `isCapacityDatabase` accepted, so
 * nothing here can drop or copy a database outside the `cap_*` family — the
 * the model-epoch design template, `tsum8a-pg`, the CI databases and the demo are out of reach
 * by construction, not by care.
 *
 * The server is stopped with SIGTERM, then SIGKILL after a grace period —
 * never SIGSTOP: a stopped process keeps its Postgres sessions open, and a
 * `DROP DATABASE` behind it would wait on them (owner's constraint).
 */

import { spawn } from 'node:child_process'
import { statfsSync } from 'node:fs'
import pg from 'pg'

import { isCapacityDatabase } from './capacitySeedCore.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function guarded(name) {
  if (!isCapacityDatabase(name)) throw new Error(`refusing DDL on ${JSON.stringify(name)}: not a capacity database`)
  return `"${name}"`
}

/** A one-connection admin pool on the maintenance database of `adminUrl`. */
export function openAdmin(adminUrl) {
  const admin = new pg.Pool({ connectionString: adminUrl, max: 1 })
  admin.on('error', () => undefined)
  return {
    async list() {
      const { rows } = await admin.query('SELECT datname FROM pg_database ORDER BY datname')
      return rows.map((row) => row.datname)
    },
    async sizes() {
      const { rows } = await admin.query(`SELECT datname AS name, pg_database_size(datname)::bigint AS bytes FROM pg_database WHERE datname LIKE 'cap\\_%' ORDER BY datname`)
      return rows.filter((row) => isCapacityDatabase(row.name)).map((row) => ({ name: row.name, bytes: Number(row.bytes) }))
    },
    async drop(name) {
      await admin.query(`DROP DATABASE IF EXISTS ${guarded(name)} WITH (FORCE)`)
    },
    async create(name, { template = null } = {}) {
      const started = performance.now()
      await admin.query(`CREATE DATABASE ${guarded(name)}${template ? ` TEMPLATE ${guarded(template)}` : ''}`)
      return Math.round(performance.now() - started)
    },
    async rename(from, to) {
      await admin.query(`ALTER DATABASE ${guarded(from)} RENAME TO ${guarded(to)}`)
    },
    async end() {
      await admin.end().catch(() => undefined)
    },
  }
}

/** `adminUrl` with its database swapped for `database`. */
export function databaseUrl(adminUrl, database) {
  const url = new URL(adminUrl)
  url.pathname = `/${database}`
  return url.toString()
}

/** Free bytes on the filesystem holding `path` (the Docker data root, for a containerised Postgres). */
export function freeBytes(path) {
  const stats = statfsSync(path)
  return Number(stats.bavail) * Number(stats.bsize)
}

export async function waitForHealth(api, { timeoutMs = 120_000, child = null } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`the server exited (${child.exitCode}) before it was healthy`)
    try {
      const response = await fetch(`${api}/api/health`, { signal: AbortSignal.timeout(3_000) })
      if (response.ok) return
      last = `HTTP ${response.status}`
    } catch (error) {
      last = error.message
    }
    await sleep(500)
  }
  throw new Error(`the server at ${api} was not healthy within ${timeoutMs} ms (${last})`)
}

/**
 * Start the BUILT server (`dist/index.js`) on `databaseUrl` and `port`, wait
 * for health, and return a handle whose `stop()` resolves once the process has
 * exited. The log goes to `logPath` so a void sample carries its cause.
 */
export async function startServer({ cwd, entry = 'dist/index.js', env, port, log, healthTimeoutMs = 180_000 }) {
  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => log?.(chunk))
  child.stderr.on('data', (chunk) => log?.(chunk))
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  const stop = async (graceMs = 20_000) => {
    if (child.exitCode !== null || child.signalCode !== null) return exited
    child.kill('SIGTERM')
    const result = await Promise.race([exited, sleep(graceMs).then(() => null)])
    if (result) return result
    child.kill('SIGKILL')
    return exited
  }
  try {
    await waitForHealth(`http://localhost:${port}`, { timeoutMs: healthTimeoutMs, child })
  } catch (error) {
    await stop()
    throw error
  }
  return { child, stop, pid: child.pid }
}

/** One dev login, so the first user becomes the default org's administrator. */
export async function devLogin(api, email) {
  const response = await fetch(`${api}/api/auth/dev-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`dev login returned HTTP ${response.status}`)
  return response.json()
}

/** Run a child to completion; resolve `{ code, stdout, stderr }`, kill past `timeoutMs`. */
export function runChild(command, args, { cwd, env, timeoutMs = 600_000, log = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk; log?.(chunk) })
    child.stderr.on('data', (chunk) => { stderr += chunk; log?.(chunk) })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}
