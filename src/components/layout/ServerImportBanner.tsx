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
 * A server import of THIS workspace is running (or just ended).
 *
 * The import runs on the server: closing the modal, reloading, or opening the
 * workspace in another tab stops nothing. This strip is how the user finds the
 * progress again. At each workspace the tab lands on, it asks the server once
 * for an active import (`?active=1`) and follows it; the modal hands over the
 * job it started through the same store. An ended job stays until dismissed,
 * so a failure is never shown only to a closed modal.
 *
 * The ref asked about is the CONCRETE workspace of this session's documents
 * (`documentsWorkspaceFor`): `current` is an alias, and an import is a job of
 * one version.
 */

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { FileInput, X } from 'lucide-react'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { serverImportFor, useServerImportStore } from '../../stores/serverImportStore'
import { documentsWorkspaceFor, installedSessionRootUrl } from '../../lib/automerge/workspaceBinding'
import { ServerImportProgress } from '../modals/ServerImportProgress'

export function ServerImportBanner() {
  const { t } = useTranslation()
  const ref = useWorkspaceStore((s) => s.ref)
  // Re-evaluated once the workspace is projected: before that, an alias has
  // no concrete version to ask about.
  const projected = useAutomergeStatus((s) => s.projectedWorkspace)
  const concrete = projected ? documentsWorkspaceFor(ref, installedSessionRootUrl()) : null
  const concreteKey = concrete ? `${concrete.landscapeId}/${concrete.versionId}` : null
  const job = useServerImportStore((s) => serverImportFor(s, concrete))
  const dismissed = useServerImportStore((s) => s.dismissed)
  const dismiss = useServerImportStore((s) => s.dismiss)

  useEffect(() => {
    if (!concreteKey) return
    const [landscapeId, versionId] = [concreteKey.slice(0, concreteKey.indexOf('/')), concreteKey.slice(concreteKey.indexOf('/') + 1)]
    void useServerImportStore.getState().discover({ landscapeId, versionId })
  }, [concreteKey])

  if (!job) return null
  if (job.state !== 'pending' && dismissed) return null

  return (
    <div
      data-testid="server-import-banner"
      data-state={job.state}
      className="relative z-[9997] flex min-h-9 shrink-0 items-center justify-center gap-3 bg-info-bg px-4 py-1 text-info-text shadow-md"
    >
      <FileInput className="h-3.5 w-3.5 shrink-0" />
      <span className="shrink-0 text-[12.5px] font-semibold">{t('modalsCore.import.server.bannerTitle')}</span>
      <ServerImportProgress job={job} compact />
      {job.state !== 'pending' && (
        <button
          data-testid="server-import-banner-dismiss"
          aria-label={t('modalsCore.import.close')}
          onClick={dismiss}
          className="shrink-0 rounded-md p-1 text-info-text/70 transition-colors hover:bg-info-text/10 hover:text-info-text"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}
