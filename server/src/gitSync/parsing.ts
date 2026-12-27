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

import { Worker } from 'node:worker_threads'
import { GitSyncError } from './errors.js'
import type { SyncOperations, Texts } from './types.js'

const PARSER_TIMEOUT_MS = 70_000
const WORKER_TIMEOUT_MS = 60_000

export const parserConfigured = () => Boolean(process.env.STRUCTURIZR_PARSER_URL?.trim())

/** One workspace as the official parser reads it: its JSON, or why it refuses it. */
export type Parsed = { json: string } | { refused: string; line?: number }

/**
 * Has the official parser (`tools/structurizr-dsl-parser`, ParseServer) read
 * `root`, then read it again with each set of changes laid over the files.
 */
export async function parseWorkspaces(files: ReadonlyMap<string, Buffer>, root: string, changes: readonly Texts[] = []): Promise<Parsed[]> {
  const url = process.env.STRUCTURIZR_PARSER_URL?.trim().replace(/\/$/, '')
  if (!url) throw new GitSyncError('parser-unavailable', 'STRUCTURIZR_PARSER_URL is not set')
  const encoded = Object.fromEntries([...files].map(([path, content]) => [path, content.toString('base64')]))
  let answer: Response
  try {
    answer = await fetch(`${url}/parse`, {
      method: 'POST', body: JSON.stringify({ root, files: encoded, changes }), signal: AbortSignal.timeout(PARSER_TIMEOUT_MS),
    })
  } catch (error) {
    throw new GitSyncError('parser-unavailable', `the Structurizr parser does not answer: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!answer.ok) {
    // Anything but "busy" is about these files: the same ones would fail again, and may stop the service for everyone.
    const code = [429, 502, 503].includes(answer.status) ? 'parser-unavailable' : 'dsl-unread'
    throw new GitSyncError(code, `the Structurizr parser failed: ${answer.status} ${(await answer.text().catch(() => '')).slice(0, 500)}`)
  }
  const { workspaces } = (await answer.json()) as { workspaces: Array<{ error?: string; line?: number }> }
  return workspaces.map((workspace) => (workspace.error === undefined
    ? { json: JSON.stringify(workspace) } : { refused: workspace.error, line: workspace.line }))
}

/** `seed` makes the ids of new items: the same for a link at every run. */
export type RunSync = <K extends keyof SyncOperations>(operation: K, input: SyncOperations[K]['in'], seed: string) => Promise<SyncOperations[K]['out']>

export const runSyncInWorker: RunSync = async (operation, input, seed) => {
  const worker = new Worker(new URL('./syncWorker.mjs', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 512 } })
  let timer: NodeJS.Timeout | undefined
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`the sync worker did not finish "${operation}" in ${WORKER_TIMEOUT_MS} ms`)), WORKER_TIMEOUT_MS)
      worker.on('message', (message: { result: never } | { error: string }) =>
        ('error' in message ? reject(new Error(message.error)) : resolve(message.result)))
      worker.on('error', reject)
      worker.on('exit', (code) => reject(new Error(`the sync worker exited with code ${code}`)))
      worker.postMessage({ operation, input, seed })
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
}
