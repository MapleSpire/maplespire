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

import { randomUUID } from 'node:crypto'
import type { DocHandle } from '@automerge/automerge-repo'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { assertMayChange, changeNoted } from '../durableWrites.js'
import { overlaySegmentUrls, type OverlayCollection, type OverlayMetaLike } from '../overlaySegments.js'
import type { SealedRepo } from '../rbac/sealedRepo.js'
import { recordEpochForwardEntityBases } from './overlayHistoryStore.js'
import type { WorkspaceKey } from './projector.js'
import { withAtomicStatements } from './queryableShape.js'
import { addForwardedBatchIdsInPlace } from './staticDeltaProjector.js'
import type { Queryable } from './types.js'

/** Longest wait for the segment's row, which a pass of the projector may hold.
 * Past it the write is refused with nothing changed. */
const BASE_LOCK_WAIT_MS = 2_000

type HeadLike = Partial<Record<OverlayCollection, Record<string, unknown>>> & {
  writeBatchIds?: string[]
  forwardedBatchIds?: string[]
}

/**
 * What the server writes into the current overlay head of a STATIC
 * workspace for an AI tool. Always into the head as it is, however full, as a
 * browser does: on this plane the projector rotates. A segment created here is
 * allow-listed by the ModelMeta's pass, and a save made before that queues
 * nothing (`automergeStorage.ts`): it waits for a later save of the same
 * segment, which may never come.
 *
 * `change`, plus a batch id in the same change. Without one, a head retired
 * before its own pass and whose declared batches were settled was acknowledged
 * as already carried: the value reached neither the read model nor the next
 * head. None on a head that declares none (protocol v1): its pass takes one id
 * per revision (`declaredBatchIds`, `modelEpochForwarder.ts`).
 */
export function changeStaticHead<T extends object>(head: DocHandle<T>, change: (doc: T) => void): void {
  changeNoted(head, (doc) => {
    change(doc as T)
    const batches = doc as HeadLike
    if ((batches.writeBatchIds?.length ?? 0) + (batches.forwardedBatchIds?.length ?? 0) > 0) {
      addForwardedBatchIdsInPlace(batches, [`ai-${head.documentId}-${randomUUID()}`])
    }
  })
}

/**
 * The merge base of entities the head at `url` lacks, recorded BEFORE they are
 * written whole into it: otherwise an edit of ANOTHER field in the
 * next head is a whole-entity conflict, and one of the two is dropped. `bases`:
 * exactly the values the written ones are made from; the caller checks again
 * after this wait that they still are. An entity the head already holds gets
 * none: it may carry a client's edit that no pass has seen yet, which a base
 * would declare carried.
 */
export async function recordStaticHeadBase(
  db: Queryable, key: WorkspaceKey, collection: OverlayCollection, url: string, bases: Record<string, unknown>,
): Promise<void> {
  assertMayChange()
  await withAtomicStatements(db, async (tx) => {
    await tx.query(`SET LOCAL lock_timeout = '${BASE_LOCK_WAIT_MS}ms'`)
    await recordEpochForwardEntityBases(
      tx, key, collection === 'objects' ? 'object' : 'connection', url.replace(/^automerge:/, ''), bases,
    )
  })
}

/** NEW entities, whole, into the current head. False: there is no head yet,
 * nothing is written. */
export async function writeStaticOverlayHead(args: {
  repo: SealedRepo
  meta: DocHandle<OverlayMetaLike>
  collection: OverlayCollection
  entities: Record<string, unknown>
}): Promise<boolean> {
  const { collection, entities } = args
  const url = overlaySegmentUrls(args.meta.doc(), collection).at(-1)
  if (!url) return false
  changeStaticHead(await findReadyDocument<HeadLike>(args.repo, url), (doc) => {
    // Assign, then RE-READ: the assignment's value is the plain `{}`.
    if (!doc[collection]) doc[collection] = {}
    const target = doc[collection]
    for (const [id, value] of Object.entries(entities)) target[id] = value
  })
  return true
}
