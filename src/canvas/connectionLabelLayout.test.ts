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

import { describe, expect, it } from 'vitest'
import {
  LABEL_OFFSET_LIMIT, LabelPlacer, detailedLabelWidth, labelBox, labelCentre, labelSize, settleLabelOffset, storedLabelSpot, type Box, type LabelItem,
} from './connectionLabelLayout'

const ALONG_X = { x: 1, y: 0 }
const ALONG_Y = { x: 0, y: 1 }
const size = { width: 60, height: 20 }

/** A straight horizontal line from x = 0. */
const level = (length: number, over: Partial<LabelItem> = {}): LabelItem => ({
  size, length, pointAt: (t) => ({ x: t * length, y: 0 }), tangentAt: () => ALONG_X, ...over,
})
const boxOf = (item: LabelItem, spot: { t: number; offset: number }): Box =>
  labelBox(labelCentre(item.pointAt(spot.t), item.tangentAt(spot.t), spot.offset), item.size)
const overlap = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
/** The caller's spatial index only returns shapes near the box; here, all of them. */
const placerWith = (...shapes: Box[]) => new LabelPlacer(() => shapes)

describe('labelSize', () => {
  it('wraps to a narrow gap using the active font and preserves explicit lines and identifiers', () => {
    const room = detailedLabelWidth({ x: 210, y: 80 }, { x: 100, y: 80 })
    const paragraph = 'Reads the data and writes the log\n\nworkflow.completed'
    const size = labelSize(paragraph, s => s.length * 7, room)
    expect(size.lines).toEqual(['Reads the', 'data and', 'writes the', 'log', '', 'workflow.completed'])
    expect(size.lines.slice(0, 4).every(s => 7 * s.length + 16 <= room)).toBe(true)
    expect(labelSize(paragraph, s => s.length * 4, room).lines.length).toBeLessThan(size.lines.length)
  })

  it('is as wide as its longest line and as tall as all of them', () => {
    const one = labelSize('reads', (line) => line.length * 6)
    const two = labelSize('reads\nand writes', (line) => line.length * 6)
    expect(two.lines).toEqual(['reads', 'and writes'])
    expect(two.width - one.width).toBe(30)
    expect(two.height).toBeGreaterThan(one.height)
  })
})

describe('settleLabelOffset', () => {
  it.each([
    ['horizontal', ALONG_X, 10],
    ['vertical', ALONG_Y, 30],
  ])('puts a label on a %s line or clear of it, never half across', (_name, tangent, half) => {
    for (let asked = -LABEL_OFFSET_LIMIT; asked <= LABEL_OFFSET_LIMIT; asked++) {
      const offset = settleLabelOffset(asked, size, tangent)
      expect(offset === 0 || Math.abs(offset) > half, `asked ${asked}, got ${offset}`).toBe(true)
      if (offset !== 0) expect(Math.sign(offset)).toBe(Math.sign(asked))
    }
  })

  it('does not move a label it already settled', () => {
    for (const asked of [-40, -12, 0, 3, 12, 33]) {
      const once = settleLabelOffset(asked, size, ALONG_Y)
      expect(settleLabelOffset(once, size, ALONG_Y)).toBe(once)
    }
  })
})

describe('storedLabelSpot', () => {
  it('is null only when nobody placed the label', () => {
    expect(storedLabelSpot({})).toBeNull()
    expect(storedLabelSpot({ labelPosition: 0.3 })).toEqual({ t: 0.3, offset: 0 })
    expect(storedLabelSpot({ labelOffset: 12 })).toEqual({ t: 0.5, offset: 12 })
  })

  it('keeps a value from elsewhere inside the limits of the model', () => {
    expect(storedLabelSpot({ labelPosition: 3, labelOffset: -400 })).toEqual({ t: 1, offset: -LABEL_OFFSET_LIMIT })
  })
})

describe('LabelPlacer', () => {
  it('moves a stored multiline border away even when the words would just fit', () => {
    const item = level(400, { gap: 5, size: { width: 160, height: 44 } })
    const placer = placerWith()
    const centre = { t: 0.5, offset: 0 }
    const a = placer.placeStored(item, centre, 'a')
    const next = level(400, { ...item, pointAt: t => ({ x: t * 400, y: 42 }) })
    const b = placer.placeStored(next, centre, 'b')
    expect(a).toEqual(centre)
    const first = boxOf(item, a)
    const second = boxOf(next, b)
    expect(second.y - first.y - first.height).toBeGreaterThanOrEqual(5)
    expect(placer.boxOf('b')).toEqual(second)
  })

  it('puts a label in the middle of its line when nothing is in the way', () => {
    expect(placerWith().place(level(300))).toEqual({ t: 0.5, offset: 0 })
  })

  it('slides along the line out from under a shape', () => {
    const shape = { x: 200, y: -50, width: 150, height: 100 }
    const item = level(600)
    const spot = placerWith(shape).place(item)
    expect(spot.offset).toBe(0)
    expect(overlap(boxOf(item, spot), shape)).toBe(false)
  })

  it('separates the labels of two lines that cross', () => {
    const across = level(300)
    const down: LabelItem = { size, length: 300, pointAt: (t) => ({ x: 150, y: t * 300 - 150 }), tangentAt: () => ALONG_Y }
    const placer = placerWith()
    const first = boxOf(across, placer.place(across))
    const second = boxOf(down, placer.place(down))
    expect(overlap(first, second)).toBe(false)
  })

  it('goes around a label the user placed', () => {
    const placer = placerWith()
    const item = level(400)
    placer.placeStored(item, { t: 0.5, offset: 0 })
    const spot = placer.place(level(400))
    expect(overlap(boxOf(item, spot), boxOf(item, { t: 0.5, offset: 0 }))).toBe(false)
  })

  it('keeps a stored spot, even where it only loses its padding', () => {
    const item = level(400)
    const box = boxOf(item, { t: 0.3, offset: 15 })
    // Overlaps the label by 3 px, less than the padding round its words.
    const shape = { x: box.x + box.width - 3, y: box.y - 50, width: 80, height: 120 }
    expect(placerWith(shape).placeStored(item, { t: 0.3, offset: 15 })).toEqual({ t: 0.3, offset: 15 })
  })

  it.each([
    ['its side', (b: Box) => ({ x: b.x + b.width - 10, y: b.y - 50, width: 80, height: 120 })],
    ['its foot', (b: Box) => ({ x: b.x - 50, y: b.y + b.height - 6, width: 200, height: 80 })],
  ])('keeps a spot the user chose when a shape hides 2 px of words at %s', (_name, shapeAt) => {
    const item = level(400)
    const spot = { t: 0.3, offset: 15 }
    expect(placerWith(shapeAt(boxOf(item, spot))).placeStored(item, spot)).toEqual(spot)
  })

  it.each([['half', 0.5], ['a quarter', 0.25]])('moves a spot the user chose once %s of its words are hidden', (_name, share) => {
    const item = level(400)
    const box = boxOf(item, { t: 0.3, offset: 15 })
    const shape = { x: box.x + box.width - 8 - (box.width - 16) * share, y: box.y - 50, width: 80, height: 120 }
    const spot = placerWith(shape).placeStored(item, { t: 0.3, offset: 15 })
    const { x, y, width, height } = boxOf(item, spot)
    expect(overlap({ x: x + 8, y: y + 4, width: width - 16, height: height - 8 }, shape)).toBe(false)
  })

  it('keeps a grazed spot when its line turns a little or its words get wider', () => {
    // Stored just clear of a line going down; both change how far that is.
    const shape = { x: -200, y: 60, width: 148, height: 200 }
    for (const [width, slope] of [[60, 0], [61, 0], [60, 0.02], [60, -0.02], [58, 0.01]]) {
      const tangent = { x: Math.sin(slope), y: Math.cos(slope) }
      const item: LabelItem = { size: { width, height: 20 }, length: 300, pointAt: (t) => ({ x: 0, y: t * 300 }), tangentAt: () => tangent }
      const spot = placerWith(shape).placeStored(item, { t: 0.5, offset: 32 })
      expect(spot.t, `${width} px, slope ${slope}`).toBe(0.5)
      expect(spot.offset, `${width} px, slope ${slope}`).toBeGreaterThan(28)
    }
  })

  it('stays on a long line that has turned under it', () => {
    // 12 px cleared the line while it was level.
    const item: LabelItem = { size, length: 300, pointAt: (t) => ({ x: 0, y: t * 300 }), tangentAt: () => ALONG_Y }
    expect(placerWith().placeStored(item, { t: 0.5, offset: 12 })).toEqual({ t: 0.5, offset: 0 })
    const grazing = { x: 20, y: 100, width: 100, height: 100 }
    expect(placerWith(grazing).placeStored(item, { t: 0.5, offset: 12 })).toEqual({ t: 0.5, offset: 0 })
  })

  it('moves a hidden spot no farther than it has to', () => {
    const item = level(1000)
    const shape = { x: 760, y: -50, width: 80, height: 100 }
    const spot = placerWith(shape).placeStored(item, { t: 0.8, offset: 0 })
    const box = boxOf(item, spot)
    expect(overlap({ x: box.x + 8, y: box.y + 4, width: box.width - 16, height: box.height - 8 }, shape)).toBe(false)
    expect(Math.abs(spot.t - 0.8) * 1000).toBeLessThan(40 + box.width / 2 + 20)
    // Placed again from there, it stays.
    expect(placerWith(shape).placeStored(item, spot)).toEqual(spot)
  })

  it('is let go only where it will hold when something moves a little', () => {
    const item = level(1000)
    const asked = { t: 0.5, offset: 0 }
    const box = boxOf(item, asked)
    /** A shape over this part of the words. */
    const over = (share: number) => ({ x: box.x + box.width - 8 - (box.width - 16) * share, y: -50, width: 80, height: 100 })
    expect(placerWith(over(0.05)).landing(item, asked, 'a', 'b')).toEqual(asked)
    expect(placerWith(over(0.15)).placeStored(item, asked)).toEqual(asked)
    expect(placerWith(over(0.15)).landing(item, asked, 'a', 'b')).not.toEqual(asked)
  })

  it('goes to the same side of its line whatever the last digit of a distance', () => {
    // Too short for a label on it; both sides are as near, and browsers do not round Math.hypot alike.
    const sides = new Set<number>()
    for (let degrees = 1; degrees < 180; degrees++) {
      const tangent = { x: Math.cos((degrees * Math.PI) / 180), y: Math.sin((degrees * Math.PI) / 180) }
      const at = (t: number) => ({ x: 137.3 + (t - 0.5) * 20 * tangent.x, y: 71.9 + (t - 0.5) * 20 * tangent.y })
      const item: LabelItem = { size: { width: 24, height: 24 }, length: 20, pointAt: at, tangentAt: () => tangent }
      const spot = placerWith({ x: 137.3 - 3, y: 71.9 - 3, width: 6, height: 6 }).placeStored(item, { t: 0.5, offset: 0 })
      if (spot.offset !== 0) sides.add(Math.sign(spot.offset))
    }
    expect([...sides]).toEqual([1])
  })

  it('goes to the same place whatever the last digit of a length', () => {
    // Browsers do not round Math.hypot alike, and the places tried depend on the length.
    for (let length = 300; length <= 1500; length += 4) {
      const over = { x: length / 2 - 90, y: -100, width: 180, height: 200 }
      const places = [length * (1 - 2 ** -52), length, length * (1 + 2 ** -52)]
        .map((almost) => placerWith(over).placeStored({ ...level(length), length: almost }, { t: 0.5, offset: 0 }).t * length)
      expect(Math.max(...places) - Math.min(...places), `on ${length} px`).toBeLessThan(0.01)
    }
  })

  it.each([600, 1500, 3000])('goes no farther on a line of %i px than it has to, and looks no farther', (length) => {
    const looked: Box[] = []
    for (let shift = -40; shift <= 40; shift += 3) {
      const item = level(length)
      const shape = { x: length / 2 - 80 + shift, y: -100, width: 160, height: 200 }
      const placer = new LabelPlacer((box) => {
        looked.push(box)
        return [shape]
      })
      const { t, offset } = placer.placeStored(item, { t: 0.5, offset: 0 })
      const needed = 80 + size.width / 2 - 8 - Math.abs(shift)
      expect(offset).toBe(0)
      expect(Math.abs(t - 0.5) * length, `shape moved by ${shift}`).toBeLessThan(needed * 1.125 + 4)
    }
    for (const box of looked) expect(Math.abs(box.x + box.width / 2 - length / 2)).toBeLessThan(400)
  })

  it('goes back along its line rather than over its end', () => {
    // The nearest place clear of the shape would be on the arrowhead.
    const item = level(1000)
    const over = { x: 200, y: -100, width: 760, height: 200 }
    const { t } = placerWith(over).placeStored(item, { t: 0.85, offset: 0 })
    expect(t).toBeGreaterThan(0.1)
    expect(t).toBeLessThan(0.2)
  })

  it('slides a little along its line rather than off it when that is nearer', () => {
    const item: LabelItem = { ...level(1000), size: { width: 40, height: 20 } }
    const { x, width } = boxOf(item, { t: 0.5, offset: 0 })
    const words = width - 16
    const { t, offset } = placerWith({ x: x + 8 + words * 0.7, y: -5, width: 80, height: 10 }).placeStored(item, { t: 0.5, offset: 0 })
    expect(offset).toBe(0)
    expect((0.5 - t) * 1000).toBeGreaterThan(0)
    expect((0.5 - t) * 1000).toBeLessThan(words * 0.3 + 8)
  })

  it('does not tremble when it is dragged past a small gap', () => {
    const item: LabelItem = { ...level(900), size: { width: 40, height: 20 } }
    // The words, 24 px wide, only fit between the two shapes within 1 px.
    for (let gap = 300; gap < 340; gap += 1.7) {
      const placer = placerWith({ x: gap - 400, y: -100, width: 400, height: 200 }, { x: gap + 25, y: -100, width: 260, height: 200 })
      let seen = ''
      for (let x = gap + 30; x < gap + 280; x += 2) {
        const { t } = placer.landing(item, { t: x / 900, offset: 0 }, 'a', 'b')
        seen += t * 900 < gap + 30 ? '<' : '>'
      }
      expect(seen, `gap at ${gap}`).toMatch(/^<*>+$/)
    }
  })

  it('is not let go on the words of another label, even a little', () => {
    const across: LabelItem = { ...level(600), pointAt: (t) => ({ x: 300, y: (t - 0.5) * 600 }), tangentAt: () => ALONG_Y }
    for (const [mine, other] of [['1', '2'], ['2', '1']]) {
      const placer = placerWith()
      placer.placeStored(across, { t: 0.5, offset: 0 }, other)
      const words = placer.boxOf(other)!
      for (let x = 200; x <= 400; x += 1) {
        const spot = placer.landing(level(600), { t: x / 600, offset: 0 }, mine, '3')
        const box = boxOf(level(600), spot)
        const inner = { x: words.x + 8.01, y: words.y + 4.01, width: words.width - 16.02, height: words.height - 8.02 }
        expect(overlap(box, inner), `at ${x}`).toBe(false)
      }
    }
  })

  it('counts everything that hides its words', () => {
    const item = level(1000)
    const asked = { t: 0.5, offset: 0 }
    const { x, width } = boxOf(item, asked)
    const left = { x: x - 72 + 6, y: -50, width: 80, height: 100 }
    const right = { x: x + width - 8 - 6, y: -50, width: 80, height: 100 }
    expect(placerWith(left).placeStored(item, asked)).toEqual(asked)
    expect(placerWith(right).placeStored(item, asked)).toEqual(asked)
    expect(placerWith(left, right).placeStored(item, asked)).not.toEqual(asked)
  })

  it('gives way when it would hide the words of a label already there', () => {
    const placer = placerWith()
    const small: LabelItem = { ...level(400), size: { width: 28, height: 20 } }
    const wide: LabelItem = { ...level(400), size: { width: 260, height: 20 } }
    placer.placeStored(small, { t: 0.5, offset: 0 })
    const spot = placer.placeStored(wide, { t: 0.5, offset: 0 })
    expect(overlap(boxOf(wide, spot), boxOf(small, { t: 0.5, offset: 0 }))).toBe(false)
  })

  it('takes a spot from an older auto-layout off a line it would hide', () => {
    const down: LabelItem = { size: { width: 100, height: 20 }, length: 50, pointAt: (t) => ({ x: 0, y: t * 50 }), tangentAt: () => ALONG_Y }
    expect(Math.abs(placerWith().placeStored(down, { t: 0.5, offset: 12 }).offset)).toBeGreaterThan(50)
    // Dropped on the line, it stays there: that is what was asked.
    expect(placerWith().placeStored(down, { t: 0.5, offset: 0 })).toEqual({ t: 0.5, offset: 0 })
  })

  it('moves a stored spot whose words are under a shape', () => {
    // What an older auto-layout stored for a line going down into a gap.
    const item: LabelItem = { size, length: 300, pointAt: (t) => ({ x: 0, y: t * 300 }), tangentAt: () => ALONG_Y }
    const shape = { x: -200, y: 60, width: 190, height: 200 }
    const spot = placerWith(shape).placeStored(item, { t: 0.5, offset: 22 })
    expect(spot.t).toBe(0.5)
    expect(overlap(boxOf(item, spot), shape)).toBe(false)
  })

  it('sits beside a line it would hide', () => {
    const spot = placerWith().place(level(70))
    expect(Math.abs(spot.offset)).toBeGreaterThan(size.height / 2)
  })

  it('keeps off the bend points of its own line', () => {
    const bend = { x: 145, y: -5, width: 10, height: 10 }
    const item = level(300, { avoid: [bend] })
    expect(overlap(boxOf(item, placerWith().place(item)), bend)).toBe(false)
  })
})
