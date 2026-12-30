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

import { objectShortDescription } from '../objectDescription'
import { technologyNamesOf, technologyUsagesOf } from '../technologyUsage'
import type { C4Object, Connection } from '../../types'

// Imported links may carry a technology without a catalog role, or just a
// protocol as their entire label. Never shorten an arbitrary sentence into one.
const protocolName = /^(?:https?|wss?|websocket|grpc|graphql|rest|soap|sql|amqps?|mqtt|smtp|sftp|ftp|tcp|udp|tls|dns|ssh|jdbc|odbc|sse|kafka|redis|nats|jms|rpc|smb|imap|ldap|oauth2?)(?:[ /-]v?\d+(?:\.\d+)*)?$/i

// Older imports could contain an incomplete technology snapshot. A broken
// entry must not prevent drawing the rest of the diagram.
function lineUsages(connection: Connection) {
  if (!connection.technologyUsages) return []
  return technologyUsagesOf({
    technologyUsages: connection.technologyUsages,
    technologyUsageOrder: Array.isArray(connection.technologyUsageOrder) ? connection.technologyUsageOrder : undefined,
  }).filter(usage => typeof usage?.snapshot?.name === 'string')
}

export function connectionProtocol(connection: Connection, usages = lineUsages(connection)): string | undefined {
  const protocol = usages.find(u => (u.role ?? u.snapshot.defaultRole) === 'protocol')
  const property = connection.properties?.protocol ?? connection.properties?.protocole
  const value = protocol?.snapshot.name.trim() || (typeof property === 'string' ? property.trim() : '')
  if (value) return value
  const inferred = usages.find(u => {
    const role = u.role ?? u.snapshot.defaultRole
    return (!role || role === 'other') && protocolName.test(u.snapshot.name.trim())
  })
  if (inferred) return inferred.snapshot.name.trim()
  const label = typeof connection.label === 'string' ? connection.label.trim() : undefined
  return label && protocolName.test(label) ? label : undefined
}

export interface DiagramDetail {
  title: string
  type?: C4Object['type']
  technology: string
  label?: string
  description?: string
}

export function objectDetail(object: C4Object): DiagramDetail {
  const brief = objectShortDescription(object)
  return {
    title: object.name,
    type: object.type,
    technology: technologyNamesOf(object).join(' · '),
    label: brief && brief !== object.description ? brief : undefined,
    description: object.description || undefined,
  }
}

export function lineDetail(connection: Connection, from: string, to: string): DiagramDetail {
  const usages = lineUsages(connection)
  const protocol = connectionProtocol(connection, usages)
  const names = usages.map(usage => usage.snapshot.name)
  const label = typeof connection.label === 'string' ? connection.label : undefined
  return {
    title: [from, to].filter(Boolean).join(' → '),
    technology: [...new Set(protocol ? [protocol, ...names] : names)].join(' · '),
    label: label?.trim() !== protocol ? label : undefined,
    description: typeof connection.description === 'string' ? connection.description : undefined,
  }
}
