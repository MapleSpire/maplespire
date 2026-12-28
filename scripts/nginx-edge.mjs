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
 * The configuration the web image runs, for a given environment: the SHIPPED
 * script under a real `sh`, then the substitution envsubst does. The entrypoint
 * and nginx itself are exercised by `server/qa/routerEdge/`, not here.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url))
export const EDGE_TEMPLATE = readFileSync(at('docker/nginx/nginx.conf'), 'utf8').replace(/\r\n/g, '\n')
export const EDGE_DOCKERFILE = readFileSync(at('docker/nginx/Dockerfile'), 'utf8').replace(/\r\n/g, '\n')
export const EDGE_SCRIPT = at('docker/nginx/16-edge-upstreams.envsh')

/** The defaults the image declares, read from its `ENV` instructions. */
export const EDGE_IMAGE_ENV = Object.fromEntries(
  [...EDGE_DOCKERFILE.slice(EDGE_DOCKERFILE.lastIndexOf('\nFROM ')).matchAll(/^(?:ENV)?\s+([A-Z][A-Z0-9_]*)=(\S+)/gm)]
    .map(([, name, value]) => [name, value]),
)

/** The /etc/hosts of a container. */
const CONTAINER_HOSTS = '127.0.0.1 localhost\n::1 localhost ip6-localhost\n'

// The script reads /etc/hosts. Here it gets `hosts` instead: the file of the machine
// that runs the tests may not name localhost (on Windows, those lines are comments).
const READ_HOSTS = `awk() {
  [ $# = 4 ] && [ "$4" = /etc/hosts ] || { echo 'renderEdge: unexpected call to awk' >&2; exit 97; }
  printf '%s' "$RENDER_EDGE_HOSTS" | command awk "$1" "$2" "$3"
}`

/** @returns {{ status: number, stderr: string, config: string | null }} */
export function renderEdge(environment = {}, { resolvers = '127.0.0.11', hosts = CONTAINER_HOSTS } = {}) {
  const names = ['EDGE_HTTP_SERVERS', 'EDGE_WS_SERVERS']
  // `set -eu` is what 15-local-resolvers.envsh leaves behind for this script.
  const shell = spawnSync('sh', ['-c', `${READ_HOSTS}\nset -eu; . "$0"; ${names.map((name) => `printf '%s\\0' "$${name}"`).join('; ')}`, EDGE_SCRIPT], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...EDGE_IMAGE_ENV, NGINX_LOCAL_RESOLVERS: resolvers, RENDER_EDGE_HOSTS: hosts, ...environment },
  })
  if (shell.error) throw shell.error
  if (shell.status !== 0) return { status: shell.status, stderr: shell.stderr, config: null }
  const values = shell.stdout.split('\0')
  const config = names.reduce((text, name, index) => text.replaceAll(`\${${name}}`, values[index]), EDGE_TEMPLATE)
  return { status: 0, stderr: shell.stderr, config }
}
