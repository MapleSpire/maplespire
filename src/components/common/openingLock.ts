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

import { useTranslation } from 'react-i18next'
import { openingPhase, useAutomergeStatus } from '../../stores/automergeStatusStore'

/**
 * The edit commands of a page whose workspace is not open are greyed,
 * not hidden, and say why: `hint` replaces the control's own title meanwhile.
 *
 * `keptAfterFailure`: this gesture was MEASURED to survive when made after a
 * failed opening (server back, page reloaded or reopened). Only then is it
 * offered again after a failure; an unmeasured gesture stays greyed. Both such
 * gestures are kept by the bridge's delete journal, which records nothing
 * until the boot has resolved the workspace's root: a caller also asks
 * `isBootFromServerActive()`.
 */
export function useOpeningLock({ keptAfterFailure = false }: { keptAfterFailure?: boolean } = {}): {
  locked: boolean
  hint: string | undefined
} {
  const { t } = useTranslation()
  const phase = useAutomergeStatus(openingPhase)
  if (phase === 'open' || (phase === 'failed' && keptAfterFailure)) return { locked: false, hint: undefined }
  return {
    locked: true,
    hint: t(phase === 'opening' ? 'layoutNav.shell.openingHint' : 'layoutNav.shell.notOpenHint'),
  }
}

/** The look of a greyed command, the same as the editor's tool pill. */
export const OPENING_LOCK_STYLE = 'disabled:cursor-wait disabled:opacity-40'
