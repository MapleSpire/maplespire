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
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../lib/auth/api'
import i18n, { LANGUAGES } from '../../lib/i18n'
import { useAuthStore } from '../../stores/authStore'
import { InvitePage } from './InvitePage'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useParams: () => ({ token: 'test' }),
}))

vi.mock('../../lib/auth/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/auth/api')>(),
  getInvite: vi.fn(),
  acceptInvite: vi.fn(),
}))

describe('InvitePage translations', () => {
  afterEach(async () => {
    cleanup()
    useAuthStore.setState(useAuthStore.getInitialState())
    await i18n.changeLanguage('en')
  })

  it.each(LANGUAGES)('renders the role and isolates both email addresses in $code', async ({ code }) => {
    await i18n.changeLanguage(code)
    const inviterEmail = 'inviter@example.test'
    const email = 'signed-in@example.test'
    const hint = 'j***@example.test'
    useAuthStore.setState({ loading: false, user: { id: 'me', email, isPlatformAdmin: false } })
    vi.mocked(api.getInvite).mockResolvedValueOnce({
      orgName: 'Example', inviterEmail, role: 'admin', expired: false, accepted: false,
    })
    vi.mocked(api.acceptInvite).mockRejectedValueOnce(new api.EmailMismatchError(hint))

    render(<InvitePage />)
    const accept = await screen.findByTestId('invite-accept')
    expect(screen.getByText(inviterEmail).dir).toBe('ltr')
    expect(screen.getByText(i18n.t('admin.members.roleAdmin')).tagName).toBe('BDI')
    fireEvent.click(accept)
    const explanation = await screen.findByTestId('invite-email-mismatch')
    expect([...explanation.querySelectorAll('bdi')].map((node) => [node.textContent, node.dir]))
      .toEqual([[hint, 'ltr'], [email, 'ltr']])
    expect(explanation.textContent).not.toMatch(/{{|<address>/)
  })
})
