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

import { perspectiveBar } from '../perspectives'

export const cleanLightBar = perspectiveBar(
  ['#B37500', '#007B87', '#CC3447', '#0D8357', '#8055B5', '#C15316', '#306EC3', '#707079'],
  { span: 0.53, inset: 1, height: 4, outline: '#FFFFFF' }, 8,
)

export const cleanDarkBar = perspectiveBar(
  ['#FCC05C', '#58D5D0', '#FF7E75', '#67D796', '#BF9EFA', '#FA9655', '#7AB2FF', '#C3BDB6'],
  { span: 0.53, inset: 1, height: 4, outline: '#211F1C' }, 8,
)
