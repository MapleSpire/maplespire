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
 * the static cold build's pure parts — the document orders it
 * composes in, the "did the rows hold still" rule — the static publish's
 * integrity table, and the BOUNDARY: nothing on the projector's takeover or
 * recovery path imports the cold build.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  markersMoved,
  orderedBaseDocumentIds,
  orderedOverlayDocumentIds,
  orderedRegistryDocumentIds,
} from './staticColdBuild.js'
import { staticPublishIntegrity } from './staticDeltaProjector.js'

const SRC = fileURLToPath(new URL('..', import.meta.url))
const id = (n: number) => `${'abcdefghij'[n]}`.repeat(4) + 'KrWnHG5Ka3t1FDGxu4gx'

describe('static cold build — composition order', () => {
  it('base documents: the ModelMeta list in its order (overlays out), then the allow-listed rest by id', () => {
    const [b1, b2, b3, o1, b4] = [0, 1, 2, 3, 4].map(id)
    expect(orderedBaseDocumentIds(
      [`automerge:${b2}`, `automerge:${o1}`, `automerge:${b1}`, `automerge:${b2}`],
      new Set([o1!]),
      [b4!, b3!, b1!],
    )).toEqual([b2, b1, b3, b4])
  })

  it('overlay documents: canonical order, the write head LAST even if listed earlier', () => {
    const [s1, s2, head] = [0, 1, 2].map(id)
    expect(orderedOverlayDocumentIds(
      [`automerge:${s1}`, `automerge:${head}`, `automerge:${s2}`], `automerge:${head}`,
    )).toEqual([s1, s2, head])
    expect(orderedOverlayDocumentIds(undefined, undefined)).toEqual([])
  })

  it('registry documents: root.shardUrls in order, the write head appended when not listed', () => {
    const [r1, r2, head] = [0, 1, 2].map(id)
    expect(orderedRegistryDocumentIds([`automerge:${r1}`, `automerge:${r2}`], `automerge:${head}`)).toEqual([r1, r2, head])
    expect(orderedRegistryDocumentIds([`automerge:${r1}`, `automerge:${head}`], `automerge:${head}`)).toEqual([r1, head])
  })
})

describe('static cold build — the rows held still', () => {
  const still = { observed: 7, projected: 7, owed: 0 }
  it('is conclusive only when nothing began, committed or waited', () => {
    expect(markersMoved(still, still)).toBeNull()
    expect(markersMoved({ ...still, observed: 8 }, { ...still, observed: 8 })).toMatch(/in flight at the start/)
    expect(markersMoved({ ...still, owed: 1 }, still)).toMatch(/not yet projected at the start/)
    expect(markersMoved(still, { ...still, observed: 8 })).toMatch(/moved during the build/)
    expect(markersMoved(still, { observed: 8, projected: 8, owed: 0 })).toMatch(/moved during the build/)
    expect(markersMoved(still, { ...still, owed: 2 })).toMatch(/arrived during the build/)
    expect(markersMoved({ observed: null, projected: null, owed: 0 }, still)).toMatch(/no projection state/)
  })
})

describe('static publish integrity', () => {
  it('maintains the kinds each publish writes and carries the others', () => {
    expect(staticPublishIntegrity('object_shard')).toEqual({ unchanged: ['connection', 'group', 'diagram'], maintained: ['object'] })
    expect(staticPublishIntegrity('connection_shard')).toEqual({ unchanged: ['object', 'group', 'diagram'], maintained: ['connection'] })
    expect(staticPublishIntegrity('metadata')).toEqual({ maintained: ['object', 'connection', 'group', 'diagram'] })
    expect(staticPublishIntegrity('registry')).toEqual({ unchanged: ['object', 'connection', 'group'], maintained: ['diagram'] })
    // A kind the static plane does not publish is invalidated, never carried.
    expect(staticPublishIntegrity('cold_build')).toBeUndefined()
    expect(staticPublishIntegrity('monolith')).toBeUndefined()
  })
})

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'testing' ? [] : sources(path)
    return /\.(ts|mts)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : []
  })
}

describe('static cold build — never on the takeover or recovery path', () => {
  it('is imported by the maintenance wiring (index.ts) and the summary copy job, and by nothing else', () => {
    const importers = sources(SRC)
      .filter((path) => /from '\.{1,2}\/(?:readModel\/)?staticColdBuild\.js'/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).replaceAll('\\', '/'))
      .sort()
    // `readModel/versionCopy.ts` is itself imported by the wiring only
    // (`versionCopy.test.ts`): the copy job builds a copy's rows with these
    // writers, as queued maintenance.
    // `readModel/staticBaselineSeed.ts` borrows the composition
    // rule's ordering helpers for the base half; its own importers are pinned
    // below, so the cold build stays off the projector and takeover paths.
    // `readModel/staticBaselineCompactionApply.ts` borrows
    // the same helpers to compose the bases it rewrites; it is imported by
    // the wiring only (below).
    // `readModel/rebuildPreview.ts` borrows the shadow tables; it
    // serves the operator's unblock command only (below).
    // `readModel/staticBaselineRows.ts` borrows the ordering helpers;
    // the promotion doors and the refill command only (below).
    expect(importers).toEqual([
      'index.ts', 'readModel/rebuildPreview.ts', 'readModel/staticBaselineCompactionApply.ts', 'readModel/staticBaselineRows.ts', 'readModel/staticBaselineSeed.ts', 'readModel/versionCopy.ts',
    ])
  })

  it('the rebuild preview is imported by the unblock command, by nothing else', () => {
    expect(sources(SRC).filter((path) => readFileSync(path, 'utf8').includes("/rebuildPreview.js'")).map((path) => relative(SRC, path).replaceAll('\\', '/')))
      .toEqual(['maintenance/unblockIncompleteDocument.ts'])
  })

  it('the row repair is imported by the promotion doors and the refill command, by nothing else', () => {
    expect(sources(SRC).filter((path) => readFileSync(path, 'utf8').includes("/staticBaselineRows.js'")).map((path) => relative(SRC, path).replaceAll('\\', '/')).sort())
      .toEqual(['maintenance/promoteSummaryWorkspace.ts', 'maintenance/staticBaselineRefill.ts'])
  })

  it('the static-plane ageing work: the static baseline seed is imported by the doors that mark a workspace and by the wiring, by nothing else', () => {
    const importers = sources(SRC)
      .filter((path) => /from '\.{1,2}\/(?:readModel\/)?staticBaselineSeed\.js'/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).replaceAll('\\', '/'))
      .sort()
    expect(importers).toEqual([
      'index.ts', 'maintenance/promoteSummaryWorkspace.ts', 'maintenance/staticBaselineRefill.ts',
      'performanceSeed/finalizeStatic.ts', 'performanceSeed/provision.ts', 'readModel/staticBaselineCompaction.ts',
      // Step 4: the seed's LOCK KEY only (`seedLockKey`), which the pass takes.
      // whether the seed is current (`currentStaticBaselineSeedSql`).
      'readModel/staticBaselineCompactionApply.ts', 'readModel/staticBaselineRows.ts', 'readModel/versionCopy.ts',
    ])
  })

  it('the static-plane ageing work: the compaction report runs from the queued wiring only, and the refill from its command only', () => {
    const importersOf = (module: string) => sources(SRC)
      .filter((path) => new RegExp(`from '\\.{1,2}/(?:readModel/|maintenance/)?${module}\\.js'`).test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).replaceAll('\\', '/'))
    // Step 6: the memory guard reads the report's TYPE only
    // (`import type { StaticCompactionReport }`), and is itself imported by
    // the pass that applies, by nothing else (pinned just below).
    expect(importersOf('staticBaselineCompaction')).toEqual([
      'index.ts', 'readModel/staticBaselineCompactionApply.ts', 'readModel/staticCompactionMemory.ts',
    ])
    expect(importersOf('staticCompactionMemory')).toEqual(['readModel/staticBaselineCompactionApply.ts'])
    // Step 4: the pass that applies runs from the queued wiring only.
    expect(importersOf('staticBaselineCompactionApply')).toEqual(['index.ts'])
    expect(importersOf('staticBaselineCompactionQueue')).toEqual(['index.ts'])
    expect(importersOf('staticBaselineRefill')).toEqual([])
  })

  it('no script of server/scripts marks a workspace static by itself: the finalize goes through the door that seeds', () => {
    const scripts = join(SRC, '..', 'scripts')
    const sourceOf = (name: string) => readFileSync(join(scripts, name), 'utf8')
    expect(readdirSync(scripts).filter((name) => /\.ts$/.test(name) && sourceOf(name).includes('markStaticReadModelWorkspace('))).toEqual([])
    expect(sourceOf('finalize-performance-static.ts')).toContain('const baselineSeed = await finalizePerformanceStatic(')
  })

  it('the queue module drives it only through the run the wiring passes (no import of its own)', () => {
    const queue = readFileSync(join(SRC, 'maintenance', 'staticColdBuildQueue.ts'), 'utf8')
    expect(queue).not.toMatch(/staticColdBuild\.js/)
  })
})
