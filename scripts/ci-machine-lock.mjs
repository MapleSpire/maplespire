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
 * One full CI run at a time on a machine, whichever ports, worktree or user
 * account it uses. Two runs on separate containers do not touch each other's
 * data, but they share the processors, and the server suites have time limits.
 *
 * The lock is a listening TCP port on the loopback address, not a file. The
 * system gives it to exactly one process, across accounts, and takes it back
 * when that process ends, however it ends. A file in /tmp left by a killed run
 * could not be removed by another account.
 *
 * It only holds between runs that have this code: a checkout from before it
 * neither waits nor makes anyone wait.
 */

import net from 'node:net'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

const HOST = '127.0.0.1'
export const DEFAULT_MACHINE_LOCK_PORT = 5459
export const DEFAULT_WAIT_MINUTES = 60

/** A whole number in range, or the default when unset or blank. Anything else is
 *  an error: a typo must not turn into "no wait" or "another lock". */
function readSetting(name, raw, fallback, { min, max }) {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = /^[0-9]+$/.test(raw.trim()) ? Number(raw) : NaN
  if (!(value >= min && value <= max)) throw new Error(`${name} must be a whole number from ${min} to ${max}, not "${raw}"`)
  return value
}

export function machineLockSettings(env = process.env) {
  return {
    port: readSetting('CI_LOCAL_LOCK_PORT', env.CI_LOCAL_LOCK_PORT, DEFAULT_MACHINE_LOCK_PORT, { min: 1, max: 65_535 }),
    waitMs: readSetting('CI_LOCAL_WAIT_MINUTES', env.CI_LOCAL_WAIT_MINUTES, DEFAULT_WAIT_MINUTES, { min: 0, max: 24 * 60 }) * 60_000,
  }
}

/** @returns {Promise<(() => void) | null>} its release, or null if it is taken */
function tryTake(port, description) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {})
      socket.end(description)
    })
    server.once('error', (error) => (error.code === 'EADDRINUSE' ? resolve(null) : reject(error)))
    server.listen({ host: HOST, port, exclusive: true }, () => {
      server.unref()
      resolve(() => server.close())
    })
  })
}

/** What the holder says about itself. It says nothing while it is inside a
 *  synchronous step (lint, build), or if it is not a ci-local run at all. */
function askHolder(port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    let text = ''
    const socket = net.connect({ host: HOST, port })
    const finish = () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(text.trim().slice(0, 300) || `no answer on port ${port}: a run in lint or build, or another program`)
    }
    const timer = setTimeout(finish, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => { text += chunk })
    socket.on('error', finish)
    socket.on('close', finish)
  })
}

/**
 * Wait for the machine, at most `waitMs`.
 *
 * @returns {Promise<{ ok: true, release: () => void } | { ok: false, holder: string }>}
 */
export async function acquireMachineLock({ port, waitMs, description, log = console.log, pollMs = 5_000, reportMs = 60_000 }) {
  const start = Date.now()
  let nextReport = start
  for (;;) {
    const release = await tryTake(port, description)
    if (release) return { ok: true, release }
    const now = Date.now()
    if (now - start >= waitMs) return { ok: false, holder: await askHolder(port) }
    if (now >= nextReport) {
      nextReport = now + reportMs
      log(`Waiting for the machine (${Math.round((now - start) / 60_000)} of ${Math.round(waitMs / 60_000)} min). Held by: ${await askHolder(port)}`)
    }
    await sleep(Math.min(pollMs, Math.max(1, start + waitMs - Date.now())))
  }
}
