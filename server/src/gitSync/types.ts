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
 * What crosses the worker of the Git sync, as the server uses it. The source of
 * these shapes is `src/lib/structurizr/sync/gitSync.ts`, which the server cannot
 * import; an entity of the model is opaque here.
 */

type Json = Record<string, unknown>

/** Text files of a repository, by path. */
export type Texts = Record<string, string>

export interface EntityPatch {
  /** The values that it replaces; `null` for an absent field. */
  expect: Json
  /** `null` removes the field. */
  set: Json
}

export interface ModelChanges {
  objects: Record<string, EntityPatch>
  connections: Record<string, EntityPatch>
  newObjects: Record<string, Json>
  newConnections: Record<string, Json>
  newTags: Record<string, Json>
  remove: string[]
}

export interface FieldChange { id: string; field: string; from: string; to: string }

export interface Comparison extends ModelChanges {
  inbound: FieldChange[]
  outbound: FieldChange[]
  conflicts: Array<{ key: string; id: string; field: string; git: string; app: string }>
  gone: Array<{ key: string; id: string; others: string[]; signature: string }>
  removedInApp: string[]
  onlyInApp: string[]
  moved: Array<{ id: string; name: string }>
  base: SyncBase
  retired: string[]
}

/** Opaque: written and read back by the worker. */
export type SyncBase = Record<string, Json & { kind: string; parentId?: string; sourceId?: string; targetId?: string; alias?: string; git: Record<string, string>; sent?: Record<string, string> }>

export interface Decision { choice: string; seen?: { git?: string; app?: string } }

export interface OutboundPlan {
  files: Texts
  written: Array<{ id: string; itemId: string; field: string; value: string }>
  refused: Array<{ id: string; field: string; value: string; reason: string }>
}

export interface PassResult {
  git: {
    problems: Array<{ itemId: string; id?: string; expected?: string; reason: string }>
    renames: Array<{ key: string; kind: string; parentId?: string; name: string; candidates: string[] }>
    leftOut: Array<{ what: string; itemId: string; label: string }>
    unread: string[]
    stillWritten: string[]
    notEditable?: string[]
  }
  followed: number
  stamped: number
  comparison: Comparison
  outgoing: OutboundPlan
  stamps: OutboundPlan
}

export interface AppModel {
  objects: Record<string, unknown>
  connections: Record<string, unknown>
  tagSnapshots: Record<string, unknown>
}

interface CommitInput {
  files: Texts
  root: string
  json: string
  markedJson?: string
}

export interface SyncOperations {
  marks: { in: Pick<CommitInput, 'files' | 'root'>; out: Texts | undefined }
  known: { in: CommitInput & { app: AppModel; others?: Array<Record<string, { alias?: string }>> }; out: Record<string, string> }
  imported: { in: CommitInput & { plan: AppModel; known: Record<string, string>; app: AppModel }; out: SyncBase }
  pass: {
    in: CommitInput & {
      base: SyncBase
      app: AppModel
      retired: string[]
      decisions: Record<string, Decision>
      matchByName?: boolean
      arrived?: boolean
      defaultDomainId?: string
      others?: Array<Record<string, { alias?: string }>>
    }
    out: PassResult
  }
  verify: { in: { before: string; after: string; written: OutboundPlan['written'] }; out: string[] }
}
