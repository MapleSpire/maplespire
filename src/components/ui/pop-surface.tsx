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

import { useImperativeHandle, useRef, type HTMLAttributes, type Ref } from 'react'
import { cn } from '../../lib/utils'
import { useExitMotion } from '../../lib/motion'

interface PopSurfaceProps extends HTMLAttributes<HTMLDivElement> {
  /** The side of its trigger the surface opens on. */
  side?: 'below' | 'above' | 'right' | 'left'
  surfaceRef?: Ref<HTMLDivElement>
  'data-testid'?: string
}

const ENTER = { below: '', above: 'ms-pop--above', right: 'ms-pop--right', left: 'ms-pop--left' } as const

/**
 * A menu or popover panel that eases in and out. Mount it only while it is open:
 * the exit is played on a copy (`lib/motion`), so closing stays immediate for
 * the code, the keyboard and the tests.
 */
export function PopSurface({ side = 'below', surfaceRef, className, children, ...rest }: PopSurfaceProps) {
  const ref = useRef<HTMLDivElement>(null)
  useExitMotion(ref)
  useImperativeHandle(surfaceRef, () => ref.current as HTMLDivElement, [])
  return (
    <div ref={ref} className={cn('ms-pop', ENTER[side], className)} {...rest}>
      {children}
    </div>
  )
}
