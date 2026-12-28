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
 * An action on a landscape, a version or a draft that the server refused
 * (a new name, for one). Its store says so only where the action was made, and a
 * reload forgets it. Heard for the whole life of the page: a name is sent when its
 * field is left, which is before the click on « Reload ».
 */

import { useDraftsStore } from '../../stores/draftsStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'

interface Action { busy: boolean; error: string | null }

const refused = new Set<'landscapes' | 'drafts'>()

export function watchRefusedActions(): () => void {
  // An action ends when `busy` falls, with its error. A later one that succeeds
  // clears it, as it clears the message of the store.
  const listen = (name: 'landscapes' | 'drafts') => (state: Action, before: Action) => {
    if (!before.busy || state.busy) return
    if (state.error === null) refused.delete(name)
    else refused.add(name)
  }
  const stops = [useWorkspaceStore.subscribe(listen('landscapes')), useDraftsStore.subscribe(listen('drafts'))]
  return () => {
    for (const stop of stops) stop()
    refused.clear()
  }
}

/** Was an action refused, and not said here yet? */
export const hasRefusedAction = (): boolean => refused.size > 0
export const noteRefusalsSaid = (): void => refused.clear()
