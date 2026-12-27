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
import { outsideOf, REVIEW_LIMIT } from './syncPass.js'

type LeftOut = Parameters<typeof outsideOf>[0]
const items = (what: LeftOut[number]['what'], ...labels: string[]): LeftOut => labels.map((label, n) => ({ what, label, itemId: String(n) }))

describe('what the DSL holds and the sync does not follow', () => {
  it('counts each name, and puts the four kinds of a deployment together', () => {
    expect(outsideOf([
      ...items('deploymentNode', 'Server'), ...items('infrastructureNode', 'Firewall'), ...items('containerInstance', 'Web', 'Web'), ...items('softwareSystemInstance', 'Shop'), ...items('view', 'All'),
    ])).toEqual([
      { what: 'deployment', count: 5, items: [{ label: 'Server', count: 1 }, { label: 'Firewall', count: 1 }, { label: 'Web', count: 2 }, { label: 'Shop', count: 1 }] },
      { what: 'view', count: 1, items: [{ label: 'All', count: 1 }] },
    ])
  })

  it('counts a group once, with the number of its members', () => {
    expect(outsideOf(items('group', 'Core', 'Core', 'Edge'))).toEqual([{ what: 'group', count: 2, items: [{ label: 'Core', count: 2 }, { label: 'Edge', count: 1 }] }])
  })

  it('cuts the list, not the count', () => {
    const [views] = outsideOf(items('view', ...Array.from({ length: REVIEW_LIMIT + 1 }, (_, n) => `View ${n}`)))
    expect([views.count, views.items.length]).toEqual([REVIEW_LIMIT + 1, REVIEW_LIMIT])
  })
})
