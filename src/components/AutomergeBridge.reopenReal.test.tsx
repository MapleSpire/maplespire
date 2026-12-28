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

// @vitest-environment jsdom
//
// The reopening with the real session store, boot resolution, workspace
// switch and root request. Only the network and the bridge itself are replaced;
// the bridge here asks for the root as the real one does. The other tests of the
// reopening replace those parts, and passed while a failed root request, kept in
// memory, made every reopening fail.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ started: null as string | null, epoch: 0, drainMs: 0, log: [] as string[] }))
vi.mock('../lib/automerge/bridge', async () => {
  const { useAutomergeStatus } = await import('../stores/automergeStatusStore')
  const { getRootHandle } = await import('../lib/automerge/repo')
  return {
    startBridge: async (ref: { landscapeId: string; versionId: string }) => {
      if (h.started) { h.log.push(`ignored ${ref.landscapeId}`); return }
      const key = `${ref.landscapeId}/${ref.versionId}`
      const epoch = ++h.epoch
      h.started = key
      h.log.push(`start ${ref.landscapeId}`)
      // A root address is as far as this goes: resolving its document needs a peer.
      const outcome = await getRootHandle(ref).then(() => 'open', (error: Error) => (error.message.includes('invalid root url') ? 'open' : 'error'))
      if (epoch !== h.epoch) return
      if (outcome === 'open') useAutomergeStatus.getState().markWorkspaceProjected(key)
      else { h.started = null; useAutomergeStatus.getState().setStatus('error', 'refused') }
    },
    stopBridge: () => { h.started = null; h.epoch += 1; useAutomergeStatus.getState().clearWorkspaceProjection() },
    preferInitialDiagram: () => {},
    takeStoppedSessionDurableDebt: () => null,
  }
})
vi.mock('../lib/automerge/workspaceSwitchDrain', () => ({ drainOutgoingWorkspace: async () => {
  if (h.drainMs) await new Promise((resolve) => setTimeout(resolve, h.drainMs))
  return { outcome: 'nothing-owed', pending: 0 }
} }))
vi.mock('../lib/auth/accountNamespace', async (original) => ({ ...(await original<object>()), enterAccountNamespace: () => 'current' }))

const { AutomergeBridge } = await import('./AutomergeBridge')
const { useAuthStore } = await import('../stores/authStore')
const { openingPhase, useAutomergeStatus } = await import('../stores/automergeStatusStore')
const { useModelStore } = await import('../stores/modelStore')
const { useWorkspaceStore } = await import('../stores/workspaceStore')
const { currentWorkspaceRef, setActiveWorkspaceRef } = await import('../lib/automerge/workspace')
const { forgetWorkspaceAccessProbes } = await import('../lib/auth/api')
const { switchWorkspace } = await import('../lib/automerge/switchWorkspace')
const { forgetWorkspaceHandles } = await import('../lib/automerge/repo')

const L1 = { landscapeId: 'l1', versionId: 'v1' }
const L2 = { landscapeId: 'l2', versionId: 'v1' }
const phase = () => openingPhase(useAutomergeStatus.getState())
const readOnly = () => useModelStore.getState().workspaceReadOnly
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

const net = { up: false, rootDown: false, stage: 'on', delay: 0, landscapesDelay: 0, roots: 0, configs: 0, config: (_asked: number) => true, me: (_asked: number) => true, mes: 0, writes: { l1: true, l2: true } as Record<string, boolean> }
const json = (body: object, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => '', headers: new Headers() })
async function answer(input: unknown): Promise<object> {
  const url = String(input)
  if (!net.up) throw new TypeError('Failed to fetch')
  if (net.delay) await new Promise((resolve) => setTimeout(resolve, net.delay))
  if (url.includes('/auth/config')) { if (!net.config(++net.configs)) throw new TypeError('Failed to fetch'); return json({ stage: net.stage }) }
  if (url.includes('/auth/me')) { if (!net.me(++net.mes)) throw new TypeError('Failed to fetch'); return json({ user: { id: 'u1', email: 'u@example.test' }, claims: { orgId: 'o1' } }) }
  if (url.includes('/me/orgs')) return json({ orgs: [{ id: 'o1', defaultLandscapeId: 'l1' }] })
  if (url.includes('access')) { const l = url.includes('l2') ? 'l2' : 'l1'; return json({ access: { enforced: true, canRead: true, canWrite: net.writes[l] } }) }
  if (url.includes('/api/landscapes') && net.landscapesDelay) await new Promise((resolve) => setTimeout(resolve, net.landscapesDelay))
  if (url.includes('/api/landscapes')) return json({ landscapes: ['l1', 'l2'].map((id) => ({ id, name: id, defaultVersionId: 'v1', versions: [{ id: 'v1', label: 'v1' }] })) })
  if (net.rootDown) throw new TypeError('Failed to fetch')
  net.roots += 1
  return json({ url: 'not-an-address' }) // the root route answered: enough here
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn(answer))
  localStorage.clear()
  window.history.replaceState(null, '', '/app/landscape/l1/version/v1/diagrams')
  Object.assign(h, { started: null, epoch: 0, drainMs: 0, log: [] })
  Object.assign(net, { up: false, rootDown: false, stage: 'on', delay: 0, landscapesDelay: 0, roots: 0, configs: 0, mes: 0, config: () => true, me: () => true, writes: { l1: true, l2: true } })
  for (const ref of [L1, L2]) forgetWorkspaceHandles(ref)
  forgetWorkspaceAccessProbes()
  setActiveWorkspaceRef(L1)
  useModelStore.setState({ workspaceReadOnly: false })
  useWorkspaceStore.setState({ ref: L1, busy: false, bridgeBooted: false })
  useAuthStore.setState({ config: null, loading: true, user: null, orgId: null, sessionEnded: null })
  useAutomergeStatus.getState().beginWorkspaceSwitch()
})
afterEach(async () => {
  cleanup()
  await vi.advanceTimersByTimeAsync(10_000)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The opening fails. The page was loaded while the whole server was down, or it
 * holds its session and only the root request got no answer. */
async function failedOpening({ session = false } = {}) {
  Object.assign(net, { up: session, rootDown: session })
  render(<AutomergeBridge />)
  await act(async () => { await useAuthStore.getState().load() })
  await pass(12_000)
  expect(phase()).toBe('failed')
  Object.assign(net, { up: true, rootDown: false, configs: 0, mes: 0 })
}

describe('reopening with the real session, switch and root request', () => {
  it('asks for the root again: a workspace this browser never saw opens when the server is back', async () => {
    await failedOpening()
    expect(net.roots).toBe(0)
    await pass(40_000)
    expect(net.roots).toBe(1)
    expect(phase()).toBe('open')
    expect(useAuthStore.getState().user?.id).toBe('u1')
  })

  it.each([
    ['config', (n: number) => n === 1, () => true],
    ['session', () => true, (n: number) => n === 1],
  ])('a server that falters just after its good answer (%s) does not unlock a viewer', async (_name, config, me) => {
    net.writes.l1 = false
    await failedOpening()
    Object.assign(net, { config, me })
    await pass(40_000)
    expect(phase()).toBe('open')
    expect(useAuthStore.getState().user?.id).toBe('u1')
    expect(readOnly()).toBe(true)
  })

  it.each([
    [100, true], [400, true], [700, true], [900, true], [700, false], [900, false],
  ])('another workspace chosen %d ms into the reopening (session held: %s) is the one that opens, with its own rights', async (after, session) => {
    net.writes.l2 = false // an editor on l1, a viewer on l2
    await failedOpening({ session })
    net.delay = 300
    // The question is due; its two answers take 600 ms, then the boot asks again.
    for (let i = 0; i < 400 && net.configs === 0; i += 1) await pass(100)
    expect(net.configs).toBe(1)
    await pass(after)
    await act(async () => { void useWorkspaceStore.getState().switchTo('l2', 'v1') })
    await pass(20_000)
    expect(phase()).toBe('open')
    expect(useAutomergeStatus.getState().projectedWorkspace).toBe('l2/v1')
    expect(currentWorkspaceRef()).toEqual(L2)
    expect(useWorkspaceStore.getState().ref).toMatchObject(L2)
    expect(useWorkspaceStore.getState().bridgeBooted).toBe(true)
    expect(readOnly()).toBe(true)
    expect(h.log).not.toContain('ignored l2')
  })

  it.each([500, 1_500, 2_900])('the workspace left takes %d ms to finish sending: the one chosen opens alone', async (ms) => {
    await failedOpening({ session: true })
    net.delay = 300
    for (let i = 0; i < 400 && net.configs === 0; i += 1) await pass(100)
    await pass(350)
    h.drainMs = ms
    h.log = []
    await act(async () => { void useWorkspaceStore.getState().switchTo('l2', 'v1') })
    await pass(20_000)
    expect(h.log).toEqual(['start l2'])
    expect(useAutomergeStatus.getState().projectedWorkspace).toBe('l2/v1')
  })

  it.each([
    ['a workspace address', '/app/landscape/l1/version/v1/diagrams', L1],
    ['a bare address', '/app', { landscapeId: 'default', versionId: 'current' }],
  ])('the list of workspaces comes after the switch has ended (%s): the store names the one that is open', async (_name, path, named) => {
    window.history.replaceState(null, '', path)
    useWorkspaceStore.setState({ ref: named, bootResolved: false })
    await failedOpening()
    net.landscapesDelay = 8_000
    for (let i = 0; i < 400 && net.mes === 0; i += 1) await pass(100)
    await pass(100)
    useWorkspaceStore.setState({ bootResolved: false })
    await act(async () => { await switchWorkspace(L2) }) // no store write of its own, as Retry
    expect(useAutomergeStatus.getState().projectedWorkspace).toBe('l2/v1')
    await pass(20_000)
    expect(useWorkspaceStore.getState().ref).toMatchObject(L2)
    expect(useWorkspaceStore.getState().bootResolved).toBe(true)
  })

  it('without accounts, one good answer opens the workspace and nothing is asked twice', async () => {
    net.stage = 'off'
    await failedOpening({ session: true })
    net.config = (asked) => asked === 1
    await pass(40_000)
    expect([phase(), net.configs, net.mes, net.roots]).toEqual(['open', 1, 0, 1])
  })
})
