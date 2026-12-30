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

import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import type { DiagramDetail } from '../../lib/diagrams/diagramDetails'

export type DetailReceiver = (value: DiagramDetail | null) => void

/** The canvas stays interactive under the card. Only this small surface is
 * updated on pointer changes, independently of the editor or the viewer. */
export function DiagramHoverCard({ receiver, left = 0, right = 0 }: {
  receiver: Ref<DetailReceiver>
  left?: number
  right?: number
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<DiagramDetail | null>(null)
  useImperativeHandle(receiver, () => setDetail, [])
  const card = useRef<HTMLDivElement>(null)
  const visible = !!detail
  useLayoutEffect(() => {
    const surface = card.current
    const pill = document.getElementById('diagram-perspectives')
    if (!visible || !surface || !pill) return
    const place = () => {
      const parent = surface.parentElement
      if (parent) surface.style.bottom = Math.max(16, parent.getBoundingClientRect().bottom - pill.getBoundingClientRect().top + 12) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(pill)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [visible])
  if (!detail) return null
  const type = detail.type ? t(`layoutNav.rightSidebar.technologyShapeType.${detail.type}`) : ''
  return (
    <div ref={card} className="pointer-events-none absolute bottom-20 z-20 flex justify-center px-3" style={{ left: `min(${left}px, 30%)`, right: `min(${right}px, 30%)` }}>
      <div role="status" data-testid="diagram-hover-card" className="w-full max-w-[485px] rounded-2xl border border-line bg-surface-100/95 px-5 py-3 text-fg shadow-xl backdrop-blur-sm">
        <div className="flex items-baseline gap-3">
          <strong className="min-w-0 truncate text-base font-bold tracking-tight">{detail.title}</strong>
          <span className="max-w-[55%] truncate font-mono text-xs font-semibold text-accent">{[type, detail.technology].filter(Boolean).join(' · ')}</span>
        </div>
        {detail.label && <div className="mt-0.5 line-clamp-3 text-[13px] font-medium [overflow-wrap:anywhere]">{detail.label}</div>}
        {detail.description && <div className="mt-0.5 line-clamp-4 text-[13px] leading-[18px] text-fg-secondary [overflow-wrap:anywhere]">{detail.description}</div>}
      </div>
    </div>
  )
}
