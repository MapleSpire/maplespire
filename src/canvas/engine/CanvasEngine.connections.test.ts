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

/** How connections and their labels are drawn between shapes, and what a click on them hits. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object, Connection, Flow, Group } from '../../types'
import { seededTechnologies, selectGenericShapeIcon } from '../../lib/technologyUsage'
import { objectTypeBadgeLabel } from '../../lib/objectTypeBadge'
import { measureLaidOut } from '../../lib/layout/graph'
import { c4Skin } from '../../themes/c4/light'
import { cyberpunkSkin } from '../../themes/cyberpunk/dark'
import { cyberpunkSkinLight } from '../../themes/cyberpunk/light'
import { neonColors } from '../../skins/neonColors'
import { defaultSkin } from '../../themes/default/light'
import { eightBitSkin } from '../../themes/eightbit/light'
import { builtinThemes, DEFAULT_THEME } from '../../themes/registry'
import { LabelPlacer } from '../connectionLabelLayout'
import { plainConnectionColors } from '../connectionStroke'
import { personContains, personGeometry } from '../personShape'
import { facetValues } from '../facetPerspective'
import { CanvasEngine } from './CanvasEngine'

interface Op { op: string; args: unknown[]; fill: string; stroke: string }

/** Width of a letter in the font in force. */
let letter = 6

/** Records what is painted, with the colours in force. */
function recorder(ops: Op[]): CanvasRenderingContext2D {
  const state: Record<PropertyKey, unknown> = {}
  const stack: Array<Record<PropertyKey, unknown>> = []
  return new Proxy(state, {
    get(target, key) {
      if (key === 'getTransform') return () => ({ a: 1, b: 0 })
      if (key === 'measureText') return (text: string) => ({ width: String(text).length * letter })
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => {
        const colors: string[] = []
        return { addColorStop: (_at: number, color: string) => colors.push(color), toString: () => colors.join(' → ') }
      }
      if (key === 'save') return () => { stack.push({ ...target }) }
      if (key === 'restore') return () => { Object.assign(target, stack.pop() ?? {}) }
      if (key in target) return target[key]
      return (...args: unknown[]) => {
        ops.push({ op: String(key), args, fill: String(target.fillStyle), stroke: String(target.strokeStyle) })
      }
    },
    set(target, key, value) { target[key] = value; return true },
  }) as unknown as CanvasRenderingContext2D
}

const shape = (id: string, x: number, y: number, over: Partial<C4Object> = {}) => ({
  id, type: 'app', name: id, position: { x, y }, size: { width: 160, height: 100 },
  tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {}, ...over,
}) as C4Object
const wire = (id: string, fromId: string, toId: string, label = id, over: Partial<Connection> = {}) => ({
  id, fromId, toId, label, type: 'solid', kind: 'direct', lineShape: 'curved', ...over,
}) as unknown as Connection

interface Internals {
  render: () => void
  onMouseDown: (event: MouseEvent) => void
  onMouseMove: (event: MouseEvent) => void
  onMouseUp: (event: MouseEvent) => void
  onContextMenu: (event: MouseEvent) => void
  onDoubleClick: (event: MouseEvent) => void
  onFontsLoaded: () => void
  hitTestConnection: (x: number, y: number) => Connection | null
  hitTestConnectionLabel: (x: number, y: number) => Connection | null
  pendingWaypoint: unknown
  isDraggingLabel: boolean
}

let ops: Op[] = []
let spy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  ops = []
  letter = 6
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(recorder(ops) as never)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function engineWith(objects: C4Object[], connections: Connection[]) {
  const detail = vi.fn()
  const moved = vi.fn()
  const bent = vi.fn()
  const selected = vi.fn()
  const edited = vi.fn()
  const menu = vi.fn()
  const canvas = document.createElement('canvas')
  const nothing = () => undefined
  const engine = new CanvasEngine(canvas, {
    onDetail: detail, onObjectSelect: nothing, onPlacementsCommit: nothing, onObjectDoubleClick: nothing, onGroupDoubleClick: nothing,
    onConnectionSelect: selected, onConnectionDoubleClick: edited, onConnectionLabelMove: moved,
    onConnectionWaypointsChange: bent, onConnectionStart: nothing, onConnectionEnd: nothing, onConnectionAnchorMove: nothing,
    onZoom: nothing, onCommentClick: nothing, onCommentMove: nothing, onContextMenu: menu, onGroupSelect: nothing,
    onCopyApply: () => true, onExpandClick: nothing,
  } as ConstructorParameters<typeof CanvasEngine>[1])
  engine.resize(1200, 800)
  engine.setViewport({ x: 0, y: 0, scale: 1 })
  engine.setData(objects, connections, [])
  const inside = engine as unknown as Internals
  const mouse = (type: string, x: number, y: number) => {
    const event = new MouseEvent(type, { button: 0, buttons: 1, clientX: x, clientY: y })
    Object.defineProperty(event, 'offsetX', { value: x })
    Object.defineProperty(event, 'offsetY', { value: y })
    return event
  }
  const paint = () => {
    ops.length = 0
    inside.render()
    return ops
  }
  return { engine, inside, moved, bent, selected, edited, menu, mouse, paint, detail, canvas }
}

const overlap = (a: DOMRectInit, b: DOMRectInit) =>
  a.x! < b.x! + b.width! && b.x! < a.x! + a.width! && a.y! < b.y! + b.height! && b.y! < a.y! + a.height!
const middle = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })

describe('compact diagram labels', () => {
  const objects = [shape('shop', 100, 100), shape('api', 700, 100, { description: 'Validates a purchase' })]
  const link = wire('post', 'shop', 'api', 'Submits the order', { properties: { protocol: 'HTTPS' } })
  const group: Group = { id: 'g', name: 'Orders', objectIds: ['shop', 'api'], color: '', tagAssignments: {}, tagOrder: [] }

  it('uses the C4 legend colour for the drum, outline and pin above the shape', () => {
    enableIllustrations()
    const store = shape('db', 100, 100, {
      type: 'store', size: { width: 200, height: 158 },
      tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'],
    })
    const { engine, paint } = engineWith([store], [])
    const tag = { tagId: 't1', value: 'Database', color: '#012345', groupId: 'g', groupName: 'Test', catalogRevision: 1 }
    engine.setSkin(c4Skin)
    engine.setShowScenery(false)
    engine.setData([store], [], [], [], [tag])
    engine.setBottomTab('tags')
    engine.setTagInteractions(null, ['t1'], null, [])
    const frames = paint()
    const accent = c4Skin.bottomBar.tagColors[0]
    expect(frames.filter(o => o.op === 'stroke' && o.stroke === accent).length).toBeGreaterThanOrEqual(2)
    expect(frames.some(o => o.op === 'fill' && o.fill === accent)).toBe(true)
    expect(frames.some(o => o.stroke === tag.color || o.fill === tag.color)).toBe(false)
    const label = frames.find(o => o.op === 'fillText' && o.args[0] === tag.value)
    expect(label?.args[2]).toBeLessThan(100)
  })

  it('does not show the last object after leaving the canvas to turn on hover details', () => {
    enableIllustrations()
    const { engine, inside, mouse, paint, detail, canvas } = engineWith(objects, [link])
    paint()
    inside.onMouseMove(mouse('mousemove', 765, 145))
    paint()
    canvas.dispatchEvent(new MouseEvent('mouseleave'))
    engine.setData(objects, [link], [], [], [], new Set(), true)
    paint()
    expect(detail).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'api' }))
    inside.onMouseMove(mouse('mousemove', 765, 145))
    paint()
    expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'api' }))
    engine.destroy()
  })

  it('paints and hits the protocol inside a group, and restores the original label on toggle', () => {
    const { engine, inside, mouse, paint, detail, canvas } = engineWith(objects, [link])
    const words = () => paint().filter(op => op.op === 'fillText').map(op => op.args[0])
    expect(words()).toContain(link.label)
    engine.setData(objects, [link], [group], [], [], new Set(), true)
    enableIllustrations()
    const compact = words()
    expect(compact).toContain('HTTPS')
    expect(compact).not.toContain(link.label)
    const at = engine.getExportConnectionGeometries()[0].labelAt!
    expect(inside.hitTestConnectionLabel(at.x, at.y)?.id).toBe(link.id)
    expect(inside.hitTestConnectionLabel(at.x + 42, at.y)).toBeNull()
    inside.onMouseMove(mouse('mousemove', at.x, at.y))
    paint()
    expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'shop → api', label: link.label, technology: 'HTTPS',
    }))
    inside.onMouseMove(mouse('mousemove', 765, 145))
    paint()
    expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'api', description: 'Validates a purchase' }))
    canvas.dispatchEvent(new MouseEvent('mouseleave'))
    expect(detail).toHaveBeenLastCalledWith(null)
    engine.setData(objects, [link], [group])
    expect(words()).toContain('Submits the order')
    engine.destroy()
  })

  it.each(builtinThemes.filter(t => t.canvas2d?.art).map(t => [t.light.id, t.light] as const))(
    'keeps the real type on compact shapes and the technology in the hover card in %s', (id, skin) => {
      enableIllustrations()
      const node = shape('api', 100, 100, { ...seededTechnologies('api', ['Node.js']),
        shortDescription: 'Handles orders', size: { width: 200, height: 150 } })
      const store = shape('db', 450, 100, { type: 'store', ...seededTechnologies('db', ['PostgreSQL']) })
      const { engine, paint, inside, mouse, detail } = engineWith([node, store], [])
      engine.setShowScenery(false)
      engine.setSkin(skin)
      const words = () => paint().filter(o => o.op === 'fillText').map(o => String(o.args[0]))
      const original = words()
      engine.setData([node, store], [], [], [], [], new Set(), true)
      const text = words()
      expect(text.join(' ')).not.toMatch(/Node\.js|PostgreSQL/)
      for (const type of ['app', 'store'] as const) {
        const label = objectTypeBadgeLabel(type)
        expect(text).toContain(id === 'c4' ? '[' + label + ']' : id === 'maplespire' ? label.toLocaleUpperCase() : label)
      }
      expect(text.includes('Handles orders')).toBe(id === 'c4' || id === 'maplespire')
      expect(!!engine.getObjectTextBounds(node.id)?.description).toBe(text.includes('Handles orders'))
      inside.onMouseMove(mouse('mousemove', 180, 170))
      paint()
      expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'app', technology: 'Node.js' }))
      inside.onMouseMove(mouse('mousemove', 900, 600))
      engine.setData([node, store], [], [])
      expect(words()).toEqual(original)
      engine.destroy()
    },
  )

  it('keeps a line without a protocol pickable and removes its old label box', () => {
    const textOnly = wire('post', 'shop', 'api', 'Submits the order')
    const { engine, inside, paint, mouse, detail } = engineWith(objects, [textOnly])
    const at = engine.getExportConnectionGeometries()[0].labelAt!
    engine.setData(objects, [textOnly], [], [], [], new Set(), true)
    paint()
    expect(engine.getExportConnectionGeometries()[0].labelAt).toBeFalsy()
    expect(inside.hitTestConnectionLabel(at.x, at.y)).toBeNull()
    inside.onMouseMove(mouse('mousemove', at.x, at.y))
    paint()
    expect(detail).toHaveBeenLastCalledWith(expect.objectContaining({ label: textOnly.label }))
    engine.setData(objects, [textOnly], [])
    expect(detail).toHaveBeenLastCalledWith(null)
    engine.destroy()
  })
})

describe('connections between the same two shapes', () => {
  const shapes = [shape('a', 100, 100), shape('b', 500, 100)]

  it.each([
    ['the same way', wire('reads', 'a', 'b'), wire('writes', 'a', 'b')],
    ['there and back', wire('asks', 'a', 'b'), wire('answers', 'b', 'a')],
  ])('are two lines with two readable labels: %s', (_name, one, other) => {
    const { engine } = engineWith(shapes, [one, other])
    const [first, second] = engine.getExportConnectionGeometries()
    const ys = [first, second].map((g) => [g.fromEdge.y, g.toEdge.y])
    expect(ys[0][0]).toBe(ys[0][1])
    expect(ys[1][0]).toBe(ys[1][1])
    expect(Math.abs(ys[0][0] - ys[1][0])).toBeGreaterThanOrEqual(20)
    expect(overlap(engine.getConnectionLabelBounds(one.id)!, engine.getConnectionLabelBounds(other.id)!)).toBe(false)
  })

  it('are drawn the same whatever the order of the data', () => {
    const pair = [wire('reads', 'a', 'b'), wire('writes', 'a', 'b')]
    const edges = (list: Connection[]) => Object.fromEntries(
      engineWith(shapes, list).engine.getExportConnectionGeometries().map((g) => [g.id, g.fromEdge.y]))
    expect(edges(pair)).toEqual(edges([...pair].reverse()))
  })

  it('leave from the middle of the face when there is only one', () => {
    const { engine } = engineWith(shapes, [wire('reads', 'a', 'b')])
    expect(engine.getExportConnectionGeometries()[0].fromEdge).toEqual({ x: 260, y: 150 })
  })

  it('stay two lines when one of them is locked to the middle of the faces', () => {
    const locked = wire('reads', 'a', 'b', 'reads', { lockedToAnchors: true, fromAnchor: 4, toAnchor: 10 })
    const { engine } = engineWith(shapes, [locked, wire('writes', 'a', 'b')])
    const [first, second] = engine.getExportConnectionGeometries()
    expect(Math.abs(first.fromEdge.y - second.fromEdge.y)).toBeGreaterThanOrEqual(20)
  })

  it('leave a connection locked to other anchors where the user put it', () => {
    const locked = wire('reads', 'a', 'b', 'reads', { lockedToAnchors: true, fromAnchor: 3, toAnchor: 9 })
    const alone = engineWith(shapes, [locked]).engine.getExportConnectionGeometries()[0].fromEdge
    const { engine } = engineWith(shapes, [locked, wire('writes', 'a', 'b')])
    const [first, second] = engine.getExportConnectionGeometries()
    expect(first.fromEdge).toEqual(alone)
    expect(second.fromEdge.y).toBe(150)
  })

  it('make no room for a hidden one, until it is shown', () => {
    const { engine, paint } = engineWith(shapes, [wire('reads', 'a', 'b'), wire('writes', 'a', 'b', 'writes', { hidden: 'both' })])
    const ys = () => engine.getExportConnectionGeometries().map((g) => g.fromEdge.y)
    expect(ys()).toEqual([150])
    // Selecting the source shape shows its hidden connections.
    engine.setSelectedItems([{ id: 'a', type: 'object' }])
    paint()
    expect(Math.abs(ys()[0] - ys()[1])).toBeGreaterThanOrEqual(20)
    engine.setSelectedItems([])
    paint()
    expect(ys()).toEqual([150])
  })

  it('keep each label on its own line after an auto-layout', () => {
    // The second length does not fit on the line: those labels go beside it.
    for (const [from, to, length] of [['z', 'a', 6], ['a', 'z', 6], ['z', 'a', 26], ['a', 'z', 26]] as const) {
      const list = [wire('reads', from, to, 'r'.repeat(length)), wire('writes', from, to, 'w'.repeat(length))]
      const objects = [shape(from, 100, 100), shape(to, 440, 100)]
      const { labelPlacements } = measureLaidOut(
        new Map(objects.map((o) => [o.id, { ...o.position, ...o.size }])),
        list.map(({ id, fromId, toId }) => ({ id, fromId: fromId!, toId: toId!, real: true })),
        new Map(list.map((c) => [c.id, { label: c.label! }])),
      )
      const { engine } = engineWith(objects, list.map((c) => {
        const { t, offset } = labelPlacements.get(c.id)!
        return { ...c, labelPosition: t, labelOffset: offset }
      }))
      const drawn = engine.getExportConnectionGeometries()
      for (const own of drawn) {
        const other = drawn.find((g) => g.id !== own.id)!
        // What is stored counts too, not only what the canvas makes of it: the 3D view reads it.
        for (const y of [own.labelAt!.y, own.fromEdge.y + labelPlacements.get(own.id)!.offset]) {
          const [toOwn, toOther] = [own, other].map((g) => Math.abs(y - g.fromEdge.y))
          expect(toOwn, `${own.id}, ${from} to ${to}, ${length} letters`).toBeLessThan(toOther)
        }
      }
    }
  })
})

describe('connection labels', () => {
  it.each(builtinThemes.map(t => [t.plugin.meta.id, t] as const))(
    'wraps detailed labels between close neighbours in %s without changing the stored model', (_id, theme) => {
      enableIllustrations()
      const objects = [shape('a', 100, 100), shape('b', 370, 100), shape('c', 640, 100)]
      const words = 'Reads the data and writes the audit log'
      const stored = { labelPosition: 0.5, labelOffset: 0, properties: { protocol: 'HTTPS' } }
      const links = [wire('one', 'a', 'b', words, stored), wire('two', 'b', 'c', words, stored)]
      const { engine, paint, inside } = engineWith(objects, links)
      engine.setShowScenery(false)
      for (const skin of [theme.light, theme.dark]) {
        engine.setSkin(skin)
        const frames = paint()
        const boxes = links.map(c => engine.getConnectionLabelBounds(c.id)!)
        expect(overlap(boxes[0], boxes[1])).toBe(false)
        for (const [i, g] of engine.getExportConnectionGeometries().entries()) {
          expect(g.labelLayout!.lines.length).toBeGreaterThan(1)
          expect(g.labelLayout!.lines.join(' ')).toBe(words)
          for (const row of g.labelLayout!.lines) {
            expect(frames.some(op => op.op === 'fillText' && op.args[0] === row)).toBe(true)
          }
          for (const obj of objects) expect(overlap(boxes[i], { ...obj.position, ...obj.size })).toBe(false)
          expect(g.labelAt).toEqual(middle(boxes[i]))
          expect(inside.hitTestConnectionLabel(g.labelAt!.x, g.labelAt!.y)?.id).toBe(g.id)
        }
      }
      engine.setData(objects, links, [], [], [], new Set(), true)
      expect(paint().filter(op => op.op === 'fillText' && op.args[0] === 'HTTPS')).toHaveLength(2)
      engine.setData(objects, links, [])
      expect(engine.getExportConnectionGeometries()[0].labelLayout!.lines.join(' ')).toBe(words)
      expect(links[0]).toMatchObject({ label: words, ...stored })
      engine.destroy()
    },
  )

  it('are painted after every line, so no connection crosses them out', () => {
    const { paint } = engineWith(
      [shape('a', 100, 300), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 600)],
      [wire('across', 'a', 'b'), wire('down', 'c', 'd')],
    )
    const painted = paint()
    const firstLabel = painted.findIndex((o) => o.op === 'fillText' && ['across', 'down'].includes(String(o.args[0])))
    const lastLine = painted.findLastIndex((o) => o.op === 'bezierCurveTo')
    expect(firstLabel).toBeGreaterThan(-1)
    expect(lastLine).toBeGreaterThan(-1)
    expect(firstLabel).toBeGreaterThan(lastLine)
  })

  it('slide along the line out from under a shape in the way', () => {
    const between = shape('between', 420, 100)
    const { engine } = engineWith([shape('a', 100, 100), between, shape('b', 900, 100)], [wire('pages', 'a', 'b')])
    expect(overlap(engine.getConnectionLabelBounds('pages')!, { ...between.position, ...between.size })).toBe(false)
  })

  it('are where the click finds them and where the export writes them', () => {
    const { engine, inside } = engineWith([shape('a', 100, 100), shape('b', 500, 400)], [wire('syncs', 'a', 'b')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    expect(inside.hitTestConnectionLabel(at.x, at.y)?.id).toBe('syncs')
    const exported = engine.getExportConnectionGeometries()[0].labelAt!
    expect(exported.x).toBeCloseTo(at.x)
    expect(exported.y).toBeCloseTo(at.y)
  })

  it('are not in the way of a click once zoomed out past where they are painted', () => {
    const { engine, inside, paint } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b')])
    engine.setViewport({ x: 0, y: 0, scale: 0.1 })
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    expect(paint().some((o) => o.op === 'fillText' && o.args[0] === 'syncs')).toBe(false)
    expect(inside.hitTestConnectionLabel(at.x, at.y)).toBeNull()
  })

  it('stay free to find their place after a click that only selects', () => {
    const { engine, inside, moved, selected, mouse } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    inside.onMouseUp(mouse('mouseup', at.x, at.y))
    expect(selected).toHaveBeenCalledWith('syncs')
    expect(moved).not.toHaveBeenCalled()
  })

  it('are stored where they were dropped', () => {
    const { engine, inside, moved, mouse } = engineWith([shape('a', 100, 100), shape('b', 700, 100)], [wire('syncs', 'a', 'b')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    inside.onMouseMove(mouse('mousemove', at.x + 80, at.y + 30))
    const shown = engine.getConnectionLabelBounds('syncs')!
    inside.onMouseUp(mouse('mouseup', at.x + 80, at.y + 30))
    expect(moved).toHaveBeenCalledTimes(1)
    const [id, labelPosition, labelOffset] = moved.mock.calls[0]
    expect(id).toBe('syncs')
    engine.setData([shape('a', 100, 100), shape('b', 700, 100)], [wire('syncs', 'a', 'b', 'syncs', { labelPosition, labelOffset })], [])
    const kept = engine.getConnectionLabelBounds('syncs')!
    expect(kept.x).toBeCloseTo(shown.x)
    expect(kept.y).toBeCloseTo(shown.y)
  })

  it('are kept where they were dropped when they only graze a shape', () => {
    // Its words reach 2 px into the shape beside the line.
    const near = shape('near', 420, 155, { size: { width: 200, height: 60 } })
    const { engine } = engineWith(
      [shape('a', 100, 100), near, shape('b', 900, 100)],
      [wire('syncs', 'a', 'b', 'syncs', { labelPosition: 0.35, labelOffset: 0 })],
    )
    const box = engine.getConnectionLabelBounds('syncs')!
    const dropped = middle(box)
    engine.setData(
      [shape('a', 100, 100), { ...near, position: { x: box.x + box.width - 10, y: 100 } }, shape('b', 900, 100)],
      [wire('syncs', 'a', 'b', 'syncs', { labelPosition: 0.35, labelOffset: 0 })],
      [],
    )
    const kept = middle(engine.getConnectionLabelBounds('syncs')!)
    expect(kept.x).toBeCloseTo(dropped.x)
    expect(kept.y).toBeCloseTo(dropped.y)
  })

  it('do not cover an arrowhead to get out of a crowded middle', () => {
    const { engine } = engineWith(
      [
        shape('a', 100, 100), shape('b', 100, 280),
        shape('left', -40, 200, { size: { width: 200, height: 68 } }), shape('right', 200, 200, { size: { width: 200, height: 68 } }),
      ],
      [wire('publishes', 'a', 'b')],
    )
    const tip = engine.getExportConnectionGeometries()[0].toEdge
    expect(overlap(engine.getConnectionLabelBounds('publishes')!, { x: tip.x - 7, y: tip.y - 12, width: 14, height: 12 })).toBe(false)
  })

  it('go around the labels one can see, not around a hidden one', () => {
    const cross = [shape('a', 100, 300), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 550)]
    const centre = (list: Connection[]) => middle(engineWith(cross, list).engine.getConnectionLabelBounds('down')!)
    const alone = centre([wire('down', 'c', 'd')])
    expect(centre([wire('across', 'a', 'b', 'across', { hidden: 'both' }), wire('down', 'c', 'd')])).toEqual(alone)
    expect(centre([wire('across', 'a', 'b'), wire('down', 'c', 'd')])).not.toEqual(alone)
  })

  it('go back to one and the same place when a filter is removed', () => {
    const tagged = { tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'] } as unknown as Partial<C4Object>
    const objects = [shape('a', 100, 300, tagged), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 550)]
    const list = [wire('across', 'a', 'b'), wire('down', 'c', 'd')]
    const tags = [{ tagId: 't1', name: 'T1' }] as unknown as Parameters<CanvasEngine['setData']>[4]
    const { engine, paint } = engineWith(objects, list)
    const places = () => list.map((c) => engine.getConnectionLabelBounds(c.id))
    const before = places()
    engine.setBottomTab('tags')
    engine.setTagInteractions(null, [], null, ['t1'])
    engine.setData(objects, list, [], [], tags)
    paint()
    expect(engine.getExportConnectionGeometries().map((g) => g.id)).toEqual(['down'])
    engine.setTagInteractions(null, [], null, [])
    paint()
    const after = places()
    engine.setData(objects, list, [], [], tags)
    expect(after).toEqual(before)
    expect(places()).toEqual(after)
  })

  it('stay on screen as long as any of their words do', () => {
    const label = 'a label much longer than usual'
    const { engine, paint } = engineWith(
      [shape('a', 100, 100), shape('b', 100, 600)],
      [wire('long', 'a', 'b', label, { labelPosition: 0.5, labelOffset: -40 })],
    )
    const box = engine.getConnectionLabelBounds('long')!
    expect(box.x).toBeGreaterThan(180)
    // The line is 101 px off the left edge; the end of the label is not.
    engine.setViewport({ x: -(180 + 101), y: 0, scale: 1 })
    expect(box.x + box.width).toBeGreaterThan(281)
    expect(paint().some((o) => o.op === 'fillText' && o.args[0] === label)).toBe(true)
  })

  it('leave both handles of the selected connection in view', () => {
    const { engine, paint } = engineWith(
      [shape('a', 100, 100), shape('b', 460, 100)],
      [wire('syncs', 'a', 'b', 'syncs', { labelPosition: 0.05, labelOffset: 0 })],
    )
    engine.setSelectedItems([{ id: 'syncs', type: 'connection' }])
    const { fromEdge, toEdge } = engine.getExportConnectionGeometries()[0]
    const painted = paint()
    const label = painted.findIndex((o) => o.op === 'fillText' && o.args[0] === 'syncs')
    expect(label).toBeGreaterThan(-1)
    for (const edge of [fromEdge, toEdge]) {
      expect(painted.findLastIndex((o) => o.op === 'arc' && o.args[0] === edge.x && o.args[1] === edge.y)).toBeGreaterThan(label)
    }
  })

  it('are dragged, not bent, when the connection is already selected', () => {
    const { engine, inside, mouse } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b')])
    engine.setSelectedItems([{ id: 'syncs', type: 'connection' }])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    expect(inside.isDraggingLabel).toBe(true)
    expect(inside.pendingWaypoint).toBeNull()
  })
})

describe('the number of a flow step', () => {
  const badgeOf = (objects: C4Object[], connections: Connection[]) => {
    const { engine, paint } = engineWith(objects, connections)
    const flow = {
      id: 'f', name: 'f', diagramId: 'd',
      steps: [{ id: 's', order: 1, type: 'message', title: 's', connectionId: connections[0].id, fromObjectId: 'a', toObjectId: 'b' }],
    } as unknown as Flow
    engine.setData(objects, connections, [], [flow])
    engine.setFlowEditMode(false)
    engine.setFlowState('f', 0)
    const painted = paint()
    const index = painted.findIndex((o) => o.op === 'arc' && o.args[2] === 10 && o.fill === defaultSkin.flow.message)
    expect(index).toBeGreaterThan(-1)
    const [x, y] = painted[index].args as number[]
    return { engine, painted, index, box: { x: x - 10, y: y - 10, width: 20, height: 20 } }
  }

  it('is beside the label of its connection, not on its words', () => {
    const { engine, box } = badgeOf([shape('a', 100, 100), shape('b', 460, 100)], [wire('step', 'a', 'b', 'publishes spans')])
    expect(overlap(box, engine.getConnectionLabelBounds('step')!)).toBe(false)
  })

  it('finds a place where the label takes the whole line', () => {
    const { engine, box } = badgeOf([shape('a', 100, 100), shape('b', 380, 100)], [wire('step', 'a', 'b', 'publishes', { labelPosition: 0.5, labelOffset: 0 })])
    expect(overlap(box, engine.getConnectionLabelBounds('step')!)).toBe(false)
  })

  it('stays next to its own line when its label is beside it', () => {
    // A short line with its label on one side: on the other there is room at once,
    // and another connection farther out.
    const objects = [shape('a', 300, 100), shape('b', 300, 270), shape('c', 150, 0), shape('d', 150, 500)]
    for (const labelOffset of [40, -40]) {
      const { engine, box } = badgeOf(objects, [
        wire('step', 'a', 'b', 'publishes every event', { labelPosition: 0.5, labelOffset }), wire('other', 'c', 'd', ''),
      ])
      expect(overlap(box, engine.getConnectionLabelBounds('step')!)).toBe(false)
      expect(Math.abs(middle(box).x - 380), `label at ${labelOffset}`).toBeLessThanOrEqual(15)
    }
  })

  it('is painted after the label of every connection', () => {
    const { painted, index } = badgeOf(
      [shape('a', 100, 300), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 600)],
      [wire('across', 'a', 'b'), wire('down', 'c', 'd')],
    )
    expect(index).toBeGreaterThan(painted.findLastIndex((o) => o.op === 'fillText' && ['across', 'down'].includes(String(o.args[0]))))
  })
})

function enableIllustrations() {
  vi.stubGlobal('Path2D', class {
    readonly d: string
    constructor(d = '') { this.d = d }
    curve = false
    rect() {}
    roundRect() {}
    ellipse() {}
    moveTo() {}
    lineTo() {}
    bezierCurveTo() { this.curve = true }
    quadraticCurveTo() {}
    closePath() {}
  })
}

describe('the diagram action in a shape corner', () => {
  it.each([false, true])('reserves the link target beside the MapleSpire type (compact %s)', (compact) => {
    enableIllustrations()
    const obj = shape('Search', 100, 100, {
      type: 'component', size: { width: 130, height: 110 },
      links: [{ url: 'https://example.org', label: 'Docs' }],
    })
    const { engine, paint } = engineWith([obj], [])
    engine.setShowScenery(false)
    engine.setSkin(builtinThemes.find(t => t.light.id === 'maplespire')!.light)
    engine.setData([obj], [], [], [], [], new Set([obj.id]), compact)
    const ops = paint()
    // The type is drawn in card coordinates. The count is in world coordinates,
    // 16 units after the start of the link icon.
    const type = ops.find(op => op.op === 'fillText' && op.args.length === 4 && op.args[0] !== obj.name)!
    const count = ops.find(op => op.op === 'fillText' && op.args[0] === '1')!
    expect(type.args[3]).toBeGreaterThan(0)
    expect(obj.position.x + Number(type.args[1]) + Number(type.args[3])).toBeLessThan(Number(count.args[1]) - 16)
    engine.destroy()
  })

  it('gives the Neon City corner to the link instead of painting over the decorative number', () => {
    enableIllustrations()
    const obj = shape('Web', 100, 100, { size: { width: 160, height: 120 } })
    const { engine, paint } = engineWith([obj], [])
    engine.setShowScenery(false)
    engine.setSkin(cyberpunkSkin)
    const words = () => paint().filter(op => op.op === 'fillText').map(op => op.args[0])
    expect(words()).toContain('01')
    engine.setData([{ ...obj, links: [{ url: 'https://example.org', label: 'Docs' }] }], [])
    const linked = words()
    expect(linked).toContain('1')
    expect(linked).not.toContain('01')
    engine.destroy()
  })

  it('identifies the link count in an expanded shape with the same chain icon', () => {
    enableIllustrations()
    const host = shape('host', 600, 200, { links: [{ url: 'https://example.org', label: 'Docs' }] })
    const child = shape('child', 150, 200)
    const wrapper: Group = {
      id: 'boundary', name: 'Host', parentObjectId: host.id, objectIds: [child.id], color: '#abcdef',
      tagAssignments: {}, tagOrder: [],
    }
    const { engine, paint } = engineWith([host, child], [])
    engine.setShowScenery(false)
    const state = engine as unknown as { renderLinkIcon: (...args: unknown[]) => void }
    const link = vi.spyOn(state, 'renderLinkIcon')
    engine.setData([host, child], [], [wrapper])
    const bounds = engine.getGroupBounds(wrapper)!
    paint()
    expect(link).toHaveBeenCalledWith(expect.anything(), bounds.x + bounds.width - 44, bounds.y + 14, 10, expect.any(String))
    engine.destroy()
  })

  it.each([
    ['studio', 17, 17],
    ['cyberpunk', 15, 26],
    ['eightbit', 32, 19],
    ['graffiti', 14, 14],
    ['maplespire', 115, 24.5],
  ] as const)('keeps the %s link and count clear of the frame, logo and diagram action', (id, left, top) => {
    enableIllustrations()
    const obj = shape('Storage', 100, 100, {
      type: 'store', scope: 'external',
      links: [{ url: 'https://example.com', label: 'One' }, { url: 'https://example.org', label: 'Two' }],
      icon: 'DB', iconAssignment: { displayName: 'DB', source: 'generic', mode: 'explicit' },
    })
    const { engine, paint, inside, mouse } = engineWith([obj], [])
    engine.setShowScenery(false)
    engine.setSkin(builtinThemes.find(t => t.light.id === id)!.dark)
    engine.setRelatedDiagramObjectIds(new Set([obj.id]))
    const state = engine as unknown as {
      renderLinkIcon: (...args: unknown[]) => void
      renderExpandIcon: (...args: unknown[]) => void
      linkIndicatorClickedId: string | null
      isClickOnLinkIndicator: (o: C4Object, x: number, y: number) => boolean
    }
    const link = vi.spyOn(state, 'renderLinkIcon')
    const open = vi.spyOn(state, 'renderExpandIcon')
    const x = 100 + left
    const y = 100 + top
    inside.onMouseMove(mouse('mousemove', x, y))
    const ops = paint()
    expect(link.mock.calls[0]?.slice(1, 4)).toEqual([x, y, 10])
    expect(ops.find(op => op.op === 'fillText' && op.args[0] === '2')?.args.slice(1, 3)).toEqual([x + 10, y])
    expect(state.isClickOnLinkIndicator(obj, x + 14, y)).toBe(true)
    const [, ax, ay] = open.mock.calls[0]
    expect(state.isClickOnLinkIndicator(obj, Number(ax), Number(ay))).toBe(false)
    if (id === 'maplespire') expect(state.isClickOnLinkIndicator(obj, 124, 124)).toBe(false)
    inside.onMouseDown(mouse('mousedown', x, y))
    expect(state.linkIndicatorClickedId).toBe(obj.id)
    engine.destroy()
  })

  it.each([
    ['studio', 17, 17],
    ['cyberpunk', 15, 26],
    ['eightbit', 32, 19],
    ['maplespire', 16, 24.5],
  ] as const)('clears the %s frame and keeps the click target on the icon', (id, right, top) => {
    enableIllustrations()
    const obj = shape('external', 100, 100, { type: 'system', scope: 'external' })
    const { engine, paint, inside, mouse } = engineWith([obj], [])
    engine.setShowScenery(false)
    engine.setSkin(builtinThemes.find(t => t.light.id === id)!.dark)
    const state = engine as unknown as {
      renderExpandIcon: (...args: unknown[]) => void
      renderPlusIcon: (...args: unknown[]) => void
      callbacks: { onExpandClick: (...args: unknown[]) => void }
    }
    const expand = vi.spyOn(state, 'renderExpandIcon')
    const plus = vi.spyOn(state, 'renderPlusIcon')
    const click = vi.spyOn(state.callbacks, 'onExpandClick')
    const x = 260 - right
    const y = 100 + top
    inside.onMouseMove(mouse('mousemove', x, y))
    paint()
    expect(plus.mock.calls[0]?.slice(1, 4)).toEqual([x, y, 10])
    engine.setRelatedDiagramObjectIds(new Set([obj.id]))
    paint()
    expect(expand.mock.calls[0]?.slice(1, 4)).toEqual([x, y, 10])
    inside.onMouseDown(mouse('mousedown', x, y + 4))
    expect(click).toHaveBeenCalledWith(obj.id, expect.any(Number), expect.any(Number))
    engine.destroy()
  })
})

describe('application colours', () => {
  it.each(builtinThemes)('keeps the plate, lettering and accents when only the role changes in $light.name', (theme) => {
    enableIllustrations()
    const { engine, paint } = engineWith([], [])
    engine.setShowScenery(false)
    const pin = selectGenericShapeIcon({}, { name: 'Web', iconLightPath: 'maplespire:theme-icon/c4/web' })
    const appearance = (name: string) => {
      // Pin the same symbol so any other paint difference comes from the card.
      const obj = shape('app', 100, 100, { name, ...pin, size: { width: 200, height: 150 } })
      engine.setData([obj], [], [], [], [], new Set(), true)
      const colors = paint().filter(({ op }) => ['fill', 'stroke', 'fillText'].includes(op))
        .map(({ op, fill, stroke }) => op === 'stroke' ? stroke : fill)
      const title = engine.getObjectTextBounds(obj.id)!.title
      expect(colors.length).toBeGreaterThan(2)
      return { colors, fontSize: title.fontSize }
    }
    try {
      for (const skin of [theme.light, theme.dark]) {
        engine.setSkin(skin)
        const web = appearance('Web')
        for (const name of ['API', 'Mobile', 'Worker', 'Gateway']) {
          expect(appearance(name), skin.appearance + ' ' + name).toEqual(web)
        }
      }
    } finally {
      engine.destroy()
    }
  })
})

describe('the text of a shape', () => {
  it.each([cyberpunkSkin, cyberpunkSkinLight])('marks the hub with three lights without changing type colours in $appearance Neon City', (skin) => {
    enableIllustrations()
    const objects = [shape('API', 100, 100), shape('Orders', 400, 100), shape('App', 700, 100), shape('Web', 400, 400)]
    const links = [wire('a', 'API', 'Orders'), wire('b', 'Orders', 'App'), wire('c', 'Web', 'Orders')]
    const { engine, paint } = engineWith(objects, links)
    engine.setShowScenery(false)
    engine.setSkin(skin)
    const lights = () => paint().filter(op => op.op === 'fill' && op.fill === neonColors.yellow)
    const title = (name: string) => paint().find(op => op.op === 'fillText' && op.args[0] === name)?.fill
    const night = skin.appearance === 'dark'
    const ink = night ? '#f4fbff' : '#181737'
    try {
      expect(lights()).toHaveLength(3)
      expect(title('API')).toBe(ink)
      expect(title('Orders')).toBe(ink)
      const strokes = new Set(paint().filter(op => op.op === 'stroke').map(op => op.stroke))
      expect(strokes).toContain(night ? '#4cf6ff' : '#13649e')
      expect(strokes).not.toContain(night ? '#ff6cc5' : '#b21069')
      engine.setData(objects, links, [], [], [], new Set(), true)
      expect(title('ORDERS')).toBe(ink)
      expect(lights()).toHaveLength(3)
      engine.setData(objects, links.slice(0, 2), [])
      expect(lights()).toHaveLength(0)
      expect(title('Orders')).toBe(ink)
    } finally {
      engine.destroy()
    }
  })

  it('keeps both lines of its description in a theme with tall titles', () => {
    const { engine, paint } = engineWith([shape('API', 100, 100, { shortDescription: 'Stores the orders placed by customers' })], [])
    engine.setSkin(cyberpunkSkin)
    const words = paint().filter((o) => o.op === 'fillText').map((o) => String(o.args[0]))
    expect(words).toEqual(expect.arrayContaining(['Stores the orders placed', 'by customers']))
  })

  it('fits two lines below an illustrated title in a compact shape', () => {
    enableIllustrations()
    const object = shape('API', 100, 100, { shortDescription: 'Stores the orders placed by customers' })
    const { engine, paint } = engineWith([object], [])
    engine.setShowScenery(false)
    engine.setSkin(cyberpunkSkin)
    const words = paint().filter((o) => o.op === 'fillText').map((o) => String(o.args[0]))
    expect(words).toEqual(expect.arrayContaining(['Stores the orders placed', 'by customers']))
    const { title, description } = engine.getObjectTextBounds('API')!
    expect(title.y + title.height).toBeLessThanOrEqual(description!.y)
    expect(description!.y + description!.height).toBeLessThan(180)
    engine.destroy()
  })

  it('excludes the title from Neon City scan lines', () => {
    // A recording context has no native paths. Enable the same decorated
    // card hook as in the browser while recording the actual clipping operations.
    enableIllustrations()
    const { engine, paint } = engineWith([shape('Sends notifications', 100, 100)], [])
    engine.setShowScenery(false)
    engine.setConnectionAnimationsEnabled(false)
    engine.setSkin(cyberpunkSkin)
    const painted = paint()
    const title = painted.find((o) => o.op === 'fillText' && o.args[0] === 'Sends notifications')!
    const clip = painted.findIndex((o) => o.op === 'clip' && o.args[0] === 'evenodd')
    expect(clip).toBeGreaterThan(-1)
    // The last rectangle before that clip is the hole: the title is inside it.
    const [x, y, w, h] = painted.slice(0, clip).findLast((o) => o.op === 'rect')!.args as number[]
    const [, cx, top] = title.args as [string, number, number]
    const half = ('Sends notifications'.length * 6) / 2
    expect(x).toBeLessThanOrEqual(cx - half)
    expect(x + w).toBeGreaterThanOrEqual(cx + half)
    expect(y).toBeLessThanOrEqual(top)
    expect(y + h).toBeGreaterThan(top + 8)
    engine.destroy()
  })
})

describe('the colours of a connection', () => {
  const pair = [shape('a', 100, 100), shape('b', 500, 100)]

  it('are the same on the line and on its arrowhead', () => {
    const { paint } = engineWith(pair, [wire('syncs', 'a', 'b', '')])
    const painted = paint()
    expect(painted.some((o) => o.op === 'stroke' && o.stroke === defaultSkin.connections.normal)).toBe(true)
    expect(painted.some((o) => o.op === 'fill' && o.fill === defaultSkin.connections.normal)).toBe(true)
  })

  it('keeps the source type on the Neon City cable, arrow and label when an app is renamed', () => {
    enableIllustrations()
    const { engine, paint } = engineWith([], [])
    engine.setShowScenery(false)
    engine.setConnectionAnimationsEnabled(false)
    engine.setSkin(cyberpunkSkin)
    try {
      for (const name of ['API', 'Worker', 'Web']) {
        engine.setData([shape('a', 100, 100, { name }), shape('b', 500, 100, { type: 'store' })],
          [wire('events', 'a', 'b', 'AMQP')], [])
        const painted = paint()
        const label = painted.find((o) => o.op === 'fillText' && o.args[0] === 'AMQP')!
        expect(label.fill).toBe('#4cf6ff')
        // The decorated cable and arrow are cached Path2D objects.
        const curve = painted.find(o => o.op === 'stroke' && (o.args[0] as { curve?: boolean })?.curve)
        expect(curve?.stroke).toBe(label.fill)
        const arrow = painted.find(o => o.op === 'fill' && (o.args[0] as { d?: string })?.d?.startsWith('M-1 0L-14'))
        expect(arrow?.fill).toBe(label.fill)
      }
    } finally {
      engine.destroy()
    }
  })

  it('show a selected connection in a theme with its own double line', () => {
    const { engine, paint } = engineWith(pair, [wire('syncs', 'a', 'b', '')])
    engine.setSkin(cyberpunkSkin)
    const { highlight, doubleOuterColor, doubleInnerColor } = cyberpunkSkin.connections
    const strokes = () => new Set(paint().filter((o) => o.op === 'stroke').map((o) => o.stroke))
    const inner = doubleInnerColor ?? cyberpunkSkin.renderStyle.doubleStroke?.innerColor
    expect(doubleOuterColor ?? cyberpunkSkin.renderStyle.doubleStroke?.outerColor).toBeTruthy()
    expect(strokes()).toContain(inner)
    engine.setSelectedItems([{ id: 'syncs', type: 'connection' }])
    const selected = strokes()
    expect(selected).toContain(highlight)
    expect(selected).not.toContain(inner)
  })

  it('leave gaps in a dashed pixel line and none in a solid one', () => {
    const blocks = (type: Connection['type']) => {
      const { engine, paint } = engineWith(pair, [wire('syncs', 'a', 'b', '', { type })])
      engine.setSkin(eightBitSkin)
      return paint().filter((o) => o.op === 'fillRect' && o.fill === eightBitSkin.connections.normal).length
    }
    expect(blocks('dashed')).toBeGreaterThan(blocks('solid') + 5)
  })
})

describe('the places of the labels', () => {
  const CELL = 260
  /** Rows of shapes whose lines cross, run side by side and leave little room. */
  const crowd = () => {
    const objects = Array.from({ length: 16 }, (_, i) => shape(`s${String(i).padStart(2, '0')}`, (i % 4) * CELL, Math.floor(i / 4) * 170))
    const at = (row: number, column: number) => objects[row * 4 + column].id
    const connections: Connection[] = []
    for (let row = 0; row < 3; row++) {
      for (let column = 0; column < 3; column++) {
        const n = `${row}${column}`
        connections.push(
          wire(`d${n}`, at(row, column), at(row + 1, column + 1), `sends orders ${n}`),
          wire(`u${n}`, at(row + 1, column), at(row, column + 1), `reads stock ${n}`),
          wire(`v${n}`, at(row, column), at(row + 1, column), `calls ${n}`, column === 1 ? { labelPosition: 0.5, labelOffset: 12 } : {}),
          wire(`w${n}`, at(row + 1, column), at(row, column), `answers ${n}`),
          wire(`x${n}`, at(row, column), at(row, column + 1), 'a label wider than its line'),
        )
      }
    }
    return { objects, connections }
  }
  const places = (engine: CanvasEngine, connections: Connection[]) =>
    Object.fromEntries(connections.map(({ id }) => {
      const box = engine.getConnectionLabelBounds(id)
      return [id, box && [box.x, box.y, box.width].map((v) => Math.round(v * 100) / 100)]
    }).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)))

  it('are the same for two people, whatever order the diagram reached them in', () => {
    const { objects, connections } = crowd()
    // The one who saw the connections arrive has them in that order, the one who
    // opens the diagram has them by id.
    const opened = engineWith(objects, connections)
    const live = engineWith([...objects].reverse(), [...connections].reverse())
    expect(places(live.engine, connections)).toEqual(places(opened.engine, connections))
    const shuffled = connections.map((c, i) => ({ c, at: (i * 17) % connections.length })).sort((a, b) => a.at - b.at).map(({ c }) => c)
    expect(places(engineWith(objects, shuffled).engine, connections)).toEqual(places(opened.engine, connections))
  })

  it('are looked for again only where something changed', () => {
    const { objects, connections } = crowd()
    const { engine, paint } = engineWith(objects, connections)
    paint()
    const before = places(engine, connections)
    const looked = [vi.spyOn(LabelPlacer.prototype, 'place'), vi.spyOn(LabelPlacer.prototype, 'placeStored')]
    const count = () => looked.reduce((sum, s) => sum + s.mock.calls.length, 0)

    engine.setData(objects.map((o, i) => (i === 5 ? { ...o, name: 'renamed' } : { ...o })), connections.map((c) => ({ ...c })), [])
    paint()
    expect(places(engine, connections)).toEqual(before)
    expect(count()).toBe(0)

    // The last shape of the last row: most of the diagram is out of its reach.
    const last = objects.length - 1
    engine.setData(objects.map((o, i) => (i === last ? { ...o, position: { x: o.position.x + 30, y: o.position.y + 20 } } : o)), connections, [])
    paint()
    expect(count()).toBeGreaterThan(0)
    expect(count()).toBeLessThan(connections.length / 2)
    looked.forEach((s) => s.mockRestore())
  })

  it('are those of a freshly opened diagram after any series of changes', () => {
    let seed = 11
    const random = (n: number) => {
      seed = (seed * 16807) % 2147483647
      return seed % n
    }
    let { objects, connections } = crowd()
    const { engine, paint } = engineWith(objects, connections)
    for (let round = 0; round < 80; round++) {
      const o = random(objects.length)
      const c = random(connections.length)
      const change = random(8)
      if (change === 0) objects = objects.map((v, i) => (i === o ? { ...v, position: { x: v.position.x + random(120) - 60, y: v.position.y + random(120) - 60 } } : v))
      if (change === 1) objects = objects.map((v, i) => (i === o ? { ...v, size: { width: 120 + random(80), height: 80 + random(60) } } : v))
      if (change === 2) connections = connections.map((v, i) => (i === c ? { ...v, label: random(4) === 0 ? '' : 'x'.repeat(1 + random(30)) } : v))
      if (change === 3) connections = connections.map((v, i) => (i === c ? { ...v, labelPosition: random(10) / 10, labelOffset: random(80) - 40 } : v))
      if (change === 4) connections = connections.map((v, i) => (i === c ? { ...v, labelPosition: undefined, labelOffset: undefined } : v))
      if (change === 5 && connections.length > 20) connections = connections.filter((_, i) => i !== c)
      if (change === 6) connections = [...connections, wire(`n${round}`, objects[o].id, objects[(o + 5) % objects.length].id, `new ${round}`)]
      if (change === 7) connections = connections.map((v, i) => (i === c ? { ...v, hidden: v.hidden ? undefined : 'both' } as Connection : v))
      engine.setData(objects, connections, [])
      if (round % 3 === 0) {
        engine.setSelectedItems(random(2) ? [{ id: objects[o].id, type: 'object' }] : [])
        paint()
        engine.setSelectedItems([])
      }
      paint()
      expect(places(engine, connections), `after change ${round} (${change})`).toEqual(places(engineWith(objects, connections).engine, connections))
    }
  })

  const beside = { shape: 'straight', labelPosition: 0.5, labelOffset: 25 } as Partial<Connection>
  /** A line going down, and a shape whose edge is 2 px into the words beside it. */
  const grazed = (shift = 0) => [
    shape('a', 300, 100), shape('b', 300 + shift, 500), shape('near', 200, 320, { size: { width: 142, height: 60 } }),
  ]
  const fromLine = (engine: CanvasEngine) => {
    const [{ segments }] = engine.getExportConnectionGeometries()
    return middle(engine.getConnectionLabelBounds('syncs')!).x - (segments[0].x0 + segments[0].x1) / 2
  }

  it('do not change for a label dropped by hand while an end of its line moves', () => {
    // Farther left, the shape would cover more than a fifth of the words.
    for (let shift = -6; shift <= 20; shift += 2) {
      const { engine } = engineWith(grazed(shift), [wire('syncs', 'a', 'b', 'syncs', beside)])
      expect(fromLine(engine), `shape moved by ${shift}`).toBeLessThan(-20)
    }
  })

  it('do not change for a label dropped by hand when its letters are a little wider', () => {
    for (const width of [5.9, 6, 6.01, 6.2, 7]) {
      letter = width
      const { engine } = engineWith(grazed(), [wire('syncs', 'a', 'b', 'syncs', beside)])
      expect(fromLine(engine), `letters of ${width} px`).toBeLessThan(-20)
    }
  })

  it('are not under a label dropped on them', () => {
    const cross = [shape('a', 100, 300), shape('b', 900, 300), shape('c', 500, 50), shape('d', 500, 550)]
    // Which one gives way depends on the ids, never the result.
    for (const [short, long] of [['1', '2'], ['2', '1']]) {
      const { engine } = engineWith(cross, [
        wire(short, 'c', 'd', 'ok', { labelPosition: 0.5, labelOffset: 0 }),
        wire(long, 'a', 'b', 'sends the whole invoice archive every night', { labelPosition: 0.5, labelOffset: 0 }),
      ])
      const words = engine.getConnectionLabelBounds(short)!
      const over = engine.getConnectionLabelBounds(long)!
      const w = Math.min(words.x + words.width - 8, over.x + over.width) - Math.max(words.x + 8, over.x)
      const h = Math.min(words.y + words.height - 4, over.y + over.height) - Math.max(words.y + 4, over.y)
      const hidden = Math.max(0, w) * Math.max(0, h) / ((words.width - 16) * (words.height - 8))
      expect(hidden, `"ok" is connection ${short}`).toBeLessThanOrEqual(0.2)
    }
  })

  const tags = [{ tagId: 't1', name: 'T1' }] as unknown as Parameters<CanvasEngine['setData']>[4]
  it('ignore a shape a filter hides, and go around it once it is back', () => {
    const between = shape('between', 420, 100, { tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'] } as unknown as Partial<C4Object>)
    const objects = [shape('a', 100, 100), between, shape('b', 900, 100)]
    const list = [wire('pages', 'a', 'b')]
    const alone = middle(engineWith([objects[0], objects[2]], list).engine.getConnectionLabelBounds('pages')!)
    const { engine, paint } = engineWith(objects, list)
    engine.setData(objects, list, [], [], tags)
    engine.setBottomTab('tags')
    paint()
    const around = middle(engine.getConnectionLabelBounds('pages')!)
    expect(around).not.toEqual(alone)
    engine.setTagInteractions(null, [], null, ['t1'])
    paint()
    expect(middle(engine.getConnectionLabelBounds('pages')!)).toEqual(alone)
    engine.setData([...objects], list, [], [], tags)
    expect(middle(engine.getConnectionLabelBounds('pages')!)).toEqual(alone)
    engine.setTagInteractions(null, [], null, [])
    paint()
    expect(middle(engine.getConnectionLabelBounds('pages')!)).toEqual(around)
  })

  it('ignore a shape as soon as someone else gives it a tag that is hidden', () => {
    const between = shape('between', 420, 100)
    const objects = [shape('a', 100, 100), between, shape('b', 900, 100)]
    const list = [wire('pages', 'a', 'b')]
    const { engine, paint } = engineWith(objects, list)
    engine.setData(objects, list, [], [], tags)
    engine.setBottomTab('tags')
    engine.setTagInteractions(null, [], null, ['t1'])
    paint()
    const alone = middle(engineWith([objects[0], objects[2]], list).engine.getConnectionLabelBounds('pages')!)
    expect(middle(engine.getConnectionLabelBounds('pages')!)).not.toEqual(alone)
    const tagged = { ...between, tagAssignments: { t1: { tagId: 't1' } }, tagOrder: ['t1'] } as unknown as C4Object
    engine.setData([objects[0], tagged, objects[2]], list, [], [], tags)
    expect(middle(engine.getConnectionLabelBounds('pages')!)).toEqual(alone)
  })

  it('make way for a shape under the far end of a wide label beside its line', () => {
    const ends = [shape('a', 300, 100), shape('b', 300, 500)]
    const list = [wire('wide', 'a', 'b', 'x'.repeat(40), { shape: 'straight', labelPosition: 0.5, labelOffset: 40 } as Partial<Connection>)]
    const { engine } = engineWith(ends, list)
    const { x, y } = engine.getConnectionLabelBounds('wide')!
    const farEnd = Math.abs(x - 380) > 200 ? x : x + 256 - 80
    const all = [...ends, shape('far', farEnd, y - 30, { size: { width: 80, height: 80 } })]
    engine.setData(all, list, [])
    expect(engine.getConnectionLabelBounds('wide')).toEqual(engineWith(all, list).engine.getConnectionLabelBounds('wide'))
    expect(engine.getConnectionLabelBounds('wide')).not.toMatchObject({ x, y })
  })

  it('follow a group that gets wider', () => {
    const inner = { ...shape('inner', 100, 100), size: { width: 4, height: 4 } }
    const group = { id: 'g', parentObjectId: 'host', name: '', type: 'App', color: '#EFEDE9', objectIds: ['inner'], tagAssignments: {}, tagOrder: [] } as unknown as Group
    const list = [wire('1', 'g', 'b', 'reads'), wire('2', 'b', 'g', 'answers')]
    let wider = 0
    for (let x = 340; x < 500; x += 4) {
      const objects = [inner, shape('between', x, 60, { size: { width: 60, height: 60 } }), shape('b', 700, 60)]
      const { engine } = engineWith(objects, list)
      engine.setData(objects, list, [group])
      places(engine, list)
      const { width } = engine.getGroupBoundsById('g')!
      engine.setCanNavigateUp(true)
      wider = engine.getGroupBoundsById('g')!.width - width
      const opened = engineWith(objects, list).engine
      opened.setCanNavigateUp(true)
      opened.setData(objects, list, [group])
      expect(places(engine, list), `shape at ${x}`).toEqual(places(opened, list))
    }
    expect(wider).toBeGreaterThan(0)
  })

  it('stay the same when a selection shows a hidden connection across them', () => {
    const cross = [shape('a', 100, 300), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 550)]
    const { engine, paint } = engineWith(cross, [wire('1 across', 'a', 'b', 'across', { hidden: 'both' }), wire('2 down', 'c', 'd')])
    const before = engine.getConnectionLabelBounds('2 down')
    engine.setSelectedItems([{ id: 'a', type: 'object' }])
    paint()
    expect(engine.getExportConnectionGeometries()).toHaveLength(2)
    expect(engine.getConnectionLabelBounds('2 down')).toEqual(before)
  })

  it('stay the same when the arrowhead of a hidden connection shows up on them', () => {
    // It points at the shape right under the label.
    const objects = [shape('a', 100, 300), shape('b', 700, 300), shape('c', 400, 50), shape('d', 400, 362)]
    const { engine, paint } = engineWith(objects, [wire('1 down', 'c', 'd', '', { hidden: 'both' }), wire('2 across', 'a', 'b', 'across')])
    const before = engine.getConnectionLabelBounds('2 across')!
    engine.setSelectedItems([{ id: 'c', type: 'object' }])
    paint()
    const { toEdge } = engine.getExportConnectionGeometries().find(({ id }) => id === '1 down')!
    expect(overlap(before, { x: toEdge.x - 7, y: toEdge.y - 12, width: 14, height: 12 })).toBe(true)
    expect(engine.getConnectionLabelBounds('2 across')).toEqual(before)
  })

  it.each([
    ['the font of the theme arrives', (inside: Internals) => inside.onFontsLoaded()],
    ['the theme changes', (_inside: Internals, engine: CanvasEngine) => engine.setSkin(eightBitSkin)],
  ])('leave room for the letters as they are once %s', (_name, happens) => {
    const { engine, inside } = engineWith([shape('a', 100, 100), shape('b', 700, 100)], [wire('syncs', 'a', 'b', 'publishes')])
    expect(engine.getConnectionLabelBounds('syncs')!.width).toBe(9 * 6 + 16)
    letter = 10
    happens(inside, engine)
    expect(engine.getConnectionLabelBounds('syncs')!.width).toBe(9 * 10 + 16)
  })
})

describe('a label let go', () => {
  /** Drags a label with the pointer; where it was shown before the button came up, and where it is once stored. */
  function drop(objects: C4Object[], list: Connection[], id: string, to: { x: number; y: number }) {
    const { engine, inside, moved, mouse } = engineWith(objects, list)
    const at = middle(engine.getConnectionLabelBounds(id)!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    inside.onMouseMove(mouse('mousemove', to.x, to.y))
    const shown = middle(engine.getConnectionLabelBounds(id)!)
    inside.onMouseUp(mouse('mouseup', to.x, to.y))
    if (!moved.mock.lastCall) return null
    const [, labelPosition, labelOffset] = moved.mock.lastCall
    const before = new Map(list.map((c) => [c.id, engine.getConnectionLabelBounds(c.id)!]))
    const next = list.map((c) => (c.id === id ? { ...c, labelPosition, labelOffset } : c))
    engine.setData(objects, next, [])
    return { engine, before, next, shown, stored: middle(engine.getConnectionLabelBounds(id)!) }
  }
  const apart = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y)
  type Rect = { x: number; y: number; width: number; height: number }
  /** The part of the words of a label that is under a box. */
  const hidden = (label: Rect, box: Rect) => {
    const [x, y, width, height] = [label.x + 8, label.y + 4, label.width - 16, label.height - 8]
    const w = Math.min(x + width, box.x + box.width) - Math.max(x, box.x)
    const h = Math.min(y + height, box.y + box.height) - Math.max(y, box.y)
    return (Math.max(0, w) * Math.max(0, h)) / (width * height)
  }

  it('on another one put by hand stays where it was shown, next to the pointer, and so does the other', () => {
    const cross = [shape('a', 100, 300), shape('b', 900, 300), shape('c', 500, 50), shape('d', 500, 550)]
    for (const [still, dragged] of [['1', '2'], ['2', '1']]) {
      const list = [
        wire(still, 'c', 'd', 'publishes events', { labelPosition: 0.5, labelOffset: 0 }),
        wire(dragged, 'a', 'b', 'reads the orders', { labelPosition: 0.2, labelOffset: 0 }),
      ]
      const crossing = middle(engineWith(cross, list).engine.getConnectionLabelBounds(still)!)
      for (const [dx, dy] of [[0, 0], [17, 12], [-30, 8], [5, -14], [60, 0]]) {
        const to = { x: crossing.x + dx, y: crossing.y + dy }
        const { engine, shown, stored } = drop(cross, list, dragged, to)!
        const where = `connection ${dragged}, let go at ${dx}, ${dy}`
        expect(apart(stored, shown), where).toBeLessThan(0.5)
        expect(apart(shown, to), where).toBeLessThan(30)
        expect(apart(middle(engine.getConnectionLabelBounds(still)!), crossing), where).toBeLessThan(0.5)
        const [one, other] = [engine.getConnectionLabelBounds(still)!, engine.getConnectionLabelBounds(dragged)!]
        expect(Math.max(hidden(one, other), hidden(other, one)), where).toBeLessThanOrEqual(0.2)
      }
    }
  })

  it('near one that a shape already hides a little does not push it away', () => {
    for (const [still, dragged] of [['1', '2'], ['2', '1']]) {
      for (let to = 503; to <= 737; to += 3) {
        const objects = [shape('a', 60, 300), shape('b', 965, 300), shape('c', 540, 40), shape('d', 540, 560), shape('low', 540, 245.4)]
        const straight = { shape: 'straight', labelOffset: 0 } as Partial<Connection>
        const list = [
          wire(still, 'c', 'd', 'publishes events', { ...straight, labelPosition: 0.5 }),
          wire(dragged, 'a', 'b', 'reads the orders', { ...straight, labelPosition: 0.15 }),
        ]
        const before = middle(engineWith(objects, list).engine.getConnectionLabelBounds(still)!)
        const dropped = drop(objects, list, dragged, { x: to, y: 350 })
        if (!dropped) continue
        const where = `connection ${dragged}, let go at ${to}`
        expect(apart(middle(dropped.engine.getConnectionLabelBounds(still)!), before), where).toBeLessThan(0.5)
        expect(apart(dropped.stored, dropped.shown), where).toBeLessThan(0.5)
      }
    }
  })

  it('on one that nobody placed stays under the pointer: the other makes way', () => {
    const cross = [shape('a', 100, 300), shape('b', 900, 300), shape('c', 500, 50), shape('d', 500, 550)]
    for (const [still, dragged] of [['1', '2'], ['2', '1']]) {
      const list = [wire(still, 'c', 'd', 'publishes events'), wire(dragged, 'a', 'b', 'reads the orders', { labelPosition: 0.2, labelOffset: 0 })]
      const to = { x: 580, y: 350 }
      const { engine, shown, stored } = drop(cross, list, dragged, to)!
      expect(apart(shown, to)).toBeLessThan(15)
      expect(apart(stored, shown)).toBeLessThan(0.5)
      expect(hidden(engine.getConnectionLabelBounds(still)!, engine.getConnectionLabelBounds(dragged)!)).toBeLessThanOrEqual(0.2)
    }
  })

  it('stays where it was shown when its connection is a hidden one that a selection shows', () => {
    const cross = [shape('a', 100, 300), shape('b', 900, 300), shape('c', 500, 50), shape('d', 500, 550)]
    const list = [wire('1', 'c', 'd', 'publishes events'), wire('2', 'a', 'b', 'reads the orders', { hidden: 'both', labelPosition: 0.2, labelOffset: 0 })]
    const { engine, inside, paint, moved, mouse } = engineWith(cross, list)
    engine.setSelectedItems([{ id: 'a', type: 'object' }])
    paint()
    const at = middle(engine.getConnectionLabelBounds('2')!)
    const other = middle(engine.getConnectionLabelBounds('1')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    inside.onMouseMove(mouse('mousemove', other.x + 5, other.y))
    const shown = middle(engine.getConnectionLabelBounds('2')!)
    inside.onMouseUp(mouse('mouseup', other.x + 5, other.y))
    const [, labelPosition, labelOffset] = moved.mock.lastCall!
    engine.setData(cross, [list[0], { ...list[1], labelPosition, labelOffset }], [])
    paint()
    expect(apart(middle(engine.getConnectionLabelBounds('2')!), shown)).toBeLessThan(0.5)
  })

  it('goes on its line when it is let go near it, even one it hides', () => {
    const { shown, stored } = drop([shape('a', 300, 100), shape('b', 300, 260)], [wire('1', 'a', 'b', 'reads the orders')], '1', { x: 384, y: 230 })!
    expect(shown.x).toBeCloseTo(380)
    expect(stored).toEqual(shown)
  })

  it('over a shape is shown beside it before the button comes up', () => {
    const objects = [shape('a', 100, 300), shape('between', 480, 300), shape('b', 900, 300)]
    const list = [wire('1', 'a', 'b', 'reads the orders')]
    const { shown, stored, engine } = drop(objects, list, '1', { x: 560, y: 345 })!
    expect(stored).toEqual(shown)
    expect(hidden(engine.getConnectionLabelBounds('1')!, { x: 480, y: 300, width: 160, height: 100 })).toBeLessThanOrEqual(0.2)
  })

  it('stays where it was shown on any diagram, and moves no other one put by hand', () => {
    let seed = 5
    const int = (n: number) => { seed = (seed * 16807) % 2147483647; return Math.floor((seed / 2147483647) * n) }
    let drops = 0
    for (let board = 0; board < 25; board++) {
      const objects = Array.from({ length: 9 }, (_, i) => shape(`s${i}`, (i % 3) * 380 + int(60), Math.floor(i / 3) * 260 + int(60)))
      let list = Array.from({ length: 12 }, () => { const a = int(9); return wire(`c${int(1e9)}`, `s${a}`, `s${(a + 1 + int(4)) % 9}`, 'w'.repeat(4 + int(14))) })
      for (let i = 0; i < 8; i++) {
        const { id } = list[int(12)]
        const { engine } = engineWith(objects, list)
        const at = middle(engine.getConnectionLabelBounds(id)!)
        const done = drop(objects, list, id, { x: at.x + int(160) - 80, y: at.y + int(80) - 40 })
        if (!done) continue
        drops++
        expect(apart(done.stored, done.shown), `board ${board}, drop ${i}`).toBeLessThan(0.5)
        for (const other of list) {
          if (other.id === id || other.labelPosition === undefined) continue
          expect(apart(middle(done.engine.getConnectionLabelBounds(other.id)!), middle(done.before.get(other.id)!)), `board ${board}, drop ${i}, ${other.id}`).toBeLessThan(0.5)
        }
        list = done.next
      }
    }
    expect(drops).toBeGreaterThan(120)
  })
})

describe('a click on a label', () => {
  const pair = [shape('a', 100, 100), shape('b', 500, 100)]
  /** The label of "events", beside its line, over the line of "other". */
  const over = () => {
    const events = wire('events', 'a', 'b', 'publishes events', { labelPosition: 0.5, labelOffset: 40 })
    const ends = [shape('a', 300, 100), shape('b', 300, 400)]
    const { x } = middle(engineWith(ends, [events]).engine.getConnectionLabelBounds('events')!)
    const narrow = { size: { width: 60, height: 40 } }
    const all = engineWith(
      [...ends, shape('c', x - 30, 0, narrow), shape('d', x - 30, 600, narrow)],
      [events, wire('other', 'c', 'd', '', { shape: 'straight' })],
    )
    return { ...all, at: middle(all.engine.getConnectionLabelBounds('events')!) }
  }

  it('that shakes by a pixel or two stores nothing', () => {
    const { engine, inside, moved, mouse } = engineWith(pair, [wire('syncs', 'a', 'b')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    for (const shake of [0, 1, 2]) {
      inside.onMouseDown(mouse('mousedown', at.x + 20, at.y + 7))
      inside.onMouseMove(mouse('mousemove', at.x + 20 + shake, at.y + 7))
      expect(middle(engine.getConnectionLabelBounds('syncs')!)).toEqual(at)
      inside.onMouseUp(mouse('mouseup', at.x + 20 + shake, at.y + 7))
    }
    expect(moved).not.toHaveBeenCalled()
  })

  it.each([0.5, 2])('that shakes by 2 px of the screen stores nothing at zoom %f', (scale) => {
    const { engine, inside, moved, mouse } = engineWith(pair, [wire('syncs', 'a', 'b')])
    engine.setViewport({ x: 0, y: 0, scale })
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    const press = (dx: number) => {
      inside.onMouseDown(mouse('mousedown', at.x * scale, at.y * scale))
      inside.onMouseMove(mouse('mousemove', at.x * scale + dx, at.y * scale))
      inside.onMouseUp(mouse('mouseup', at.x * scale + dx, at.y * scale))
    }
    press(2)
    expect(moved).not.toHaveBeenCalled()
    press(20)
    expect(moved).toHaveBeenCalledTimes(1)
  })

  it('does not move one that a shape hides a little until it is dragged', () => {
    const objects = [shape('a', 300, 100), shape('b', 300, 500), shape('near', 200, 320, { size: { width: 145, height: 60 } })]
    const { engine, inside, moved, mouse } = engineWith(objects, [wire('syncs', 'a', 'b', 'syncs', { shape: 'straight', labelPosition: 0.5, labelOffset: 25 } as Partial<Connection>)])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x + 8, at.y))
    expect(middle(engine.getConnectionLabelBounds('syncs')!)).toEqual(at)
    inside.onMouseUp(mouse('mouseup', at.x + 8, at.y))
    expect(moved).not.toHaveBeenCalled()
  })

  it('leaves its room taken when it is dragged out and put back', () => {
    const objects = [shape('a', 100, 300), shape('b', 900, 300), shape('c', 500, 50), shape('d', 500, 550)]
    const list = [wire('1', 'a', 'b', 'reads the orders'), wire('2', 'c', 'd', 'publishes events', { labelPosition: 0.1, labelOffset: 0 })]
    const { engine, inside, moved, mouse } = engineWith(objects, list)
    const at = middle(engine.getConnectionLabelBounds('1')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    for (const x of [at.x + 60, at.x]) {
      inside.onMouseMove(mouse('mousemove', x, at.y))
      engine.getConnectionLabelBounds('1')
    }
    inside.onMouseUp(mouse('mouseup', at.x, at.y))
    expect(moved).not.toHaveBeenCalled()
    // The other label comes to the middle of its line, where this one is.
    const free = [list[0], wire('2', 'c', 'd', 'publishes events')]
    engine.setData(objects, free, [])
    expect(engine.getConnectionLabelBounds('2')).toEqual(engineWith(objects, free).engine.getConnectionLabelBounds('2'))
    expect(overlap(engine.getConnectionLabelBounds('1')!, engine.getConnectionLabelBounds('2')!)).toBe(false)
  })

  it('that drags it out and nearly back stores where it ends', () => {
    const { engine, inside, moved, mouse } = engineWith(pair, [wire('syncs', 'a', 'b')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    for (const x of [at.x + 60, at.x + 2]) inside.onMouseMove(mouse('mousemove', x, at.y))
    const shown = middle(engine.getConnectionLabelBounds('syncs')!)
    expect(Math.abs(shown.x - at.x - 2)).toBeLessThan(3)
    inside.onMouseUp(mouse('mouseup', at.x + 2, at.y))
    const [, labelPosition, labelOffset] = moved.mock.lastCall ?? [null, undefined, undefined]
    engine.setData(pair, [wire('syncs', 'a', 'b', 'syncs', { labelPosition, labelOffset })], [])
    expect(middle(engine.getConnectionLabelBounds('syncs')!).x).toBeCloseTo(shown.x)
  })

  it('finds the one of the selected connection when zoomed out, since it is painted', () => {
    const { engine, inside, paint } = engineWith(pair, [wire('syncs', 'a', 'b')])
    engine.setViewport({ x: 0, y: 0, scale: 0.1 })
    engine.setSelectedItems([{ id: 'syncs', type: 'connection' }])
    paint()
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    expect(inside.hitTestConnectionLabel(at.x, at.y)?.id).toBe('syncs')
  })

  it('stores the distance shown, not the one of the pointer', () => {
    const { engine, inside, moved, mouse } = engineWith([shape('a', 100, 100), shape('b', 100, 500)], [wire('syncs', 'a', 'b', 'publishes')])
    const at = middle(engine.getConnectionLabelBounds('syncs')!)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    // 21 px off a line going down: the label is drawn clear of it, farther out.
    inside.onMouseMove(mouse('mousemove', at.x - 21, at.y))
    const shown = Math.abs(middle(engine.getConnectionLabelBounds('syncs')!).x - 180)
    expect(shown).toBeGreaterThan(30)
    inside.onMouseUp(mouse('mouseup', at.x - 21, at.y))
    expect(Math.abs(moved.mock.calls[0][2])).toBeCloseTo(shown)
  })

  it('that drags it again moves it again', () => {
    const { engine, inside, moved, mouse } = engineWith(pair, [wire('syncs', 'a', 'b')])
    // The last one, less than its own width away.
    for (const x of [330, 430, 442]) {
      const at = middle(engine.getConnectionLabelBounds('syncs')!)
      inside.onMouseDown(mouse('mousedown', at.x, at.y))
      inside.onMouseMove(mouse('mousemove', x, at.y))
      inside.onMouseUp(mouse('mouseup', x, at.y))
      const [, labelPosition, labelOffset] = moved.mock.lastCall!
      engine.setData(pair, [wire('syncs', 'a', 'b', 'syncs', { labelPosition, labelOffset })], [])
      const dropped = middle(engine.getConnectionLabelBounds('syncs')!)
      expect(Math.abs(dropped.x - x), `dropped at ${x}`).toBeLessThan(4)
      expect(dropped.y, `dropped at ${x}`).toBeCloseTo(at.y)
    }
  })

  it('is for its own connection: the menu, the editor and the read-only selection', () => {
    const { engine, inside, menu, edited, selected, mouse, at } = over()
    inside.onContextMenu(mouse('contextmenu', at.x, at.y))
    expect(menu.mock.calls[0][4]).toBe('events')
    inside.onDoubleClick(mouse('dblclick', at.x, at.y))
    expect(edited.mock.calls[0][0]).toBe('events')
    engine.setReadonly(true)
    inside.onMouseDown(mouse('mousedown', at.x, at.y))
    expect(selected).toHaveBeenLastCalledWith('events')
  })

  it('takes the one painted on top', () => {
    // Two lines 10 px apart, their labels overlapping by their corners only.
    const objects = [shape('a', 100, 100), shape('b', 700, 100), shape('c', 100, 110), shape('d', 700, 110)]
    const { engine, inside } = engineWith(objects, [
      wire('under', 'a', 'b', 'under', { labelPosition: 0.45, labelOffset: 0 }),
      wire('over', 'c', 'd', 'over', { labelPosition: 0.53, labelOffset: 0 }),
    ])
    const [under, onTop] = ['under', 'over'].map((id) => engine.getConnectionLabelBounds(id)!)
    expect(overlap(under, onTop)).toBe(true)
    const corner = { x: (onTop.x + under.x + under.width) / 2, y: (onTop.y + under.y + under.height) / 2 }
    expect(inside.hitTestConnectionLabel(corner.x, corner.y)?.id).toBe('over')
  })

  it('lights up the line under it', () => {
    const { inside, mouse, paint, at } = over()
    inside.onMouseMove(new MouseEvent('mousemove'))
    const move = mouse('mousemove', at.x, at.y)
    Object.defineProperty(move, 'buttons', { value: 0 })
    inside.onMouseMove(move)
    expect(paint().some((o) => o.op === 'stroke' && o.stroke === defaultSkin.connections.hover)).toBe(true)
  })
})

describe('a hidden connection', () => {
  const pair = [shape('a', 100, 100), shape('b', 500, 100)]

  it('is not there for a click', () => {
    const { inside } = engineWith(pair, [wire('draft', 'a', 'b', 'draft', { hidden: 'both' }), wire('live', 'a', 'b')])
    expect(inside.hitTestConnection(290, 150)?.id).toBe('live')
    const alone = engineWith(pair, [wire('draft', 'a', 'b', 'draft', { hidden: 'both' })]).inside
    expect(alone.hitTestConnection(290, 150)).toBeNull()
    const elsewhere = [...pair, shape('c', 100, 500), shape('d', 500, 500)]
    const labelled = engineWith(elsewhere, [wire('draft', 'a', 'b', 'draft', { hidden: 'both' }), wire('live', 'c', 'd')]).inside
    expect(labelled.hitTestConnectionLabel(379, 550)?.id).toBe('live')
    expect(labelled.hitTestConnectionLabel(379, 150)).toBeNull()
  })

  it.each([
    ['a status filter', 'status', 'draft', { status: 'draft' }],
    ['a team filter', 'teams', 'team-1', { ownerTeamIds: ['team-1'] }],
  ] as const)('by %s leaves its room to the others, and the click', (_name, kind, value, over) => {
    const { engine, inside, paint } = engineWith(pair, [
      wire('draft', 'a', 'b', 'draft', over as unknown as Partial<Connection>), wire('live', 'a', 'b', 'live', { status: 'live' }),
    ])
    const ids = facetValues({ ...wire('draft', 'a', 'b'), ...over } as never, kind).map((v) => v.id)
    expect(ids).toEqual([value])
    const apart = engine.getExportConnectionGeometries().map((g) => g.fromEdge.y)
    expect(new Set(apart).size).toBe(2)
    engine.setBottomTab(kind)
    paint()
    engine.setManagedPerspectiveInteractions(kind, null, [], null, ids)
    paint()
    const shown = engine.getExportConnectionGeometries()
    expect(shown.map((g) => [g.id, g.fromEdge.y])).toEqual([['live', 150]])
    for (const y of [140, 150, 160]) expect(inside.hitTestConnection(290, y)?.id).toBe('live')
  })

  it('shown by a selection is where the click looks for it', () => {
    // On either side of a cell of the index of the connections (256 px).
    const y = 256 + 2 - 50
    const { engine, inside, paint } = engineWith([shape('a', 100, y), shape('b', 500, y)], [
      wire('1', 'a', 'b', ''), wire('2', 'a', 'b', '', { hidden: 'both' }), wire('3', 'a', 'b', '', { hidden: 'both' }),
    ])
    expect(inside.hitTestConnection(290, y + 50)?.id).toBe('1')
    engine.setSelectedItems([{ id: 'a', type: 'object' }])
    paint()
    const [first] = engine.getExportConnectionGeometries()
    expect(first.fromEdge.y).toBeLessThan(y + 50 - 15)
    expect(inside.hitTestConnection(290, first.fromEdge.y - 8)?.id).toBe('1')
  })
})

describe('connections of a person in the C4 theme', () => {
  const person = (x: number, y: number) => shape('p', x, y, { type: 'actor' })

  it.each([2, 3])('are no more tilted than the shapes when these are a little off level: %i connections', (count) => {
    let last: number[] | null = null
    for (let shift = -40; shift <= 40; shift++) {
      const { engine } = engineWith([person(100, 200), shape('x', 600, 200 + shift)], Array.from({ length: count }, (_, i) => (i % 2 ? wire(`${i}`, 'x', 'p') : wire(`${i}`, 'p', 'x'))))
      engine.setSkin(c4Skin)
      const ends = engine.getExportConnectionGeometries().map(({ fromEdge, toEdge }) => [fromEdge.y, toEdge.y])
      for (const [from, to] of ends) expect(Math.abs(from - to), `${shift} px off level`).toBeLessThan(Math.abs(shift) * 1.2 + 0.1)
      // Nor does an end jump on the way.
      const now = ends.flat()
      now.forEach((y, i) => last && expect(Math.abs(y - last[i]), `${shift} px off level`).toBeLessThan(2))
      last = now
    }
  })
  const several = (count: number) => Array.from({ length: count }, (_, i) =>
    (i % 2 ? wire(`${i}`, 'x', 'p', `answers ${i}`) : wire(`${i}`, 'p', 'x', `asks ${i}`)))
  const ends = (engine: CanvasEngine, list: Connection[]) => {
    const inside = engine as unknown as { getConnectionGeometry: (c: Connection) => { fromEdge: { x: number; y: number; face: string }; toEdge: { x: number; y: number; face: string } } }
    return list.map((c) => {
      const { fromEdge, toEdge } = inside.getConnectionGeometry(c)
      return c.fromId === 'p' ? { person: fromEdge, other: toEdge } : { person: toEdge, other: fromEdge }
    })
  }

  it.each([
    ['on its right', person(100, 100), shape('x', 500, 100), 'right', 'left', 'y'],
    ['on its left', person(500, 100), shape('x', 100, 100), 'left', 'right', 'y'],
    ['below it', person(100, 100), shape('x', 100, 400), 'bottom', 'top', 'x'],
    ['above it', person(100, 400), shape('x', 100, 100), 'top', 'bottom', 'x'],
  ] as const)('all leave by the same side for a shape %s', (_name, p, x, side, facing, across) => {
    for (const count of [2, 3]) {
      const list = several(count)
      const { engine } = engineWith([p, x], list)
      engine.setSkin(c4Skin)
      const all = ends(engine, list)
      expect(all.map((e) => [e.person.face, e.other.face]), `${count} connections`).toEqual(all.map(() => [side, facing]))
      const at = all.map((e) => e.person[across]).sort((a, b) => a - b)
      for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], `${count} connections`).toBeGreaterThanOrEqual(12)
      // Straight across, as a single one would be.
      for (const e of all) expect(e.person[across], `${count} connections`).toBeCloseTo(e.other[across])
      // On the outline, neither in the air beside the head nor inside the body.
      const g = personGeometry(p.position.x, p.position.y, p.size.width, p.size.height)
      const [dx, dy] = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] }[side]
      for (const { person: at } of all) {
        expect([personContains(g, at.x - dx, at.y - dy), personContains(g, at.x + dx, at.y + dy)]).toEqual([true, false])
      }
    }
  })
})

describe('the ends of a connection', () => {
  it.each(builtinThemes.flatMap(({ plugin: { meta: { id } }, light, dark }) => [[`${id} light`, light], [`${id} dark`, dark]] as const))(
    'are the colour of its line: %s', (_name, skin) => {
      const { engine, paint } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b')])
      engine.setSkin(skin)
      const dot = paint().find((o) => (o.op === 'arc' && o.args[2] === 3.5) || (skin.id === 'eightbit' && o.op === 'fillRect' && o.args[2] === 8 && o.args[3] === 8))
      expect(dot?.fill).toBe(plainConnectionColors(skin)[0])
    },
  )

  it('are the colour of a connection to a lower level too', () => {
    const { paint } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b', 'syncs', { kind: 'lower' })])
    const dot = paint().find((o) => o.op === 'arc' && o.args[2] === 3.5)
    expect(defaultSkin.connections.lower).not.toBe(plainConnectionColors(defaultSkin)[0])
    expect(dot?.fill).toBe(defaultSkin.connections.lower)
  })
})

describe('selection on illustrated connections', () => {
  it.each(builtinThemes.filter(t => t.canvas2d?.art).map(t => [t.light.id, t.dark] as const))(
    '%s animates only the selected connection or the outgoing connections of a selected shape', (_id, skin) => {
      enableIllustrations()
      const { engine, paint } = engineWith(
        [shape('a', 100, 100), shape('b', 500, 100), shape('c', 900, 100)],
        [wire('ab', 'a', 'b'), wire('bc', 'b', 'c')],
      )
      engine.setSkin(skin)
      engine.setShowScenery(false)
      // The two routes lie on opposite sides of b. Observe the moving dot
      // whether it was drawn directly or between the two cached layers.
      vi.spyOn(Date, 'now').mockReturnValue(650)
      const dots = () => paint().filter(o => skin.id === 'eightbit'
        ? o.op === 'fillRect' && o.fill === '#ffda42' && o.args[2] === 8 && o.args[3] === 8
        : o.op === 'arc' && o.args[2] === 5.6)
        .map(o => Number(o.args[0]) < 580 ? 'ab' : 'bc')
      expect(dots()).toEqual([])
      engine.setSelectedItems([{ type: 'object', id: 'b' }])
      expect(dots()).toEqual(['bc'])
      engine.setSelectedItems([{ type: 'connection', id: 'ab' }])
      expect(dots()).toEqual(['ab'])
      engine.setConnectionAnimationsEnabled(false)
      expect(dots()).toEqual([])
      engine.setConnectionAnimationsEnabled(true)
      const state = engine as unknown as { reduceMotion: { matches: boolean }; animEffects: unknown[] }
      state.reduceMotion = { matches: true }
      expect(dots()).toEqual([])
      state.reduceMotion.matches = false
      engine.setSelectedItems([])
      expect(dots()).toEqual([])
      expect(state.animEffects).toHaveLength(0)
      engine.destroy()
    },
  )

  it('leaves a slow first scene idle without a selection', () => {
    enableIllustrations()
    const pair = [shape('a', 100, 100), shape('b', 500, 100)]
    const { engine } = engineWith(pair, [wire('syncs', 'a', 'b')])
    engine.setShowScenery(false)
    engine.setSkin(DEFAULT_THEME.light)
    const state = engine as unknown as {
      frameQuality: { isDegraded: () => boolean }
      animEffects: unknown[]
      renderLoop: () => void
      rafId: number
    }
    vi.spyOn(state.frameQuality, 'isDegraded').mockReturnValue(true)
    state.renderLoop()
    expect(state.animEffects).toHaveLength(0)
    expect(state.rafId).toBe(0)
    engine.destroy()
  })
})

describe('the highlight of a selected connection', () => {
  it('runs under the labels, its own included', () => {
    // It is painted between two layers: what each canvas gets, in order.
    const layers = new Map<HTMLCanvasElement, Op[]>()
    const { engine, paint } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], [wire('syncs', 'a', 'b')])
    spy.mockImplementation(function (this: HTMLCanvasElement) {
      const own: Op[] = layers.get(this) ?? []
      layers.set(this, own)
      return Object.assign(recorder(own), { getTransform: () => ({}) }) as never
    } as never)
    const inside = engine as unknown as { ctx: { getTransform?: () => unknown }; animEffects: unknown[]; animOverLayer: HTMLCanvasElement }
    inside.ctx.getTransform = () => ({})
    engine.setSelectedItems([{ id: 'syncs', type: 'connection' }])
    const base = [...paint()]
    expect(inside.animEffects.length).toBeGreaterThan(0)
    const isLabel = (o: Op) => o.op === 'fillText' && o.args[0] === 'syncs'
    expect(base.some(isLabel)).toBe(false)
    expect(layers.get(inside.animOverLayer)!.some(isLabel)).toBe(true)
    expect(base.findLast((o) => o.op === 'drawImage')!.args[0]).toBe(inside.animOverLayer)
  })
})

describe('locking a connection to its anchors', () => {
  it('takes the anchors next to where its line is drawn, not the middle ones', () => {
    const list = ['1', '2', '3'].map((id) => wire(id, 'a', 'b'))
    const { engine } = engineWith([shape('a', 100, 100), shape('b', 500, 100)], list)
    const from = list.map((c) => engine.computeConnectionAnchors(c.id)!.fromAnchor)
    expect(new Set(from).size).toBe(3)
  })
})
