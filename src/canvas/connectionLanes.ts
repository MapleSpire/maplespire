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
 * Lanes: connections that would be drawn on exactly the same line are drawn side
 * by side instead.
 *
 * Two connections between the same two shapes, both free (or both locked to the
 * same two anchors) and without bend points, resolve to the same two edge points,
 * so the second one painted hid the first with its label. So does a free one next
 * to one locked to the middle of the faces, when the shapes are level: only the
 * points tell (`endsOf`). A connection with bend points, or locked to anchors
 * nobody else uses, already has its own line and is left where the user put it.
 */

export type LaneFace = 'top' | 'bottom' | 'left' | 'right'

export interface LaneConnection {
  id: string
  fromId: string
  toId: string
  lockedToAnchors?: boolean
  fromAnchor?: number
  toAnchor?: number
  waypoints?: readonly unknown[]
}

export interface Lane {
  /** Signed distance from the shared line, in lanes, along the connection's OWN normal. */
  step: number
  /** How many connections share the line. */
  count: number
}

/** Where a connection would leave and enter its shapes if it were alone. */
export interface LineEnds {
  from: { x: number; y: number }
  to: { x: number; y: number }
}

/** World px between two lanes: a one-line label (20 px) fits on each of them. */
export const LANE_GAP = 24
/** Lanes never use more than this part of the shorter face. */
const FACE_SHARE = 0.7
/** Lines whose ends are closer than this, in world px, look like one line. */
const SAME_LINE = 4

/**
 * The lane of every connection that shares its line with another one; the rest
 * are absent. Independent of the order of `connections`: a peer that lists them
 * otherwise draws the same picture.
 */
export function connectionLanes<C extends LaneConnection>(
  connections: readonly C[],
  endsOf?: (connection: C) => LineEnds | null,
): Map<string, Lane> {
  const pairs = new Map<string, C[]>()
  for (const c of connections) {
    if (c.fromId === c.toId || (c.waypoints?.length ?? 0) > 0) continue
    const key = c.fromId < c.toId ? `${c.fromId}|${c.toId}` : `${c.toId}|${c.fromId}`
    const pair = pairs.get(key)
    if (pair) pair.push(c)
    else pairs.set(key, [c])
  }

  const lanes = new Map<string, Lane>()
  for (const line of [...pairs.values()].flatMap((pair) => sharedLines(pair, endsOf))) {
    if (line.length < 2) continue
    // One direction, then the other: a request and its reply never swap sides
    // because of their ids, and arrows of one direction stay together.
    line.sort((a, b) => {
      const aForward = a.fromId < a.toId
      const bForward = b.fromId < b.toId
      if (aForward !== bForward) return aForward ? -1 : 1
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    line.forEach((c, i) => {
      const step = i - (line.length - 1) / 2
      // The normal turns over with the direction of the connection.
      lanes.set(c.id, { step: c.fromId < c.toId ? step : -step || 0, count: line.length })
    })
  }
  return lanes
}

/** The connections of one pair of shapes, one list for each line they are on. */
function sharedLines<C extends LaneConnection>(pair: C[], endsOf?: (connection: C) => LineEnds | null): C[][] {
  if (pair.length < 2) return []
  // Read from the smaller id, whichever way the connection goes.
  const anchors = (c: C) => {
    const [from, to] = c.lockedToAnchors ? [c.fromAnchor ?? '*', c.toAnchor ?? '*'] : ['*', '*']
    return c.fromId < c.toId ? `${from}|${to}` : `${to}|${from}`
  }
  const ends = new Map<C, LineEnds | null>()
  const endsFrom = (c: C) => {
    if (!ends.has(c)) {
      const own = endsOf?.(c) ?? null
      ends.set(c, own && c.fromId > c.toId ? { from: own.to, to: own.from } : own)
    }
    return ends.get(c)!
  }
  const near = (a: LineEnds['from'], b: LineEnds['from']) => Math.hypot(a.x - b.x, a.y - b.y) < SAME_LINE
  const onSameLine = (a: C, b: C) => {
    if (anchors(a) === anchors(b)) return true
    const [one, other] = [endsFrom(a), endsFrom(b)]
    return !!one && !!other && near(one.from, other.from) && near(one.to, other.to)
  }
  const lines: C[][] = []
  for (const c of [...pair].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const line = lines.find(([first]) => onSameLine(first, c))
    if (line) line.push(c)
    else lines.push([c])
  }
  return lines
}

/** Space kept between the outermost lane and the corner of the shape. */
const CORNER = 12
/** From this far off level, what one end slides no longer shows as a tilt. */
const LEVEL = 48

export interface LaneEnd {
  /** Where the shared line meets the outline. */
  edge: { x: number; y: number; face: LaneFace }
  /** The shape's box, or the part of it that has this face. */
  cx: number
  cy: number
  width: number
  height: number
}

const alongFace = (end: LaneEnd) => (end.edge.face === 'left' || end.edge.face === 'right' ? end.height : end.width)

/** World px between neighbouring lanes, given the two faces the lines run between. */
export function laneGap(count: number, source: LaneEnd, target: LaneEnd): number {
  const shorter = Math.max(0, Math.min(alongFace(source), alongFace(target)))
  return Math.min(LANE_GAP, (shorter * FACE_SHARE) / Math.max(1, count - 1))
}

const OUTWARD: Record<LaneFace, { x: number; y: number }> = {
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

const isUpright = ({ edge }: LaneEnd) => edge.face === 'left' || edge.face === 'right'
/** Where the shared line meets the face, measured along it. */
const along = (end: LaneEnd) => (isUpright(end) ? end.edge.y : end.edge.x)

/** How far the whole bundle has to slide along the face to be clear of its corners, and
 * how far it may: one lane going round a corner would leave by another side. */
function slide(end: LaneEnd, lane: Lane, gap: number): { least: number; most: number } {
  const centre = isUpright(end) ? end.cy : end.cx
  const room = Math.max(0, alongFace(end) / 2 - CORNER - ((lane.count - 1) / 2) * gap)
  return { least: centre - room - along(end), most: centre + room - along(end) }
}

/** The number nearest to 0 between these two. */
const nearestToZero = ({ least, most }: { least: number; most: number }) => Math.max(least, Math.min(most, 0))

/** Shifted along the normal of the line's travel at that end (out of the source's
 * face, into the target's), so lanes nest round a bend and round a U-turn instead
 * of crossing. */
function shifted({ edge }: LaneEnd, side: 'source' | 'target', lane: Lane, gap: number, at: number): { x: number; y: number } {
  const out = OUTWARD[edge.face]
  const d = (side === 'source' ? 1 : -1) * lane.step * gap
  return out.x !== 0 ? { x: edge.x, y: at + out.x * d } : { x: at - out.y * d, y: edge.y }
}

/**
 * Where a lane meets both faces, for a shared line that meets them at `edge`. When
 * that line runs straight across, so do the lanes: if the bundle has to slide along
 * one of the faces, it slides along the other too. Less and less so as the line
 * tilts, so that no end jumps while a shape is dragged.
 */
export function laneEnds(source: LaneEnd, target: LaneEnd, lane: Lane): LineEnds {
  const gap = laneGap(lane.count, source, target)
  const [a, b] = [slide(source, lane, gap), slide(target, lane, gap)]
  let [from, to] = [nearestToZero(a), nearestToZero(b)]
  const tilt = isUpright(source) === isUpright(target) ? Math.abs(along(source) - along(target)) : LEVEL
  if (tilt < LEVEL) {
    const both = { least: Math.max(a.least, b.least), most: Math.min(a.most, b.most) }
    const missing = Math.max(0, both.least - both.most)
    // Too little room to suit both: a few pixels into the corners do not show.
    const into = Math.min(missing / 2, Math.max(0, CORNER - missing / 2))
    const together = missing === 0 ? [nearestToZero(both), nearestToZero(both)]
      : a.least > b.most ? [a.least - into, b.most + into] : [a.most + into, b.least - into]
    const share = 1 - tilt / LEVEL
    from += (together[0] - from) * share
    to += (together[1] - to) * share
  }
  return {
    from: shifted(source, 'source', lane, gap, along(source) + from),
    to: shifted(target, 'target', lane, gap, along(target) + to),
  }
}
