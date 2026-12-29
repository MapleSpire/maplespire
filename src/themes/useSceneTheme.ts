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


import { useEffect, useEffectEvent, type RefObject } from 'react'
import type { Scene3D } from '../canvas3d'
import { resolveTheme3d, themeFor3d } from '../plugins/theme3d'
import { readActiveTheme, useActiveTheme } from './active'

/** First frame, before the deferred community hooks can arrive. */
export function initializeSceneTheme(scene: Scene3D) {
  const { mode, skin } = readActiveTheme()
  scene.setSkin(skin, themeFor3d(skin), mode)
}

/** Both 3D surfaces own one subscription for the lifetime of a loaded look. */
export function useSceneTheme(sceneRef: RefObject<Scene3D | null>, ready: boolean) {
  const { mode, skin } = useActiveTheme()
  // A community look may serve both modes with the same worker.
  const readMode = useEffectEvent(() => mode)
  useEffect(() => {
    const scene = sceneRef.current
    if (!ready || !scene) return
    const resolved = resolveTheme3d(skin, () => {
      if (sceneRef.current === scene) scene.setTheme3d(resolved.source)
    })
    try {
      scene.setSkin(skin, resolved.source, readMode())
    } catch (err) {
      resolved.dispose()
      throw err
    }
    return resolved.dispose
  }, [ready, sceneRef, skin])
  useEffect(() => {
    if (ready) sceneRef.current?.setResolvedTheme(mode)
  }, [mode, ready, sceneRef])
}
