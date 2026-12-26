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

import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { Scene3D } from '../../canvas3d'

// Personal rendering choices follow the browser, including in read-only viewers.
// They never write to the diagram or replace its connection animation setting.
const CONNECTIONS = 'maplespire:3d-connections'
const MOTION = 'maplespire:3d-motion'

function read(key: string) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Embedded viewers may block storage. The in-memory controls still work.
  }
}

interface ScenePreferences {
  cables: boolean
  motion: boolean
  lights: boolean
  setLights: (enabled: boolean) => void
  setCables: (enabled: boolean) => void
  setMotion: (enabled: boolean) => void
}

export const useScenePreferences = create<ScenePreferences>((set) => ({
  cables: read(CONNECTIONS) !== '2d',
  motion: read(MOTION) !== 'paused',
  lights: true,
  setLights: (lights) => set({ lights }),
  setCables(cables) {
    remember(CONNECTIONS, cables ? '3d' : '2d')
    set({ cables })
  },
  setMotion(motion) {
    remember(MOTION, motion ? 'playing' : 'paused')
    set({ motion })
  },
}))

const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
const prefersReduced = () => reducedMotion?.matches ?? false

function observeReducedMotion(update: () => void) {
  reducedMotion?.addEventListener('change', update)
  return () => reducedMotion?.removeEventListener('change', update)
}

export function useScenePlayback() {
  const motion = useScenePreferences((s) => s.motion)
  const reduced = useSyncExternalStore(observeReducedMotion, prefersReduced, prefersReduced)
  return { playing: motion && !reduced, reduced }
}

/** Apply before the first build, then follow the display settings for this scene's lifetime. */
export function bindScenePreferences(scene: Pick<Scene3D, 'setCableMode' | 'setSceneMotion' | 'setDecorLights'>) {
  const update = () => {
    const { cables, motion, lights } = useScenePreferences.getState()
    scene.setDecorLights(lights)
    scene.setCableMode(cables)
    scene.setSceneMotion(motion && !prefersReduced())
  }
  update()
  const unsubscribe = useScenePreferences.subscribe(update)
  const stopObserving = observeReducedMotion(update)
  return () => {
    unsubscribe()
    stopObserving()
  }
}
