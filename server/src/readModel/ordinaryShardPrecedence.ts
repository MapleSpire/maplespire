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

import { isDeepStrictEqual } from 'node:util'

/**
 * WHAT A SHARD DELTA MUST LEAVE AS IT IS SERVED (ordinary plane).
 *
 * A shard delta upserts its shard's WHOLE entity set and deletes, by bare id,
 * what left it. But one entity can be in several listed shards: a base shard
 * keeps the old copy of an entity edited since in the write head. A delta that
 * writes its own old copy over the row serves a value that neither a client nor
 * a cold build shows, and nothing puts the right one back until the shard
 * holding it projects again, or a cold build runs.
 *
 * Measured 2026-12-25 on the code before this module
 * (`ordinaryShardPrecedence.integration.test.ts`): an object edited in the write
 * head, then ANOTHER object written in the base shard — the first one's row went
 * back to its base value, was still there 8 s later, and was right after a
 * restart. Base shards are written in service by the epoch forwarder
 * (`modelEpochForwarder.ts`) and by a client that loads the model shards
 * (`writeModelShards`, `bridge.ts`).
 *
 *  - an entity the shard did NOT change since it last published is left alone
 *    when a shard ranked above holds it ({@link shardsRankedAbove});
 *  - an entity that LEFT the shard keeps its row when the current write head
 *    holds it. That head only: its own drop is always projected, so a deletion
 *    still ends in a deleted row, where a retired head or a fold product may
 *    never project again (so an entity only THEY still hold loses its row until
 *    a cold build). And never the other way round (the head's drop
 *    deletes the row though a base shard holds the entity): that is how a user's
 *    deletion looks before its tombstone lands (T-VANISH,
 *    `vanishedObjects.integration.test.ts`).
 *
 * An entity the shard DID change is written, whoever else holds it: a late edit
 * in a head retired without a forwarding row stays visible
 * (`ordinaryHeadForwarding.integration.test.ts`, "keeps TODAY'S behaviour").
 * Tombstones are not looked at: a tombstoned entity still in a shard is
 * rewritten by that shard's next delta, as before.
 */

/**
 * The listed shards whose copy of an entity is served over `url`'s: the current
 * write head over everything, then the overlay segments, then the base shards,
 * each in list order (later wins). In the usual list — base shards, then
 * overlays, the current head last — this IS the list order, the cold build's.
 * A base shard can also be appended AFTER the head (a client's rollover, an
 * overflow shard the epoch forwarder adopts); its old copy must not go over the
 * head's value there either. The cold build does not make that distinction: it
 * merges in list order alone, so it serves the base shard's copy there.
 */
export function shardsRankedAbove(
  url: string,
  listed: readonly string[],
  overlays: readonly string[],
  writeHead: string | undefined,
): string[] {
  const overlay = new Set(overlays)
  const rank = (shard: string, index: number): number =>
    shard === writeHead ? Infinity : overlay.has(shard) ? listed.length + index : index
  const own = rank(url, listed.lastIndexOf(url))
  return listed.filter((shard, index) => shard !== url && rank(shard, index) > own)
}

/** The ids a delta must neither upsert nor delete. Pure. */
export function entitiesLeftAsServed<T>(
  /** What this shard last published, by id. */
  published: ReadonlyMap<string, T>,
  /** What it holds now, by id. */
  next: ReadonlyMap<string, T>,
  heldAbove: (id: string) => boolean,
  heldByWriteHead: (id: string) => boolean,
): Set<string> {
  const out = new Set<string>()
  for (const [id, before] of published) {
    const entity = next.get(id)
    if (entity === undefined) {
      if (heldByWriteHead(id)) out.add(id)
      // Key order ignored: a boot baseline is a copy, the live value a document's.
    } else if (heldAbove(id) && (before === entity || isDeepStrictEqual(before, entity))) out.add(id)
  }
  return out
}
