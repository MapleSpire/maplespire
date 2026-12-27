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

import { API_BASE } from '../api/base'
import { workspaceApiFetch } from '../api/http'
import { withWorkspaceParams } from './workspaceParams'

/** Has the server lost a part of this diagram's document? `null` when
 * it did not say: unreachable, refused, or a diagram it does not know. */
export async function fetchDiagramIncomplete(diagramId: string, documentId: string, signal: AbortSignal): Promise<boolean | null> {
  try {
    const query = `view=stored-state&id=${encodeURIComponent(diagramId)}&doc=${encodeURIComponent(documentId)}`
    const res = await workspaceApiFetch(`${API_BASE}/api/model/diagram-meta?${withWorkspaceParams(query)}`, { signal })
    if (!res.ok) return null
    const { incomplete } = await res.json() as { incomplete?: unknown }
    return typeof incomplete === 'boolean' ? incomplete : null
  } catch {
    return null
  }
}
