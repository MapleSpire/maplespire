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


import type { Theme } from '../types'
import { defaultSkin } from './light'
import { defaultSkinDark } from './dark'

import { cleanTheme } from './plugin'
import { stoneLight } from '../stoneLight'
import { stoneDark } from '../stoneDark'

export const defaultDefinition: Theme = {
  plugin: cleanTheme,
  canvas2d: { light: stoneLight, dark: stoneDark },
  light: defaultSkin,
  dark: defaultSkinDark,
}
