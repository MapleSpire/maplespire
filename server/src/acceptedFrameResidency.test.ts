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
 * the unattached-head fix, the two pieces the process test
 * (`readModel/ordinaryUnattached.process.integration.test.ts`) cannot single
 * out: WHICH workspace an accepted frame warms, and that the adapter reports
 * a frame only once every gate has let it through — and never loses it.
 */

import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import type { NodeWSServerAdapter } from '@automerge/automerge-repo-network-websocket'
import { AuthenticatedWSServerAdapter, buildAcceptedFrameResidency } from './automergeServer.js'
import type { WorkspaceKey } from './readModel/projector.js'
import type { GateMessage, SyncWriteGate } from './syncWriteGate.js'

const ROUTE: WorkspaceKey = { landscapeId: 'L', versionId: 'V' }
const PLACED: WorkspaceKey = { landscapeId: 'L', versionId: 'P' }

describe('buildAcceptedFrameResidency', () => {
  it('warms the socket route, before anything the doc index knows', () => {
    const noteOwnedActivity = vi.fn()
    const peek = vi.fn(() => PLACED)
    buildAcceptedFrameResidency({ workspaceForPeer: () => ROUTE, peekDocWorkspace: peek, residency: { noteOwnedActivity } })('peer', 'doc')
    expect(noteOwnedActivity).toHaveBeenCalledWith(ROUTE)
    expect(peek).not.toHaveBeenCalled()
  })

  it('on an unrouted (legacy) socket, warms the workspace the doc index has placed the document in', () => {
    const noteOwnedActivity = vi.fn()
    for (const route of [null, undefined]) {
      buildAcceptedFrameResidency({ workspaceForPeer: () => route, peekDocWorkspace: () => PLACED, residency: { noteOwnedActivity } })('peer', 'doc')
    }
    expect(noteOwnedActivity.mock.calls).toEqual([[PLACED], [PLACED]])
  })

  it('warms nothing for a document nobody has placed on an unrouted socket', () => {
    const noteOwnedActivity = vi.fn()
    buildAcceptedFrameResidency({ workspaceForPeer: () => null, peekDocWorkspace: () => null, residency: { noteOwnedActivity } })('peer', 'doc')
    expect(noteOwnedActivity).not.toHaveBeenCalled()
  })
})

function adapter(): AuthenticatedWSServerAdapter {
  type WssParam = ConstructorParameters<typeof NodeWSServerAdapter>[0]
  return new AuthenticatedWSServerAdapter(new WebSocketServer({ noServer: true }) as unknown as WssParam)
}

const frame = (type: string, documentId?: string): GateMessage => ({ type, senderId: 'peer-1', ...(documentId ? { documentId } : {}) })

/** A gate whose verdict is fixed: `deliver` or not, synchronously. */
const gate = (allow: boolean): SyncWriteGate => ({ process: (_message, _key, deliver) => { if (allow) deliver() } })

describe('AuthenticatedWSServerAdapter.acceptedDocumentMessage', () => {
  it('reports a sync or request frame once it is handed to the Repo, with its sender and document', () => {
    const a = adapter()
    const accepted = vi.fn()
    const delivered: unknown[] = []
    a.on('message', (message) => delivered.push(message))
    a.acceptedDocumentMessage = accepted
    a.baselineWriteFence = gate(true)
    a.writeGate = gate(true)
    a.emit('message', frame('sync', 'doc-a'))
    a.emit('message', frame('request', 'doc-b'))
    expect(accepted.mock.calls).toEqual([['peer-1', 'doc-a'], ['peer-1', 'doc-b']])
    expect(delivered).toHaveLength(2)
  })

  it('never reports a frame a gate dropped', () => {
    for (const which of ['ownershipGate', 'baselineWriteFence', 'writeGate'] as const) {
      const a = adapter()
      const accepted = vi.fn()
      a.acceptedDocumentMessage = accepted
      a.ownershipGate = gate(true)
      a.baselineWriteFence = gate(true)
      a.writeGate = gate(true)
      a[which] = gate(false)
      a.emit('message', frame('sync', 'doc-a'))
      expect(accepted, which).not.toHaveBeenCalled()
    }
  })

  it('reports frames with no gate installed, and ignores what is not a document frame', () => {
    const a = adapter()
    const accepted = vi.fn()
    a.acceptedDocumentMessage = accepted
    a.emit('message', frame('sync', 'doc-a'))
    a.emit('message', frame('sync'))
    a.emit('message', frame('ephemeral', 'doc-a'))
    a.emit('message', frame('remote-heads-changed', 'doc-a'))
    expect(accepted.mock.calls).toEqual([['peer-1', 'doc-a']])
  })

  it('a hook that throws does not lose the frame', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      for (const gated of [false, true]) {
        const a = adapter()
        const delivered: unknown[] = []
        a.on('message', (message) => delivered.push(message))
        if (gated) a.baselineWriteFence = gate(true)
        a.acceptedDocumentMessage = () => { throw new Error('boom') }
        a.emit('message', frame('sync', 'doc-a'))
        expect(delivered, `gated=${gated}`).toHaveLength(1)
      }
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})
