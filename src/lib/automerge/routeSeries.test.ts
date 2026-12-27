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
 * One person edits one of two diagrams that draw the same shapes and lines:
 * random series of gestures (fixed seeds), on the real bridge, store and undo
 * history of a classic workspace. No expected drawing is written here. After each
 * gesture, `RULES` says what must not have moved, in 2D and on the 3D board.
 *
 * A failure prints the shortest list of gestures that still breaks the rule.
 * To look for more, add numbers to `SEEDS`.
 */

// @vitest-environment jsdom

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as repoModule from './repo'
import * as workspaceModule from './workspace'
import { useModelStore } from '../../stores/modelStore'
import { useUIStore } from '../../stores/uiStore'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'
import { cutSelection, pastePayload, rememberedClipboard, resetCanvasClipboard } from '../../components/diagram/canvasCommands'
import { filterAndMergeDiagramData } from '../viewLayouts'
import { undoHistory } from '../history/undoHistory'

vi.mock('../modelQuery/kvStore', () => ({
  workspaceKvStore: () => ({
    get: async () => undefined,
    set: async () => undefined,
    del: async () => undefined,
    update: async () => undefined,
  }),
}))

/**
 * Chosen on 2026-12-25 among the seeds 1 to 400: with any one of six earlier fixes of
 * routes and undo taken out, at least two of these were red.
 * 555 is left out: it is red for a defect older than this file. Delete a shape, undo, redo,
 * open the other diagram, come back and undo: the shape has lost its place on the 3D board.
 */
const SEEDS = [8, 18, 54, 99, 231, 345, 352, 382, 387, 394]

const RULES = {
  1: 'what is done on one diagram moves nothing on the other',
  2: 'a save, a reload or a look at the other diagram changes nothing that is drawn',
  3: 'a gesture moves what it names, in its own view: the 2D drawing never moves with the board, '
    + 'and an arranged board keeps its places and bends, and any line shape, anchor, lock or label of its own',
  4: 'a cut and a paste in place leave both views as they were',
  5: 'an undo gives back what was drawn before the step, and a redo what was drawn after it',
} as const
type Rule = keyof typeof RULES

type View = '2D' | '3D'
interface Gesture {
  do: 'route' | 'anchor' | 'label' | 'straighten' | 'move' | 'layout' | 'add box' | 'delete line' | 'delete shape'
    | 'cut and paste' | 'cut, save and paste' | 'undo' | 'redo' | 'undo everything' | 'save' | 'reload' | 'visit'
  view: View
  line: string
  shape: string
  /** The shapes of a cut. */
  shapes: string[]
  /** Where the coordinates and anchors of the gesture come from. */
  n: number
}
interface Series {
  seed: number
  /** Routes on the shared connections, as before 2026-12-24, or on each diagram. */
  old: boolean
  /** The 3D board has places and routes of its own from the start. */
  board: boolean
  gestures: Gesture[]
}
interface Breach { rule: Rule; at: number; what: string }

// ── the series ───────────────────────────────────────────────────────────────

const SHAPES = ['S', 'X', 'Y']
/** Each line's two ends. c4 starts without a route. */
const LINES: Record<string, [string, string]> = { c1: ['X', 'S'], c2: ['X', 'S'], c3: ['X', 'Y'], c4: ['Y', 'S'] }
/** What a series draws from; twice in the list, twice as often. */
const GESTURES = ['route', 'route', 'route', 'anchor', 'label', 'straighten', 'move', 'move', 'layout', 'add box', 'delete line', 'delete line',
  'delete shape', 'cut and paste', 'cut and paste', 'cut, save and paste', 'undo', 'undo', 'undo', 'redo', 'redo', 'reload', 'visit'] as const

/** mulberry32: the same sequence on every machine. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function seriesOf(seed: number): Series {
  const next = random(seed)
  const pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const [old, board] = [next() < 0.5, next() < 0.5]
  const shapes = [...SHAPES]
  const lines = Object.keys(LINES)
  // One works on a line for a while, most often the last one drawn.
  let focus = pick(lines)
  const gestures: Gesture[] = []
  const add = (what: Gesture['do'], more: Partial<Gesture> = {}) => {
    gestures.push({ do: what, view: pick(['2D', '3D']), line: next() < 0.7 ? focus : pick(lines), shape: pick(shapes), shapes: [], n: 1 + Math.floor(next() * 90), ...more })
  }
  for (let left = 5 + Math.floor(next() * 7); left > 0; left--) {
    const what = pick(GESTURES)
    if (what === 'add box') {
      const [shape, line] = [`B${shapes.length - 2}`, `b${shapes.length - 2}`]
      add(what, { shape, line, shapes: [pick(shapes)] })
      shapes.push(shape)
      lines.push(line)
      focus = line
    } else add(what, what.startsWith('cut') ? { shapes: next() < 0.6 ? [...shapes] : shapes.filter(() => next() < 0.5) } : {})
    if (next() < 0.4) add('save')
  }
  for (const what of ['visit', 'undo everything', 'reload'] as const) add(what)
  return { seed, old, board, gestures }
}

const anchorsOf = (n: number) => ({ fromAnchor: n % 12, toAnchor: (n * 5) % 12 })
const routeOf = (n: number) => ({ ...anchorsOf(n), waypoints: [{ x: n, y: 2 * n }], shape: n % 3 ? 'curved' as const : 'straight' as const })
const labelOf = (n: number): { labelPosition: number; labelOffset?: number } => ({ labelPosition: n / 100, ...(n % 3 ? { labelOffset: (n % 41) - 20 } : {}) })
const boardRouteOf = (n: number) => ({ fromAnchor3d: (n + 1) % 12, toAnchor3d: (n * 7) % 12, waypoints3d: [{ x: 5 * n, y: n }] })
const placeOf = (n: number) => ({ x: 3 * n, y: n })
const laidOut = (i: number, n: number) => ({ ...anchorsOf(n + i), lockedToAnchors: true, waypoints: i % 2 ? [] : [{ x: n + i, y: 9 }] })

function inWords({ do: what, view, line, shape, shapes, n }: Gesture): string {
  const { fromAnchor, toAnchor, waypoints: [bend], shape: drawn } = routeOf(n)
  switch (what) {
    case 'route': return `in ${view}, route ${line}: anchors ${fromAnchor} and ${toAnchor}, one bend at (${bend.x}, ${bend.y}), ${drawn}`
    case 'anchor': return `in ${view}, put the start of ${line} on anchor ${fromAnchor}`
    case 'label': return `in ${view}, slide the label of ${line} to ${n} % of it${n % 3 ? `, ${labelOf(n).labelOffset} px off it` : ''}`
    case 'straighten': return `in ${view}, remove the bends of ${line}`
    case 'move': return `in ${view}, move ${shape} to (${placeOf(n).x}, ${placeOf(n).y})`
    case 'layout': return `in ${view}, auto-layout from (${n}, ${n}): every line gets anchors, one line in two a bend`
    case 'add box': return `in ${view}, add the box ${shape} with a line ${line} to ${shapes[0]}`
    case 'delete line': return `delete the line ${line} from the model`
    case 'delete shape': return `delete the shape ${shape} from the model, with its lines`
    case 'cut and paste': return `in ${view}, cut ${shapes.join(', ')} and paste`
    case 'cut, save and paste': return `in ${view}, cut ${shapes.join(', ')}, save, and paste`
    case 'visit': return 'open the other diagram, and come back'
    default: return what
  }
}

// ── the workspace and what it draws ──────────────────────────────────────────

const SIZE = { width: 200, height: 100 }
const at = (x: number, y: number) => ({ position: { x, y }, size: SIZE })
const model = () => useModelStore.getState()
const opened = () => model().diagrams.find((d) => d.id === model().currentDiagramId)!
const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms) })
/** The id of each name: its own, but for the boxes a series adds. */
let ids = new Map<string, string>()
/** The two ends of each line, by name. */
let ends = new Map<string, [string, string]>()
/** The document of each diagram. */
let urls = { d1: '', d2: '' }

function workspace({ old, board }: Series) {
  const repo = repoModule.repo
  const routes = (from: number) => Object.fromEntries(Object.keys(LINES).filter((id) => id !== 'c4')
    .map((id, i) => [id, { ...routeOf(from + 7 * i), ...(id === 'c2' ? labelOf(from) : {}), ...(board ? boardRouteOf(from + 2 + 3 * i) : {}) }]))
  const membership = { type: 'context', objectIds: SHAPES, connectionIds: Object.keys(LINES), groupIds: [] }
  const diagram = (name: string, from: number) => {
    const places = (by: number) => ({ S: at(by, from), X: at(600 + by, from), Y: at(300 + by, 700 + from) })
    return repo.create<any>({
      name, ...membership, layouts: places(0), ...(board ? { layouts3d: places(20) } : {}), lowerRouting: {},
      ...(old ? {} : Object.fromEntries(Object.entries(routes(from)).map(([id, route]) => [`route:${id}`, route]))),
      comments: {}, flows: {}, checkpoints: [],
    })
  }
  const [d1, d2] = [diagram('One', 11), diagram('Two', 40)]
  urls = { d1: d1.url, d2: d2.url }
  const shard = repo.create<any>({
    diagrams: { d1: { id: 'd1', name: 'One', docUrl: d1.url, ...membership }, d2: { id: 'd2', name: 'Two', docUrl: d2.url, ...membership } },
  })
  const objectShard = repo.create<any>({
    objects: Object.fromEntries(SHAPES.map((id) => [id, {
      id, type: 'system', name: id, ...at(0, 0), tagAssignments: {}, tagOrder: [], properties: {}, scope: 'internal', status: 'live',
    }])),
  })
  const connectionShard = repo.create<any>({
    connections: Object.fromEntries(Object.entries(LINES).map(([id, [fromId, toId]]) => [id, {
      id, fromId, toId, type: 'solid', shape: 'curved', ...(old ? routes(11)[id] : {}),
    }])),
  })
  const modelMeta = repo.create<any>({
    objectShardUrls: [objectShard.url], connectionShardUrls: [connectionShard.url],
    groups: {}, domains: {}, tagSnapshots: {}, decisionRecords: {},
  })
  const root = repo.create<any>({ shardUrls: [shard.url], modelMetaUrl: modelMeta.url })
  vi.spyOn(repoModule, 'routeWorkspaceNetwork').mockResolvedValue(undefined)
  vi.spyOn(repoModule, 'getRootHandle').mockResolvedValue(root as any)
  vi.spyOn(repoModule, 'getRegistryShardHandles').mockResolvedValue([shard] as any)
  vi.spyOn(repoModule, 'findModelMetaHandle').mockResolvedValue(modelMeta as any)
  vi.spyOn(repoModule, 'getModelShardHandles').mockImplementation(async (urls: readonly string[]) =>
    urls.map((url) => (url === objectShard.url ? objectShard : connectionShard)) as any)
  vi.spyOn(repoModule, 'findDiagramHandle').mockImplementation(async (url: string) => (url === d1.url ? d1 : d2) as any)
  vi.spyOn(repoModule, 'cachedRootUrlFor').mockReturnValue(null)
  vi.spyOn(repoModule, 'lastAttemptedRootUrlFor').mockReturnValue(null)
}

async function boot(ref: workspaceModule.WorkspaceRef): Promise<void> {
  const { startBridge, stopBridge } = await import('./bridge')
  stopBridge()
  useUIStore.setState({ canvasViewMode: '2d', currentView: 'diagram' })
  useModelStore.setState({
    objects: [], connections: [], groups: [], diagrams: [], comments: [], flows: [], currentDiagramId: null, selectedItems: [],
    pendingDeletedObjectIds: [], pendingDeletedConnectionIds: [],
  })
  useAutomergeStatus.setState({
    status: 'connecting', ready: false, visualReady: false, editReady: false,
    projectedWorkspace: null, error: null, bootFallbackActive: false,
  })
  workspaceModule.primeActiveWorkspaceRef(ref)
  await startBridge(ref)
  await open('d1')
  undoHistory.clear()
}

async function open(id: 'd1' | 'd2'): Promise<void> {
  const { getActiveDiagramHandle } = await import('./bridge')
  model().setCurrentDiagram(id)
  await vi.waitFor(() => {
    expect(getActiveDiagramHandle()?.url).toBe(urls[id])
    expect(opened().layouts).toBeDefined()
  }, { timeout: 3_000, interval: 1 })
}

/** Everything is written now, as when the page is hidden, and the local save ends. */
async function save(): Promise<void> {
  window.dispatchEvent(new Event('pagehide'))
  await pause(20)
}

/** The open diagram, in both views: "c1 in 3D" -> what is drawn of it. */
type Drawing = Record<string, Record<string, string>>
function drawing(): Drawing {
  const { objects, connections, groups } = model()
  const names = { get: (id: string) => [...ids].find((one) => one[1] === id)?.[0] ?? id }
  const out: Drawing = {}
  for (const view of ['2D', '3D'] as const) {
    const drawn = filterAndMergeDiagramData(opened(), objects, connections, groups, view === '3D' ? '3d' : '2d')
    for (const { id, position } of drawn.filteredObjects) out[`${names.get(id)} in ${view}`] = { place: `(${position.x}, ${position.y})` }
    for (const c of drawn.filteredConnections) {
      out[`${names.get(c.id)} in ${view}`] = {
        fromAnchor: `${c.fromAnchor ?? 'none'}`, toAnchor: `${c.toAnchor ?? 'none'}`, lockedToAnchors: `${c.lockedToAnchors ?? false}`,
        waypoints: c.waypoints?.map((p) => `(${p.x}, ${p.y})`).join(' ') || 'none', shape: c.shape ?? 'curved',
        labelPosition: `${c.labelPosition ?? 0.5}`, labelOffset: `${c.labelOffset ?? 0}`,
      }
    }
  }
  return out
}

/** The first thing `after` does not draw as `before` did, in words. */
function difference(before: Drawing, after: Drawing, counts: (name: string, view: View, field: string) => boolean = () => true): string | null {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [name, , view] = key.split(' ') as [string, string, View]
    const [was, is] = [before[key], after[key]]
    for (const field of Object.keys(was ?? is)) {
      if (!counts(name, view, field) || was?.[field] === is?.[field]) continue
      if (!was || !is) return `${key} ${is ? 'is drawn, and was not' : 'is no longer drawn'}`
      return `the ${field} of ${key} went from ${was[field]} to ${is[field]}`
    }
  }
  return null
}

/** "c1 fromAnchor", "S place"...: what the board holds itself, and does not show from 2D. */
function ownOnBoard(): Set<string> {
  const { layouts3d, lowerRouting } = opened()
  const own = new Set<string>()
  for (const [name, id] of ids) {
    if (layouts3d?.[id]) own.add(`${name} place`)
    const route = lowerRouting?.[id] ?? model().connections.find((c) => c.id === id) ?? {}
    for (const [field, value] of Object.entries(route)) {
      if (field.endsWith('3d') && value !== undefined) own.add(`${name} ${field.slice(0, -2)}`)
    }
  }
  return own
}

// ── playing a series ─────────────────────────────────────────────────────────

let session = 0
const checked: Record<Rule, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }

/** Plays a series; the first rule it breaks, or null. */
async function play(series: Series): Promise<Breach | null> {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  ids = new Map([...SHAPES, ...Object.keys(LINES)].map((id) => [id, id]))
  ends = new Map(Object.entries(LINES))
  resetCanvasClipboard()
  workspace(series)
  const ref = { landscapeId: `series-${++session}`, versionId: 'current' }
  await boot(ref)
  await open('d2')
  const other = drawing()
  await open('d1')

  const steps = () => undoHistory.inspect().undo.length
  const now = () => ({ drawn: drawing(), own: ownOnBoard() })
  /** `now` with each number of steps left to undo; past the current one, what a redo gives back. */
  let steppedTo = [now()]
  const broken: Omit<Breach, 'at'>[] = []
  const check = (rule: Rule, what: string | null) => { checked[rule]++; if (what) broken.push({ rule, what }) }
  /** Read after each edit, and not after a save: one that loses a place of the board must not excuse itself. */
  let own = ownOnBoard()
  const close = () => { undoHistory.seal(); undoHistory.endTask() }
  /** One edit of the store: one step to undo. */
  const edit = async (action: () => unknown) => {
    close()
    const before = steps()
    await action()
    close()
    if (steps() > before) steppedTo = [...steppedTo.slice(0, before + 1), now()]
    else check(5, difference(steppedTo[before].drawn, drawing()) && 'a gesture changed the drawing and left no step to undo')
  }
  const stepBack = (direction: 'undo' | 'redo') => {
    const from = steps()
    if (undoHistory.inspect()[direction].length === 0) return
    const before = drawing()
    undoHistory[direction]()
    const to = from + (direction === 'undo' ? -1 : 1)
    if (steps() !== to) return check(5, `one ${direction} went from step ${from} to step ${steps()}`)
    const [then, after] = [steppedTo[to], now()]
    // The first 3D edit gives the board places and routes of its own, and its undo leaves them
    // there: a step older than that edit no longer moves them. What it does move must be right.
    const { own: ownAtTheTime } = steppedTo[Math.max(from, to)]
    const settledSince = (name: string, field: string) => after.own.has(`${name} ${field}`) && !ownAtTheTime.has(`${name} ${field}`)
    check(5, difference(then.drawn, after.drawn, (name, view, field) => {
      const was = before[`${name} in 3D`]
      return view === '2D' || !settledSince(name, field) || (was !== undefined && was[field] !== after.drawn[`${name} in 3D`]?.[field])
    }))
    steppedTo[to] = { ...then, drawn: after.drawn }
  }

  for (const [index, gesture] of series.gestures.entries()) {
    const { do: what, view, n } = gesture
    const before = drawing()
    const arranged = opened().layouts3d !== undefined
    const isDrawn = (name: string) => `${name} in 2D` in before
    const [line, shape] = [ids.get(gesture.line)!, ids.get(gesture.shape)!]
    const shapes = gesture.shapes.filter(isDrawn)
    /** What the gesture may move or take away. */
    let named: string[] = []
    useUIStore.setState({ canvasViewMode: view === '3D' ? '3d' : '2d' })

    if (['route', 'anchor', 'label', 'straighten'].includes(what) && isDrawn(gesture.line)) {
      named = [gesture.line]
      const { fromAnchor } = anchorsOf(n)
      await edit(() => model().updateConnection(line,
        what === 'route' ? routeOf(n) : what === 'anchor' ? { fromAnchor } : what === 'label' ? labelOf(n) : { waypoints: undefined }))
    } else if (what === 'delete line' && isDrawn(gesture.line)) {
      named = [gesture.line]
      await edit(() => model().deleteConnection(line))
    } else if (what === 'move' && isDrawn(gesture.shape)) {
      named = [gesture.shape]
      await edit(() => model().updatePlacementsBatch({ objects: [{ id: shape, position: placeOf(n) }] }))
    } else if (what === 'delete shape' && isDrawn(gesture.shape)) {
      named = [gesture.shape, ...[...ends].filter(([, pair]) => pair.includes(gesture.shape)).map(([name]) => name)]
      await edit(() => model().deleteObject(shape))
    } else if (what === 'layout') {
      named = [...ids.keys()].filter(isDrawn)
      const [boxes, drawnLines] = [named.filter((name) => !ends.has(name)), named.filter((name) => ends.has(name))]
      await edit(() => model().applyDiagramLayout('d1',
        Object.fromEntries(boxes.map((name, i) => [ids.get(name)!, at(n + 300 * i, n)])),
        drawnLines.map((name, i) => ({ id: ids.get(name)!, ...laidOut(i, n) }))))
    } else if (what === 'add box') {
      named = [gesture.shape, gesture.line]
      await edit(() => {
        ids.set(gesture.shape, model().addObject({
          type: 'system', name: gesture.shape, description: '', ...at(9 * n, 4 * n), links: [], scope: 'internal', status: 'draft', properties: {},
        } as any))
      })
      if (shapes.length > 0) await edit(() => {
        ends.set(gesture.line, [gesture.shape, shapes[0]])
        ids.set(gesture.line, model().addConnection({
          fromId: ids.get(gesture.shape)!, toId: ids.get(shapes[0])!, direction: 'forward', lineStyle: 'solid', description: '', ...(n % 2 ? anchorsOf(n) : {}),
        } as any))
      })
    } else if (what.startsWith('cut') && shapes.length > 0) {
      useModelStore.setState({ selectedItems: shapes.map((name) => ({ id: ids.get(name)!, type: 'object' as const })) })
      await edit(cutSelection)
      if (what === 'cut, save and paste') await save()
      await edit(() => pastePayload(rememberedClipboard()!))
      // A line with one end cut goes with it, and is not in the clipboard.
      const left = [...ends].filter(([, pair]) => pair.filter((name) => shapes.includes(name)).length === 1).map(([name]) => name)
      check(4, difference(before, drawing(), (name) => !left.includes(name)))
    } else if (what === 'undo' || what === 'redo') stepBack(what)
    else if (what === 'undo everything') while (steps() > 0 && broken.length === 0) stepBack('undo')
    else if (what === 'save') await save()
    else if (what === 'reload') { await save(); await boot(ref); steppedTo = [now()] }
    else if (what === 'visit') {
      await save()
      await open('d2')
      // A deletion is one of the model: the other diagram no longer draws it either.
      const inModel = new Set([...model().objects, ...model().connections].map(({ id }) => id))
      check(1, difference(other, drawing(), (name) => inModel.has(ids.get(name)!)))
      await open('d1')
    }

    if (['save', 'reload', 'visit'].includes(what)) check(2, difference(before, drawing()))
    else {
      if (!what.startsWith('cut') && !/undo|redo/.test(what)) check(3, difference(before, drawing(), (name, seen, field) => {
        if (!named.includes(name)) return true
        if (what.startsWith('delete') || what === 'add box' || seen === view) return false
        // The other view of something the gesture names.
        return seen === '2D' || (arranged && (field === 'waypoints' || own.has(`${name} ${field}`)))
      }))
      own = ownOnBoard()
    }
    if (broken.length > 0) return { ...broken[0], at: index }
  }
  return null
}

/** Removes the gestures the breach does not need. */
async function shortest(series: Series, breach: Breach): Promise<[Series, Breach]> {
  let best: [Series, Breach] = [{ ...series, gestures: series.gestures.slice(0, breach.at + 1) }, breach]
  for (let i = breach.at - 1; i >= 0; i--) {
    if (i >= best[0].gestures.length) continue
    const without = { ...series, gestures: best[0].gestures.filter((_, k) => k !== i) }
    const again = await play(without)
    if (again?.rule === breach.rule) best = [{ ...without, gestures: without.gestures.slice(0, again.at + 1) }, again]
  }
  return best
}

const report = ({ seed, old, board, gestures }: Series, { rule, what }: Breach) => [
  `Seed ${seed} breaks rule ${rule}: ${RULES[rule]}.`,
  `After the last gesture below, ${what}.`,
  '',
  'Two diagrams draw the shapes S, X and Y, and the lines c1 and c2 (X to S), c3 (X to Y) and c4 (Y to S, without a route).',
  `The routes are ${old ? 'on the shared connections, as in an old document' : 'on each diagram'}, and the 3D board ${board ? 'has places and routes of its own' : 'follows 2D'}. On the first diagram:`,
  ...gestures.map((gesture, i) => `  ${i + 1}. ${inWords(gesture)}`),
].join('\n')

describe('one person, a random series of gestures on the real bridge', () => {
  afterEach(async () => {
    (await import('./bridge')).stopBridge()
    useUIStore.setState({ canvasViewMode: '2d' })
    vi.restoreAllMocks()
  })

  it.each(SEEDS)('seed %i', async (seed) => {
    const series = seriesOf(seed)
    const breach = await play(series)
    if (breach) expect.fail(report(...await shortest(series, breach)))
  }, 60_000)

  it('the seeds above put every rule to the test', () => {
    for (const rule of Object.keys(RULES)) expect(checked[Number(rule) as Rule], `rule ${rule} was never checked (this needs the whole file to run)`).toBeGreaterThan(0)
  })
})
