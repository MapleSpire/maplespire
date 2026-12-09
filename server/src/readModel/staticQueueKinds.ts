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
 * Which static document kinds the static projection queue
 * (`read_model_static_document_queue`) carries.
 *
 * ONE constant, read by every statement that decides on that set:
 *  - the storage adapter's enqueue (`automergeStorage.ts`, both the CTE and
 *    the standalone form): a kind missing there means writes to that document
 *    increment no revision and the catch-up paths never see it (for
 *    `registry-shard`, a brand-new diagram reaches no server table at all);
 *  - the boot cleanup in `ensureReadModelSchema` (`schema.ts`), which deletes
 *    every queue row of a kind NOT in this list at every boot.
 *
 * the boot cleanup used to carry its own literal copy, frozen at the
 * four kinds of e2002b10. The adapter then learned `registry-shard` (#41) and
 * `registry-inbox`, the copy did not, and every restart erased the
 * projection owed to a summary workspace's registry head and inboxes
 * (`staticQueueBootCleanup.integration.test.ts`). The direct enrolments that
 * bypass this filter — the projector's `enrolInStaticQueue` and
 * `reopenDiagramDocuments`, the promotion's `enrolForwardingHeads`, the copy
 * fork — enrol kinds of this list too, by what their callers pass, not by a
 * filter of their own (review of 2026-12-01).
 *
 * `registry-shard` belongs here because it is the ONE registry document an
 * interactive summary client writes through. The immutable baseline `registry`
 * shards do NOT: nothing ever writes them, so enqueuing them would only add
 * work.
 *
 * A leaf module on purpose: `schema.ts` must not import `automergeStorage.ts`,
 * which builds connection pools through `./db.js`.
 */
export const READ_MODEL_QUEUE_DOCUMENT_KINDS = [
  'model-meta', 'object-overlay', 'connection-overlay', 'diagram', 'registry-shard',
  // a client's registry inbox, folded into the head by the server.
  'registry-inbox',
] as const

/** `<column> IN ('model-meta', …)` over {@link READ_MODEL_QUEUE_DOCUMENT_KINDS}.
 * The kinds are compile-time literals, never input. */
export const readModelQueueKindSqlList = (): string => (
  `(${READ_MODEL_QUEUE_DOCUMENT_KINDS.map((kind) => `'${kind}'`).join(', ')})`
)
