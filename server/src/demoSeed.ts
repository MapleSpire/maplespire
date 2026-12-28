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

import { DEMO_SEED } from './demoSeed.gen.js'
import type { WorkspaceContent } from './workspaceDocuments.js'

/**
 * What the default workspace holds when it is created: the content of the legacy
 * `entities` table if there was any, else the demo, else nothing. A migration
 * wins even when it brought no object: the user's groups or domains are content.
 *
 * The content is written into documents that are still UNPUBLISHED
 * (`ensureRootDoc` flushes them all, then writes `root_url`), so no client can
 * ever see part of the demo.
 *
 * Why the browser no longer seeds: it wrote the DiagramDocs, the model and
 * a registry entry as separate documents, which reach the server
 * independently. Measured 2026-10-18 (dev:local, AUTH off, fresh database), a
 * tab closed ~1.5 s after load left one of two partial seeds, depending on
 * timing: the model without its registry entries (every later client saw
 * objects, skipped the seed, and never showed a diagram), or registry entries
 * whose DiagramDocs never arrived ("Document … is unavailable"). Ordering the
 * client's writes cannot fix the first: two documents never land atomically.
 * Publishing the root is the one atomic act available, so the seed goes
 * before it.
 */
export function defaultWorkspaceContent(
  migrated: WorkspaceContent | null,
  seedDemo: boolean,
): WorkspaceContent | undefined {
  return migrated ?? (seedDemo ? DEMO_SEED : undefined)
}
