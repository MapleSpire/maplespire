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

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { findFreePorts } from './free-ports.mjs'
import { DEFAULT_WAIT_MINUTES, acquireMachineLock, machineLockSettings } from './ci-machine-lock.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const MODULE = new URL('./ci-machine-lock.mjs', import.meta.url).href
const freePort = async () => (await findFreePorts(1))[0]
const quick = { pollMs: 20, log: () => {} }

/** A real other process that holds the lock until it is killed. It must never
 *  outlive the test: `t.after` stops it when an assertion fails, and the end of
 *  its stdin stops it when this very process is killed. */
async function holderProcess(t, port) {
  const code = `import { acquireMachineLock } from ${JSON.stringify(MODULE)}
    process.stdin.on('end', () => process.exit()).resume()
    const lock = await acquireMachineLock({ port: ${port}, waitMs: 0, description: 'run-a' })
    console.log(lock.ok ? 'held' : 'refused')`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  const [first] = await once(child.stdout, 'data')
  assert.equal(String(first).trim(), 'held')
  return child
}

test('a second run waits, says who holds the machine, and starts once it is free', async () => {
  const port = await freePort()
  const first = await acquireMachineLock({ ...quick, port, waitMs: 0, description: 'run-a' })
  assert.equal(first.ok, true)
  const lines = []
  let started = false
  const second = acquireMachineLock({ ...quick, port, waitMs: 10_000, description: 'run-b', log: (line) => lines.push(line) })
    .then((lock) => {
      started = true
      return lock
    })
  await sleep(200)
  assert.equal(started, false, 'the second run did not wait')
  assert.match(lines.join('\n'), /Held by: run-a/)
  first.release()
  const lock = await second
  assert.equal(lock.ok, true)
  lock.release()
})

test('the wait is bounded, and the refusal names the holder', async () => {
  const port = await freePort()
  const first = await acquireMachineLock({ ...quick, port, waitMs: 0, description: 'run-a' })
  const second = await acquireMachineLock({ ...quick, port, waitMs: 100, description: 'run-b' })
  assert.deepEqual(second, { ok: false, holder: 'run-a' })
  first.release()
})

test('a killed run leaves nothing behind', async (t) => {
  const port = await freePort()
  const child = await holderProcess(t, port)
  assert.equal((await acquireMachineLock({ ...quick, port, waitMs: 0, description: 'b' })).ok, false)
  child.kill('SIGKILL')
  await once(child, 'exit')
  const next = await acquireMachineLock({ ...quick, port, waitMs: 5_000, description: 'b' })
  assert.equal(next.ok, true)
  next.release()
})

test('settings: defaults, zero wait, and a typo is an error', () => {
  assert.equal(machineLockSettings({}).waitMs, DEFAULT_WAIT_MINUTES * 60_000)
  assert.equal(machineLockSettings({ CI_LOCAL_WAIT_MINUTES: ' ' }).waitMs, DEFAULT_WAIT_MINUTES * 60_000)
  assert.equal(machineLockSettings({ CI_LOCAL_WAIT_MINUTES: '0' }).waitMs, 0)
  assert.throws(() => machineLockSettings({ CI_LOCAL_WAIT_MINUTES: '1h' }), /CI_LOCAL_WAIT_MINUTES/)
  assert.throws(() => machineLockSettings({ CI_LOCAL_LOCK_PORT: '0' }), /CI_LOCAL_LOCK_PORT/)
})

// The wire. No docker or npm on PATH, so a regression cannot start a real run.
test('ci-local refuses while the machine is held on OTHER container ports, starting nothing', async (t) => {
  const port = await freePort()
  await holderProcess(t, port)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key)))
  Object.assign(env, {
    PATH: path.dirname(process.execPath),
    CI_LOCAL_LOCK_PORT: String(port),
    CI_LOCAL_WAIT_MINUTES: '0',
    CI_LOCAL_PG_PORT: '59975',
    CI_LOCAL_REDIS_PORT: '59976',
  })
  const run = spawnSync(process.execPath, ['scripts/ci-local.mjs'], { cwd: ROOT, encoding: 'utf8', env, timeout: 20_000 })
  assert.equal(run.status, 3, run.stdout + run.stderr)
  assert.match(run.stderr, /still busy.*run-a/)
  assert.doesNotMatch(run.stdout + run.stderr, /Postgres :|Docker is not reachable/)
})

// ci-local runs one harness half BESIDE its other steps. The machine is given
// back only when the process ends, so every way out must come after that half.
test('ci-local keeps the machine until its parallel step has ended', () => {
  const source = readFileSync(path.join(ROOT, 'scripts/ci-local.mjs'), 'utf8')
  const at = (text) => {
    assert.equal(source.split(text).length, 2, `expected exactly once: ${text}`)
    return source.indexOf(text)
  }
  const taken = at('await acquireMachineLock(')
  const services = at('\n  startServices()\n')
  const started = at('const realTimeHarness = runStreamed(')
  const ended = at('await realTimeHarness')
  assert.ok(taken < services && services < started && started < ended)
  assert.doesNotMatch(source, /machine\.release/, 'the lock is given back before the process ends')
  // `run()` exits the process on failure; `runStreamed()` does not.
  assert.doesNotMatch(source.slice(started, ended), /[^a-zA-Z.]run\(|process\.exit|\bthrow\b/, 'a way out while the parallel step still runs')
})
