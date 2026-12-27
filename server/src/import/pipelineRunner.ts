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
import { envNumber } from '../envNumber.js'
import type { ModelImportFormat } from './jobs.js'
import type { ImportPlan } from './plan.js'

/** Wall-clock ceiling of one pipeline run (parse + map + layout). pret.dsl
 * (20 views) took ~1.4 s under plain Node on the author's machine
 * (2026-12-21, scratchpad spike, not a gate); the ceiling is for a hostile or
 * pathological source, not for a normal one. */
export const IMPORT_PIPELINE_TIMEOUT_MS = envNumber('IMPORT_PIPELINE_TIMEOUT_MS', { fallback: 120_000, minimum: 1_000, maximum: 30 * 60_000 })
/** The isolate's old-generation heap. */
export const IMPORT_PIPELINE_HEAP_MB = envNumber('IMPORT_PIPELINE_HEAP_MB', { fallback: 512, minimum: 64, maximum: 8_192, integer: true })

export type PipelineErrorCode = 'elk-unavailable' | 'parse' | 'pipeline' | 'timeout' | 'worker-crashed' | 'aborted'

/** The pipeline refused or failed. `code` says which; only `worker-crashed`
 * and `timeout` may be worth retrying, and the queue decides. */
export class ImportPipelineError extends Error {
  constructor(readonly code: PipelineErrorCode, message: string) {
    super(message)
    this.name = 'ImportPipelineError'
  }
}

export interface PipelineProgress {
  onPhase?: (phase: 'parsing' | 'layout') => void
  onLayoutProgress?: (done: number, total: number) => void
}

export type CreatePipelineWorker = () => Worker

const defaultWorker: CreatePipelineWorker = () => new Worker(new URL('./pipelineWorker.mjs', import.meta.url), {
  resourceLimits: { maxOldGenerationSizeMb: IMPORT_PIPELINE_HEAP_MB },
})

/**
 * Run the DSL pipeline in a fresh worker and resolve its result.
 *
 * The worker is terminated on EVERY path before this settles — result, error
 * message, crash, deadline — so a run never leaves an isolate behind
 * (`terminate()` is awaited, as `durableHeadsDecoder.ts` retires its worker).
 */
export async function runPipelineInWorker(
  source: string,
  idSeed: string,
  defaultDomainId: string | undefined,
  progress: PipelineProgress = {},
  options: { format?: ModelImportFormat; known?: Record<string, string>; timeoutMs?: number; createWorker?: CreatePipelineWorker; signal?: AbortSignal } = {},
): Promise<ImportPlan> {
  const worker = (options.createWorker ?? defaultWorker)()
  const timeoutMs = options.timeoutMs ?? IMPORT_PIPELINE_TIMEOUT_MS
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  try {
    return await new Promise<ImportPlan>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new ImportPipelineError('timeout', `the import pipeline did not finish in ${timeoutMs} ms`)),
        timeoutMs,
      )
      // Shutdown (architect review, blocking 1): the drain must not wait out
      // a layout. Rejecting here reaches the `finally`, which terminates.
      onAbort = () => reject(new ImportPipelineError('aborted', 'the import pipeline was stopped (shutdown)'))
      if (options.signal?.aborted) onAbort()
      options.signal?.addEventListener('abort', onAbort, { once: true })
      worker.on('message', (message: unknown) => {
        if (!message || typeof message !== 'object') return
        const m = message as Record<string, unknown>
        if (m.type === 'phase' && (m.phase === 'parsing' || m.phase === 'layout')) progress.onPhase?.(m.phase)
        else if (m.type === 'layout') progress.onLayoutProgress?.(Number(m.done), Number(m.total))
        else if (m.type === 'result') resolve(m.result as ImportPlan)
        else if (m.type === 'error') {
          const code = m.code === 'elk-unavailable' || m.code === 'parse' ? m.code : 'pipeline'
          reject(new ImportPipelineError(code, String(m.message)))
        }
      })
      worker.on('error', (error) => reject(new ImportPipelineError('worker-crashed', String(error))))
      worker.on('exit', (code) => reject(new ImportPipelineError('worker-crashed', `the import worker exited with code ${code}`)))
      worker.postMessage({ source, format: options.format, known: options.known, idSeed, defaultDomainId })
    })
  } finally {
    if (timer) clearTimeout(timer)
    // The signal outlives this run (one per queue): never leave a listener on it.
    if (onAbort) options.signal?.removeEventListener('abort', onAbort)
    worker.removeAllListeners('message')
    await worker.terminate()
  }
}
