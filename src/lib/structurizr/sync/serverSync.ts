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
 * The entry point of `server/src/gitSync/structurizrSync.gen.js`: the server
 * cannot import client source (see `scripts/build-server-import-bundle.mjs`).
 * It runs in a worker, so every argument and every result is plain data.
 */

import {
  type Follows,
  appItems, baseOfImport, compare, editFiles, elsewhereOf, markedCopies, pairWithModel, readGit, stampEdits, verifyEdits,
  type AppModel, type Comparison, type Decisions, type GitRead, type OutboundPlan, type SyncBase,
} from './gitSync'

type Files = Record<string, string>

export interface PassInput {
  files: Files
  root: string
  json: string
  markedJson?: string
  base: SyncBase
  app: AppModel
  retired: string[]
  decisions: Decisions
  matchByName?: boolean
  arrived?: boolean
  defaultDomainId?: string
  /** The bases of the other links of the version. */
  others?: Follows[]
}

type Commit = Pick<PassInput, 'files' | 'root' | 'json' | 'markedJson'>

export interface PassResult {
  git: Omit<GitRead, 'items'>
  /** Followed items of Git, and how many of them carry their id. */
  followed: number
  stamped: number
  comparison: Comparison
  outgoing: OutboundPlan
  stamps: OutboundPlan
}

export interface SyncOperations {
  marks: { in: { files: Files; root: string }; out: Files | undefined }
  /** What the import must not create again. */
  known: { in: Commit & { app: AppModel; others?: Follows[] }; out: Record<string, string> }
  /** The base after an import: `plan` is what the import wrote, `known` what it found there. */
  imported: { in: Commit & { plan: AppModel; known?: Record<string, string>; app?: AppModel }; out: SyncBase }
  pass: { in: PassInput; out: PassResult }
  verify: { in: { before: string; after: string; written: OutboundPlan['written'] }; out: string[] }
}

const SOURCE_ID = 'structurizr.id'

export function runSync<K extends keyof SyncOperations>(
  operation: K, input: SyncOperations[K]['in'], idFor: (key: string) => string,
): SyncOperations[K]['out'] {
  const operations: { [Key in keyof SyncOperations]: (input: SyncOperations[Key]['in']) => SyncOperations[Key]['out'] } = {
    marks: ({ files, root }) => markedCopies(files, root),
    known: ({ others = [], ...input }) => pairWithModel({ ...input, elsewhere: elsewhereOf(others), idFor }),
    imported: ({ plan, known = {}, app = plan, ...input }) => {
      const imported: Record<string, string> = { ...known }
      for (const { id, properties } of [...Object.values(plan.objects), ...Object.values(plan.connections)]) {
        if (properties?.[SOURCE_ID]) imported[properties[SOURCE_ID]] = id
      }
      return baseOfImport(readGit({ ...input, base: {}, app: {}, retired: [], decisions: {}, imported, idFor }), plan, Object.values(known), app)
    },
    pass: (input) => {
      const items = appItems(input.app)
      const elsewhere = elsewhereOf(input.others ?? [])
      const git = readGit({ ...input, app: items, elsewhere, idFor })
      const comparison = compare({ ...input, git, items, elsewhere })
      const { items: followed, ...rest } = git
      return {
        git: rest, followed: Object.keys(followed).length, stamped: Object.values(followed).filter(({ stamped }) => stamped).length, comparison,
        outgoing: editFiles(input.files, git, comparison.outbound.map(({ id, field, to }) => ({ id, field, value: to }))),
        stamps: editFiles(input.files, git, stampEdits(git)),
      }
    },
    verify: ({ before, after, written }) => verifyEdits(before, after, written),
  }
  return operations[operation](input)
}
