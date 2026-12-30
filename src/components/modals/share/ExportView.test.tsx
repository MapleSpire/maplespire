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

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gatherExportBundle, performExport, type ExportBundle } from '../../../lib/export'
import { useUIStore } from '../../../stores/uiStore'
import { ExportView } from './ExportView'

vi.mock('../../../lib/export', async importOriginal => ({
  ...await importOriginal<typeof import('../../../lib/export')>(),
  gatherExportBundle: vi.fn(),
  performExport: vi.fn(),
}))

const bundle: ExportBundle = {
  landscapeName: 'Shop', generatedAt: '', activeDiagramId: 'cart',
  diagrams: [
    { id: 'cart', name: 'Cart', type: 'container', objectIds: ['web', 'api'], connectionIds: ['order'], groupIds: [], detailsOnHover: true },
    { id: 'billing', name: 'Billing', type: 'context', objectIds: [], connectionIds: [], groupIds: [] },
  ],
  objects: ['web', 'api'].map(id => ({
    id, name: id, type: 'app', position: { x: 0, y: 0 }, size: { width: 160, height: 120 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  })),
  connections: [{ id: 'order', fromId: 'web', toId: 'api', label: 'Checkout', type: 'solid', properties: { protocol: 'HTTPS' } }],
  groups: [], domains: [], tags: [], decisionRecords: [], flowsByDiagram: {},
}
const click = (id: string) => fireEvent.click(screen.getByTestId('export-' + id))
const expectMode = async (mode: string) => {
  expect((await screen.findByTestId('export-display-' + mode)).getAttribute('aria-checked')).toBe('true')
}

describe('2D display choice in Export', () => {
  beforeEach(() => {
    vi.mocked(gatherExportBundle).mockResolvedValue(structuredClone(bundle))
    vi.mocked(performExport).mockResolvedValue({ filename: 'diagram' })
    useUIStore.setState({ currentView: 'diagram', canvasViewMode: '2d' })
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    useUIStore.setState({ canvasViewMode: '2d' })
  })

  it('previews the selected label, shares the choice across image formats, and forgets it when closed', async () => {
    const view = render(<ExportView />)
    await expectMode('compact')
    expect(screen.getByTestId('export-link-preview').textContent).toContain('HTTPS')
    click('display-detailed')
    expect(screen.getByTestId('export-link-preview').textContent).toContain('Checkout')
    click('type-svg')
    await expectMode('detailed')
    click('download')
    await screen.findByTestId('export-toast')
    expect(performExport).toHaveBeenCalledWith(expect.objectContaining({ type: 'svg', displayMode: 'detailed' }), bundle)
    click('type-json')
    expect(screen.queryByTestId('export-display-compact')).toBeNull()
    view.unmount()
    render(<ExportView />)
    await expectMode('compact')
  })

  it('uses the diagram chosen for an embedded PDF image, keeping each override local to that diagram', async () => {
    render(<ExportView />)
    await expectMode('compact')
    click('type-pdf')
    expect(screen.queryByTestId('export-display-detailed')).toBeNull()
    click('pdf-diagram-on')
    await expectMode('compact')
    fireEvent.change(screen.getByTestId('export-summary-scope'), { target: { value: 'diagram' } })
    const choose = (id: string) => fireEvent.change(screen.getByTestId('export-summary-pick'), { target: { value: id } })
    choose('billing')
    await expectMode('detailed')
    click('display-compact')
    choose('cart')
    click('display-detailed')
    choose('billing')
    await expectMode('compact')
    click('download')
    await screen.findByTestId('export-toast')
    expect(performExport).toHaveBeenCalledWith(expect.objectContaining({
      type: 'pdf', pickId: 'billing', displayMode: 'compact', includeDiagram: true,
    }), bundle)
  })

  it('does not offer the 2D choice for a live 3D capture', async () => {
    useUIStore.setState({ canvasViewMode: '3d' })
    render(<ExportView />)
    await waitFor(() => expect(screen.getByTestId('export-filename').textContent).toBe('cart-3d.png'))
    expect(screen.queryByTestId('export-display-compact')).toBeNull()
    click('source-2d')
    await expectMode('compact')
    click('source-3d')
    expect(screen.queryByTestId('export-display-compact')).toBeNull()
    expect(screen.queryByTestId('export-link-preview')).toBeNull()
  })
})
