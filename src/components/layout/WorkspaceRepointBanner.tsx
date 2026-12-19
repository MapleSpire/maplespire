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
 * An admin repointed this landscape's default version while the tab was open,
 * and the tab was HELD on the version it was already editing instead of
 * following the new one (`notice.reason`) — because this session booted from
 * its cached root after the new default's did not arrive (the button is a retry
 * of that boot), or because the server cannot name the new default yet (the tab
 * works offline and follows by itself; the button asks at once). Unsaved work is no reason to hold any more: it is
 * carried into the new default (bridge.ts `onWorkspaceBound`, the product
 * decision of 2026-10-31).
 *
 * This must not be silent. The ref is untouched (still `'current'`, nothing in
 * localStorage, same address bar); only the TRANSPORT was re-pointed, so the tab
 * edits a version that is no longer the default while colleagues who boot land
 * on the new one — invisible on screen until their work stops meeting.
 *
 * `role="status"` + `aria-live="polite"`, like `WorkspaceContractBanner`,
 * because it appears mid-session on a remote event. Unlike that banner, it is
 * IN the page flow and as tall as its text: the end of the sentence says where
 * the user's changes will go, and one line of 2.25 rem cut it at 1280 px. The
 * page below gives up that height (`.workspace-repoint-strip` in index.css)
 * instead of being pushed past the bottom of the window. The corrective
 * action (the hold) has already happened by the time this renders; the button
 * offers the move the user might still want, not a repair.
 *
 * Shown while the tab is still on the alias in this landscape — a reload or any
 * real move away ends the hold and hides it, so no dismissal rule is needed.
 */

import { useTranslation } from 'react-i18next'
import { GitBranch, X } from 'lucide-react'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { reloadWorkspace } from '../../lib/automerge/switchWorkspace'
import { followNewDefaultNow } from '../../lib/automerge/repointFollower'
import { CURRENT_VERSION_ID } from '../../lib/automerge/workspace'

export function WorkspaceRepointBanner() {
  const { t } = useTranslation()
  const notice = useAutomergeStatus((s) => s.workspaceRepointNotice)
  const dismiss = useAutomergeStatus((s) => s.dismissWorkspaceRepointNotice)
  const ref = useWorkspaceStore((s) => s.ref)

  // Only while the tab is still following the alias in this landscape. The hold
  // never moved the ref — it re-pointed the transport — so "still on `current`
  // here" is exactly the state the notice describes, and any real move away
  // hides it without a rule to forget.
  if (!notice) return null
  if (ref.landscapeId !== notice.landscapeId || ref.versionId !== CURRENT_VERSION_ID) return null

  return (
    <div
      data-testid="workspace-repoint-banner"
      data-reason={notice.reason}
      role="status"
      aria-live="polite"
      className="workspace-repoint-strip relative z-[9998] flex min-h-9 shrink-0 items-center justify-center gap-3 bg-info-bg px-4 py-1 text-info-text shadow-md"
    >
      <GitBranch className="h-3.5 w-3.5 shrink-0" />
      <div className="flex min-w-0 flex-col items-start gap-x-3 gap-y-1 md:flex-row md:items-center">
        <span data-testid="workspace-repoint-message" className="min-w-0 text-[12.5px] font-medium leading-[1.35]">
          {t(notice.reason === 'boot-fallback'
            ? 'workspace.repointed.messageBootFallback' : 'workspace.repointed.messageServerUnreachable')}
        </span>
        <button
          data-testid="workspace-repoint-follow"
          onClick={() => {
            // Ask now; the notice stays until the server answers. Nothing to
            // ask about yet: load again, which asks for the root.
            if (notice.reason === 'server-unreachable') {
              if (!followNewDefaultNow()) void reloadWorkspace()
              return
            }
            dismiss()
            // `reloadWorkspace`, not `switchTo`: the ref is ALREADY `'current'`
            // — the hold never moved it — and `switchWorkspace` early-returns on
            // an unchanged ref. This is the function that exists for exactly
            // this, "re-resolve what `current` points at now".
            void reloadWorkspace()
          }}
          className="shrink-0 whitespace-nowrap rounded-md border border-info-text/30 bg-info-text/10 px-2.5 py-1 text-[11.5px] font-semibold text-info-text transition-colors hover:bg-info-text/20"
        >
          {t('workspace.repointed.follow')}
        </button>
      </div>
      <button
        data-testid="workspace-repoint-dismiss"
        aria-label={t('workspace.repointed.dismiss')}
        onClick={dismiss}
        className="shrink-0 rounded-md p-1 text-info-text/70 transition-colors hover:bg-info-text/10 hover:text-info-text"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
