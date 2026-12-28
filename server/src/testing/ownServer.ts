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
 * A port for a server a test starts, and the proof that this server answers.
 *
 * Asking the OS for a port, closing it and giving its number to a child leaves
 * the number free until the child binds it, seconds later. Any `listen(0)` of
 * another file can get it meanwhile. Seen on 2026-12-27: a test's HTTP server
 * that answers 200 `{}` to everything was taken for a cell, and got its calls
 */
import type { ChildProcess } from 'node:child_process'
import dgram from 'node:dgram'
import net from 'node:net'

/** Below what any OS here hands out by itself (Linux 32768+, macOS and Windows
 * 49152+) and below Kubernetes NodePorts: the range of `scripts/free-ports.mjs`,
 * which `src/` cannot import. */
export const TEST_PORTS = { from: 20_000, to: 29_999 }

/** Held until this process ends, so that no claimed port is given twice. */
const claims: dgram.Socket[] = []

/** The UDP port of the same number, as a token: TCP does not see it, one
 * process at a time can hold it, and the kernel frees it when that one dies. */
function claim(port: number): Promise<dgram.Socket | null> {
  return new Promise((resolve) => {
    const token = dgram.createSocket('udp4')
    token.once('error', () => { token.close(); resolve(null) })
    token.bind({ port, address: '127.0.0.1', exclusive: true }, () => { token.unref(); resolve(token) })
  })
}

function canListen(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code !== 'EADDRINUSE' && error.code !== 'EACCES'))
    probe.listen({ port, host }, () => probe.close(() => resolve(true)))
  })
}

/** A free port that no `listen(0)` gets and no other caller of this, in any
 * process of the machine (or of the container), is given while this process lives. */
export async function claimPort(random: () => number = Math.random): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const port = TEST_PORTS.from + Math.floor(random() * (TEST_PORTS.to - TEST_PORTS.from + 1))
    const token = await claim(port)
    if (!token) continue
    // Both: a wildcard bind can succeed beside a loopback-only holder, and the reverse.
    if (await canListen(port) && await canListen(port, '127.0.0.1')) {
      claims.push(token)
      return port
    }
    token.close()
  }
  throw new Error(`no free port in ${TEST_PORTS.from}-${TEST_PORTS.to}`)
}

export interface OwnServer { child: ChildProcess; port: number; output: () => string }

/** Which server this child says it is, once IT listens on this port:
 * `index.ts` or `syncCells/routerMain.ts`. */
function listensAs({ port, output }: OwnServer): 'cell' | 'router' | null {
  const said = output()
  if (said.includes(`MapleSpire sync server running on http://localhost:${port}\n`)) return 'cell'
  return said.split('\n').some((line) => line.includes('"sync.router.ready"') && line.includes(`"port":${port},`)) ? 'router' : null
}

/**
 * Ready, and it is this child that says so. A cell bound to 127.0.0.1, as the
 * tests start it, owns that address once it listens. The router binds every
 * address, beside which macOS lets a stranger hold 127.0.0.1: its answer must
 * then be a router's, and only `claimPort` keeps another router away.
 */
export async function isOwnServerReady(server: OwnServer): Promise<boolean> {
  const kind = listensAs(server)
  if (!kind) return false
  const ready = await fetch(`http://127.0.0.1:${server.port}/api/ready`, { signal: AbortSignal.timeout(5_000) })
    .then(async (response) => response.ok
      && (kind === 'cell' || (await response.json() as { role?: string } | null)?.role === 'owner-aware-ws-router'))
    .catch(() => false)
  return ready && server.child.exitCode === null && server.child.signalCode === null
}

/** Resolves once `isOwnServerReady`. A child that ends first, as one whose port
 * is taken does, is an error that shows what it said. */
export async function untilOwnServerReady(server: OwnServer, name = 'server', withinMs = 120_000): Promise<void> {
  const by = Date.now() + withinMs
  while (!await isOwnServerReady(server)) {
    const { exitCode, signalCode } = server.child
    if (exitCode !== null || signalCode !== null) {
      throw new Error(`${name} exited ${exitCode ?? signalCode} before it was ready on port ${server.port}:\n${server.output().slice(-4000)}`)
    }
    if (Date.now() > by) {
      server.child.kill('SIGKILL')
      throw new Error(`${name} never ready on port ${server.port}:\n${server.output().slice(-4000)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
