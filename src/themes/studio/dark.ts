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

import type { SkinConfig } from '../../skins/types'
import { perspectiveBar } from '../perspectives'
import { stoneDark } from '../stoneDark'

export const studioSkinDark: SkinConfig = {
  ...stoneDark,
  id: 'studio',
  bottomBar: perspectiveBar(
    ['#FFC166', '#56DBF2', '#FF777C', '#6DE6AC', '#C9A1FF', '#FF935B', '#7CAFEE', '#BABDCD'],
    { span: 0.54, inset: 4, height: 6, outline: '#191B2D' }, 8,
  ),
  name: 'Studio',
  description: 'Sculpted icons, raised cards and a warm coral focal point over a soft contour map.',
  three: { board: { home: 'sky', nightStone: true } },
}
