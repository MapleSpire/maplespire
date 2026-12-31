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
 * Where a connection's label goes. One answer for the paint, the hit test, the
 * drag and the SVG export.
 *
 * The rule is the 3D board's (src/canvas3d/connLabelPlacement.ts): a label sits
 * ON its line, and slides along it to get out of the way. The user can still take
 * it off the line, but then it is fully clear of it: a line running along the
 * inside of the box, beside the text, reads as a drawing mistake.
 */
import { pathLength, type StrokeSegment } from './connectionStroke'
import { SpatialGridIndex } from './engine/spatialGrid'

export const LABEL_FONT_SIZE = 10
export const LABEL_LINE_HEIGHT = 12
export const LABEL_PADDING_X = 8
export const LABEL_PADDING_Y = 4
/** What a stored `labelOffset` may hold; the data model's limit, not the drawing's. */
export const LABEL_OFFSET_LIMIT = 40

/** Space between a label taken off the line and the line. */
const CLEARANCE = 2
/** Beyond this distance the user means "off the line", however wide the label. */
const MAGNET = 20
/** Line that must stay visible around a label sitting on it, arrowhead included. */
const VISIBLE_LINE = 40
/** Positions tried along the line, nearest to the middle first. */
const SLIDES = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.12, 0.88]
const ON_LINE = SLIDES.map((t) => ({ t, side: 0 }))
const BESIDE = SLIDES.flatMap((t) => [{ t, side: 1 }, { t, side: -1 }])
const ON_LINE_FIRST = [...ON_LINE, ...BESIDE]
const BESIDE_FIRST = [...BESIDE, ...ON_LINE]
/** Pixels between the places tried for a label that cannot stay where it was put: along
 * its line, close to where it was put, and away from the line. */
const STEP_ALONG = 4
const STEP_AWAY = 8
/** Two labels over one another hide words, and an arrowhead under one hides which way the
 * connection goes; one that touches a shape may only lose its padding. */
const HEAVY = 3
/** Part of its own words, and of those of a label it is on, that may be hidden where the
 * user put it: 2 px of a 12 px line is a sixth. */
const STORED_SHARES = { own: 0.2, others: 0.2, allowGrazing: true }
/** The same while the user is choosing: less, so what is chosen holds when something moves
 * a little, and nothing of the others, so none of them has to move. */
const DROP_SHARES = { own: 0.1, others: 0.001, allowGrazing: false }

export interface Vector { x: number; y: number }
export interface Box { x: number; y: number; width: number; height: number }

export interface LabelSize {
  lines: string[]
  width: number
  height: number
}

/** Layout workers reserve the wider of the two paddings, independently of the active skin. */
export function protocolSize(label: string, pixel = false): LabelSize {
  return { lines: [label], width: Array.from(label).length * 9 + (pixel ? 18 : 20), height: 25 }
}

/** `t` along the path, `offset` along its normal (the tangent turned 90°). */
export interface LabelSpot { t: number; offset: number }

/** A short horizontal connection has to share the gap with both endpoints.
 * A diagonal or vertical one can use the room on either side of the path. */
export function detailedLabelWidth(from: Vector, to: Vector): number {
  const dx = Math.abs(to.x - from.x)
  return Math.abs(to.y - from.y) < 32 ? Math.max(84, Math.min(200, Math.floor(dx) - 24)) : 200
}

export function labelSize(label: string, measure: (line: string) => number, maxWidth = Infinity): LabelSize {
  const lines: string[] = []
  const room = maxWidth - 2 * LABEL_PADDING_X
  for (const row of label.split('\n')) {
    if (!Number.isFinite(room) || measure(row) <= room) {
      lines.push(row)
      continue
    }
    // Break at spaces only. An explicit newline always starts a new row.
    let line = ''
    for (const word of row.split(' ')) {
      const next = line ? line + ' ' + word : word
      if (line && measure(next) > room) {
        lines.push(line)
        line = word
      } else line = next
    }
    lines.push(line)
  }
  let widest = 0
  for (const line of lines) widest = Math.max(widest, measure(line))
  return {
    lines,
    width: widest + LABEL_PADDING_X * 2,
    height: lines.length * LABEL_LINE_HEIGHT + LABEL_PADDING_Y * 2,
  }
}

/** Half of the label's extent across the line. */
function halfAcross(size: { width: number; height: number }, tangent: Vector): number {
  return (Math.abs(tangent.y) * size.width + Math.abs(tangent.x) * size.height) / 2
}

/** Half of the label's extent along the line. */
function halfAlong(size: { width: number; height: number }, tangent: Vector): number {
  return (Math.abs(tangent.x) * size.width + Math.abs(tangent.y) * size.height) / 2
}

/** How far from its line a label is just clear of it. */
export function besideOffset(size: { width: number; height: number }, tangent: Vector): number {
  return halfAcross(size, tangent) + CLEARANCE
}

/**
 * On the line, or clear of it: the nearer of the two to what was asked. A stored
 * offset of 12 cleared a horizontal line but left a vertical one crossing the
 * label beside its text.
 */
export function settleLabelOffset(
  offset: number,
  size: { width: number; height: number },
  tangent: Vector,
): number {
  const half = halfAcross(size, tangent)
  const asked = Math.abs(offset)
  if (asked <= Math.min(half / 2, MAGNET)) return 0
  return Math.sign(offset) * Math.max(besideOffset(size, tangent), Math.min(LABEL_OFFSET_LIMIT, asked))
}

/** Whether enough of a line of this length shows around a label sitting on it. */
export function fitsOnLine(length: number, size: { width: number; height: number }, tangent: Vector): boolean {
  return length - 2 * halfAlong(size, tangent) >= VISIBLE_LINE
}

export function labelCentre(point: Vector, tangent: Vector, offset: number): Vector {
  return { x: point.x - tangent.y * offset, y: point.y + tangent.x * offset }
}

export function labelBox(centre: Vector, size: { width: number; height: number }): Box {
  return { x: centre.x - size.width / 2, y: centre.y - size.height / 2, width: size.width, height: size.height }
}

/** What the user, or the auto-layout, decided. `null` when nobody did. */
export function storedLabelSpot(conn: { labelPosition?: number; labelOffset?: number }): LabelSpot | null {
  if (conn.labelPosition === undefined && conn.labelOffset === undefined) return null
  return {
    t: Math.max(0, Math.min(1, conn.labelPosition ?? 0.5)),
    offset: Math.max(-LABEL_OFFSET_LIMIT, Math.min(LABEL_OFFSET_LIMIT, conn.labelOffset ?? 0)),
  }
}

export interface LabelItem {
  size: { width: number; height: number }
  /** With a clearance, keep the entire painted label clear, including its border. */
  gap?: number
  /** Drawn length of the line. */
  length: number
  pointAt: (t: number) => Vector
  tangentAt: (t: number) => Vector
  /** Things of its own the label should not cover: the bend points. */
  avoid?: readonly Box[]
}

/** The words without the padding around them. */
function textBox(box: Box): Box {
  return {
    x: box.x + LABEL_PADDING_X,
    y: box.y + LABEL_PADDING_Y,
    width: box.width - 2 * LABEL_PADDING_X,
    height: box.height - 2 * LABEL_PADDING_Y,
  }
}

function reserve(box: Box, gap = 0): Box {
  if (!gap) return box
  return { x: box.x - gap, y: box.y - gap, width: box.width + 2 * gap, height: box.height + 2 * gap }
}

function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

function boundsOf(boxes: readonly Box[]): Box {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity]
  for (const { x, y, width, height } of boxes) {
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + width)
    bottom = Math.max(bottom, y + height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** Room that is taken: by a label, which has words, or by something labels leave in view. */
interface Taken {
  box: Box
  words?: Box
  rank?: string
}

/** What a label in this box would cover. */
function costAmong(item: Pick<LabelItem, 'avoid'>, box: Box, shapes: Iterable<Box>, taken: Iterable<Taken>): number {
  let cost = 0
  for (const shape of shapes) cost += overlapArea(box, shape)
  for (const other of taken) cost += HEAVY * overlapArea(box, other.box)
  for (const own of item.avoid ?? []) cost += overlapArea(box, own)
  return cost
}

/**
 * Positions along a line of this length, a few at a time, the nearest to `from` first,
 * and how far the first of them is: `from`, then places that are the same wherever
 * `from` is, or a label would tremble while it is dragged. Their step doubles with the
 * distance, up to an eighth of it. None goes into the first or the last tenth of the line,
 * but `from` may be there.
 */
function* outwards(from: number, length: number): Iterable<{ ts: number[]; way: number }> {
  yield { ts: [from], way: 0 }
  // Rounded: its last digit is not the same in all browsers.
  const whole = Math.round(length * 100) / 100
  const start = from * whole
  const [first, last] = [0.1 * whole, 0.9 * whole]
  /** The next of these places after `at`, on the side it is on. */
  const beyond = (at: number, side: 1 | -1) => {
    const step = STEP_ALONG * 2 ** Math.max(0, Math.floor(Math.log2(Math.abs(at - start) / (8 * STEP_ALONG))))
    return side > 0 ? (Math.floor(at / step) + 1) * step : (Math.ceil(at / step) - 1) * step
  }
  let [after, before] = [beyond(start, 1), beyond(start, -1)]
  while (after <= last || before >= first) {
    const side = after <= last && (before < first || after - start <= start - before) ? 1 : -1
    const way = side > 0 ? after - start : start - before
    const ts: number[] = []
    while (ts.length < 8 && (side > 0 ? after <= last : before >= first)) {
      ts.push((side > 0 ? after : before) / whole)
      if (side > 0) after = beyond(after, side)
      else before = beyond(before, side)
    }
    yield { ts, way }
  }
}

/** Two sums of the same areas, added in another order, differ by less than this. */
const SAME_COST = 1e-6

/**
 * Places labels one after the other. Stored spots are kept as long as their words
 * show, and those of the labels they are on (`placeStored`); the others take the
 * first position along their line where nothing is covered, else the one that
 * covers least (`place`).
 *
 * With a `rank`, a label only sees what has a smaller one, so it can be placed
 * again among labels that are already there.
 */
export class LabelPlacer {
  private readonly taken = new SpatialGridIndex<Taken>(160)
  private readonly labels = new Map<string, Taken>()
  private readonly shapesNear: (box: Box) => Iterable<Box>

  constructor(shapesNear: (box: Box) => Iterable<Box>) {
    this.shapesNear = shapesNear
  }

  /** Something labels should leave in view, such as the arrowhead of any connection. */
  block(box: Box, rank?: string): () => void {
    const taken = { box, rank }
    this.taken.insert(box, taken)
    return () => this.taken.remove(taken)
  }

  /** Where the label of this rank is. */
  boxOf(rank: string): Box | undefined {
    return this.labels.get(rank)?.box
  }

  /** Takes a label away; its room is free again. */
  release(rank: string): void {
    const taken = this.labels.get(rank)
    if (!taken) return
    this.labels.delete(rank)
    this.taken.remove(taken)
  }

  /**
   * The spot the user, or the auto-layout, chose. It moves only when words are really
   * hidden there, its own or those of a label it is on. One exception: a drop is stored
   * where it was drawn, so an offset too small to be drawn comes from an older layout
   * or from a line that has turned since. Nobody put that label on the line, and it
   * does not go there if it would hide it.
   */
  placeStored(item: LabelItem, stored: LabelSpot, rank?: string): LabelSpot {
    return this.keep(item, this.nearStored(item, stored, STORED_SHARES, rank), rank)
  }

  /**
   * Where a label of this rank will stay if the user lets it go at `asked`: there, or
   * as near as possible. It sees what ranks before `before`: more than when it is
   * placed, so that it does not end up under a label the user put.
   */
  landing(item: LabelItem, asked: LabelSpot, rank: string, before: string): LabelSpot {
    const own = this.labels.get(rank)
    if (own) this.taken.remove(own)
    const settled = { t: asked.t, offset: settleLabelOffset(asked.offset, item.size, item.tangentAt(asked.t)) }
    const spot = this.nearStored(item, settled, DROP_SHARES, before)
    if (own) this.taken.insert(own.box, own)
    return spot
  }

  private nearStored(item: LabelItem, stored: LabelSpot, may: typeof STORED_SHARES, rank?: string): LabelSpot {
    const tangent = item.tangentAt(stored.t)
    const settled = settleLabelOffset(stored.offset, item.size, tangent)
    const hidesLine = settled === 0 && Math.abs(stored.offset) >= 0.01 && !fitsOnLine(item.length, item.size, tangent)
    const asked = { t: stored.t, offset: settled }
    const box = this.boxAt(item, asked.t, asked.offset)
    const footprint = item.gap ? (b: Box) => reserve(b, item.gap) : textBox
    // Allow a saved single row to graze an edge after a slight move.
    // During a drag, reserve the full box so the other labels stay put.
    const shiftedRow = may.allowGrazing && (stored.t !== 0.5 || stored.offset !== 0)
      && item.size.height <= LABEL_LINE_HEIGHT + LABEL_PADDING_Y * 2
    if (!hidesLine && (!item.gap || shiftedRow)) {
      const hidden = this.hiddenWords(box, rank)
      if (hidden.own <= may.own && hidden.others <= may.others && !(item.gap && hidden.wordsTouch)) return asked
    }

    // The nearest place that costs nothing, else the nearest of those that cost least.
    const from = labelCentre(item.pointAt(stored.t), tangent, stored.offset)
    let best = asked
    let bestCost = hidesLine ? Infinity : this.cost(item, footprint(box), rank)
    if (bestCost === 0) return asked
    let bestAway = 0
    for (const { ts, way } of outwards(stored.t, item.length)) {
      // Twice as far, since a curve does not go at the same pace all along.
      if (bestCost <= SAME_COST && way > 2 * bestAway) break
      const spots: Array<{ t: number; offset: number; away: number; box: Box }> = []
      for (const t of ts) {
        const [point, along] = [item.pointAt(t), item.tangentAt(t)]
        const beside = besideOffset(item.size, along)
        // A diagonal can cross the short dimension of a wide label. In
        // detailed mode the tip and source are themselves reserved boxes.
        const canSlide = item.gap && !hidesLine && settled === 0
        const offsets = canSlide || fitsOnLine(item.length, item.size, along) ? [0] : []
        for (let d = beside; d === beside || d <= LABEL_OFFSET_LIMIT; d += STEP_AWAY) offsets.push(d, -d)
        for (const offset of offsets) {
          const centre = labelCentre(point, along, offset)
          // Rounded: the two sides of a line are as far, and the last digit is not the same in all browsers.
          const away = Math.round(Math.hypot(centre.x - from.x, centre.y - from.y) * 100) / 100
          if (bestCost > SAME_COST || away < bestAway) spots.push({ t, offset, away, box: footprint(labelBox(centre, item.size)) })
        }
      }
      if (spots.length === 0) continue
      // Looked up once for all of them.
      const around = boundsOf(spots.map(({ box }) => box))
      const shapes = [...this.shapesNear(around)]
      const taken = [...this.takenNear(around, rank)]
      for (const { t, offset, away, box } of spots) {
        const cost = costAmong(item, box, shapes, taken)
        if (cost > bestCost + SAME_COST || (cost >= bestCost - SAME_COST && away >= bestAway)) continue
        best = { t, offset }
        bestCost = cost
        bestAway = away
      }
    }
    return best
  }

  place(item: LabelItem, rank?: string): LabelSpot {
    const fits = fitsOnLine(item.length, item.size, item.tangentAt(0.5))
    let best: LabelSpot = { t: 0.5, offset: 0 }
    let bestCost = Infinity
    // On a line it would hide entirely, the label goes beside it.
    for (const { t, side } of fits ? ON_LINE_FIRST : BESIDE_FIRST) {
      const tangent = item.tangentAt(t)
      const offset = side * besideOffset(item.size, tangent)
      const box = labelBox(labelCentre(item.pointAt(t), tangent, offset), item.size)
      const cost = this.cost(item, reserve(box, item.gap), rank)
      if (cost < bestCost - SAME_COST) {
        best = { t, offset }
        bestCost = cost
        if (cost === 0) break
      }
    }
    return this.keep(item, best, rank)
  }

  /** The first of these centres where a box of this size covers nothing, else the one that covers least. */
  firstClear(centres: Iterable<Vector>, size: { width: number; height: number }): Vector | null {
    let best: Vector | null = null
    let bestCost = Infinity
    for (const centre of centres) {
      const cost = this.cost({}, labelBox(centre, size))
      if (cost < bestCost - SAME_COST) {
        best = centre
        bestCost = cost
        if (cost === 0) break
      }
    }
    return best
  }

  private keep(item: LabelItem, spot: LabelSpot, rank?: string): LabelSpot {
    const box = this.boxAt(item, spot.t, spot.offset)
    const taken = { box, words: textBox(box), rank }
    this.taken.insert(box, taken)
    if (rank !== undefined) this.labels.set(rank, taken)
    return spot
  }

  private *takenNear(box: Box, rank?: string): Iterable<Taken> {
    for (const taken of this.taken.query(box)) {
      if (rank === undefined || taken.rank === undefined || taken.rank < rank) yield taken
    }
  }

  /** The part of the words that would not show with a label in this box: its own, and
   * those of the label there that loses most. From 0 to 1, more if several things hide them. */
  private hiddenWords(box: Box, rank?: string) {
    const words = textBox(box)
    const area = Math.max(1, words.width * words.height)
    let own = 0
    let others = 0
    let wordsTouch = false
    for (const shape of this.shapesNear(words)) own += overlapArea(words, shape) / area
    for (const label of this.takenNear(box, rank)) {
      if (!label.words) continue
      if (overlapArea(words, label.words) > 0) wordsTouch = true
      own += overlapArea(words, label.box) / area
      others = Math.max(others, overlapArea(box, label.words) / Math.max(1, label.words.width * label.words.height))
    }
    return { own, others, wordsTouch }
  }

  private boxAt(item: LabelItem, t: number, offset: number): Box {
    return labelBox(labelCentre(item.pointAt(t), item.tangentAt(t), offset), item.size)
  }

  private cost(item: Pick<LabelItem, 'avoid'>, box: Box, rank?: string): number {
    return costAmong(item, box, this.shapesNear(box), this.takenNear(box, rank))
  }
}

/** How far from its line a label of this size may reach. */
function labelReach(size: { width: number; height: number }, gap = 0): { x: number; y: number } {
  // The farthest its centre may be, then half of its box.
  const away = Math.max(LABEL_OFFSET_LIMIT, Math.hypot(size.width, size.height) / 2 + CLEARANCE)
  return { x: size.width / 2 + away + gap, y: size.height / 2 + away + gap }
}

/** A connection as `DiagramLabels` needs it. */
export interface LabelledLine {
  id: string
  gap?: number
  /** Hidden, and shown for a while by a selection: its label goes after all the
   * others, which so do not make room for it. */
  late: boolean
  segments: readonly StrokeSegment[]
  /** Its arrowhead and its source dot. */
  ends: readonly Box[]
  /** Absent when it has no label. */
  size?: { width: number; height: number }
  stored: LabelSpot | null
  avoid: readonly Box[]
  pointAt: (t: number) => Vector
  tangentAt: (t: number) => Vector
}

interface KnownLine {
  line: LabelledLine
  rank: string
  /** Everywhere its label may go. */
  near: Box | null
  unblock: Array<() => void>
}

const sameBox = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
const sameBoxes = (a: readonly Box[], b: readonly Box[]) => a.length === b.length && a.every((box, i) => sameBox(box, b[i]))
const sameSegment = (a: StrokeSegment, b: StrokeSegment) =>
  a.x0 === b.x0 && a.y0 === b.y0 && a.cp1x === b.cp1x && a.cp1y === b.cp1y
  && a.cp2x === b.cp2x && a.cp2y === b.cp2y && a.x1 === b.x1 && a.y1 === b.y1

/** Whether nothing that decides where the label goes differs. */
function sameLine(a: LabelledLine, b: LabelledLine): boolean {
  return a.gap === b.gap && a.size?.width === b.size?.width && a.size?.height === b.size?.height
    && a.stored?.t === b.stored?.t && a.stored?.offset === b.stored?.offset
    && a.segments.length === b.segments.length && a.segments.every((s, i) => sameSegment(s, b.segments[i]))
    && sameBoxes(a.ends, b.ends) && sameBoxes(a.avoid, b.avoid)
}

/**
 * The place of every label of a diagram. It depends on the diagram and on what is
 * hidden in it, not on which part of it is on screen, nor on the order it is listed
 * in: that order is not the same for someone who saw the connections arrive and for
 * someone who opens the diagram.
 *
 * Labels go stored ones first, then by id. After a change, only those that something
 * changed next to are placed again, which gives the places a new start would.
 */
export class DiagramLabels {
  readonly placer: LabelPlacer
  readonly spots = new Map<string, LabelSpot>()
  /** The farthest any label may reach from its line. */
  reach = { x: 0, y: 0 }
  private lines = new Map<string, KnownLine>()
  private shapes: ReadonlyMap<string, Box> = new Map()

  /** `shapesNear` answers for the same shapes as the last `update` was given. */
  constructor(shapesNear: (box: Box) => Iterable<Box>) {
    this.placer = new LabelPlacer(shapesNear)
  }

  update(shapes: ReadonlyMap<string, Box>, lines: readonly LabelledLine[]): void {
    // Where something came, went or moved.
    const changes = new SpatialGridIndex<Box>(160)
    let changed = false
    const mark = (box: Box) => {
      changes.insert(box, box)
      changed = true
    }
    const isChanged = (near: Box) => {
      if (changed) for (const box of changes.query(near)) if (overlapArea(near, box) > 0) return true
      return false
    }

    for (const [id, box] of shapes) {
      const before = this.shapes.get(id)
      if (before && sameBox(before, box)) continue
      if (before) mark(before)
      mark(box)
    }
    for (const [id, before] of this.shapes) if (!shapes.has(id)) mark(before)
    this.shapes = shapes

    const gone = this.lines
    this.lines = new Map()
    const fresh: KnownLine[] = []
    const reach = { x: 0, y: 0 }
    const ranked = lines.map((line) => ({ line, rank: `${line.late ? 1 : 0}${line.stored ? 0 : 1}${line.id}` }))
    for (const { line, rank } of ranked.sort((a, b) => (a.rank < b.rank ? -1 : 1))) {
      if (line.size) {
        const own = labelReach(line.size, line.gap)
        reach.x = Math.max(reach.x, own.x)
        reach.y = Math.max(reach.y, own.y)
      }
      const before = gone.get(line.id)
      if (before && before.rank === rank && sameLine(before.line, line)) {
        this.lines.set(line.id, before)
        gone.delete(line.id)
      } else {
        const known = { line, rank, near: labelArea(line), unblock: [] }
        this.lines.set(line.id, known)
        fresh.push(known)
      }
    }
    this.reach = reach

    for (const { line, rank, unblock } of gone.values()) {
      unblock.forEach((free) => free())
      line.ends.forEach(mark)
      const box = this.placer.boxOf(rank)
      if (box) mark(box)
      this.placer.release(rank)
      this.spots.delete(line.id)
    }
    for (const { line, unblock } of fresh) {
      for (const box of line.ends) {
        unblock.push(this.placer.block(box, line.late ? '1' : '0'))
        mark(box)
      }
    }

    // In the order of the ranks: a label that moves is a change for those after it only.
    for (const { line, rank, near } of this.lines.values()) {
      if (!near || !line.size) continue
      const before = this.placer.boxOf(rank)
      if (before && !isChanged(near)) continue
      this.placer.release(rank)
      const item = labelItem(line, line.size)
      this.spots.set(line.id, line.stored ? this.placer.placeStored(item, line.stored, rank) : this.placer.place(item, rank))
      const after = this.placer.boxOf(rank)!
      if (before && sameBox(before, after)) continue
      if (before) mark(before)
      mark(after)
    }
  }

  /** Where the label of this line will stay if the user lets it go at `asked`. */
  landing(id: string, asked: LabelSpot): LabelSpot {
    const { line, rank } = this.lines.get(id) ?? {}
    if (!line?.size || !rank) return asked
    // Before the labels nobody placed: these make room for it.
    return this.placer.landing(labelItem(line, line.size), asked, rank, `${line.late ? 1 : 0}1`)
  }
}

function labelItem({ avoid, pointAt, tangentAt, segments, gap }: LabelledLine, size: { width: number; height: number }): LabelItem {
  return { size, gap, avoid, pointAt, tangentAt, length: pathLength(segments) }
}

/** Everywhere the label of this line may go: a curve stays among its control points. */
function labelArea({ segments, size, gap }: LabelledLine): Box | null {
  if (!size || segments.length === 0) return null
  const xs = segments.flatMap((s) => [s.x0, s.cp1x, s.cp2x, s.x1])
  const ys = segments.flatMap((s) => [s.y0, s.cp1y, s.cp2y, s.y1])
  const reach = labelReach(size, gap)
  const x = Math.min(...xs) - reach.x
  const y = Math.min(...ys) - reach.y
  return { x, y, width: Math.max(...xs) + reach.x - x, height: Math.max(...ys) + reach.y - y }
}
