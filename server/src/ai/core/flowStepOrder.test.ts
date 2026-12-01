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

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { legacyOrderKey, orderedFlowSteps } from './flowStepOrder.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const VECTORS = path.resolve(here, '../../../../src/lib/flows/stepOrderVectors.json')

describe('step order read rule (server copy)', () => {
  it('reads the shared vectors exactly as the client rule does', () => {
    const vectors = JSON.parse(readFileSync(VECTORS, 'utf8')) as Array<{ steps: Array<{ id: string; orderKey?: unknown }>; ordered: string[] }>
    expect(vectors.length).toBeGreaterThan(3)
    for (const vector of vectors) expect(orderedFlowSteps(vector.steps).map((s) => s.id)).toEqual(vector.ordered)
  })

  it('implicit keys match the client sequence', () => {
    expect([0, 61, 62, 62 + 62 * 62].map(legacyOrderKey)).toEqual(['a0', 'az', 'b00', 'c000'])
  })
})
