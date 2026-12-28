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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import gsap from 'gsap'
import { CanvasEngine } from './CanvasEngine'
import { addTheme } from '../../themes/registry'
import type { FrameSnapshot, HostToWorker } from '../../plugins/sandbox/snapshot'
import type { C4Object, Connection, Group } from '../../types'
import type { SkinConfig } from '../../skins/types'
import { cyberpunkSkin } from '../../themes/cyberpunk/dark'
import { defaultSkin } from '../../themes/default/light'

/**
 * Theme lifecycle across ENGINES. The editor canvas, the share viewer and every
 * image export each stand up their own CanvasEngine, so what one engine does to
 * its theme must not reach the others, and nothing may outlive `destroy()`.
 */

interface Internals {
  render: () => void
  frameAnim: Record<string, number>
}
type TestEngine = Internals & Pick<
  CanvasEngine,
  'destroy' | 'setSkin' | 'setData' | 'setSelectedItems' | 'setConnectionAnimationsEnabled'
>

const engines: CanvasEngine[] = []

let fills = () => {}
let curves = () => {}
let blurs: (value: unknown) => void = () => {}

function context(): CanvasRenderingContext2D {
  return new Proxy({} as Record<PropertyKey, unknown>, {
    get(target, key) {
      if (key in target) return target[key]
      if (key === 'measureText') return (text: string) => ({ width: String(text).length * 6 })
      if (key === 'createLinearGradient') return () => ({ addColorStop() {} })
      if (key === 'fill') return () => fills()
      if (key === 'bezierCurveTo') return () => curves()
      return () => undefined
    },
    set(target, key, value) {
      if (key === 'shadowBlur') blurs(value)
      target[key] = value
      return true
    },
  }) as unknown as CanvasRenderingContext2D
}

function engineWith(skin: SkinConfig, attached = true): TestEngine {
  const canvas = document.createElement('canvas')
  if (attached) document.body.appendChild(canvas)
  const callbacks = new Proxy({}, { get: () => () => undefined }) as ConstructorParameters<typeof CanvasEngine>[1]
  const engine = new CanvasEngine(canvas, callbacks, skin)
  engines.push(engine)
  return engine as unknown as TestEngine
}

const object = (id: string, over: Partial<C4Object> = {}): C4Object => ({
  id, type: 'app', name: id, position: { x: 0, y: 0 }, size: { width: 160, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {}, ...over,
} as C4Object)

/** GSAP advances on its own ticker: let real time pass. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150))

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => context()) as never)
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(performance.now()), 16))
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id))
})
afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const pulse = (engine: TestEngine) => { engine.render(); return engine.frameAnim.glowPulse }

describe('Neon City animation, per engine', () => {
  it('animates by default (control)', async () => {
    const engine = engineWith(cyberpunkSkin)
    await settle()
    const first = pulse(engine)
    await settle()
    expect(first).toBeTypeOf('number')
    expect(pulse(engine)).not.toBe(first)
  })

  it('stops when the diagram turns animations off, and stays stopped', async () => {
    const engine = engineWith(cyberpunkSkin)
    await settle()
    engine.setConnectionAnimationsEnabled(false)
    await settle()
    expect(pulse(engine) ?? 1).toBe(1)
    expect(pulse(engine) ?? 1).toBe(1)
  })

  it('draws a steady selection glow and lets the canvas idle while animations are off', async () => {
    const engine = engineWith(cyberpunkSkin)
    const { canvas } = engine as unknown as { canvas: HTMLCanvasElement }
    canvas.width = 2000
    canvas.height = 2000
    engine.setData([object('a')], [], [
      { id: 'g', name: 'G', type: 'custom', objectIds: ['a'] } as unknown as Group,
    ], [], [])
    engine.setSelectedItems([{ type: 'object', id: 'a' }, { type: 'group', id: 'g' }] as never)
    const blursAt = (now: number) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
      const seen: unknown[] = []
      blurs = (v) => seen.push(v)
      engine.render()
      blurs = () => {}
      clock.mockRestore()
      return seen
    }
    expect(blursAt(1000)).not.toEqual(blursAt(1700)) // control: the glow breathes
    engine.setConnectionAnimationsEnabled(false)
    expect(blursAt(1000)).toEqual(blursAt(1700))
    await settle()
    expect((engine as unknown as { rafId: number }).rafId).toBe(0)
  })

  it('starts when animations are turned on after a start with them off', async () => {
    const engine = engineWith(defaultSkin)
    engine.setConnectionAnimationsEnabled(false)
    engine.setSkin(cyberpunkSkin)
    engine.setConnectionAnimationsEnabled(true)
    await settle()
    expect(pulse(engine) ?? 1).not.toBe(1)
  })

  it('an image export, in no page, still draws with the hooks of a built-in', () => {
    const exporting = engineWith(cyberpunkSkin, false)
    expect(pulse(exporting)).toBeTypeOf('number')
  })

  it('an image export leaves the open canvas animating', async () => {
    const live = engineWith(cyberpunkSkin)
    // what lib/export/image.ts does
    const exporting = engineWith(cyberpunkSkin)
    exporting.setConnectionAnimationsEnabled(false)
    exporting.destroy()
    await settle()
    expect(pulse(live) ?? 1).not.toBe(1)
    // …including after the next skin round trip
    live.setSkin(defaultSkin)
    live.setSkin(cyberpunkSkin)
    await settle()
    expect(pulse(live) ?? 1).not.toBe(1)
  })

  it('leaves no tween behind once the last engine is gone, even destroyed twice', async () => {
    const running = () => gsap.globalTimeline.getChildren().length
    const before = running()
    const first = engineWith(cyberpunkSkin)
    const second = engineWith(cyberpunkSkin)
    expect(running()).toBeGreaterThan(before)
    first.destroy()
    first.destroy()
    expect(pulse(second) ?? 1).not.toBe(1)
    second.destroy()
    expect(running()).toBe(before)
  })
})

describe('community theme, per engine', () => {
  class MockWorker {
    static last: MockWorker
    posted: HostToWorker[] = []
    terminated = false
    onmessage: ((e: { data: unknown }) => void) | null = null
    constructor() { MockWorker.last = this }
    postMessage(m: HostToWorker) { this.posted.push(m) }
    terminate() { this.terminated = true }
    ready(seams: string[]) { this.onmessage!({ data: { type: 'ready', seams } }) }
    get snapshot(): FrameSnapshot {
      const frames = this.posted.filter((m) => m.type === 'frame')
      return frames[frames.length - 1].snapshot
    }
  }
  const skin: SkinConfig = { ...defaultSkin, id: 'community:test:lifecycle' }

  beforeEach(() => {
    vi.stubGlobal('Worker', MockWorker)
    vi.stubGlobal('OffscreenCanvas', class {})
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', { configurable: true, value: () => ({}) })
    addTheme({ plugin: { code: 'x', meta: { id: skin.id, name: 'L', version: '1.0.0', trust: 'community' } }, light: skin, dark: skin })
  })
  afterEach(() => {
    delete (HTMLCanvasElement.prototype as { transferControlToOffscreen?: unknown }).transferControlToOffscreen
  })

  function communityEngine(): TestEngine {
    const engine = engineWith(defaultSkin)
    engine.setSkin(skin)
    return engine
  }

  it('destroy() ends the sandbox worker and removes its overlay', () => {
    const engine = communityEngine()
    expect(document.querySelectorAll('canvas')).toHaveLength(2)
    engine.destroy()
    expect(MockWorker.last.terminated).toBe(true)
    expect(document.querySelectorAll('canvas')).toHaveLength(1)
  })

  it('ships the resolved colors, the grid and the animation switch', () => {
    const engine = communityEngine()
    const objects = [
      object('plain'),
      object('chosen', { position: { x: 200, y: 0 } }),
      object('outside', { position: { x: 0, y: 150 }, scope: 'external' }),
    ]
    const connection = {
      id: 'c', fromId: 'plain', toId: 'chosen', type: 'solid', kind: 'direct', name: '', properties: {},
    } as unknown as Connection
    const group = {
      id: 'g', name: 'G', type: 'custom', objectIds: ['outside'], color: '#ABCDEF', fillOpacity: 0.4, borderWidth: 3,
    } as unknown as Group
    // jsdom reports a 0-size box; the snapshot only carries what is on screen
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.width = 2000
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.height = 2000
    engine.setData(objects, [connection], [group], [], [])
    engine.setSelectedItems([{ type: 'object', id: 'chosen' }, { type: 'connection', id: 'c' }] as never)
    engine.setConnectionAnimationsEnabled(false)
    engine.render()

    const { snapshot } = MockWorker.last
    const app = defaultSkin.objects.app
    const byId = Object.fromEntries(snapshot.objects.map((o) => [o.id, [o.fill, o.stroke, o.strokeWidth]]))
    expect(byId.chosen).toEqual([app.fill, app.strokeSelected, app.strokeWidth + 1])
    expect(byId.outside).toEqual([app.fillExternal, app.stroke, app.strokeWidth])
    expect(snapshot.groups[0]).toMatchObject({ fill: '#ABCDEF', fillAlpha: 0.4, strokeAlpha: 1, strokeWidth: 3, customColors: true })
    expect(snapshot.connections[0].stroke).toBe(defaultSkin.connections.highlight)
    expect(snapshot.animationsEnabled).toBe(false)
    expect(snapshot.showGrid).toBe(true)
  })

  // After a reload the theme is often restored before the canvas exists.
  it('an engine created with a community skin runs its code', () => {
    engineWith(skin)
    expect(MockWorker.last.posted[0]).toMatchObject({ type: 'init', code: 'x' })
    expect(document.querySelectorAll('canvas')).toHaveLength(2)
  })

  it('an export engine, whose canvas is in no page, starts no sandbox', () => {
    MockWorker.last = undefined as unknown as MockWorker
    engineWith(skin, false)
    expect(MockWorker.last).toBeUndefined()
  })

  it('a `replace` connectionOverlay hook takes over the arrowheads, not the lines', () => {
    const engine = communityEngine()
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.width = 2000
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.height = 2000
    engine.setData(
      [object('a'), object('b', { position: { x: 400, y: 0 } })],
      [{ id: 'c', fromId: 'a', toId: 'b', type: 'solid', kind: 'direct', name: '', properties: {} } as unknown as Connection],
      [], [], [],
    )
    const strokes = () => {
      const seen = { fill: 0, bezier: 0 }
      fills = () => { seen.fill += 1 }
      curves = () => { seen.bezier += 1 }
      ;(engine as unknown as { renderConnectionArrowheads: (c: unknown, x: unknown) => void })
        .renderConnectionArrowheads(context(), { id: 'c', fromId: 'a', toId: 'b', type: 'solid', kind: 'direct', name: '', properties: {} })
      const heads = seen.fill
      ;(engine as unknown as { renderConnection: (c: unknown, x: unknown) => void })
        .renderConnection(context(), { id: 'c', fromId: 'a', toId: 'b', type: 'solid', kind: 'direct', name: '', properties: {} })
      return { heads: heads > 0, line: seen.bezier > 0 }
    }
    engine.render()
    expect(strokes()).toEqual({ heads: true, line: true })
    MockWorker.last.ready(['connectionOverlay'])
    expect(strokes()).toEqual({ heads: false, line: true })
  })

  it('a `replace` grid hook takes the grid over', () => {
    const engine = communityEngine()
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.width = 400
    ;(engine as unknown as { canvas: HTMLCanvasElement }).canvas.height = 400
    const grid = vi.spyOn(engine as unknown as { renderGridWorld: () => void }, 'renderGridWorld')
    engine.render()
    expect(grid).toHaveBeenCalledTimes(1)
    MockWorker.last.ready(['grid'])
    engine.render()
    expect(grid).toHaveBeenCalledTimes(1)
  })
})
