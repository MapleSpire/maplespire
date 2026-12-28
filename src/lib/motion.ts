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

import { useLayoutEffect, type RefObject } from 'react'

/** Shorter than the entrance (`--motion-pop`): what leaves must not hold the eye. */
const EXIT_MS = 140
const EXIT_EASING = 'cubic-bezier(0.65, 0, 0.35, 1)'
/** A bigger surface is dropped at once: copying it would cost more than it shows. */
const MAX_CLONED_NODES = 3000

export type ExitKind = 'pop' | 'fade' | 'slide-left' | 'slide-right'

const EXIT_TRANSFORM: Record<ExitKind, string> = {
  pop: 'translateY(-2px) scale(0.985)',
  fade: 'none',
  'slide-left': 'translateX(-16px)',
  'slide-right': 'translateX(16px)',
}

/** False under `prefers-reduced-motion`, and where the page cannot animate (jsdom). */
export function motionAllowed(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  if (typeof Element.prototype.animate !== 'function') return false
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * The picture that fades away: an inert copy, out of the accessibility tree and
 * without test ids. The real surface has already left React, so nothing can be
 * clicked, focused or found in a menu that is closing.
 */
function ghostOf(node: HTMLElement): { ghost: HTMLElement; restoreScroll: () => void } | null {
  const originals = Array.from(node.querySelectorAll<HTMLElement>('*'))
  if (originals.length > MAX_CLONED_NODES) return null
  const rect = node.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return null

  const ghost = node.cloneNode(true) as HTMLElement
  const copies = Array.from(ghost.querySelectorAll<HTMLElement>('*'))
  ghost.inert = true
  ghost.setAttribute('aria-hidden', 'true')
  ghost.dataset.motionGhost = ''
  for (const el of [ghost, ...copies]) {
    el.removeAttribute('data-testid')
    // An id inside an <svg> may be the target of its own url(#…) fill.
    if (!el.closest('svg')) el.removeAttribute('id')
  }
  // cloneNode copies neither what was typed nor the scroll offsets.
  const scrolled: [HTMLElement, number][] = []
  originals.forEach((el, i) => {
    const copy = copies[i]
    if (el instanceof HTMLInputElement && copy instanceof HTMLInputElement && el.type !== 'file') copy.value = el.value
    if (el instanceof HTMLTextAreaElement && copy instanceof HTMLTextAreaElement) copy.value = el.value
    if (el.scrollTop > 0) scrolled.push([copy, el.scrollTop])
  })
  Object.assign(ghost.style, {
    position: 'fixed',
    inset: 'auto',
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    maxWidth: 'none',
    maxHeight: 'none',
    margin: '0',
    translate: 'none',
    transform: 'none',
    animation: 'none',
    transition: 'none',
    pointerEvents: 'none',
    zIndex: getComputedStyle(node).zIndex,
  })
  return { ghost, restoreScroll: () => scrolled.forEach(([copy, top]) => { copy.scrollTop = top }) }
}

/** Plays the way out of `node`, which is about to leave the page. */
function playExit(node: HTMLElement, kind: ExitKind, onPage?: RefObject<boolean>): void {
  if (!motionAllowed()) return
  const picture = ghostOf(node)
  if (!picture) return
  // StrictMode also cleans up after a node that stays: decide once the commit
  // is over.
  queueMicrotask(() => {
    if (node.isConnected || onPage?.current === false) return
    const { ghost, restoreScroll } = picture
    document.body.appendChild(ghost)
    restoreScroll()
    const remove = () => ghost.remove()
    const animation = ghost.animate(
      [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: EXIT_TRANSFORM[kind] }],
      { duration: EXIT_MS, easing: EXIT_EASING, fill: 'forwards' },
    )
    animation.finished.then(remove, remove)
    // A hidden tab renders no frame, so `finished` may wait for its return.
    window.setTimeout(remove, EXIT_MS * 3)
  })
}

/**
 * Animate a surface OUT when the component that owns it unmounts, without
 * keeping it mounted. Call it from the component that unmounts WITH the node: a
 * parent that merely stops rendering a child cleans up after the node is gone,
 * and wants one of the refs below instead. `onPage` false once the commit is
 * over means the whole page left with the surface: nothing is played then.
 */
export function useExitMotion(ref: RefObject<HTMLElement | null>, kind: ExitKind = 'pop', onPage?: RefObject<boolean>): void {
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    return () => playExit(node, kind, onPage)
  }, [ref, kind, onPage])
}

/**
 * The same way out as a ref, for a surface drawn in place:
 * `{open && <div ref={exitPop} className="ms-pop …">}`. React detaches a ref
 * before it removes the node. Module constants, so a re-render never detaches.
 */
const exitRef = (kind: ExitKind) => (node: HTMLElement | null) => {
  if (!node) return
  return () => playExit(node, kind)
}
export const exitPop = exitRef('pop')
export const exitFade = exitRef('fade')
