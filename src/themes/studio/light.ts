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
import { stoneLight } from '../stoneLight'

export const studioSkin: SkinConfig = {
  ...stoneLight,
  id: 'studio',
  bottomBar: perspectiveBar(
    ['#A56502', '#007E92', '#D44850', '#128465', '#8653C3', '#DC581E', '#3365CB', '#616A84'],
    { span: 0.54, inset: 4, height: 6, outline: '#FFFFFF' }, 8,
  ),
  name: 'Studio',
  description: 'Sculpted icons, raised cards and a warm coral focal point over a soft contour map.',
  three: { board: { home: 'sky' } },
}
