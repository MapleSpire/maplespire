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

/** A screen-space reading aid for densely packed, foreshortened or
 * abbreviated ink. Only a settled hover needs a DOM node or a text lookup. */
export class BoardTooltip {
  private key: string | null = null
  private timer?: number
  private element?: HTMLDivElement
  private x = 0
  private y = 0

  hide(): void {
    if (this.timer !== undefined) window.clearTimeout(this.timer)
    this.timer = undefined
    this.key = null
    this.element?.remove()
    this.element = undefined
  }

  point(canvas: HTMLCanvasElement, event: PointerEvent, key: string, read: () => string | undefined): void {
    this.x = event.clientX
    this.y = event.clientY
    if (this.key === key) return
    this.hide()
    this.key = key
    this.timer = window.setTimeout(() => {
      this.timer = undefined
      const text = read()?.trim()
      if (!text || !canvas.isConnected) return
      const tip = document.createElement('div')
      tip.className = 'pointer-events-none fixed z-[80] rounded-lg border border-line bg-surface-100 px-3 py-2 text-[13px] font-semibold leading-5 text-fg shadow-lg'
      tip.setAttribute('role', 'tooltip')
      tip.setAttribute('dir', 'auto')
      tip.dataset.testid = 'board-name'
      tip.textContent = text
      tip.style.maxWidth = 'min(26rem, calc(100vw - 24px))'
      tip.style.overflowWrap = 'anywhere'
      tip.style.whiteSpace = 'pre-line'
      tip.style.left = '0'
      tip.style.top = '0'
      document.body.appendChild(tip)
      this.element = tip
      const { width, height } = tip.getBoundingClientRect()
      tip.style.left = Math.max(12, Math.min(innerWidth - width - 12, this.x - width * .5)) + 'px'
      tip.style.top = (this.y > height + 26 ? this.y - height - 16 : this.y + 20) + 'px'
    }, 280)
  }
}
