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
import { createTechnologyUsage, seededTechnologies } from '../technologyUsage'
import type { Connection } from '../../types'
import { connectionProtocol, lineDetail } from './diagramDetails'

const link: Connection = {
  id: 'checkout', fromId: 'shop', toId: 'api', type: 'solid', label: 'Valide la commande', description: 'Calcule les taxes.',
}

describe('diagram connection details', () => {
  it('still shows valid details when an older import has an incomplete usage', () => {
    const connection = {
      ...link, technologyUsageOrder: {}, technologyUsages: {
        bad: { id: 'bad' }, good: createTechnologyUsage({ id: 'good', name: 'HTTPS', role: 'protocol' }),
      },
    } as unknown as Connection
    expect(connectionProtocol(connection)).toBe('HTTPS')
    expect(lineDetail(connection, 'A', 'B')).toMatchObject({ technology: 'HTTPS', label: link.label })
  })

  it('uses the ordered protocol role, even when the label and imported protocol differ', () => {
    const connection = {
      ...link, properties: { protocol: 'HTTP' },
      technologyUsages: {
        sql: createTechnologyUsage({ id: 'sql', name: 'SQL' }),
        a: createTechnologyUsage({ id: 'a', name: 'AMQP', role: 'protocol' }),
        b: createTechnologyUsage({ id: 'b', name: 'MQTT', role: 'protocol' }),
      },
      technologyUsageOrder: ['sql', 'b', 'a'],
    }
    expect(connectionProtocol(connection)).toBe('MQTT')
    expect(lineDetail(connection, 'Web', 'API')).toEqual({
      title: 'Web → API', technology: 'MQTT · SQL · AMQP', label: link.label, description: link.description,
    })
  })

  it('does not treat databases or messaging platforms as the protocol of an HTTPS link', () => {
    const technologies = seededTechnologies(link.id, ['Redis', 'Kafka'])
    expect(connectionProtocol({ ...link, ...technologies, label: 'HTTPS' })).toBe('HTTPS')
    expect(connectionProtocol({ ...link, ...technologies })).toBeUndefined()
  })

  it('keeps the prose in the detail, even without a protocol', () => {
    const connection = { ...link, ...seededTechnologies(link.id, ['Node.js']) }
    expect(connectionProtocol(connection)).toBeUndefined()
    expect(lineDetail(connection, '', 'API')).toMatchObject({ title: 'API', technology: 'Node.js', label: link.label })
    expect(connectionProtocol({ ...link, label: 'HTTPS avec authentification' })).toBeUndefined()
  })

  it('accepts explicit properties and legacy single-protocol labels without duplicating them', () => {
    expect(connectionProtocol({ ...link, properties: { protocole: '  HL7  ' } })).toBe('HL7')
    expect(connectionProtocol({ ...link, ...seededTechnologies(link.id, ['gRPC']) })).toBe('gRPC')
    expect(lineDetail({ ...link, label: 'HTTPS' }, 'A', 'B')).toMatchObject({ technology: 'HTTPS', label: undefined })
  })
})
