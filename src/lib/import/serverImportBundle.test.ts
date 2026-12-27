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
 * The server runs the CLIENT's import pipeline (parse, map, ELK
 * layout) from a committed bundle, `server/src/import/structurizrPipeline.gen.js`,
 * and the client's DSL sync from `server/src/gitSync/structurizrSync.gen.js`,
 * because the server image is built from `./server` alone and cannot import
 * `src/`. Two ways for the server to import something other than what the
 * client would:
 *  - the bundle lags the client source (someone changed the mapper or the
 *    layout and did not rebuild): caught here, byte for byte;
 *  - the server resolves another ELK than the client (the bundle leaves
 *    `elkjs` external): caught here by comparing both lockfiles.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// @ts-expect-error — a plain .mjs build script, no declaration file.
import { buildServerBundle, BUNDLES } from '../../../scripts/build-server-import-bundle.mjs'

const root = resolve(__dirname, '../../..')

const lockedElk = (lockfile: string): string | undefined => {
  const lock = JSON.parse(readFileSync(resolve(root, lockfile), 'utf8')) as { packages?: Record<string, { version?: string }> }
  return lock.packages?.['node_modules/elkjs']?.version
}

describe.each(BUNDLES as Array<{ entry: string; output: string }>)('server bundle of $entry', ({ entry, output }) => {
  it('is the bundle of today’s client source (run `node scripts/build-server-import-bundle.mjs` if not)', async () => {
    const built = await (buildServerBundle as (entry: string) => Promise<string>)(entry)
    const committed = readFileSync(output, 'utf8')
    expect(built.length).toBeGreaterThan(10_000)
    // Not `toBe`: a 150 KB diff is unreadable; the length and a boolean say enough.
    expect({ length: committed.length, identical: committed === built }).toEqual({ length: built.length, identical: true })
  }, 60_000)

  it('imports nothing but elkjs, for the layout, loaded lazily', () => {
    const committed = readFileSync(output, 'utf8')
    const staticImports = [...committed.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((match) => match[1])
    expect(staticImports).toEqual([])
    const dynamicImports = [...committed.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((match) => match[1])
    expect([...new Set(dynamicImports)]).toEqual(entry.endsWith('serverPipeline.ts') ? ['elkjs/lib/elk.bundled.js'] : [])
  })
})

describe('server import bundle', () => {
  it('leaves the background search of the canvas out: an import only runs the quick layout', () => {
    const { output } = (BUNDLES as Array<{ entry: string; output: string }>).find(({ entry }) => entry.endsWith('serverPipeline.ts'))!
    const committed = readFileSync(output, 'utf8')
    expect(committed).toContain('layoutDiagramElk')
    expect(committed).not.toMatch(/placeFreely|runChain|searchLayout/)
  })

  it('resolves the same elkjs on the server as in the client', () => {
    const client = lockedElk('package-lock.json')
    const server = lockedElk('server/package-lock.json')
    expect(client).toBeTruthy()
    expect(server).toBe(client)
  })
})
