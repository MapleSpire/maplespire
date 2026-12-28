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

export interface ConfirmRequest {
  /** The first line is the question; what follows a blank line is its consequence. */
  message: string
  confirmLabel?: string
  /** `danger` paints the confirm button as destructive. */
  tone?: 'default' | 'danger'
}

interface ConfirmState {
  hosts: number
  request: (ConfirmRequest & { answer: (ok: boolean) => void }) | null
}

export const useConfirmStore = create<ConfirmState>(() => ({ hosts: 0, request: null }))

/** `<ConfirmHost/>` registers itself, so a question is never asked to nobody. */
export function registerConfirmHost(): () => void {
  useConfirmStore.setState((s) => ({ hosts: s.hosts + 1 }))
  return () => {
    const { hosts, request } = useConfirmStore.getState()
    useConfirmStore.setState({ hosts: hosts - 1 })
    if (hosts === 1) request?.answer(false)
  }
}

/**
 * Ask before an action, in the app's own dialog. Without a mounted host (a
 * component rendered alone) the browser's dialog asks: the question may change
 * looks, it is never skipped.
 */
export function confirmAction(request: ConfirmRequest): Promise<boolean> {
  const { hosts, request: pending } = useConfirmStore.getState()
  if (hosts === 0) return Promise.resolve(window.confirm(request.message))
  // A second question replaces the first, which is then answered "no".
  pending?.answer(false)
  const opener = document.activeElement
  return new Promise((resolve) => {
    const answer = (ok: boolean) => {
      useConfirmStore.setState({ request: null })
      // Back to where the question was asked from.
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
      resolve(ok)
    }
    useConfirmStore.setState({ request: { ...request, answer } })
  })
}
