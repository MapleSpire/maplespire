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
import { possibleSources, type ElementHistory } from './duplicateShardCopies.js'
import { fieldDecisions } from './duplicateShardRepair.js'

type Written = [time: number, fields: Record<string, unknown>]
const history = (whole: boolean, ...written: Written[]): ElementHistory => ({
  whole,
  versions: written.map(([time, fields]) => ({ value: { id: 'x', ...fields }, time, actor: 'a', folded: false, clockLate: false })),
})
const statuses = (ranked: ElementHistory, listed: ElementHistory) => possibleSources(ranked, listed).map(({ status }) => status)

describe('the versions a copy can have been made from', () => {
  const listed = history(false, [20, { status: 'live' }], [500, { status: 'down' }], [2000, { status: 'planned' }])

  it('a value put back was copied from the version it replaced, never from a later one', () => {
    expect(statuses(history(false, [1000, { status: 'live' }]), listed)).toEqual(['down'])
  })

  it('a copy written whole puts nothing back: it is the version it equals', () => {
    expect(statuses(history(true, [1000, { status: 'live' }]), listed)).toEqual(['live'])
  })
})

describe('two copies written whole, with no history in common', () => {
  const head = history(true, [1000, { status: 'live' }])

  it('are offered, but not a field written since in one of them', () => {
    const first: Written = [500, { status: 'planned' }]
    expect(fieldDecisions(head, history(true, first))).toEqual({ status: 'offer' })
    expect(fieldDecisions(head, history(true, first, [900, { status: 'down' }]))).toEqual({ status: 'keep' })
  })
})
