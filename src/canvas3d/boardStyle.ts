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

/**
 * What a built-in theme asks of the 3D board, beyond its colors: which of the
 * engine's cards, towns, cables and plants it uses. A look declares it in
 * `three.board`; the engine reads it and never asks which theme is on.
 *
 * Every field is optional. A look without one gets the plain board: cards on a
 * slab, on a desk. Light and dark are two looks, so each holds its own values.
 *
 * Built-in themes only: the engine reads it without a check, so a community
 * theme loses it when it is installed (`src/themes/community.ts`).
 */
export interface BoardStyle3D {
  /** The place the theme was drawn for. It sets the light and the finish of the
   * board wherever the user puts it, and it is the background until the user
   * picks one. `sky`: the objects are buildings of a district among the clouds.
   * Default: the workbench. */
  home?: 'sky' | 'city'
  /** How the sky district is painted. Default: by daylight, after the hour. */
  scenery?: 'neon' | 'retro' | 'sketch' | 'atlas'
  /** The town of the "city" background. Default: the paper maquette. */
  town?: 'neon' | 'arcade' | 'drawn' | 'blueprint'
  /** The desk of the "workbench" background. Default: wood. */
  desk?: 'console'
  /** Paper of the "studio" background. */
  backdrop?: string
  /** `true`: the evening light of the city colors the board too. */
  cityLight?: boolean
  /** Dark looks: cards, tags and backdrop take the warm stone of the theme's
   * own `system` object, and the light stays neutral. */
  nightStone?: boolean
  /** `true`: an avenue runs around the edge of the board. */
  avenue?: boolean
  /** Plants on the board. Default: cut out of the matter of the cards. */
  plants?: 'natural' | 'drawn'
  /** `drawn`: the finished picture gets pen strokes. */
  picture?: 'drawn'
  /** The grid printed on the board. */
  grid?: {
    isometric?: boolean
    color?: string
    /** Strength of the grid color over the board, for a theme at home in the city. */
    strength?: number
  }
  /** Border of the groups. */
  groups?: 'blueprint'
  /** Body of the cards. Default: a slab. This and everything below shape what a
   * sky district replaces: a look at home in the sky does not set them. */
  cards?: 'building' | 'curtain-wall' | 'drawn'
  card?: {
    /** Top face, for `drawn` cards. */
    face?: string
    external?: string
    /** Sides, for `drawn` cards. */
    side?: string
    badge?: string
    lip?: string
    plinth?: string
  }
  /** The drums of the stores. */
  store?: {
    /** `true`: the drum takes the fill of the object, not the technology's color. */
    ownFill?: boolean
    shell?: string
    lid?: string
    /** Disk behind the icon. */
    disk?: string
  }
  cable?: {
    finish?: 'drawn'
    jacket?: string
    /** Light running along a cable. */
    signal?: string
    /** Thread between a caption and its cable. */
    leader?: string
  }
  /** `drawn`: the captions of the cables are paper tags. */
  captions?: 'drawn'
}

const PLAIN: BoardStyle3D = {}

export const boardStyle = (skin: SkinConfig | null | undefined): BoardStyle3D => skin?.three?.board ?? PLAIN
