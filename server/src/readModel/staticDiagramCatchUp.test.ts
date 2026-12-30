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
 * the promoted-workspace DiagramDoc catch-up runner is a QUEUED
 * maintenance job, never on the takeover or recovery path —
 * pinned as an import boundary, the shape of `staticColdBuild.test.ts`. The
 * projector exposes `catchUpDiagramDocs` and imports nothing of the runner.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === 'testing' ? [] : sources(path)
    return /\.(ts|mts)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : []
  })
}

const importersOf = (module: string) => sources(SRC)
  .filter((path) => new RegExp(`from '(?:\\.{1,2}/)+(?:[A-Za-z]+/)?${module}\\.js'`).test(readFileSync(path, 'utf8')))
  .map((path) => relative(SRC, path).replaceAll('\\', '/'))
  .sort()

describe('the static diagram catch-up — the DiagramDoc catch-up is never on the takeover or recovery path', () => {
  it('the runner is imported by the maintenance wiring (index.ts) and by nothing else', () => {
    expect(importersOf('staticDiagramCatchUp')).toEqual(['index.ts'])
  })

  it('the queue is imported by the maintenance wiring (index.ts) and by nothing else', () => {
    expect(importersOf('staticDiagramCatchUpQueue')).toEqual(['index.ts'])
  })

  it('the shared stored-document reader serves only the maintenance jobs', () => {
    // the static plane reaper's root witness reads the roots and
    // ModelMetas through it — a queued job too (`staticPlaneReaperQueue.ts`).
    // the static baseline seed and its witness read the base
    // documents through it — doors that mark a workspace and the queued job,
    // never the projector (`staticColdBuild.test.ts` pins its importers).
    // the compaction apply pass reads the retired segments
    // through it, a queued job too (`staticBaselineCompactionQueue.ts`).
    // The preview of the operator's unblock command, too.
    // the promotion doors, once every fence is armed, and the row repair
    // they and the refill command run (`staticColdBuild.test.ts` pins it).
    expect(importersOf('storedDocuments')).toEqual([
      'maintenance/promoteSummaryWorkspace.ts',
      'readModel/rebuildPreview.ts', 'readModel/staticBaselineCompaction.ts', 'readModel/staticBaselineCompactionApply.ts', 'readModel/staticBaselineRows.ts', 'readModel/staticBaselineSeed.ts',
      'readModel/staticColdBuild.ts', 'readModel/staticDiagramCatchUp.ts', 'readModel/staticPlaneReaper.ts',
    ])
  })

  it('the static-plane reaper: the static plane reaper queue is imported by the maintenance wiring (index.ts), and its loop by the compaction queue', () => {
    expect(importersOf('staticPlaneReaperQueue')).toEqual(['index.ts', 'maintenance/staticBaselineCompactionQueue.ts'])
  })
})
