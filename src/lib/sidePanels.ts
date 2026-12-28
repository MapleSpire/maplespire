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

/**
 * How many side panels the window has room for. A panel takes 338px of it, and
 * the bar centered between them needs about 300px:
 *
 * - `both`: the two panels stay beside the content;
 * - `one`: opening a panel closes the one across;
 * - `over`: a panel lies over the page, one at a time, and starts closed.
 */
export type PanelRoom = 'both' | 'one' | 'over'

export function panelRoom(windowWidth: number): PanelRoom {
  if (windowWidth >= 1024) return 'both'
  return windowWidth >= 900 ? 'one' : 'over'
}

export interface SidePanelFlags {
  /** The editor's Shapes panel. */
  leftSidebarOpen: boolean
  /** The workspace pages' navigation. */
  workspaceNavOpen: boolean
  /** The details panel, shared by the editor and the pages. */
  rightSidebarOpen: boolean
  /** AI Assist, over the left panel. */
  aiAssistOpen: boolean
}

export const NO_SIDE_PANEL: SidePanelFlags = {
  leftSidebarOpen: false,
  workspaceNavOpen: false,
  rightSidebarOpen: false,
  aiAssistOpen: false,
}

/** The flags `wanted` becomes in a window with this much room. */
export function fitSidePanels(wanted: SidePanelFlags, room: PanelRoom): SidePanelFlags {
  if (room === 'both') return wanted
  if (room === 'over') return NO_SIDE_PANEL
  const left = wanted.leftSidebarOpen || wanted.workspaceNavOpen || wanted.aiAssistOpen
  return { ...wanted, rightSidebarOpen: wanted.rightSidebarOpen && !left }
}

/** What else closes when a panel opens, where only one fits. */
export function closedByOpening(before: SidePanelFlags, now: SidePanelFlags, room: PanelRoom): Partial<SidePanelFlags> {
  if (room === 'both') return {}
  const opened = (key: keyof SidePanelFlags) => now[key] && !before[key]
  if (opened('rightSidebarOpen')) return { leftSidebarOpen: false, workspaceNavOpen: false, aiAssistOpen: false }
  // AI Assist covers the left panel: over the page, closing it must show the page.
  if (opened('aiAssistOpen')) return { rightSidebarOpen: false, ...(room === 'over' && { leftSidebarOpen: false, workspaceNavOpen: false }) }
  if (opened('leftSidebarOpen') || opened('workspaceNavOpen')) return { rightSidebarOpen: false, ...(room === 'over' && { aiAssistOpen: false }) }
  return {}
}

type PanelState = Partial<SidePanelFlags> & { sidePanelsOver?: boolean }

/** Open AND beside the content. A panel lying over the page moves nothing in it. */
export const leftPanelBeside = (state: PanelState): boolean => !!state.leftSidebarOpen && !state.sidePanelsOver
export const rightPanelBeside = (state: PanelState): boolean => !!state.rightSidebarOpen && !state.sidePanelsOver
export const aiAssistBeside = (state: PanelState): boolean => !!state.aiAssistOpen && !state.sidePanelsOver
