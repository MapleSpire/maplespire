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

import { getHeapStatistics } from 'node:v8'
import { processWasmMemoryGauge } from '../wasmMemoryGauge.js'
import type { WorkspaceKey } from './projector.js'
import type { StaticCompactionReport } from './staticBaselineCompaction.js'
import type { Queryable } from './types.js'

/**
 * The memory guard of an IN-PROCESS compaction pass.
 *
 * `applyStaticBaselineCompaction` runs inside the sync server. Streamed
 *, it holds ONE segment or base document at a time and frees it, but
 * keeps P's served snapshots and detached winners in the heap until its
 * commit. Automerge's wasm32 memory is capped at 4 GiB and never shrinks; an
 * out-of-memory there, or in the V8 heap, ends the process and live sync with
 * it.
 *
 * So before the locks and before anything heavy loads, the pass ESTIMATES what
 * it will need from stored bytes only (no decoding), and refuses `too-large`
 * when that does not fit in what this process has left. The figures are not
 * chosen: see {@link STATIC_COMPACTION_MEMORY_MODEL}.
 */

/** The documents a pass will hold, by role, and their stored size. */
export interface StaticCompactionMemoryEstimate {
  /** Distinct documents: ModelMeta + folded segments + candidate bases. The
   * ModelMeta's bytes are reported, not predicted from: the pass reads it from
   * the live repo. */
  documents: number
  /** Stored bytes per role: a document's own chunks, or a lazy version
   * copy's source chunks when it has none of its own. `base` counts every
   * base of a folded collection (the pass decides which it rewrites only
   * after loading them). */
  baseBytes: number
  segmentBytes: number
  metaBytes: number
  /** The largest single document of those (streamed, the pass holds
   * one at a time). */
  largestBytes: number
  /** P's served snapshots (`last_projected_snapshot` as text): the values
   * the pass keeps in the heap until its commit. */
  snapshotBytes: number
  /** The ModelMeta's document id (null: none recorded). */
  metaDocumentId: string | null
  /** Whether the live repo already holds the ModelMeta. Not resident (or
   * unknown), the pass REPLAYS its whole history into the live repo, and the
   * guard counts that. Set by the caller, which holds the repo. */
  metaResident?: boolean
}

/** An UPPER ENVELOPE of the streamed pass's measured growth
 *. */
export const STATIC_COMPACTION_MEMORY_MODEL = {
  // wasm: a fixed part plus a part per stored byte of the bases and segments
  // it reads (the ModelMeta is read from the live repo). The line through
  // the two points closest to it (d250 with 8 segments, the mid-rate 3-year
  // pass), rounded UP; every point is at or under it, by +12 to +150 MiB.
  wasmFixedBytes: 192 * 1024 ** 2,
  wasmPerStoredByte: 5,
  // One document decoded at a time still costs its own ops (about 70 bytes
  // each): one segment of 1.03 M ops, about 0.8 MB stored, grew wasm by
  // 70.8 MiB (`results.step6.inflation`), about 93 bytes per stored byte,
  // rounded up. Judged on the largest one, so one oversized base cannot hide
  // inside the sum.
  wasmPerLargestByte: 100,
  // A ModelMeta NOT resident is replayed from its history: 1 230 828 stored
  // bytes grew wasm by 1 003 MiB (`streamed-stream-read.txt`), about 855
  // bytes per byte, rounded up. One measurement.
  wasmPerMetaReplayByte: 900,
  // heap: the measured peaks include garbage and follow size only weakly
  // (1 160 to 1 918 MiB over the pass's start). The line through the
  // post-pass-1 8-segment point and the mid-rate 3-year point, rounded UP:
  // P's snapshots stay in the heap until the commit, so a workspace with ten
  // times as many is not let through on a flat figure.
  heapFixedBytes: 1400 * 1024 ** 2,
  heapPerSnapshotByte: 4,
  /** The wasm32 address space Automerge's memory can grow to. */
  wasmCeilingBytes: 4 * 1024 ** 3,
  /** Left free on each budget for the rest of the process (sync traffic)
   * while the pass runs. CHOSEN, not measured: what a serving process
   * allocates during a four-minute pass was not measured (whatIsNotCovered). */
  marginBytes: 512 * 1024 ** 2,
} as const

export interface CompactionMemoryUsage {
  /** Automerge's wasm memory now (a high-water mark: it never shrinks);
   * null when the gauge was not installed before Automerge loaded. */
  wasmBytes: number | null
  heapUsedBytes: number
  heapLimitBytes: number
}

export function processCompactionMemory(): CompactionMemoryUsage {
  const heap = getHeapStatistics()
  return { wasmBytes: processWasmMemoryGauge.snapshot().bytes, heapUsedBytes: heap.used_heap_size, heapLimitBytes: heap.heap_size_limit }
}

export interface CompactionMemoryJudgement {
  fits: boolean
  predictedWasmBytes: number
  predictedHeapBytes: number
  wasmFreeBytes: number
  heapFreeBytes: number
  reason: string
}

const mib = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MiB`

export function judgeStaticCompactionMemory(
  estimate: StaticCompactionMemoryEstimate,
  usage: CompactionMemoryUsage,
  model: typeof STATIC_COMPACTION_MEMORY_MODEL = STATIC_COMPACTION_MEMORY_MODEL,
): CompactionMemoryJudgement {
  const stored = estimate.baseBytes + estimate.segmentBytes
  const metaReplay = estimate.metaResident === true ? 0 : estimate.metaBytes * model.wasmPerMetaReplayByte
  const predictedWasmBytes = model.wasmFixedBytes + metaReplay
    + Math.max(stored * model.wasmPerStoredByte, estimate.largestBytes * model.wasmPerLargestByte)
  const predictedHeapBytes = model.heapFixedBytes + estimate.snapshotBytes * model.heapPerSnapshotByte
  // An unknown wasm level counts as the whole ceiling used: refused, never
  // guessed (a late gauge install is a wiring defect the refusal names).
  const wasmFreeBytes = model.wasmCeilingBytes - (usage.wasmBytes ?? model.wasmCeilingBytes) - model.marginBytes
  const heapFreeBytes = usage.heapLimitBytes - usage.heapUsedBytes - model.marginBytes
  const fits = Number.isFinite(predictedWasmBytes) && Number.isFinite(predictedHeapBytes)
    && predictedWasmBytes <= wasmFreeBytes && predictedHeapBytes <= heapFreeBytes
  const reason = `${estimate.documents} document(s), ${mib(estimate.baseBytes)} of bases and ${mib(estimate.segmentBytes)} of segments stored, `
    + `${mib(estimate.snapshotBytes)} of snapshots${metaReplay ? `, the ModelMeta (${mib(estimate.metaBytes)}) to replay` : ''}: `
    + `predicted wasm ${mib(predictedWasmBytes)} for ${usage.wasmBytes === null ? 'an UNKNOWN wasm level (gauge not installed)' : `${mib(Math.max(0, wasmFreeBytes))} free`}, `
    + `predicted heap ${mib(predictedHeapBytes)} for ${mib(Math.max(0, heapFreeBytes))} free`
    + (fits ? '' : ' — run it out of process (not yet available)')
  return { fits, predictedWasmBytes, predictedHeapBytes, wasmFreeBytes, heapFreeBytes, reason }
}

const BASE_KIND = { object: 'object-base', connection: 'connection-base' } as const

/** Read-only: one query, no Automerge decoding. */
export async function estimateStaticCompactionMemory(
  db: Queryable,
  key: WorkspaceKey,
  plan: Pick<StaticCompactionReport, 'object' | 'connection'>,
): Promise<StaticCompactionMemoryEstimate> {
  const segments = [...(plan.object?.prefix ?? []), ...(plan.connection?.prefix ?? [])]
  const baseKinds = (['object', 'connection'] as const)
    .filter((collection) => (plan[collection]?.prefix.length ?? 0) > 0)
    .map((collection) => BASE_KIND[collection])
  // `key = id OR key LIKE id || '/%'`: the storage adapter's own range read
  // (`automergeStorage.ts` loadRange), so the same index serves it.
  const { rows } = await db.query<{ document_id: string; role: string; bytes: string }>(
    `WITH held AS (
       SELECT document_id, 'meta' AS role FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = 'model-meta'
       UNION
       SELECT document_id, 'base' FROM read_model_static_documents
        WHERE landscape_id = $1 AND version_id = $2 AND kind = ANY($3::text[])
       UNION
       SELECT id, 'segment' FROM unnest($4::text[]) AS id
     ), sized AS (
       SELECT held.document_id, held.role,
              (SELECT COALESCE(sum(octet_length(s.data)), 0) FROM automerge_storage s
                WHERE s.key = held.document_id OR s.key LIKE held.document_id || '/%') AS own
         FROM held
     )
     SELECT sized.document_id, sized.role,
            (CASE WHEN sized.own > 0 THEN sized.own ELSE COALESCE((
               SELECT sum(octet_length(s.data)) FROM read_model_version_copy_documents copy
                 JOIN automerge_storage s ON s.key = copy.source_document_id OR s.key LIKE copy.source_document_id || '/%'
                WHERE copy.copy_document_id = sized.document_id AND copy.state IN ('lazy', 'materialized')), 0) END)::text AS bytes
       FROM sized`,
    [key.landscapeId, key.versionId, baseKinds, segments])
  const estimate: StaticCompactionMemoryEstimate = {
    documents: 0, baseBytes: 0, segmentBytes: 0, metaBytes: 0, largestBytes: 0, snapshotBytes: 0, metaDocumentId: null,
  }
  const seen = new Set<string>()
  for (const row of rows) {
    if (seen.has(row.document_id)) continue
    seen.add(row.document_id)
    const bytes = Number(row.bytes)
    if (row.role !== 'meta') estimate.largestBytes = Math.max(estimate.largestBytes, bytes)
    if (row.role === 'base') estimate.baseBytes += bytes
    else if (row.role === 'meta') {
      estimate.metaBytes += bytes
      estimate.metaDocumentId = row.document_id
    }
    else estimate.segmentBytes += bytes
  }
  estimate.documents = seen.size
  const { rows: [snapshots] } = await db.query<{ bytes: string }>(
    `SELECT COALESCE(sum(octet_length(last_projected_snapshot::text)), 0)::text AS bytes FROM read_model_overlay_segments
      WHERE landscape_id = $1 AND version_id = $2 AND document_id = ANY($3::text[])`,
    [key.landscapeId, key.versionId, segments])
  estimate.snapshotBytes = Number(snapshots?.bytes ?? 0)
  return estimate
}
