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

import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { registerConfirmHost, useConfirmStore } from '../../lib/confirm'
import { Button } from './button'
import { Modal } from './modal'

/** Mounted once at the root: shows the question asked by `confirmAction`. */
export function ConfirmHost() {
  const { t } = useTranslation()
  const request = useConfirmStore((s) => s.request)
  useEffect(registerConfirmHost, [])
  if (!request) return null
  const [title, ...consequence] = request.message.split(/\n{2,}/)
  return createPortal(
    <Modal
      title={title}
      onClose={() => request.answer(false)}
      overlayClassName="z-[120]"
      data-testid="confirm-dialog"
      footer={
        <>
          <Button variant="secondary" data-testid="confirm-cancel" onClick={() => request.answer(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            autoFocus
            variant={request.tone === 'danger' ? 'danger' : 'primary'}
            data-testid="confirm-accept"
            onClick={() => request.answer(true)}
          >
            {request.confirmLabel ?? t('common.confirm')}
          </Button>
        </>
      }
    >
      {consequence.length > 0 && (
        <p className="whitespace-pre-line text-[13px] text-fg-secondary">{consequence.join('\n\n')}</p>
      )}
    </Modal>,
    document.body,
  )
}
