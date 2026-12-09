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

import { describe, expect, it } from 'vitest'
import { PerformanceSeedPlan } from './generator.js'
import { performanceTeamIds } from './principals.js'
import { MIN_TIER_OBJECTS, performanceTierScale } from './tierScale.js'
import { FULL_PERFORMANCE_SEED_SCALE } from './types.js'

const tags = Array.from({ length: 14 }, (_, index) => ({
  tagId: `t-${index}`, value: `Tag ${index}`, color: '#336699', groupId: `g-${index % 4}`, groupName: `Group ${index % 4}`, catalogRevision: 1,
}))

function planFor(objects: number) {
  const { scale } = performanceTierScale({ objects })
  return new PerformanceSeedPlan({ scale, tags, teamIds: performanceTeamIds('org', scale.teams) })
}

describe('performance seed at a capacity tier (the capacity harness (1))', () => {
  it('builds a valid plan at every the capacity bench S2 tier, connections = 1.6 x objects', () => {
    for (const objects of [12_500, 25_000, 50_000, 100_000, 200_000]) {
      const declaration = performanceTierScale({ objects })
      expect(declaration.scale.objects).toBe(objects)
      expect(declaration.scale.connections).toBe(Math.round(objects * 1.6))
      expect(() => planFor(objects)).not.toThrow()
    }
  })

  it('at 200 000 objects every derived count IS the full profile', () => {
    const { scale } = performanceTierScale({ objects: 200_000 })
    expect(scale.decisionRecords).toBe(FULL_PERFORMANCE_SEED_SCALE.decisionRecords)
    expect(scale.users).toBe(FULL_PERFORMANCE_SEED_SCALE.users)
    expect(scale.teams).toBe(FULL_PERFORMANCE_SEED_SCALE.teams)
    expect(scale.diagramBuckets).toEqual(FULL_PERFORMANCE_SEED_SCALE.diagramBuckets)
  })

  it('a scale fraction and the equivalent object count give the same scale', () => {
    expect(performanceTierScale({ scale: 0.25 }).scale).toEqual(performanceTierScale({ objects: 50_000 }).scale)
  })

  it('is deterministic: the same request, the same plan summary', () => {
    expect(planFor(12_500).summary()).toEqual(planFor(12_500).summary())
  })

  it('declares itself: request, ratio and rule travel with the scale', () => {
    const declaration = performanceTierScale({ objects: 25_000, connections: 30_000 })
    expect(declaration.profile).toBe('tier')
    expect(declaration.request).toEqual({ objects: 25_000, connections: 30_000 })
    expect(declaration.ratio).toBe(0.125)
    expect(declaration.scale.connections).toBe(30_000)
    expect(declaration.rule).toMatch(/full profile/)
  })

  it('refuses what it cannot seed exactly', () => {
    expect(() => performanceTierScale({})).toThrow(/exactly one/)
    expect(() => performanceTierScale({ objects: 1_000, scale: 0.1 })).toThrow(/exactly one/)
    expect(() => performanceTierScale({ objects: MIN_TIER_OBJECTS - 1 })).toThrow(/--objects/)
    expect(() => performanceTierScale({ objects: 12_500.5 })).toThrow(/--objects/)
    expect(() => performanceTierScale({ scale: 0 })).toThrow(/--scale/)
    expect(() => performanceTierScale({ objects: 2_000, connections: -1 })).toThrow(/--connections/)
  })
})
