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

// The Git sync's isolate: reading, comparing and editing a whole repository would
// hold the sync server's event loop. One operation per worker; the parent
// (`parsing.ts`) terminates it. The files come from a repository: whatever
// they do to this isolate stays in it.

import { createHash } from 'node:crypto'
import { parentPort } from 'node:worker_threads'
import { runSync } from './structurizrSync.gen.js'

parentPort?.once('message', ({ operation, input, seed }) => {
  const idFor = (key) => createHash('sha256').update(`${seed}:${key}`).digest('hex').slice(0, 10)
  try {
    parentPort.postMessage({ result: runSync(operation, input, idFor) })
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
})
