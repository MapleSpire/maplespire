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
import { boardCaption, fitTitle, titleTransform } from './boardType'

const measure = (value: string, em: number) => Array.from(value).length * em * .5
it('measures pasted cable captions as one line', () => {
  expect(boardCaption('  dépose/consulte\r\n  le\tpermis \n')).toBe('dépose/consulte le permis')
})

describe('3D name layout', () => {
  it('keeps both ends of a real long French name on the plate', () => {
    const text = 'Registre des Entreprises du Québec'
    const result = fitTitle(text, 182, 65, measure)
    expect(result.text.split('\n')).toHaveLength(2)
    expect(result.text.replace('\n', ' ')).toBe(text)
    expect(result.abbreviated).toBe(false)
    expect(result.width * result.scale).toBeLessThanOrEqual(182)
  })

  it('wraps unbroken IDs and ends a bounded preview at a grapheme boundary', () => {
    const id = 'A'.repeat(15)
    expect(fitTitle(id, 65, 60, measure).text.replaceAll('\n', '')).toBe(id)
    const mark = 'e\u0301'
    const result = fitTitle(mark.repeat(100), 65, 45, measure)
    expect(result.abbreviated).toBe(true)
    expect(result.text).toMatch(/…$/)
    expect(result.text.replaceAll(mark, '').replaceAll('\n', '')).toBe('…')
    expect(result.height * result.scale).toBeLessThanOrEqual(45)
  })

  it('never grows beyond the space available, even on a tiny plate', () => {
    const fit = fitTitle('WW', 7, 8, measure)
    expect(fit.width * fit.scale).toBeLessThanOrEqual(7)
    expect(fit.height * fit.scale).toBeLessThanOrEqual(8)
    const box = { height: 16, xRoom: 1.48, baseScale: 1, top: 40, bottom: 56, compactTop: 40, compactBottom: 80 }
    expect(titleTransform(box, 2, true)).toEqual({ sx: 1, sy: 1, center: 48 })
    const far = titleTransform(box, .2, false)
    expect(far.sx).toBeGreaterThan(1)
    expect(far.sx).toBeLessThanOrEqual(box.xRoom)
    expect(far.sy * box.height).toBeLessThanOrEqual(40)
    expect(far.center).toBe(60)
  })
})
