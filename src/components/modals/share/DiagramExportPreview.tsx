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

import { useMemo } from 'react'
import { connectionProtocol } from '../../../lib/diagrams/diagramDetails'
import type { DiagramDisplayMode, ExportBundle, ImageTheme } from '../../../lib/export'
import { objectShortDescription } from '../../../lib/objectDescription'
import { objectTypeBadgeLabel } from '../../../lib/objectTypeBadge'
import { useSkinStore } from '../../../stores/skinStore'
import type { C4Object, Diagram } from '../../../types'

/** Show a real connection as a small example without rendering the entire model on each change. */
function sampleLink(bundle: ExportBundle, diagram: Diagram) {
  const links = new Set(diagram.connectionIds)
  const objects = new Set(diagram.objectIds)
  const edge = bundle.connections.find(c => links.has(c.id) && !c.hidden && objects.has(c.fromId) && objects.has(c.toId))
  const from = bundle.objects.find(o => o.id === (edge?.fromId ?? diagram.objectIds[0]))
  const to = edge && bundle.objects.find(o => o.id === edge.toId)
  return { from, edge, to }
}

export function DiagramExportPreview({ bundle, diagram, theme, mode }: {
  bundle: ExportBundle
  diagram: Diagram
  theme: ImageTheme
  mode: DiagramDisplayMode
}) {
  const { from, edge, to } = useMemo(() => sampleLink(bundle, diagram), [bundle, diagram])
  const skin = useSkinStore(s => s.getResolvedSkin(diagram.skinId, theme))
  if (!from) return null
  const compact = mode === 'compact'
  const label = compact && edge ? connectionProtocol(edge) : edge?.label
  const line = skin.connections
  const card = (object: C4Object) => {
    const style = skin.objects[object.type]
    return (
      <div className="w-[28%] rounded-lg border px-2 py-1.5 text-center shadow-sm"
        style={{ backgroundColor: style.fill, borderColor: style.stroke, color: style.text }}>
        <div className="truncate text-[12px] font-semibold">{object.name}</div>
        <div className="truncate text-[10.5px]">
          {(!compact && objectShortDescription(object)) || objectTypeBadgeLabel(object.type)}
        </div>
      </div>
    )
  }
  return (
    <div aria-hidden="true" data-testid="export-link-preview"
      className="flex items-center justify-center rounded-[9px] border border-line px-3 py-3"
      style={{ backgroundColor: skin.canvas.bg }}>
      {card(from)}
      {to && (
        <>
          <div className="relative flex min-w-0 flex-1 justify-center px-3" style={{ color: line.normal }}>
            <span className="absolute inset-x-0 top-1/2 border-t border-current" />
            <span className="absolute end-0 top-1/2 -translate-y-1/2 border-y-[4px] border-s-[7px] border-y-transparent" />
            {label && (
              <span className="relative truncate rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium"
                style={{ backgroundColor: line.labelBg, borderColor: line.labelStroke, color: line.labelText }}>
                {label}
              </span>
            )}
          </div>
          {card(to)}
        </>
      )}
    </div>
  )
}
