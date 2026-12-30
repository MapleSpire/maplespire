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

import * as THREE from 'three'
import { skyTheme, type SkyTheme } from './paints'

export interface TagText {
  /** Theme of the lettering, by its place on the site. */
  theme: SkyTheme
  name: string
  /** C4 notation, for instance [App: Spring Boot]. */
  type: string
  /** Names of the neighbours, each behind its arrow. */
  links: readonly string[]
}

/** A crowded shape would unroll a banner across the board. */
const MOST_LINKS = 4

/** C4 notation over the building under the pointer: a line rises from the
 * roof, then the note unfolds. Drawn by CSS (sky.css), so that it plays
 * without a frame of the scene. */
export class SkyTag {
  private root = document.createElement('div')
  private name = document.createElement('b')
  private type = document.createElement('span')
  private links = document.createElement('span')
  private at = new THREE.Vector3()
  private anchor: (() => { x: number; y: number; z: number } | null) | null = null

  constructor(host: HTMLElement) {
    const note = document.createElement('p')
    this.root.className = 'sky-tag'
    this.root.setAttribute('aria-hidden', 'true')
    this.name.dataset.testid = 'sky-tag-name'
    note.dir = 'auto'
    note.append(this.name, this.type, this.links)
    this.root.append(note)
    host.append(this.root)
  }

  show(text: TagText, anchor: () => { x: number; y: number; z: number } | null): void {
    this.root.dataset.lettering = String(skyTheme(text.theme))
    this.name.textContent = text.name
    this.type.textContent = text.type
    const more = text.links.length - MOST_LINKS
    this.links.textContent = text.links.slice(0, MOST_LINKS).join('  ') + (more > 0 ? `  +${more}` : '')
    this.links.hidden = !text.links.length
    this.anchor = anchor
    this.root.dataset.shown = 'true'
  }

  hide(): void {
    if (!this.anchor) return
    this.anchor = null
    this.root.dataset.shown = 'false'
  }

  /** Keep the foot of the line on the roof while it rises and turns. */
  follow(camera: THREE.Camera, view: { width: number; height: number }): void {
    const spot = this.anchor?.()
    if (!spot) return
    camera.updateMatrixWorld()
    const { x, y } = this.at.set(spot.x, spot.y, spot.z).project(camera)
    // up close the roof may lie outside the view: the note stays in it
    const within = (at: number, size: number) => Math.max(8, Math.min(size - 8, at))
    const left = within(((x + 1) / 2) * view.width, view.width), top = within(((1 - y) / 2) * view.height, view.height)
    this.root.style.transform = `translate3d(${left.toFixed(1)}px,${top.toFixed(1)}px,0)`
    // near an edge the note unfolds towards the board, or below the roof
    this.root.toggleAttribute('data-left', left > view.width - 320)
    this.root.toggleAttribute('data-below', top < 150)
  }

  dispose(): void {
    this.anchor = null
    this.root.remove()
  }
}
