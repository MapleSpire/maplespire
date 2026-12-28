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

import { create } from 'zustand'
import type { Accepted, ReloadCheck } from '../lib/version/safeReload'

/** « Later » is not « never »: the tab still runs the old code. */
export const LATER_MS = 60 * 60_000

/** What the notice says: the news, that it is saving, or what stops the reload. */
export type NewVersionStep = { kind: 'news' } | { kind: 'saving' } | (Exclude<ReloadCheck, { kind: 'ready' }> & { accepted?: Accepted })

const NEWS: NewVersionStep = { kind: 'news' }

/** In a store: the notice moves between the editor's bar and the top of the page. */
export const useNewVersionStore = create<{
  available: boolean
  later: boolean
  step: NewVersionStep
  /** The editor's tool bar is on screen and carries the notice. */
  barMounted: boolean
  setAvailable: (available: boolean) => void
  setLater: (later: boolean) => void
  setStep: (step: NewVersionStep) => void
  setBarMounted: (barMounted: boolean) => void
}>()((set) => ({
  available: false,
  later: false,
  step: NEWS,
  barMounted: false,
  setAvailable: (available) => set({ available, step: NEWS, later: false }),
  setLater: (later) => set({ later, step: NEWS }),
  setStep: (step) => set({ step }),
  setBarMounted: (barMounted) => set({ barMounted }),
}))
