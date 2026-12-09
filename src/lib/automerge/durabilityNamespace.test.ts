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

import { afterEach, describe, expect, it } from 'vitest'
import {
  __resetDurabilityNamespacesForTest,
  bindAliasDurabilityNamespace,
  durabilityNamespaceFor,
  isConcreteNamespace,
  journalWorkspaceKeys,
  rekeyJournalEntries,
} from './durabilityNamespace'

const CURRENT = { landscapeId: 'L', versionId: 'current' }
const V1 = { landscapeId: 'L', versionId: 'V1' }

afterEach(() => __resetDurabilityNamespacesForTest())

describe('durabilityNamespace', () => {
  it('a concrete ref names its own namespace; an unbound current ref keeps its text', () => {
    expect(durabilityNamespaceFor(V1)).toBe('L/V1')
    expect(durabilityNamespaceFor(CURRENT)).toBe('L/current')
  })

  it('a bound current ref shares the namespace of the version it resolved to', () => {
    expect(bindAliasDurabilityNamespace(CURRENT, 'L/V1')).toBe(true)
    expect(durabilityNamespaceFor(CURRENT)).toBe(durabilityNamespaceFor(V1))
    expect(bindAliasDurabilityNamespace(CURRENT, null)).toBe(true)
    expect(durabilityNamespaceFor(CURRENT)).toBe('L/current')
  })

  it('refuses a concrete ref, another landscape, and a non-concrete target', () => {
    expect(bindAliasDurabilityNamespace(V1, 'L/V2')).toBe(false)
    expect(bindAliasDurabilityNamespace(CURRENT, 'M/V1')).toBe(false)
    expect(bindAliasDurabilityNamespace(CURRENT, 'L/current')).toBe(false)
    expect(bindAliasDurabilityNamespace(CURRENT, 'L/V1/x')).toBe(false)
    expect(durabilityNamespaceFor(CURRENT)).toBe('L/current')
  })

  it('isConcreteNamespace', () => {
    expect(isConcreteNamespace('L/V1')).toBe(true)
    expect(isConcreteNamespace('L/current')).toBe(false)
    expect(isConcreteNamespace('L')).toBe(false)
    expect(isConcreteNamespace('L/V1/x')).toBe(false)
  })

  it('in a concrete namespace, the deep-link key and the current key are the same session\'s', () => {
    expect([...journalWorkspaceKeys('L/current', 'L/V1')].sort()).toEqual(['L/V1', 'L/current'])
    expect([...journalWorkspaceKeys('L/V1', 'L/V1')].sort()).toEqual(['L/V1', 'L/current'])
    // The legacy namespace keeps the old rule; another landscape adds nothing.
    expect([...journalWorkspaceKeys('L/current', 'L/current')]).toEqual(['L/current'])
    expect([...journalWorkspaceKeys('L/current', 'M/V1')]).toEqual(['L/current'])
  })

  it('rekeys the records the namespace makes this session\'s, and only those', () => {
    const entries = [
      { id: 'a', workspaceKey: 'L/V1' },
      { id: 'b', workspaceKey: 'L/current' },
      { id: 'c', workspaceKey: 'L/V2' },
    ]
    // A deep link's record adopted by a `current` session is marked pinned
    // to the version it was made on (architect lens, round 2).
    expect(rekeyJournalEntries(entries, 'L/current', 'L/V1')).toEqual([
      { id: 'a', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V1' },
      { id: 'b', workspaceKey: 'L/current' },
      { id: 'c', workspaceKey: 'L/V2' },
    ])
    // A deep-link session takes current records and pinned ones back, unmarked.
    expect(rekeyJournalEntries([
      { id: 'a', workspaceKey: 'L/current', pinnedWorkspaceKey: 'L/V1' },
      { id: 'b', workspaceKey: 'L/current' },
    ], 'L/V1', 'L/V1')).toEqual([
      { id: 'a', workspaceKey: 'L/V1' },
      { id: 'b', workspaceKey: 'L/V1' },
    ])
    expect(rekeyJournalEntries(entries, 'L/current', 'L/current')).toEqual(entries)
    expect(rekeyJournalEntries(undefined, 'L/current', 'L/V1')).toBeUndefined()
  })
})
