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
 * A message that hangs under the editor's tool bar. It brings its own gap: its
 * live region stays mounted while empty, and must take no room then. From
 * 1024px both side panels may be open, so it keeps to the room between them
 * (`cqw`: the width of `PillZone`).
 */
export const BAR_MESSAGE = 'mt-2 w-max max-w-[min(90vw,30rem)] rounded-lg px-3 py-2 text-[12.5px] font-medium shadow-md lg:max-w-[min(100cqw,30rem)]'
