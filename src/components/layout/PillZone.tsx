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

import { cn } from '../../lib/utils'
import { exitFade } from '../../lib/motion'
import { useUIStore } from '../../stores/uiStore'

/** What the button that reopens a closed panel takes from the edge: 14 + 34 + 12. */
export const REOPEN_BUTTON_RESERVE = 60

/**
 * The room between the side panels, where the action bar is centered. The bar
 * stays inside it, whatever the window: it narrows its search field, then hides
 * its labels (`@max-[…]` measures this zone), then goes on a second line.
 */
export function PillZone({ left, right, className, children }: {
  left: number
  right: number
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      data-testid="pill-zone"
      // The empty sides of the zone belong to the page under it.
      className={cn('@container pointer-events-none absolute flex justify-center transition-[left,right] duration-300', className)}
      style={{ left, right }}
    >
      <div className="pointer-events-auto flex min-w-0 max-w-full flex-col items-center">{children}</div>
    </div>
  )
}

/** Behind a panel that lies over the page (narrow window): a click closes it. */
export function PanelScrim() {
  const closePanelsOverPage = useUIStore((s) => s.closePanelsOverPage)
  return (
    <div
      ref={exitFade}
      data-testid="side-panel-scrim"
      aria-hidden="true"
      onClick={closePanelsOverPage}
      className="ms-scrim absolute inset-0 z-[45] bg-modal-backdrop"
    />
  )
}
