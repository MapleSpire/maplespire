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
import { useAutoLayoutStore } from '../../stores/autoLayoutStore'

/** What Auto-layout is doing after its first result: searching, then how it ended. */
export function AutoLayoutNotice({ diagramId }: { diagramId: string | null }) {
  const { t } = useTranslation()
  const about = useAutoLayoutStore((s) => s.diagramId)
  const phase = useAutoLayoutStore((s) => s.phase)
  const stop = useAutoLayoutStore((s) => s.stop)

  const shown = about === diagramId && phase?.kind !== 'placing' ? phase : null
  return (
    // Always there: a live region that appears with its text is not announced.
    <div role="status" aria-live="polite" className="pointer-events-none absolute inset-x-4 bottom-[4.75rem] z-40 flex justify-center lg:inset-x-[340px]">
      {shown && (
        <div
          data-testid="auto-layout-notice"
          className="flex w-fit items-center gap-3 rounded-lg border border-line bg-surface-100 px-4 py-2 text-[12.5px] font-medium text-fg shadow-lg"
        >
          {shown.kind === 'searching'
            ? t('canvasViewChrome.autoLayout.searching', { step: shown.step, total: shown.total })
            : t(`canvasViewChrome.autoLayout.${shown.outcome}`)}
          {shown.kind === 'searching' && (
            <button
              type="button"
              data-testid="auto-layout-stop"
              onClick={stop}
              className="pointer-events-auto rounded-md px-2 py-0.5 text-accent hover:bg-surface-hover"
            >
              {t('canvasViewChrome.autoLayout.stop')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
