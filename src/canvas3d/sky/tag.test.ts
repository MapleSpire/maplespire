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
import * as THREE from 'three'
import { afterEach, describe, expect, it } from 'vitest'
import { SkyTag } from './tag'

const view = { width: 1000, height: 600 }
const camera = new THREE.PerspectiveCamera(50, 1000 / 600, 1, 1000)
camera.position.z = 100
const root = () => document.querySelector<HTMLElement>('.sky-tag')!

describe('SkyTag', () => {
  afterEach(() => document.body.replaceChildren())

  it('writes the note as text, never as markup', () => {
    const tag = new SkyTag(document.body)
    tag.show({ theme: 'daylight', name: '<img src=x>', type: '[App: Go]', links: ['→ API'] }, () => ({ x: 0, y: 0, z: 0 }))
    expect(root().querySelector('img')).toBeNull()
    expect(root().textContent).toBe('<img src=x>[App: Go]→ API')
    expect(root().dataset.shown).toBe('true')
  })

  it('counts the links it leaves out', () => {
    const tag = new SkyTag(document.body)
    tag.show({ theme: 'daylight', name: 'API', type: '', links: ['a', 'b', 'c', 'd', 'e', 'f'] }, () => null)
    expect(root().textContent).toContain('+2')
    expect(root().textContent).not.toContain('e')
  })

  it('follows its shape and unfolds inside the view near the edges', () => {
    const tag = new SkyTag(document.body)
    const at = { x: 0, y: 0, z: 0 }
    tag.show({ theme: 'daylight', name: 'API', type: '', links: [] }, () => at)
    tag.follow(camera, view)
    expect(root().style.transform).toBe('translate3d(500.0px,300.0px,0)')
    expect(root().hasAttribute('data-left') || root().hasAttribute('data-below')).toBe(false)
    at.x = 60
    at.y = 40
    tag.follow(camera, view)
    expect(root().hasAttribute('data-left') && root().hasAttribute('data-below')).toBe(true)
    // a roof above the view, close up: the name of the shape used to be cut
    at.y = 90
    tag.follow(camera, view)
    expect(root().style.transform).toMatch(/,8\.0px,0\)$/)
  })

  it('is lettered like its theme', () => {
    const tag = new SkyTag(document.body)
    for (const [theme, id] of [['retro', 2], ['atlas', 4], ['daylight', 0], ['sketch', 3], ['neon', 1]] as const) {
      tag.show({ theme, name: 'API', type: '', links: [] }, () => null)
      expect(root().dataset.lettering).toBe(String(id))
    }
  })

  it('leaves nothing behind', () => {
    const tag = new SkyTag(document.body)
    tag.show({ theme: 'daylight', name: 'API', type: '', links: [] }, () => null)
    tag.hide()
    expect(root().dataset.shown).toBe('false')
    tag.dispose()
    expect(root()).toBeNull()
  })
})
