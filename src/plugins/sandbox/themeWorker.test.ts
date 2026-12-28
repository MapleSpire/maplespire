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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FrameSnapshot, HostToWorker } from './snapshot'

/**
 * Runs the REAL sandbox worker module against a fake worker global: a theme
 * goes in as source code, exactly as from the gallery, and the hooks report
 * what they received through `d.mark`.
 */

const SNAPSHOT: FrameSnapshot = {
  viewport: { x: 0, y: 0, scale: 1 },
  dpr: 1,
  canvas: { width: 100, height: 80 },
  timeMs: 5,
  fastMode: false,
  animationsEnabled: true,
  showGrid: true,
  bg: '#000000',
  objects: [{
    id: 'o', type: 'app', name: 'O', x: 0, y: 0, w: 10, h: 10, cornerRadius: 1,
    selected: true, hovered: false, external: false, alpha: 1,
    fill: '#112233', stroke: '#445566', strokeWidth: 3,
  }],
  groups: [{
    id: 'g', isParentWrapper: false, x: 0, y: 0, w: 20, h: 20, cornerRadius: 1, selected: false,
    fill: '#ABCDEF', stroke: '#FEDCBA', fillAlpha: 0.2, strokeAlpha: 0.7, strokeWidth: 4, customColors: true,
  }],
  connections: [{
    id: 'c', type: 'solid', fromX: 0, fromY: 0, cp1x: 0, cp1y: 0, cp2x: 1, cp2y: 1, toX: 1, toY: 1,
    fromEdgeX: 0, fromEdgeY: 0, toEdgeX: 1, toEdgeY: 1,
    hovered: false, highlighted: false, alpha: 1, stroke: '#010203', strokeWidth: 2,
  }],
}

type Mark = [name: string, data?: Record<string, unknown>]

async function runTheme(hooks: string, snapshots: FrameSnapshot[] = [SNAPSHOT]) {
  const posted: Array<Record<string, unknown>> = []
  const marks: Mark[] = []
  let frame: (() => void) | null = null
  const scope: Record<string, unknown> = {
    postMessage: (m: Record<string, unknown>) => posted.push(m),
    requestAnimationFrame: (f: () => void) => { frame = f; return 1 },
    cancelAnimationFrame: () => {},
  }
  vi.stubGlobal('self', scope)
  // The worker freezes the built-in prototypes, which it shares with vitest here.
  const freeze = vi.spyOn(Object, 'freeze').mockImplementation(((o: unknown) => o) as never)
  await import('./themeWorker')
  freeze.mockRestore()
  const ctx = {
    setTransform() {}, clearRect() {}, translate() {}, scale() {}, fillRect() {},
    mark: (...m: Mark) => marks.push(m),
  }
  const canvas = { width: 100, height: 80, getContext: () => ctx } as unknown as OffscreenCanvas
  const send = (data: HostToWorker) => (scope.onmessage as (e: { data: HostToWorker }) => void)({ data })
  send({ type: 'init', canvas, code: `return defineTheme({ meta: { id: 'x' }, ${hooks} })`, sdkVersion: '1.0.0' })
  for (const snapshot of snapshots) {
    send({ type: 'frame', snapshot })
    frame!()
  }
  return {
    marks,
    ready: posted.find((m) => m.type === 'ready'),
    errors: posted.filter((m) => m.type === 'error'),
    nextFrame: () => frame!(),
  }
}

describe('community theme sandbox (2D)', () => {
  beforeEach(() => { vi.resetModules() })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

  it('only a `replace` hook takes the primitive over from the engine', async () => {
    const { ready } = await runTheme(`
      object: { mode: 'post', draw() {} },
      group: { mode: 'pre', draw() {} },
      connectionLine: { mode: 'replace', draw() {} }`)
    expect(ready).toEqual({ type: 'ready', seams: ['connectionLine'] })
  })

  it('a hook without a mode replaces', async () => {
    const { ready } = await runTheme(`object: { draw() {} }`)
    expect(ready).toEqual({ type: 'ready', seams: ['object'] })
  })

  it('draws all eight seams, in the engine order', async () => {
    const seam = (name: string) =>
      `${name}: { mode: 'post', draw: (d, a) => d.mark('${name}', a.target ? { target: a.target.id } : undefined) }`
    const { marks, errors } = await runTheme(
      ['screenOverlay', 'selection', 'object', 'connectionOverlay', 'connectionLine', 'group', 'grid', 'background']
        .map(seam).join(','),
    )
    expect(errors).toEqual([])
    expect(marks.map(([name, data]) => (data ? `${name}:${data.target}` : name))).toEqual([
      'background', 'grid', 'group', 'selection:g', 'connectionLine', 'connectionOverlay', 'object', 'selection:o',
      'screenOverlay',
    ])
  })

  it('leaves the grid out when the user hides it', async () => {
    const { marks } = await runTheme(
      `grid: { mode: 'replace', draw: (d) => d.mark('grid') }, object: { mode: 'post', draw: (d) => d.mark('object') }`,
      [{ ...SNAPSHOT, showGrid: false }],
    )
    expect(marks.map(([name]) => name)).toEqual(['object'])
  })

  it('hands hooks the colors the engine resolved', async () => {
    const pick = `(d, a) => d.mark(a.id, { fill: a.fill, stroke: a.stroke, strokeWidth: a.strokeWidth, fillAlpha: a.fillAlpha, strokeAlpha: a.strokeAlpha, customColors: a.customColors })`
    const { marks } = await runTheme(
      `object: { mode: 'post', draw: ${pick} }, group: { mode: 'post', draw: ${pick} }, connectionLine: { mode: 'post', draw: ${pick} }`,
    )
    expect(Object.fromEntries(marks)).toEqual({
      g: { fill: '#ABCDEF', stroke: '#FEDCBA', strokeWidth: 4, fillAlpha: 0.2, strokeAlpha: 0.7, customColors: true },
      c: { stroke: '#010203', strokeWidth: 2 },
      o: { fill: '#112233', stroke: '#445566', strokeWidth: 3 },
    })
  })

  it('samples animate() every worker frame, on a clock that runs without new snapshots', async () => {
    vi.useFakeTimers({ now: 1000, toFake: ['Date'] })
    const { marks, nextFrame } = await runTheme(`
      animate: (t) => ({ t }),
      object: { mode: 'post', draw: (d, a) => d.mark('o', { anim: a.ctx.anim.t, timeMs: a.ctx.timeMs }) }`)
    vi.setSystemTime(1016)
    nextFrame()
    expect(marks.map(([, data]) => data)).toEqual([{ anim: 1000, timeMs: 1000 }, { anim: 1016, timeMs: 1016 }])
  })

  it('stands still when the diagram turned animations off', async () => {
    vi.useFakeTimers({ now: 1000, toFake: ['Date'] })
    const { marks, nextFrame } = await runTheme(`
      animate: (t) => ({ t }),
      object: { mode: 'post', draw: (d, a) => d.mark('o', { anim: a.ctx.anim.t, timeMs: a.ctx.timeMs }) }`,
      [{ ...SNAPSHOT, animationsEnabled: false }])
    vi.setSystemTime(1016)
    nextFrame()
    expect(marks.map(([, data]) => data)).toEqual([{ timeMs: 5 }, { timeMs: 5 }])
  })

  it('keeps drawing when animate() throws', async () => {
    const { marks, errors } = await runTheme(`
      animate() { throw new Error('boom') },
      object: { mode: 'post', draw: (d, a) => d.mark('o', { keys: Object.keys(a.ctx.anim).length }) }`)
    expect(marks).toEqual([['o', { keys: 0 }]])
    expect(errors).toHaveLength(1)
  })
})
