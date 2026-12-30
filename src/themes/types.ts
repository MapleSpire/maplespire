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


import type { SkinConfig } from '../skins/types'
import type { Illustration } from './illustration'
import type { ThemePlugin } from '../plugins/sdk/contract'

/** One theme, whole: who it is and its 2D + 3D hooks (`plugin`), and its look in
 * a light and in a dark app. Its id is `plugin.meta.id`, and both looks carry it. */
export interface Theme {
  plugin: ThemePlugin
  /** Optional 2D-only palette and artwork. The 3D board keeps the original look. */
  canvas2d?: { light: SkinConfig; dark: SkinConfig; art?: Illustration }
  light: SkinConfig
  /** The same object as `light` for a theme with a single look. */
  dark: SkinConfig
  /** The look the shop shows. Light unless the theme says otherwise. */
  cover?: 'light' | 'dark'
}
