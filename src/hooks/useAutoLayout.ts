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

import { useAutoLayoutStore } from '../stores/autoLayoutStore'
import { useModelStore } from '../stores/modelStore'

/**
 * Lay the current diagram out again: the engine the import uses, then a search for
 * better in the background. A hook so the floating editor chrome (vertical toolbar)
 * can drive it.
 *
 * Space-aware: run while the 3D board is active and the result lands in the
 * diagram's SEPARATE 3D layer (layouts3d + `*3d` connection routing), vertically
 * stretched for the active camera tilt — the 2D arrangement is not touched.
 */
export function useAutoLayout() {
  const currentDiagramId = useModelStore((s) => s.currentDiagramId)
  const autoLaying = useAutoLayoutStore((s) => s.diagramId === currentDiagramId && s.phase !== null && s.phase.kind !== 'ended')
  const autoLayout = useAutoLayoutStore((s) => s.start)
  return { autoLaying, autoLayout }
}
