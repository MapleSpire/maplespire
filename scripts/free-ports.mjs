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
 * Ports for a harness that boots its own servers.
 *
 * Fixed ports made two CI runs on one machine talk to each other
 * (seen on 2026-12-25):
 * the second run's server could not bind, and its health probe was answered by
 * the first run's server.
 *
 * A free port found here is NOT reserved: another process may take it before
 * the caller binds it. A caller must still check that what answers is the
 * process it started.
 */

import net from 'node:net'

/** Below the range Linux (32768+), macOS and Windows (49152+) hand out to
 *  outgoing connections, and below Kubernetes NodePorts (30000+). */
export const PORT_RANGE = { from: 20_000, to: 29_999 }

/** true: listening is possible. false: the port is held. null: this address
 *  family cannot answer (a host without IPv6). */
function canListen(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', (error) => resolve(error?.code === 'EADDRINUSE' || error?.code === 'EACCES' ? false : null))
    probe.once('listening', () => probe.close(() => resolve(true)))
    if (host) probe.listen(port, host)
    else probe.listen(port)
  })
}

/**
 * Is this port free on every address a local server may use? One after the
 * other, or the probes would collide with each other. All three are needed:
 * on some systems a wildcard bind succeeds beside a loopback-only holder, and
 * the reverse.
 */
export async function isPortFree(port) {
  const answers = []
  for (const host of [undefined, '127.0.0.1', '::1']) answers.push(await canListen(port, host))
  return answers.includes(true) && !answers.includes(false)
}

/** `count` consecutive free ports, starting at a random place of the range so
 *  that two runs started together do not try the same ones. */
export async function findFreePorts(count, { attempts = 50, random = Math.random, isFree = isPortFree } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const first = PORT_RANGE.from + Math.floor(random() * (PORT_RANGE.to - PORT_RANGE.from - count + 2))
    const ports = Array.from({ length: count }, (_, index) => first + index)
    let free = true
    for (const port of ports) free = free && await isFree(port)
    if (free) return ports
  }
  throw new Error(`no ${count} consecutive free ports in ${PORT_RANGE.from}-${PORT_RANGE.to} after ${attempts} attempts`)
}
