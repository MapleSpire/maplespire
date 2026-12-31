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

/** Shared swatches for the Neon City artwork and district. No renderer or
 * theme registration is needed to read the colours. */
export const neonColors = {
  yellow: '#fcee0a',
  cyan: '#00f0ff',
  red: '#fe1038',
  paper: '#07141c',
  panel: '#0d202b',
  card: '#132c3a',
  grid: '#194550',
  ink: '#f6fcff',
  roof: '#24394a',
  sunrise: {
    zenith: '#6dd5fd', horizon: '#fff7ee', halo: '#ff946c', sun: '#fff4df',
    lit: '#f5fcff', shade: '#9dcedf', deep: '#557ca6', haze: '#b3e5f6',
  },
  ceramic: { roof: '#103352', glass: '#153451', ground: '#aed1de', seam: '#00cadd' },
} as const
