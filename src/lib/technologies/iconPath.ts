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

import { resolveThemeIcon } from '../../themes/iconCatalog'

// Both immutable files decode successfully but contain only transparent pixels.
// Old snapshots can still name them. Match the files, never a technology name.
function visibleArtwork(path?: string | null) {
  if (path === '/icons/light/dozzle-d64c8cd2.png' || path === '/icons/dark/dozzle-d64c8cd2.png') return undefined
  return path ?? undefined
}

/** Resolve the immutable catalog asset for the application theme. Both fields
 * are optional so older revisions and one-variant logos degrade gracefully. */
export function resolveTechnologyIconPath(
  resolvedTheme: 'light' | 'dark',
  iconLightPath?: string | null,
  iconDarkPath?: string | null,
): string | undefined {
  const path = resolvedTheme === 'dark'
    ? visibleArtwork(iconDarkPath) ?? visibleArtwork(iconLightPath)
    : visibleArtwork(iconLightPath) ?? visibleArtwork(iconDarkPath)
  return path && resolveThemeIcon(path, resolvedTheme)
}
