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
import { rankModelShards } from '../modelMetaUrls.js'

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
 *  - an entity of a BASE shard is left alone when a shard ranked above holds it
 *    ({@link shardsRankedAbove}), changed or not, on the shard's attach too: no
 *    client and no cold build shows that copy. A value typed there is
 *    joined or offered before the nightly fold writes over it
 *    (`maintenance/duplicateShardRepair.ts`);
 *  - an entity of an OVERLAY segment, only if the segment did not change it;
 *  - an entity that LEFT the shard keeps its row when the current write head
 *    holds it. That head only: its own drop is always projected, so a deletion
 *    still ends in a deleted row, where a retired head or a fold product may
 *    never project again (so an entity only THEY still hold loses its row until
 *    a cold build). And never the other way round (the head's drop
 *    deletes the row though a base shard holds the entity): that is how a user's
 *    deletion looks before its tombstone lands (T-VANISH,
 *    `vanishedObjects.integration.test.ts`).
 *
 * An entity an overlay segment DID change is written, whoever else holds it: a
 * late edit in a head retired without a forwarding row stays visible
 * (`ordinaryHeadForwarding.integration.test.ts`, "keeps TODAY'S behaviour").
 * Tombstones are not looked at here: `writeShardRows` (`projectorService.ts`)
 * leaves out a tombstoned entity that has no row.
 */

/**
 * The listed shards whose copy of an entity is served over `url`'s: the current
 * write head over everything, then the overlay segments, then the base shards,
 * each in list order (later wins): `rankModelShards`, the cold build's order. In
 * the usual list — base shards, then overlays, the current head last — this IS
 * the list order. A base shard can also be appended AFTER the head (a client's
 * rollover, an overflow shard the epoch forwarder adopts).
 */
export function shardsRankedAbove(
  url: string,
  listed: readonly string[],
  overlays: readonly string[],
  writeHead: string | undefined,
): string[] {
  // `url` first: a shard the list lacks is under all those of its kind.
  const ranked = rankModelShards([url, ...listed], overlays, writeHead)
  return ranked.slice(ranked.indexOf(url) + 1)
}

/** The ids a delta must neither upsert nor delete. Pure. */
export function entitiesLeftAsServed<T>(
  /** What this shard last published, by id. */
  published: ReadonlyMap<string, T>,
  /** What it holds now, by id. */
  next: ReadonlyMap<string, T>,
  heldAbove: (id: string) => boolean,
  heldByWriteHead: (id: string) => boolean,
  /** The shard is an overlay segment, not a base shard. */
  overlay: boolean,
): Set<string> {
  const out = new Set<string>()
  for (const id of published.keys()) if (!next.has(id) && heldByWriteHead(id)) out.add(id)
  for (const [id, entity] of next) {
    if (!heldAbove(id)) continue
    const before = published.get(id)
    // Key order ignored: a boot baseline is a copy, the live value a document's.
    if (!overlay || before === entity || (before !== undefined && isDeepStrictEqual(before, entity))) out.add(id)
  }
  return out
}
