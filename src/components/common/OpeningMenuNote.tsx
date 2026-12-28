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

/** The reason (`useOpeningLock().hint`), in words, at the END of an open menu:
 * nothing above it moves under the pointer when it goes. */
export function OpeningMenuNote({ hint }: { hint: string | undefined }) {
  return hint
    ? <p role="status" data-testid="opening-note" className="whitespace-normal px-3 pb-1.5 pt-1 text-[11px] leading-snug text-fg-subtle w-0 min-w-full text-left">{hint}</p>
    : null
}
