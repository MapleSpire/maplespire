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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { leftPanelBeside, rightPanelBeside } from '../lib/sidePanels'
import { useModelStore } from './modelStore'
import { installSidePanelRoom } from './sidePanelRoom'
import { useUIStore } from './uiStore'

const ui = () => useUIStore.getState()
/** The open panels, by the first letters of their name. */
const open = () => [
  ui().leftSidebarOpen && 'shapes', ui().workspaceNavOpen && 'nav', ui().rightSidebarOpen && 'details', ui().aiAssistOpen && 'ai',
].filter(Boolean).join(' ')

let uninstall = () => {}
const start = (width: number) => {
  vi.stubGlobal('innerWidth', width)
  uninstall = installSidePanelRoom()
}
const resize = (width: number) => {
  vi.stubGlobal('innerWidth', width)
  window.dispatchEvent(new Event('resize'))
}

describe('side panels and the width of the window', () => {
  beforeEach(() => useUIStore.setState({
    leftSidebarOpen: true, workspaceNavOpen: true, rightSidebarOpen: true, aiAssistOpen: false, sidePanelsOver: false, currentView: 'diagram',
  }))
  afterEach(() => {
    uninstall()
    vi.unstubAllGlobals()
  })

  it('changes nothing from 1024 px up: the panels open and close on their own', () => {
    start(1024)
    expect(open()).toBe('shapes nav details')
    ui().setAIAssistOpen(true)
    ui().setRightSidebarOpen(false)
    ui().setRightSidebarOpen(true)
    expect(open()).toBe('shapes nav details ai')
    expect(ui().sidePanelsOver).toBe(false)
  })

  it('keeps one side open from 900 to 1023 px, beside the content', () => {
    start(1000)
    expect(open()).toBe('shapes nav')
    expect(leftPanelBeside(ui())).toBe(true)

    ui().setRightSidebarOpen(true)
    expect(open()).toBe('details')
    expect(rightPanelBeside(ui())).toBe(true)

    ui().toggleLeftSidebar()
    expect(open()).toBe('shapes')
    ui().setRightSidebarOpen(true)
    ui().setWorkspaceNavOpen(true)
    expect(open()).toBe('nav')
  })

  it('starts with every panel closed under 900 px, then lays one at a time over the page', () => {
    start(899)
    expect(open()).toBe('')
    expect(ui().sidePanelsOver).toBe(true)

    ui().setWorkspaceNavOpen(true)
    expect(open()).toBe('nav')
    ui().setRightSidebarOpen(true)
    expect(open()).toBe('details')
    // Over the page: nothing under it moves.
    expect(rightPanelBeside(ui())).toBe(false)
    ui().setAIAssistOpen(true)
    expect(open()).toBe('ai')
    ui().toggleLeftSidebar()
    expect(open()).toBe('shapes')

    ui().closePanelsOverPage()
    expect(open()).toBe('')
  })

  it('shows the place one goes to, not the panel one left from', () => {
    start(600)
    ui().setWorkspaceNavOpen(true)
    ui().setCurrentView('model-objects')
    expect(open()).toBe('')

    ui().toggleLeftSidebar()
    useModelStore.setState({ currentDiagramId: 'another-diagram' })
    expect(open()).toBe('')
  })

  it('gives the panels back when the window has room for them again', () => {
    start(1440)
    ui().setRightSidebarOpen(false)
    resize(700)
    expect(open()).toBe('')
    ui().setRightSidebarOpen(true)

    resize(1440)
    expect(open()).toBe('shapes nav')
    expect(ui().sidePanelsOver).toBe(false)
  })

  it('leaves the panels alone while the window is resized within the same room', () => {
    start(600)
    ui().setWorkspaceNavOpen(true)
    resize(640)
    expect(open()).toBe('nav')
  })

  it('never closes a panel that is beside the page', () => {
    start(1440)
    ui().closePanelsOverPage()
    ui().setCurrentView('model-objects')
    expect(open()).toBe('shapes nav details')
  })
})
