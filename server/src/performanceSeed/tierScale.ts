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
 * the capacity harness (1): the performance seed at a CAPACITY TIER. the capacity bench S2 sweeps the
 * summary regime at 12 500 / 25 000 / 50 000 / 100 000 / 200 000 objects; the
 * three fixed profiles (full / smoke / offline) cannot express that. A tier is
 * an object count (or a fraction of the full profile), with every other count
 * derived from the FULL profile's proportions, so two tiers differ in size
 * and not in shape — the one property a sweep needs from its subject.
 *
 * Deterministic: the same request yields the same scale, and the plan built
 * from it uses the generator's fixed default seed. The scale is returned with
 * its own DECLARATION (what was asked, what was derived, and how), which the
 * CLI writes beside the seed so a measurement cites the subject it ran on
 * instead of the flag it was started with.
 */

import { FULL_PERFORMANCE_SEED_SCALE, type PerformanceSeedScale } from './types.js'

export interface PerformanceTierRequest {
  /** Exact object count. Exclusive with `scale`. */
  objects?: number
  /** Fraction of the full profile's 200 000 objects. Exclusive with `objects`. */
  scale?: number
  /** Connections; default 1.6 x objects. */
  connections?: number
}

export interface PerformanceTierDeclaration {
  profile: 'tier'
  request: PerformanceTierRequest
  derivedFrom: 'full'
  ratio: number
  rule: string
  scale: PerformanceSeedScale
}

/** Below this the plan's C4 tiers leave too few components (generator.ts). */
export const MIN_TIER_OBJECTS = 1_000
export const MAX_TIER_OBJECTS = 400_000

const CONNECTIONS_PER_OBJECT = 1.6

function positiveInteger(name: string, value: number, minimum: number, maximum: number): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer in [${minimum}, ${maximum}], got ${value}`)
  }
  return value
}

export function performanceTierScale(request: PerformanceTierRequest): PerformanceTierDeclaration {
  const hasObjects = request.objects !== undefined
  const hasScale = request.scale !== undefined
  if (hasObjects === hasScale) throw new Error('a performance tier takes exactly one of --objects or --scale')
  const full = FULL_PERFORMANCE_SEED_SCALE
  let objects: number
  if (hasObjects) {
    objects = positiveInteger('--objects', request.objects!, MIN_TIER_OBJECTS, MAX_TIER_OBJECTS)
  } else {
    const fraction = request.scale!
    if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 2) throw new Error(`--scale must be in (0, 2], got ${fraction}`)
    objects = positiveInteger('--scale x 200 000 objects', Math.round(full.objects * fraction), MIN_TIER_OBJECTS, MAX_TIER_OBJECTS)
  }
  const ratio = objects / full.objects
  const connections = request.connections === undefined
    ? Math.round(objects * CONNECTIONS_PER_OBJECT)
    : positiveInteger('--connections', request.connections, 0, Math.round(objects * 4))
  const derive = (value: number, minimum: number) => Math.max(minimum, Math.round(value * ratio))
  const diagramBuckets = full.diagramBuckets.map((bucket) => ({ shapes: bucket.shapes, count: derive(bucket.count, 1) }))
  // The dense 500-shape fixture keeps its share of the connections, and never
  // more than a tenth of them, so the component phase can always hold it.
  const denseDiagramConnections = Math.min(derive(full.denseDiagramConnections, 0), Math.floor(connections / 10))
  const scale: PerformanceSeedScale = {
    name: 'tier',
    objects,
    connections,
    decisionRecords: derive(full.decisionRecords, 10),
    users: derive(full.users, 10),
    teams: derive(full.teams, 3),
    denseDiagramConnections,
    diagramBuckets,
  }
  return {
    profile: 'tier',
    request: { ...request },
    derivedFrom: 'full',
    ratio: Number(ratio.toFixed(6)),
    rule: 'objects as requested; connections 1.6 x objects unless given; every other count = full profile x (objects / 200 000), rounded, with a floor (decisions 10, users 10, teams 3, one diagram per bucket); dense-fixture connections capped at a tenth of the connections',
    scale,
  }
}
