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
 * Runs the official Structurizr parser as a local HTTP service, for the Git sync
 * of a development server (`STRUCTURIZR_PARSER_URL`). Needs Docker, not Java.
 *
 *   node scripts/structurizr-parser.mjs --port 8790
 *
 * The container gets no volume but the parser itself, no capability, and only
 * the loopback interface of this machine reaches it. It can still open
 * connections, because Docker publishes no port of a network without a way out:
 * in production it belongs on an internal network with the server.
 */

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'structurizr-dsl-parser')
// The image of `structurizr-goldens.mjs`, which checks that the parser reads the same thing.
const IMAGE = 'maven:3.9-eclipse-temurin-21@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320'

const { values: { port } } = parseArgs({ options: { port: { type: 'string', default: '8790' } } })
if (!/^\d+$/.test(port)) throw new Error(`--port ${port} is not a port`)
const name = `maplespire-structurizr-parser-${port}`

const build = spawnSync('docker', ['run', '--rm', '-v', 'maplespire-git-sync-m2:/root/.m2', '-v', `${TOOL}:/src`, '-w', '/src',
  IMAGE, 'mvn', '-q', '-B', 'package'], { stdio: 'inherit' })
if (build.status !== 0) process.exit(build.status ?? 1)

// A container that an earlier run left behind holds the port and the name.
spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
const start = () => spawn('docker', ['run', '--rm', '--name', name, '-p', `127.0.0.1:${port}:8790`,
  '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1g', '--pids-limit', '256',
  '--user', '1000:1000', '-e', 'LANG=C.UTF-8', '-v', `${path.join(TOOL, 'target')}:/app:ro`,
  IMAGE, 'java', '-Xmx768m', '-XX:+UnlockExperimentalVMOptions', '-XX:hashCode=2', '-Dsun.jnu.encoding=UTF-8',
  '-cp', '/app/structurizr-dsl-parser.jar:/app/lib/*', 'com.maplespire.structurizr.ParseServer', '8790'], { stdio: 'inherit' })
const stop = () => spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' })
// The service halts on a workspace that it cannot finish. A container that ran for a while starts again.
const keep = (startedAt = Date.now()) => start().on('exit', (code) => (Date.now() - startedAt > 5_000 ? keep() : process.exit(code ?? 1)))
keep()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { stop(); process.exit(0) })
