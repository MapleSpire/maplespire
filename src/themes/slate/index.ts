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
import { slateSkin } from './light'
import { slateSkinDark } from './dark'

export const slateDefinition: Theme = {
  plugin: {
    meta: { id: slateSkin.id, name: slateSkin.name, version: '1.0.0', trust: 'official' },
    connectionMotion: {
      light: { signal: '#3b82f6', rim: '#ffffff', glow: 4, trail: true },
      dark: { signal: '#67e8f9', rim: '#ffffff', glow: 6, trail: true },
    },
  },
  light: slateSkin,
  dark: slateSkinDark,
}
