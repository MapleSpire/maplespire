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

import { useEffect, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { subscribeActiveDiagramHandle } from '../../lib/automerge/bridge'
import { fetchDiagramIncomplete } from '../../lib/modelQuery/diagramStoredState'

/** The server judges a document once it has loaded it, which opening it
 * causes: asked again soon after, then now and then. */
const FIRST_ASKS_MS = [0, 5_000]
const WHOLE_EVERY_MS = 60_000
const INCOMPLETE_EVERY_MS = 15_000

/**
 * The open diagram lost a part in storage. Says so, and takes no click
 * away from the canvas: the diagram stays editable, and the lost part joins
 * these edits if it comes back.
 *
 * Shown only once the server has said it. A server that no longer answers
 * changes nothing: the part cannot come back without it.
 */
export function IncompleteDiagramNotice({ diagramId }: { diagramId: string | null }) {
  const { t } = useTranslation()
  const [documentId, setDocumentId] = useState<string | null>(null)
  const [incomplete, setIncomplete] = useState<string | null>(null)

  useEffect(() => subscribeActiveDiagramHandle((handle) => setDocumentId(handle?.documentId ?? null)), [])

  useEffect(() => {
    if (!diagramId || !documentId) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let asks = 0
    let shown = false
    const ask = async () => {
      // Nobody reads a hidden tab, and each answer costs the server a judgement.
      const answer = document.hidden ? null : await fetchDiagramIncomplete(diagramId, documentId, abort.signal)
      if (abort.signal.aborted) return
      if (answer !== null) {
        shown = answer
        setIncomplete(answer ? documentId : null)
      }
      asks += 1
      clearTimeout(timer)
      timer = setTimeout(() => { void ask() }, FIRST_ASKS_MS[asks] ?? (shown ? INCOMPLETE_EVERY_MS : WHOLE_EVERY_MS))
    }
    timer = setTimeout(() => { void ask() }, FIRST_ASKS_MS[0])
    const lookedAt = () => { if (!document.hidden) void ask() }
    document.addEventListener('visibilitychange', lookedAt)
    return () => {
      abort.abort()
      document.removeEventListener('visibilitychange', lookedAt)
      clearTimeout(timer)
    }
  }, [diagramId, documentId])

  const shown = documentId !== null && incomplete === documentId
  return (
    // Always there: a live region that appears with its text is not announced.
    <div role="status" aria-live="polite" className="pointer-events-none absolute inset-x-4 top-[4.75rem] z-40 flex justify-center lg:inset-x-[340px]">
      {shown && (
        <div
          data-testid="incomplete-diagram-notice"
          className="flex w-fit items-center gap-3 rounded-lg border border-warning-border bg-warning-bg px-4 py-2 text-[12.5px] font-medium text-warning-text shadow-lg"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          {t('canvasViewChrome.incompleteDiagram')}
        </div>
      )}
    </div>
  )
}
