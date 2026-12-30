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

/** What the PNG and PDF exports leave room for around the diagram. */

import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CanvasEngine } from '../../canvas/engine/CanvasEngine'
import type { C4Object, Connection, Diagram } from '../../types'
import { renderDiagramPdfImage, renderDiagramPngBlob, renderDiagramSvgText } from './image'
import type { DiagramDisplayMode, ExportBundle } from './types'
import { objectTypeBadgeLabel } from '../objectTypeBadge'

const LABEL = 'a label much longer than usual'

const shape = (id: string, y: number): C4Object => ({
  id, type: 'app', name: id, position: { x: 100, y }, size: { width: 160, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
})

const bundle = (over: Partial<Connection> = {}): ExportBundle => ({
  landscapeName: 'L', generatedAt: '2026-01-01T00:00:00.000Z', activeDiagramId: 'd',
  diagrams: [{ id: 'd', name: 'D', type: 'context', objectIds: ['a', 'b'], connectionIds: ['c'], groupIds: [] } as unknown as Diagram],
  flowsByDiagram: {}, objects: [shape('a', 100), shape('b', 500)], groups: [], tags: [],
  // Beside a vertical line, on its right.
  connections: [{ id: 'c', fromId: 'a', toId: 'b', label: LABEL, type: 'solid', labelPosition: 0.5, labelOffset: -40, ...over }],
}) as unknown as ExportBundle

let framed: Array<{ x: number; y: number; width: number; height: number }>
let label: { x: number; width: number } | null

beforeEach(() => {
  framed = []
  label = null
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { setTimeout(run, 0); return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  // The PDF falls back to a JPEG blob, which jsdom's Blob cannot read back.
  vi.stubGlobal('CompressionStream', undefined)
  const state: Record<PropertyKey, unknown> = {}
  const context = new Proxy(state, {
    get(target, key) {
      if (key === 'measureText') return (text: string) => ({ width: String(text).length * 6 })
      if (key === 'getImageData') return (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) })
      if (String(key).endsWith('Gradient')) return () => ({ addColorStop: () => undefined })
      if (key in target) return target[key]
      return () => undefined
    },
    set(target, key, value) { target[key] = value; return true },
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new NodeBlob(['x']) as unknown as Blob))
  vi.spyOn(CanvasEngine.prototype, 'whenIconsSettled').mockResolvedValue(undefined as never)
  const focus = CanvasEngine.prototype.focusOnBounds
  vi.spyOn(CanvasEngine.prototype, 'focusOnBounds').mockImplementation(function (this: CanvasEngine, ...args) {
    framed.push(args[0])
    label = this.getConnectionLabelBounds('c')
    return focus.apply(this, args)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('2D display modes for a single download', () => {
  it.each([
    ['PNG', (b: ExportBundle, mode?: DiagramDisplayMode) => renderDiagramPngBlob(b, 'd', 'light', 1, { displayMode: mode })],
    ['PDF', (b: ExportBundle, mode?: DiagramDisplayMode) => renderDiagramPdfImage(b, 'd', mode)],
  ])('measures the selected label, then uses the diagram setting again (%s)', async (_format, render) => {
    const input = bundle({ properties: { protocol: 'SQL' } })
    input.diagrams[0].detailsOnHover = true
    Object.freeze(input.diagrams[0])
    await render(input)
    const protocolWidth = label!.width
    await render(input, 'detailed')
    expect(label!.width).toBeGreaterThan(protocolWidth)
    await render(input)
    expect(label!.width).toBe(protocolWidth)
    const noProtocol = bundle()
    await render(noProtocol, 'compact')
    expect(label).toBeNull()
    await render(noProtocol)
    expect(label!.width).toBeGreaterThan(protocolWidth)
  })

  it('uses the same compact text for SVG and keeps the original shape and connection fields', async () => {
    const input = bundle({ properties: { protocol: 'SQL' } })
    input.diagrams[0].skinId = 'studio'
    input.objects[0].shortDescription = 'Places orders'
    const compact = await renderDiagramSvgText(input, 'd', 'light', { displayMode: 'compact' })
    expect(compact).toContain('>SQL</text>')
    expect(compact).toContain('width="47" height="25"')
    expect(compact).toContain('>' + objectTypeBadgeLabel('app') + '</text>')
    expect(compact).not.toContain('Places orders')
    expect(compact).not.toContain(LABEL)
    const detailed = await renderDiagramSvgText(input, 'd', 'light')
    expect(detailed).toContain(LABEL)
    expect(detailed).toContain('Places orders')
    expect(detailed).not.toContain('>SQL</text>')
    input.diagrams[0].detailsOnHover = true
    expect(await renderDiagramSvgText(input, 'd', 'light', { displayMode: 'detailed' })).toBe(detailed)
    expect(await renderDiagramSvgText(input, 'd', 'light')).toBe(compact)
    expect(input.connections[0].label).toBe(LABEL)
  })
})

describe('the frame of a raster export', () => {
  it.each(['png', 'pdf'])('waits for a font first requested during the first frame (%s)', async format => {
    const original = Object.getOwnPropertyDescriptor(document, 'fonts')
    let painted = false
    let ready = false
    const frames = globalThis.requestAnimationFrame
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames(time => {
      painted = true
      run(time)
    }))
    Object.defineProperty(document, 'fonts', { configurable: true, value: {
      get ready() {
        return painted ? Promise.resolve().then(() => { ready = true }) : Promise.resolve()
      },
    } })
    try {
      vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementation(done => {
        done(ready ? new NodeBlob(['x']) as unknown as Blob : null)
      })
      if (format === 'png') await renderDiagramPngBlob(bundle(), 'd', 'light', 1)
      else await renderDiagramPdfImage(bundle(), 'd')
      expect(ready).toBe(true)
    } finally {
      if (original) Object.defineProperty(document, 'fonts', original)
      else Reflect.deleteProperty(document, 'fonts')
    }
  })

  it.each([
    ['PNG', (b: ExportBundle) => renderDiagramPngBlob(b, 'd', 'light', 1)],
    ['PDF', (b: ExportBundle) => renderDiagramPdfImage(b, 'd')],
  ])('holds the whole of a label that sticks out of the diagram (%s)', async (_name, render) => {
    await render(bundle())
    expect(framed).toHaveLength(1)
    expect(label!.x + label!.width).toBeGreaterThan(260)
    expect(framed[0].x + framed[0].width).toBeGreaterThanOrEqual(label!.x + label!.width)
  })

  it('holds the whole of a bend that sticks out of the diagram, label or not', async () => {
    await renderDiagramPngBlob(bundle({ label: '', waypoints: [{ x: 900, y: 350 }, { x: 700, y: 20 }] }), 'd', 'light', 1)
    const [{ x, y, width, height }] = framed
    expect(x).toBeLessThanOrEqual(100)
    expect(x + width).toBeGreaterThanOrEqual(900)
    expect(y).toBeLessThanOrEqual(20)
    expect(y + height).toBeGreaterThanOrEqual(600)
    // Only what is drawn: the control points of a curve reach farther than the curve.
    expect(x + width).toBeLessThan(960)
  })

  it('leaves no room for the label of a hidden connection', async () => {
    await renderDiagramPngBlob(bundle({ hidden: 'both' }), 'd', 'light', 1)
    expect(framed[0]).toEqual({ x: 100, y: 100, width: 160, height: 500 })
  })
})
