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

import { useEffect, useRef } from 'react'
import { startBridge, stopBridge } from '../lib/automerge/bridge'
import { forgetWorkspaceHandles } from '../lib/automerge/repo'
import { workspaceLoadsStarted } from '../lib/automerge/switchWorkspace'
import { currentWorkspaceRef, setActiveWorkspaceRef, workspaceRefEquals, workspaceRefKey } from '../lib/automerge/workspace'
import { resolveBootWorkspaceRef } from '../lib/automerge/bootRef'
import { readUrlWorkspaceRef } from '../lib/automerge/urlRef'
import { useAuthStore, type KnownSession } from '../stores/authStore'
import { OPENING_STALLED_MS, openingPhase, useAutomergeStatus, type OpeningPhase } from '../stores/automergeStatusStore'
import { useModelStore } from '../stores/modelStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { getConfig, meWithReason, workspaceAccess } from '../lib/auth/api'

/** Between two questions to a server that does not answer. */
const ASK_EVERY_MS = 15_000
/** After the browser says it is online again: soon, not all tabs at once. */
const ONLINE_WITHIN_MS = 3_000
const ANSWER_TIMEOUT_MS = 10_000
/** A server that answers and still refuses the opening is asked less and less. */
const MAX_WAIT_MS = 5 * 60_000

/** Throws unless the server can say who is signed in: what a boot needs first. */
async function askServer(signal: AbortSignal): Promise<KnownSession> {
  const config = await getConfig(signal)
  if (config.stage === 'off') return { config }
  const session = await meWithReason(signal)
  // The server says it once, and this reopening may still be given up.
  if (session.kind === 'signed-out' && session.reason === 'permissions-changed') {
    useAuthStore.setState({ sessionEnded: session.reason })
  }
  return { config, session }
}

/**
 * A FAILED opening leaves the edit commands greyed, and the bridge does
 * not try again by itself: a workspace opened during an outage stayed closed
 * after the server came back. While the opening is failed, ask the server, and
 * on its first good answer boot again from the session (`authStore.load`, which
 * re-runs the boot effect below). Not `reloadWorkspace`: a page loaded during
 * the outage holds no user, and would reopen a viewer's workspace unlocked.
 *
 * Only `failed` arms this: never an opening in progress nor an open workspace.
 * One timer or one question at a time. The effect's cleanup (opened, switched,
 * unmounted) ends both, and an answer is acted on only if the same failure, of
 * the same workspace, is still the state of the app.
 */
function useReopenAfterFailure(phase: OpeningPhase): void {
  /** Reopenings an answering server refused in a row, for one workspace. */
  const refused = useRef<{ key: string; count: number }>({ key: '', count: 0 })

  useEffect(() => {
    if (phase === 'open') refused.current = { key: '', count: 0 }
    if (phase !== 'failed') return

    const stop = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let asking = false
    const askIn = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => { void ask() }, ms)
    }
    const askLater = () => {
      const key = workspaceRefKey(currentWorkspaceRef())
      if (refused.current.key !== key) refused.current = { key, count: 0 }
      // Half to one and a half times the wait, so tabs drift apart. At the
      // ceiling, the last half of it.
      const wait = ASK_EVERY_MS * 2 ** refused.current.count * (0.5 + Math.random())
      askIn(wait < MAX_WAIT_MS ? wait : MAX_WAIT_MS * (1 - Math.random() / 2))
    }
    const ask = async () => {
      asking = true
      const key = workspaceRefKey(currentWorkspaceRef())
      try {
        const known = await askServer(AbortSignal.any([stop.signal, AbortSignal.timeout(ANSWER_TIMEOUT_MS)]))
        const sameFailure = !stop.signal.aborted
          && openingPhase(useAutomergeStatus.getState()) === 'failed'
          && workspaceRefKey(currentWorkspaceRef()) === key
        if (sameFailure) {
          refused.current = { key, count: refused.current.key === key ? refused.current.count + 1 : 1 }
          // The failed root request stays cached: kept, it would fail this boot too.
          forgetWorkspaceHandles(currentWorkspaceRef())
          // The answers just received, not two new questions: a server that
          // falters again would reopen a viewer's workspace unlocked.
          await useAuthStore.getState().load(known)
        }
      } catch (error) {
        if (!stop.signal.aborted) console.warn('[bridge] the workspace is still closed:', error)
      }
      asking = false
      // Only the cleanup ends the loop. A state that failed again before React
      // rendered it runs no cleanup, and no other effect would take over.
      if (!stop.signal.aborted) askLater()
    }
    const onOnline = () => {
      // Once the server has refused, an unstable network must not shorten the wait.
      if (!asking && refused.current.count === 0) askIn(Math.random() * ONLINE_WITHIN_MS)
    }

    askLater()
    window.addEventListener('online', onOnline)
    return () => {
      stop.abort()
      clearTimeout(timer)
      window.removeEventListener('online', onOnline)
    }
  }, [phase])
}

/**
 * Mounts the Automerge bridge for the app session.
 * Starting it wires the Zustand store to the Automerge documents (real-time sync
 * + local persistence); stopping it tears the subscriptions down.
 *
 * Boot ref selection is stage-aware, and a deep-link URL
 * (`/app/landscape/<lid>/version/<vid>[/diagram/<did>]`) seeds it so a shared link
 * boots directly into its workspace + diagram (no boot-then-switch double-load):
 *   - stage 'off' (or config unreachable): the localStorage-persisted ref, no
 *     server round-trip — unless the URL carries a ref, which is applied verbatim.
 *   - stage 'dual'/'on': wait for the auth store to resolve the session, then
 *     resolve the ref against the org's landscape registry (bootRef.ts), preferring
 *     the URL ref when it's accessible so a stale/foreign persisted ref can never
 *     403-brick the boot.
 * `bridgeBooted` flips true once the initial start lands, gating the route layer.
 * Later switches go through switchWorkspace (stop → reset → start).
 */
export function AutomergeBridge() {
  const config = useAuthStore((s) => s.config)
  const loading = useAuthStore((s) => s.loading)
  const user = useAuthStore((s) => s.user)
  const orgId = useAuthStore((s) => s.orgId)

  // A server that accepts and never answers neither opens the workspace nor
  // fails it: past a while, the greyed commands say so.
  const phase = useAutomergeStatus(openingPhase)
  useEffect(() => {
    if (phase !== 'opening') return
    const timer = setTimeout(() => useAutomergeStatus.setState({ openingStalled: true }), OPENING_STALLED_MS)
    return () => clearTimeout(timer)
  }, [phase])
  useReopenAfterFailure(phase)

  useEffect(() => {
    // AuthBoot (root route) kicks off authStore.load(); wait for it so we know
    // the stage and the session's org before picking a workspace.
    if (config === null || loading) return

    // Deep-link workspace + diagram from the address bar (null on bare /app or a
    // legacy un-versioned path). Read once at boot; later nav goes through the
    // route layer + switchWorkspace.
    const urlTarget = readUrlWorkspaceRef(window.location.pathname)

    // Seed the deep-linked diagram BEFORE the bridge projects so its default-diagram
    // pick (`currentDiagramId ?? default`) lands on it instead of the workspace default.
    if (urlTarget?.diagramId) {
      useModelStore.setState({ currentDiagramId: urlTarget.diagramId })
    }

    if (config.stage === 'off') {
      if (urlTarget) setActiveWorkspaceRef(urlTarget.ref)
      useModelStore.getState().setWorkspaceReadOnly(false)
      void startBridge(currentWorkspaceRef()).then(() => {
        useWorkspaceStore.setState({ ref: currentWorkspaceRef(), bridgeBooted: true })
      })
      return () => {
        useWorkspaceStore.setState({ bridgeBooted: false })
        stopBridge()
      }
    }

    let cancelled = false
    // The user may choose another workspace while this boot still waits for the
    // server: that switch owns the active ref, the rights and the bridge. Two
    // starts would leave one workspace under the other's name.
    const loads = workspaceLoadsStarted()
    const switched = () => workspaceLoadsStarted() !== loads
    const booted = () => useWorkspaceStore.setState({ bridgeBooted: true })
    void (async () => {
      const ref = await resolveBootWorkspaceRef(user ? orgId : null, urlTarget?.ref ?? null, switched)
      if (cancelled) return
      if (switched()) return booted()
      // Lock the editor read-only when the session holds only a View grant on
      // this workspace AND the server enforces writes (stage 'on'). UX only —
      // the server's sync/REST write gates are the actual authority, so the
      // fail-open default inside workspaceAccess() is safe.
      const access = user ? await workspaceAccess(ref.landscapeId, ref.versionId, {
        // the diagram-definition fixes (B): failed open for want of an answer, a late one
        // still locks the editor while this boot's workspace is the live one.
        onLateAnswer: (late) => {
          if (!cancelled && !switched() && workspaceRefEquals(currentWorkspaceRef(), ref)) {
            useModelStore.getState().setWorkspaceReadOnly(late.enforced && !late.canWrite)
          }
        },
      }) : null
      if (cancelled) return
      if (switched()) return booted()
      useModelStore.getState().setWorkspaceReadOnly(!!access && access.enforced && !access.canWrite)
      await startBridge(ref)
      if (cancelled) return
      booted()
    })()
    return () => {
      cancelled = true
      useWorkspaceStore.setState({ bridgeBooted: false })
      stopBridge()
    }
  }, [config, loading, user, orgId])
  return null
}
