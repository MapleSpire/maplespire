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

// The DSL import pipeline's isolate. ELK is synchronous and costly: run
// on the sync server's event loop it would freeze every other workspace's sync
// for the length of a layout. One job per worker; the parent
// (`pipelineRunner.ts`) terminates it on its deadline.
//
// Protocol, one request: { source, format, known?, idSeed, defaultDomainId? } in; out, in order:
//   { type: 'phase', phase }            'parsing' | 'layout'
//   { type: 'layout', done, total }     per diagram
//   { type: 'result', result }          the pipeline's ServerPipelineResult
//   { type: 'error', code, message }    code: 'elk-unavailable' | 'parse' | 'pipeline'

import { createHash } from 'node:crypto'
import { parentPort } from 'node:worker_threads'
import { runStructurizrPipeline } from './structurizrPipeline.gen.js'

/** The n-th id of a job: stable for the job, distinct across jobs.
 * Ten hex characters, the same order of magnitude as the client's
 * seven base-36 ones. */
export function seededIdFactory(seed) {
  let n = 0
  return () => createHash('sha256').update(`${seed}:${n++}`).digest('hex').slice(0, 10)
}

if (parentPort) {
  const port = parentPort
  port.once('message', async (request) => {
    try {
      const result = await runStructurizrPipeline(request.source, {
        format: request.format,
        known: request.known,
        idFactory: seededIdFactory(request.idSeed),
        defaultDomainId: typeof request.defaultDomainId === 'string' ? request.defaultDomainId : undefined,
        onPhase: (phase) => port.postMessage({ type: 'phase', phase }),
        onLayoutProgress: (done, total) => port.postMessage({ type: 'layout', done, total }),
      })
      port.postMessage({ type: 'result', result })
    } catch (error) {
      const name = error && typeof error === 'object' ? error.name : ''
      const code = name === 'ElkUnavailableError'
        ? 'elk-unavailable'
        : name === 'StructurizrParseError' || name === 'StructurizrJsonError' ? 'parse' : 'pipeline'
      port.postMessage({ type: 'error', code, message: error instanceof Error ? error.message : String(error) })
    }
  })
}
