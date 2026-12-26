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

// @vitest-environment jsdom
import { useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../../lib/i18n'
import { CameraControls } from './CameraControls'
import { bindScenePreferences, useScenePreferences } from './scenePreferences'

const media = vi.hoisted(() => {
  const query = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => query)
  return query
})

function setReduced(matches: boolean) {
  act(() => {
    media.matches = matches
    media.dispatchEvent(new Event('change'))
  })
}

function mount() {
  const scene = { setCableMode: vi.fn(), setSceneMotion: vi.fn(), setDecorLights: vi.fn() }
  function Host() {
    useEffect(() => bindScenePreferences(scene), [])
    return <CameraControls preset="iso" onPresetChange={vi.fn()} onReset={vi.fn()} />
  }

  const { unmount } = render(<Host />)
  const style = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Connection style on this device' })
  const motion = screen.getByRole<HTMLButtonElement>('button', { name: 'Animate the 3D scene' })
  return { scene, style, motion, unmount }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  media.matches = false
  useScenePreferences.setState(useScenePreferences.getInitialState())
  localStorage.clear()
})

describe('personal 3D display controls', () => {
  it('starts with animated cables and restores the selected style and pause state on reload', async () => {
    const { scene, style, motion, unmount } = mount()
    expect(style.value).toBe('3d')
    expect(motion.getAttribute('aria-pressed')).toBe('true')
    expect(scene.setCableMode).toHaveBeenLastCalledWith(true)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(true)

    fireEvent.change(style, { target: { value: '2d' } })
    expect(scene.setCableMode).toHaveBeenLastCalledWith(false)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(true)
    fireEvent.click(motion)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(false)
    expect(motion.title).toBe('Resume scene animations')
    unmount()

    vi.resetModules()
    const reloaded = await import('./scenePreferences')
    const fresh = { setCableMode: vi.fn(), setSceneMotion: vi.fn(), setDecorLights: vi.fn() }
    const release = reloaded.bindScenePreferences(fresh)
    release()
    expect(fresh.setCableMode).toHaveBeenCalledWith(false)
    expect(fresh.setSceneMotion).toHaveBeenCalledWith(false)
  })

  it('follows live reduced motion without losing the user’s pause, then detaches both listeners', () => {
    const { scene, motion, unmount } = mount()
    setReduced(true)
    expect(motion.disabled).toBe(true)
    expect(motion.getAttribute('aria-pressed')).toBe('false')
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(false)
    setReduced(false)
    expect(motion.disabled).toBe(false)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(true)
    fireEvent.click(motion)
    setReduced(true)
    setReduced(false)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(false)
    fireEvent.click(motion)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(true)

    unmount()
    scene.setSceneMotion.mockClear()
    scene.setCableMode.mockClear()
    setReduced(true)
    useScenePreferences.getState().setCables(false)
    expect(scene.setSceneMotion).not.toHaveBeenCalled()
    expect(scene.setCableMode).not.toHaveBeenCalled()
  })

  it('keeps toolbar lighting independent of reduced motion', () => {
    const { scene, motion } = mount()
    const lights = screen.getByRole('button', { name: 'Scenery lights' })
    setReduced(true)
    fireEvent.click(lights)
    expect(lights.getAttribute('aria-pressed')).toBe('false')
    expect(scene.setDecorLights).toHaveBeenLastCalledWith(false)
    fireEvent.click(lights)
    expect(lights.getAttribute('aria-pressed')).toBe('true')
    expect(scene.setDecorLights).toHaveBeenLastCalledWith(true)
    expect(motion.disabled).toBe(true)
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(false)
  })

  it('keeps the toolbar functional in an embed that blocks local storage', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Blocked') })
    const { scene, motion, style } = mount()
    fireEvent.click(motion)
    fireEvent.change(style, { target: { value: '2d' } })
    expect(scene.setSceneMotion).toHaveBeenLastCalledWith(false)
    expect(scene.setCableMode).toHaveBeenLastCalledWith(false)
    fireEvent.change(style, { target: { value: '3d' } })
    expect(scene.setCableMode).toHaveBeenLastCalledWith(true)
  })
})
