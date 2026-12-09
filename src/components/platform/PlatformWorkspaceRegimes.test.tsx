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
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { PlatformWorkspaceRegimes } from './PlatformWorkspaceRegimes'
import type { WorkspaceRegimes, WorkspaceRegimeRow } from '../../lib/platform/api'

const mocks = vi.hoisted(() => ({ get: vi.fn() }))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../lib/platform/api', () => ({ getWorkspaceRegimes: mocks.get }))

const row = (over: Partial<WorkspaceRegimeRow>): WorkspaceRegimeRow => ({
  landscapeId: 'L', versionId: 'V', landscapeName: 'n', versionLabel: 'Main', orgId: 'o',
  regime: 'ordinary', staticSource: null, diagramCount: 1, objectCount: 1, connectionCount: 0,
  statsUpdatedAt: null, recommendation: { kind: 'none' }, ...over,
})

const regimes = (workspaces: WorkspaceRegimeRow[]): WorkspaceRegimes => ({
  thresholds: {
    diagrams: { value: 3000, observed: 'walk 48 463–57 183 ms', source: 'scale measurement of the hydrating docScope walk (2026-08-12)' },
    objects: { value: 12000, observed: 'freshness 3 919–4 062 ms', source: 'capacity bench on three native cells' },
  },
  workspaces,
  truncated: false,
})

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('PlatformWorkspaceRegimes', () => {
  it('shows a recommendation with the measurement and the source it rests on', async () => {
    mocks.get.mockResolvedValue(regimes([
      row({
        landscapeId: 'BIG', objectCount: 13000,
        recommendation: {
          kind: 'recommend-promotion',
          reasons: [{ metric: 'objects', count: 13000, threshold: 12000, observed: 'freshness 3 919–4 062 ms', source: 'capacity bench on three native cells', reserve: 'owner reserve' }],
        },
      }),
      row({ landscapeId: 'SMALL' }),
      row({ landscapeId: 'SUM', regime: 'summary', staticSource: 'promoted', recommendation: { kind: 'already-summary' } }),
    ]))
    render(<PlatformWorkspaceRegimes />)
    const recommended = await screen.findByTestId('regime-recommend-BIG/V')
    expect(recommended.textContent).toContain('freshness 3 919–4 062 ms')
    expect(recommended.textContent).toContain('capacity bench on three native cells')
    expect(recommended.textContent).toContain('owner reserve')
    // The command shown is the REPORT, never an apply.
    expect(recommended.textContent).toContain('npm run promote-summary -- --landscape BIG --version V')
    expect(recommended.textContent).not.toContain('--apply')
    expect(screen.getByTestId('regime-row-SMALL/V').dataset.recommendation).toBe('none')
    expect(screen.getByTestId('regime-row-SUM/V').dataset.regime).toBe('summary')
    // The cited thresholds are on the page.
    expect(screen.getByTestId('regime-thresholds').textContent).toContain('capacity bench on three native cells')
    expect(screen.getByTestId('regime-thresholds').textContent).toContain('(2026-08-12)')
  })

  it('never offers a control that could apply the recommendation', async () => {
    mocks.get.mockResolvedValue(regimes([row({
      landscapeId: 'BIG',
      recommendation: { kind: 'recommend-promotion', reasons: [{ metric: 'diagrams', count: 5000, threshold: 3000, observed: 'o', source: 's' }] },
    })]))
    render(<PlatformWorkspaceRegimes />)
    await screen.findByTestId('regime-recommend-BIG/V')
    expect(screen.queryAllByRole('button')).toHaveLength(0)
  })
})
