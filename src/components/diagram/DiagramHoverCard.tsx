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

import { useImperativeHandle, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { DiagramDetail } from '../../lib/diagrams/diagramDetails'

export type DetailReceiver = (value: DiagramDetail | null) => void

/** The canvas stays interactive under the card. Only this small surface is
 * updated on pointer changes, independently of the editor or the viewer. */
export function DiagramHoverCard({ receiver }: { receiver: Ref<DetailReceiver> }) {
  const { t } = useTranslation()
  const [hover, setHover] = useState<{ detail: DiagramDetail; anchor: HTMLElement | null } | null>(null)
  useImperativeHandle(receiver, () => detail => {
    setHover(detail && { detail, anchor: document.getElementById('diagram-hover-anchor') })
  }, [])
  if (!hover) return null
  const { detail, anchor } = hover
  const type = detail.type ? t(`layoutNav.rightSidebar.technologyShapeType.${detail.type}`) : ''
  const metadata = [type, detail.technology].filter(Boolean).join(' · ')
  const card = (
    <div role="status" data-testid="diagram-hover-card" className="pointer-events-none mt-3 w-[485px] max-w-full rounded-2xl border border-line bg-surface-100/95 px-5 py-3 text-fg shadow-xl backdrop-blur-sm [overflow-wrap:anywhere]">
      <div className="flex items-baseline gap-3">
        <strong className="min-w-0 truncate text-base font-bold tracking-tight">{detail.title}</strong>
        {metadata && <span className="max-w-[55%] truncate font-mono text-xs font-semibold text-accent">{metadata}</span>}
      </div>
      {detail.label && <div className="mt-0.5 line-clamp-3 text-[13px] font-medium">{detail.label}</div>}
      {detail.description && <div className="mt-0.5 line-clamp-4 text-[13px] leading-[18px] text-fg-secondary">{detail.description}</div>}
    </div>
  )
  // The embedded viewer has no floating toolbar.
  return anchor ? createPortal(card, anchor) : (
    <div className="pointer-events-none absolute inset-x-3 top-12 z-20 flex justify-center">{card}</div>
  )
}
