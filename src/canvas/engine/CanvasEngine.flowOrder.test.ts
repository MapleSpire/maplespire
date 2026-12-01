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

/** Step order key: the engine's playback index counts steps in flow order (order key). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CanvasEngine } from './CanvasEngine'
import type { C4Object, Flow } from '../../types'

function object(id: string, x: number): C4Object {
  return {
    id, type: 'app', name: id, position: { x, y: 0 }, size: { width: 160, height: 90 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
  } as C4Object
}

let contextSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
})
afterEach(() => {
  contextSpy.mockRestore()
  vi.unstubAllGlobals()
})

const noop = () => undefined
function engine(): CanvasEngine {
  return new CanvasEngine(document.createElement('canvas'), {
    onObjectSelect: noop, onPlacementsCommit: noop, onObjectDoubleClick: noop, onGroupDoubleClick: noop,
    onConnectionSelect: noop, onConnectionDoubleClick: noop, onConnectionLabelMove: noop,
    onConnectionWaypointsChange: noop, onConnectionStart: noop, onConnectionEnd: noop,
    onConnectionAnchorMove: noop, onZoom: noop, onCommentClick: noop, onCommentMove: noop,
    onContextMenu: noop, onGroupSelect: noop, onCopyApply: noop, onExpandClick: noop,
  } as never)
}

// Listed B then A, keyed A first.
const flow: Flow = {
  id: 'f', name: 'f', diagramId: 'd',
  steps: [
    { id: 'sb', order: 0, orderKey: 'a1', type: 'process', title: 'B', objectId: 'B' },
    { id: 'sa', order: 1, orderKey: 'a0', type: 'process', title: 'A', objectId: 'A' },
  ],
}

describe('CanvasEngine flow order (step order key)', () => {
  it('holds each flow with its steps in flow order', () => {
    const e = engine()
    e.setData([object('A', 0), object('B', 400)], [], [], [flow])
    expect((e as unknown as { flows: Flow[] }).flows[0].steps.map((s) => s.id)).toEqual(['sa', 'sb'])
  })

  it('focusOnFlowStep frames the step at that index in flow order, whatever flow object it is given', () => {
    const e = engine()
    e.setData([object('A', 0), object('B', 400)], [], [], [flow])
    const focus = vi.spyOn(e, 'focusOnObject').mockReturnValue(true)
    e.focusOnFlowStep(flow, 0)
    expect(focus).toHaveBeenLastCalledWith('A', undefined, {})
  })
})
