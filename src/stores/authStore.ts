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
import * as api from '../lib/auth/api'
import { applyServerLocale } from '../lib/i18n'
import { enterAccountNamespace, leaveAccountNamespace } from '../lib/auth/accountNamespace'

/**
 * Auth state (client phase). `config` is fetched once on boot (via the root route's
 * AuthBoot) and gates everything else: with `stage: 'off'` (default — no new server
 * env set) the app renders byte-identically to pre-auth, no redirects, AccountBadge
 * renders nothing. See docs/auth-setup.md for the stage semantics.
 */
/** Present on `claims.imp` while the current session is an active impersonation
 * (`GET /api/auth/me`'s `claims.imp?: {by}`). `by` is the impersonating admin's
 * identifier — the banner shows the TARGET's email (the signed-in `user.email`)
 * plus this to make "who is doing the impersonating" inspectable if needed. */
export interface ImpersonationClaim {
  by: string
}

/** What the server just said: `session` unless the stage is 'off'. */
export interface KnownSession { config: api.AuthConfig; session?: api.MeOutcome }

interface AuthStoreState {
  config: api.AuthConfig | null
  user: api.AuthUser | null
  /** The org the current session is PINNED to (from the JWT claims via
   * GET /api/auth/me) — null while signed out or for an org-less session. */
  orgId: string | null
  loading: boolean
  /** Non-null while the current session is an impersonation (see ImpersonationClaim). */
  impersonation: ImpersonationClaim | null
  /** Fetch config, then (if not 'off') try to resolve the current session. Never
   * throws — an old/offline server or a 401 both resolve to a signed-out state.
   * `known`: answers the caller has just received, used instead of asking again —
   * a second question that fails would turn a known viewer into nobody. */
  load: (known?: KnownSession) => Promise<void>
  devLogin: (email: string, intent?: 'invite') => Promise<void>
  passwordLogin: (email: string, password: string, legalVersion: string, intent?: 'invite') => Promise<void>
  logout: () => Promise<void>
  /** Patch the in-memory user after a successful profile edit (PATCH /api/me). */
  setUser: (user: api.AuthUser) => void
  /** Non-null once the server has said this page's session is over — found by
   * `load()` (a stale cookie on boot) or by the live-page watcher
   * (lib/auth/sessionWatch.ts). `user` is deliberately left as it was on a live
   * page: clearing it would redirect away from whatever the user is looking at;
   * the banner offers the way back instead. */
  sessionEnded: api.SessionEndReason | null
  markSessionEnded: (reason: api.SessionEndReason) => void
}

/** Pending for ever: the page is reloading, and a caller that continued —
 * AuthCompletePage consuming the stashed post-login destination, a route
 * navigating — would act on a document about to be discarded. */
const RELOADING: Promise<never> = new Promise<never>(() => {})

function extractImpersonation(claims: api.SessionClaimsInfo | undefined): ImpersonationClaim | null {
  const by = claims?.imp?.by
  return by === undefined ? null : { by }
}

export const useAuthStore = create<AuthStoreState>((set) => ({
  config: null,
  user: null,
  orgId: null,
  loading: true,
  impersonation: null,
  sessionEnded: null,

  load: async (known) => {
    set({ loading: true })
    let config: api.AuthConfig
    try {
      config = known?.config ?? await api.getConfig()
    } catch {
      // Old/offline server (no /api/auth/config route, or unreachable) — behave as
      // if auth doesn't exist. Never blocks or breaks the rest of the app.
      set({ config: { stage: 'off', devLogin: false, passwordLogin: false }, user: null, orgId: null, loading: false, impersonation: null })
      return
    }
    if (config.stage === 'off') {
      set({ config, user: null, orgId: null, loading: false, impersonation: null })
      return
    }
    try {
      const session = known?.session ?? await api.meWithReason()
      const result = session.kind === 'signed-in' ? session.result : null
      // A cookie the server just refused as stale: the login page says why.
      if (session.kind === 'signed-out' && session.reason === 'permissions-changed') {
        set({ sessionEnded: 'permissions-changed' })
      }
      // This page opened ANOTHER user's local storage (or nobody's) — however
      // the previous session ended. Reload into this user's own
      // (accountNamespace.ts); `loading` stays true, so the bridge never boots
      // on the wrong storage, and `load()` never resolves (see RELOADING). The
      // reloaded page's frozen namespace is this user, so it answers 'current'.
      if (result?.user) {
        let target: 'current' | 'reload'
        try {
          target = enterAccountNamespace(result.user.id)
        } catch (error) {
          // The page sits on ANOTHER user's storage and cannot switch: booting
          // this user there is the original defect. Fail closed — signed out.
          console.error('[account] cannot open this user\'s local storage; not signing in on another user\'s', error)
          set({ config, user: null, orgId: null, loading: false, impersonation: null })
          return
        }
        if (target === 'reload') {
          window.location.reload()
          return RELOADING
        }
      }
      // Cross-device language: a signed-in user's server-stored locale overrides
      // browser detection once the session resolves (no-op when unset).
      applyServerLocale(result?.user?.locale)
      set({
        config,
        user: result?.user ?? null,
        orgId: result?.claims.orgId ?? null,
        loading: false,
        impersonation: extractImpersonation(result?.claims),
      })
    } catch {
      // Network hiccup resolving the session — treat as signed-out, not fatal.
      set({ config, user: null, orgId: null, loading: false, impersonation: null })
    }
  },

  devLogin: async (email, intent) => {
    const { user, orgId } = await api.devLogin(email, intent)
    set({ user, orgId })
  },

  passwordLogin: async (email, password, legalVersion, intent) => {
    const { user, orgId } = await api.passwordLogin(email, password, legalVersion, intent)
    set({ user, orgId })
  },

  logout: async () => {
    await api.logout()
    // Ends the session LOCALLY too. Clearing the three fields below alone left
    // the previous account's model, socket and caches alive for whoever signed
    // in next on this browser (2026-10-11). The account's data is not deleted
    // — it stays in its own storage, unsynced edits included — but the next
    // page opens nobody's, and the other tabs reload on the namespace change
    // (installAccountNamespaceListener).
    try {
      leaveAccountNamespace()
    } catch (error) {
      // The next sign-in still switches storage (authStore.load); only the
      // signed-out login page keeps this account's namespace open.
      console.warn('[account] could not leave the local account namespace', error)
    }
    set({ user: null, orgId: null, impersonation: null })
    // A full document load, like sign-in and org switch: no module singleton
    // of the previous session survives.
    window.location.replace('/login')
  },

  setUser: (user) => set({ user }),

  markSessionEnded: (reason) => set({ sessionEnded: reason }),
}))

// the workspace-access probe answers for 15 s, keyed
// by workspace only; a sign-in without a page load (dev/password login) must
// not read the previous identity's answer.
useAuthStore.subscribe((state, previous) => {
  if (state.user?.id !== previous.user?.id || state.orgId !== previous.orgId) api.forgetWorkspaceAccessProbes()
})
