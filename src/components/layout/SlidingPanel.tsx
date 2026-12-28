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

import { useLayoutEffect, useRef, useState, type HTMLAttributes, type RefObject } from 'react'
import { useExitMotion } from '../../lib/motion'

type Side = 'left' | 'right'

interface SlidingPanelProps extends HTMLAttributes<HTMLDivElement> {
  side: Side
  open: boolean
  'data-testid'?: string
}

/**
 * A side panel of the editor that slides when it is closed and reopened. Keep it
 * mounted and drive `open`. Coming from another page moves nothing: that page
 * had its own panel in the same place, so a slide would read as a jolt.
 */
export function SlidingPanel({ side, open, children, ...shell }: SlidingPanelProps) {
  const [wasClosed, setWasClosed] = useState(!open)
  if (!open && !wasClosed) setWasClosed(true)
  const onPage = useRef(false)
  useLayoutEffect(() => {
    onPage.current = true
    return () => { onPage.current = false }
  }, [])
  if (!open) return null
  return (
    // The shell never moves: the canvas measures it to keep content clear of it.
    <div {...shell}>
      <Slide side={side} enters={wasClosed} onPage={onPage}>{children}</Slide>
    </div>
  )
}

const ENTER = { left: 'ms-slide-from-left', right: 'ms-slide-from-right' } as const

function Slide({ side, enters, onPage, children }: {
  side: Side
  enters: boolean
  onPage: RefObject<boolean>
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useExitMotion(ref, side === 'left' ? 'slide-left' : 'slide-right', onPage)
  // Read once: closing must not restart the entrance.
  const [className] = useState(enters ? `h-full ${ENTER[side]}` : 'h-full')
  return <div ref={ref} className={className}>{children}</div>
}
