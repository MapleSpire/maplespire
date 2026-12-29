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

import { getCyberpunkAnimState, startCyberpunkAnimations, stopCyberpunkAnimations } from './animations'
import { illustratedTheme } from '../illustration'
import { cyberpunkSkinLight } from './light'
import { cyberpunkSkin } from './dark'
import { artwork } from './plugin'

const rs = cyberpunkSkin.renderStyle
const look = illustratedTheme(cyberpunkSkinLight, cyberpunkSkin, artwork)

export const cyberpunkDefinition = {
  ...look,
  cover: 'dark' as const,
  plugin: {
    ...look.plugin,
    onActivate() {
      startCyberpunkAnimations(
        rs.neonGlow?.pulseSpeed ?? 800,
        rs.neonGlow?.intensity ?? 1.5,
        rs.glitch?.interval ?? 3.5,
        rs.glitch?.duration ?? 0.12,
        rs.glitch?.intensity ?? 2.5,
      )
    },

    onDeactivate() {
      stopCyberpunkAnimations()
    },

    isAnimating() {
      // Same gate the engine's renderLoop used: keep the rAF alive while the glow
      // pulse is off-neutral or a glitch offset is active.
      if (!rs.neonGlow?.enabled) return false
      const anim = getCyberpunkAnimState()
      return Math.abs(anim.glowPulse - 1) > 0.05 || anim.glitchX !== 0 || anim.glitchY !== 0
    },

    animate() {
      const a = getCyberpunkAnimState()
      return { glowPulse: a.glowPulse, glitchX: a.glitchX, glitchY: a.glitchY, chromaticBoost: a.chromaticBoost }
    },
  },
}
