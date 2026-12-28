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

import type { ConnectionAnimationColors } from '../skins/connectionAnimation'

/**
 * Values several built-in themes use. They live here so that no theme imports
 * another one: deleting a theme's folder leaves the others intact.
 */

/** Clean — warm stone + clay-coral: coral / amber / terracotta / soft periwinkle,
 *  pulled from the theme's own accent + system-icon hues (the vivid rainbow default
 *  clashes with the calm warm palette). */
export const CLEAN_ANIM: ConnectionAnimationColors = {
  color: '#D97A3D',
  highlight: '#E7B98A',
  strands: ['#D9743C', '#E0A63E', '#CE6A57', '#6F86CF'],
  electric: '#E8944A', // warm electric to match the clay-coral theme
}
