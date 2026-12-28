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

import { closedByOpening, fitSidePanels, panelRoom, type PanelRoom, type SidePanelFlags } from '../lib/sidePanels'
import { useModelStore } from './modelStore'
import { useUIStore } from './uiStore'

type State = ReturnType<typeof useUIStore.getState>

const flagsOf = ({ leftSidebarOpen, workspaceNavOpen, rightSidebarOpen, aiAssistOpen }: State): SidePanelFlags => ({
  leftSidebarOpen, workspaceNavOpen, rightSidebarOpen, aiAssistOpen,
})

/**
 * Keeps the side panels to what the window has room for (`lib/sidePanels.ts`).
 * Call it once, before the first render: a panel that will not fit must not be
 * drawn open and then closed. The panels the user had come back with the room.
 */
export function installSidePanelRoom(): () => void {
  let room: PanelRoom = 'both'
  let wanted = flagsOf(useUIStore.getState())

  const onResize = () => {
    const next = panelRoom(window.innerWidth)
    if (next === room) return
    if (room === 'both') wanted = flagsOf(useUIStore.getState())
    room = next
    useUIStore.setState({ ...fitSidePanels(wanted, room), sidePanelsOver: room === 'over' })
  }
  onResize()

  const stopPanels = useUIStore.subscribe((state, before) => {
    if (room === 'both' || state.sidePanelsOver !== before.sidePanelsOver) return
    // Going somewhere from a panel shows the place, not the panel.
    if (state.currentView !== before.currentView) { state.closePanelsOverPage(); return }
    const close = closedByOpening(flagsOf(before), flagsOf(state), room)
    const changes = (Object.keys(close) as (keyof SidePanelFlags)[]).some((key) => state[key] !== close[key])
    if (changes) useUIStore.setState(close)
  })
  const stopDiagram = useModelStore.subscribe((state, before) => {
    if (state.currentDiagramId !== before.currentDiagramId) useUIStore.getState().closePanelsOverPage()
  })
  window.addEventListener('resize', onResize)
  return () => {
    stopPanels()
    stopDiagram()
    window.removeEventListener('resize', onResize)
  }
}
