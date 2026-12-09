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

import type { VersionInfo } from './api'

/** a version that exists but cannot be opened yet (or ever): a
 * summary copy being prepared, or one whose copy failed. */
export function versionUnavailable(version: Pick<VersionInfo, 'status'> | undefined): 'preparing' | 'copy-failed' | null {
  if (version?.status === 'preparing') return 'preparing'
  if (version?.status === 'copy-failed') return 'copy-failed'
  return null
}
