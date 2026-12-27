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
 * Which connections lead to the object of a carried delete, as
 * the replay and the review's re-apply read them. Pure, and tested on their
 * own (`heldDeleteIncident.test.ts`): the bridge only supplies its state.
 */

import type { Connection } from '../../types'
import { carriedDeleteOrigins, type SerializedEntityIntent } from './entityIntents'

/**
 * The connections touching `objectId`: the server's projection joined with
 * what this tab holds. The tab's overlay value wins by id (a connection it
 * moved off the object leaves the list, one it drew to it joins it), and a
 * connection it tombstoned is not one.
 */
export function joinIncident(
  objectId: string,
  fromServer: ReadonlyMap<string, Connection>,
  overlay: Iterable<Connection>,
  tombstones: ReadonlySet<string>,
): Map<string, Connection> {
  const all = new Map(fromServer)
  for (const connection of overlay) {
    if (connection.fromId === objectId || connection.toId === objectId) all.set(connection.id, connection)
    else all.delete(connection.id)
  }
  for (const id of tombstones) all.delete(id)
  return all
}

/** A durability-witness answer, as far as the incident lists go. */
export interface IncidentAnswer {
  absenceProvable: boolean
  incident: ReadonlyMap<string, readonly Connection[]>
}

/**
 * The server's list for `objectId`, or null when it does not prove the list
 * whole: without the absence proof a connection a lagging projector has not
 * projected yet would be missing, and X would be deleted from under it.
 */
export function provenIncident(answer: IncidentAnswer | null | undefined, objectId: string): readonly Connection[] | null {
  if (!answer || !answer.absenceProvable) return null
  return answer.incident.get(objectId) ?? null
}

/**
 * The replay's lists, one per asked object: only when every witness call of
 * the pass proved absence (`reliable`), each joined with the tab's state.
 * An object missing here is deferred by the planner, never applied blind.
 */
export function provenIncidentMap(
  asked: readonly string[],
  fromServer: ReadonlyMap<string, ReadonlyMap<string, Connection>>,
  reliable: boolean,
  join: (objectId: string, fromServer: ReadonlyMap<string, Connection>) => Map<string, Connection>,
): Map<string, Map<string, Connection>> {
  const out = new Map<string, Map<string, Connection>>()
  if (!reliable) return out
  for (const objectId of asked) {
    const listed = fromServer.get(objectId)
    if (listed) out.set(objectId, join(objectId, listed))
  }
  return out
}

/**
 * The resident path: the whole model is in the documents, so the lists are
 * read from them, for every object asked, both ends.
 */
export function incidentOfObjects(
  connections: Iterable<Connection>,
  objectIds: Iterable<string>,
): Map<string, Map<string, Connection>> {
  const out = new Map<string, Map<string, Connection>>()
  for (const id of objectIds) out.set(id, new Map())
  for (const connection of connections) {
    out.get(connection.fromId)?.set(connection.id, connection)
    out.get(connection.toId)?.set(connection.id, connection)
  }
  return out
}

/**
 * The resident path: the server's list for each object it PROVED
 * (`provenIncident`), joined with the list the local model holds. A union,
 * the local value winning by id: the local model can be behind the server (a
 * colleague's connection not synced yet), and the server's answer older than
 * the documents read after it (one synced since). An object the server did not
 * prove has no entry: the planner defers its delete, never applies it on the
 * local list alone.
 */
export function joinResidentIncident(
  fromServer: ReadonlyMap<string, ReadonlyMap<string, Connection>>,
  local: ReadonlyMap<string, ReadonlyMap<string, Connection>>,
): Map<string, Map<string, Connection>> {
  const out = new Map<string, Map<string, Connection>>()
  for (const [objectId, listed] of fromServer) {
    const joined = new Map(listed)
    for (const [id, connection] of local.get(objectId) ?? []) joined.set(id, connection)
    out.set(objectId, joined)
  }
  return out
}

/**
 * The connections the author of each carried delete saw: the ones the
 * version the delete was made in holds (`carriedDeleteOrigins`). Each origin
 * read is bounded by `deadlineMs` (it runs under the replay lock); a late or
 * failed read means none seen, the safe direction (held). `stillCurrent` is
 * asked after every await: false and the pass is stale, so 'stale' is
 * returned and nothing may be planned from it.
 */
export async function readSeenConnections(input: {
  intents: readonly SerializedEntityIntent[]
  objectIds: ReadonlySet<string>
  target: { landscapeId: string; versionId: string } | null
  chunk: number
  deadlineMs: number
  fetchOrigin(origin: { landscapeId: string; versionId: string }, objectIds: string[]): Promise<IncidentAnswer | null>
  stillCurrent(): boolean
}): Promise<Map<string, Set<string>> | 'stale'> {
  const seen = new Map<string, Set<string>>()
  if (input.objectIds.size === 0) return seen
  for (const [origin, objectIds] of carriedDeleteOrigins(input.intents, input.objectIds, input.target)) {
    for (let offset = 0; offset < objectIds.length; offset += input.chunk) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const answer = await Promise.race([
        input.fetchOrigin(origin, objectIds.slice(offset, offset + input.chunk)).catch(() => null),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), input.deadlineMs) }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      if (!input.stillCurrent()) return 'stale'
      // Unproved: a connection of the origin not projected yet reads as
      // unseen, the safe direction (held), so the answer is still used.
      for (const [objectId, connections] of answer?.incident ?? []) {
        seen.set(objectId, new Set(connections.map((c) => c.id)))
      }
    }
  }
  return seen
}
