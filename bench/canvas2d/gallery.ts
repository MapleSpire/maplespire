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

// 2D theme gallery: the same two scenes drawn by the real CanvasEngine in any
// theme and appearance, for looking at (scripts/view2d-quality/run.mjs shoots
// every one of them). Driven through `window.__gallery`.
//
//   board  : a container view with every shape type, both scopes, a group, a
//            parent wrapper, a wire passing behind a shape and crowded labels
//   wires  : every line type x line shape x direction, plus the pairs that ask
//            for a decision: two connections in the same direction, a return
//            connection, a loop through bend points, a "lower" connection
import { CanvasEngine } from '../../src/canvas/engine/CanvasEngine'
import type { C4Object, C4Type, Connection, ConnectionHighlightStyle, Group, SelectedItem } from '../../src/types'
import { builtinThemes, getTheme } from '../../src/themes/registry'

const WIDTH = 1600
const HEIGHT = 1000

interface Scene { objects: C4Object[]; connections: Connection[]; groups: Group[] }

function obj(id: string, type: C4Type, name: string, desc: string, x: number, y: number, over: Partial<C4Object> = {}): C4Object {
  return {
    id, type, name, shortDescription: desc,
    position: { x, y },
    size: { width: type === 'actor' ? 160 : 200, height: type === 'actor' ? 150 : 140 },
    tagAssignments: {}, tagOrder: [], scope: 'internal', status: 'live', properties: {},
    ...over,
  }
}

let seq = 0
function wire(fromId: string, toId: string, label?: string, over: Partial<Connection> = {}): Connection {
  return { id: `c-${seq++}`, fromId, toId, label, type: 'solid', ...over }
}

function boardScene(): Scene {
  const objects = [
    obj('user', 'actor', 'Analyst', 'Reads dashboards', 40, 260),
    obj('web', 'app', 'Web console', 'Single-page app', 360, 265),
    obj('api', 'app', 'Query API', 'Serves metrics and traces', 720, 265),
    obj('alert', 'component', 'Alert manager', 'Routes alerts', 720, 560),
    obj('worker', 'app', 'Rollup worker', 'Downsamples series', 1080, 560),
    obj('tsdb', 'store', 'Metrics store', 'Time series', 1080, 265),
    obj('logs', 'store', 'Log store', 'Indexed logs', 1080, 0),
    obj('ingest', 'app', 'Ingest gateway', 'Receives telemetry', 720, 0),
    obj('mail', 'system', 'E-mail system', 'Sends notifications', 360, 560, { scope: 'external' }),
    obj('pager', 'system', 'On-call pager', 'Wakes people up', 40, 560, { scope: 'external' }),
  ]
  const connections = [
    wire('user', 'web', 'uses'),
    wire('web', 'api', 'queries'),
    wire('api', 'tsdb', 'reads'),
    wire('api', 'logs', 'searches'),
    wire('ingest', 'logs', 'ships'),
    wire('worker', 'tsdb', 'writes'),
    wire('worker', 'alert', 'notifies', { type: 'dashed' }),
    wire('alert', 'api', 'evaluates'),
    wire('alert', 'mail', 'sends via SMTP', { type: 'dotted' }),
    wire('mail', 'user', 'alerts'),
    // Same row, a shape in between: the line passes behind "E-mail system".
    wire('alert', 'pager', 'pages', { type: 'dashed' }),
    // A label dropped in a crowded place.
    wire('ingest', 'worker', 'publishes spans'),
  ]
  const groups: Group[] = [
    { id: 'g-data', name: 'Storage', color: '#DBEAFE', objectIds: ['tsdb', 'logs'] },
    { id: 'g-core', name: 'Observability', type: 'System', parentObjectId: 'platform', objectIds: ['web', 'api', 'ingest', 'alert', 'worker', 'tsdb', 'logs'] } as Group,
  ]
  return { objects, connections, groups }
}

function wiresScene(): Scene {
  const objects: C4Object[] = []
  const connections: Connection[] = []
  const box = (id: string, name: string, x: number, y: number, type: C4Type = 'app') => {
    objects.push(obj(id, type, name, '', x, y, { size: { width: 120, height: 90 } }))
  }
  const types: Connection['type'][] = ['solid', 'dashed', 'dotted']
  const shapes: NonNullable<Connection['shape']>[] = ['curved', 'straight']
  // Horizontal, vertical and diagonal runs of each type and shape.
  shapes.forEach((shape, si) => {
    types.forEach((type, ti) => {
      const y = si * 420 + ti * 130
      box(`h${si}${ti}a`, `${type}`, 0, y)
      box(`h${si}${ti}b`, shape, 320, y)
      connections.push(wire(`h${si}${ti}a`, `h${si}${ti}b`, 'calls', { type, shape }))
      const x = 520 + ti * 170
      box(`v${si}${ti}a`, type, x, si * 420)
      box(`v${si}${ti}b`, shape, x, si * 420 + 260)
      connections.push(wire(`v${si}${ti}a`, `v${si}${ti}b`, 'calls', { type, shape }))
    })
  })
  const X = 1090
  box('p1', 'Same way', X, 0)
  box('p2', 'twice', X + 330, 0)
  connections.push(wire('p1', 'p2', 'reads'), wire('p1', 'p2', 'writes', { type: 'dashed' }))
  box('r1', 'Request', X, 130)
  box('r2', 'and reply', X + 330, 130)
  connections.push(wire('r1', 'r2', 'asks'), wire('r2', 'r1', 'answers', { type: 'dashed' }))
  box('d1', 'Diagonal', X, 290)
  box('d2', 'curved', X + 330, 420)
  connections.push(wire('d1', 'd2', 'syncs nightly', { type: 'dashed' }))
  box('e1', 'Diagonal', X, 440)
  box('e2', 'straight', X + 330, 560)
  connections.push(wire('e1', 'e2', 'syncs nightly', { shape: 'straight' }))
  box('b1', 'Bend points', X, 710)
  box('b2', 'curved', X + 330, 710)
  connections.push(wire('b1', 'b2', 'reroutes', { waypoints: [{ x: X + 190, y: 680 }, { x: X + 250, y: 830 }] }))
  box('n1', 'Close', X, 850)
  box('n2', 'neighbours', X + 150, 850)
  connections.push(wire('n1', 'n2'))
  box('l1', 'Lower', X + 330, 850)
  connections.push(wire('n2', 'l1', undefined, { kind: 'lower', type: 'dashed' }))
  return { objects, connections, groups: [] }
}

const scenes: Record<string, () => Scene> = { board: boardScene, wires: wiresScene }

const noop = () => {}
let engine: CanvasEngine | null = null

export interface ShowOptions {
  scene?: 'board' | 'wires'
  skin?: string
  theme?: 'light' | 'dark'
  /** Select these ids (objects or connections). */
  select?: SelectedItem[]
  animation?: ConnectionHighlightStyle
  /** Zoom 1 framing on a world point instead of the whole scene. */
  at?: { x: number; y: number; zoom: number }
}

async function show(options: ShowOptions = {}) {
  const { scene = 'board', skin = 'default', theme = 'light' } = options
  const pair = getTheme(skin)
  if (!pair) throw new Error(`unknown skin ${skin}`)
  engine?.destroy()
  const stage = document.getElementById('stage')!
  stage.replaceChildren()
  const canvas = document.createElement('canvas')
  stage.appendChild(canvas)
  seq = 0
  const data = scenes[scene]()
  const next = new CanvasEngine(canvas, {
    onObjectSelect: noop, onGroupSelect: noop, onConnectionSelect: noop, onPlacementsCommit: noop,
    onObjectDoubleClick: noop, onGroupDoubleClick: noop, onConnectionDoubleClick: noop,
    onConnectionLabelMove: noop, onConnectionWaypointsChange: noop, onConnectionStart: noop,
    onConnectionEnd: noop, onConnectionAnchorMove: noop, onZoom: noop, onCommentClick: noop,
    onCommentMove: noop, onContextMenu: noop, onCopyApply: () => false, onExpandClick: noop,
  }, theme === 'dark' ? pair.dark : pair.light)
  engine = next
  next.setResolvedTheme(theme)
  next.resize(WIDTH, HEIGHT)
  next.setConnectionHighlightStyle(options.animation ?? 'none')
  next.setConnectionAnimationsEnabled(options.animation !== undefined)
  // Every family a skin may ask for has to be there before the first measure.
  await Promise.all([...document.fonts].map((face) => face.load().catch(() => undefined)))
  await document.fonts.ready
  next.setData(data.objects, data.connections, data.groups)
  if (options.at) {
    const { x, y, zoom } = options.at
    next.setViewport({ x: WIDTH / 2 - x * zoom, y: HEIGHT / 2 - y * zoom, scale: zoom })
  } else {
    next.zoomToFit()
  }
  next.setSelectedItems(options.select ?? [])
  await new Promise((resolve) => setTimeout(resolve, 120))
  return { skin, theme, scene, objects: data.objects.length, connections: data.connections.length }
}

declare global {
  interface Window { __gallery: { show: typeof show; skins: string[]; engine: () => CanvasEngine | null } }
}
window.__gallery = { show, skins: builtinThemes.map((theme) => theme.plugin.meta.id), engine: () => engine }
const params = new URLSearchParams(location.search)
void show({
  scene: (params.get('scene') as ShowOptions['scene']) ?? 'board',
  skin: params.get('skin') ?? 'default',
  theme: (params.get('theme') as ShowOptions['theme']) ?? 'light',
})
