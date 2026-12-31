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

/**
 * Regression, defect 2026-10-17: a shape carrying a catalog `icon` name but no
 * `iconAssignment` (written by the AI tools and the Structurizr import before
 * they wrote assignments) drew a generated letter badge instead of its logo.
 * The engine must resolve the catalog artwork by name for such shapes, keep
 * the letter badge for names truly absent from the catalog, and never let the
 * catalog override an assignment.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { C4Object } from '../../types'
import { CanvasEngine } from './CanvasEngine'
import { loadIconCatalog, resetIconCatalogForTests } from '../../lib/technologies/shapeIconArtwork'
import { getIconByName } from '../../lib/techIcons'
import { seededTechnologyUsages, selectGenericShapeIcon, selectTechnologyAsIcon } from '../../lib/technologyUsage'
import { getThemeIconPacks } from '../../themes/iconCatalog'
import { getTheme } from '../../themes/registry'
import { resolveTechnologyIconPath } from '../../lib/technologies/iconPath'
import { artworkOf } from '../../lib/export/structurizrArtwork'
import { exportIconHrefs, renderExportSvg } from '../../lib/export/svg'

// From the catalog itself: the artwork files differ between distributions.
const REACT_LIGHT = getIconByName('React')!.iconLight!
const REACT_DARK = getIconByName('React')!.iconDark!

function object(id: string, extra: Partial<C4Object> = {}): C4Object {
  return {
    id,
    type: 'app',
    name: `${id} title`,
    position: { x: 0, y: 0 },
    size: { width: 220, height: 140 },
    tagAssignments: {},
    tagOrder: [],
    scope: 'internal',
    status: 'live',
    properties: {},
    ...extra,
  } as C4Object
}

const drawImage = vi.fn()
const fillText = vi.fn()
const addColorStop = vi.fn()

class DrawingPath {
  static paths: DrawingPath[] = []
  constructor() { DrawingPath.paths.push(this) }
  roundRect() {}
  bezierCurveTo() {}
  quadraticCurveTo() {}
  moveTo = vi.fn()
  lineTo = vi.fn()
  ellipse = vi.fn()
  closePath = vi.fn()
}

function context(): CanvasRenderingContext2D {
  const functions = new Map<PropertyKey, ReturnType<typeof vi.fn>>()
  return new Proxy({} as CanvasRenderingContext2D, {
    get(_target, key) {
      if (key === 'canvas') return { width: 160, height: 160 }
      if (key === 'measureText') return (text: string) => ({
        width: text.length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2,
      })
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop })
      if (key === 'getTransform') return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
      if (key === 'drawImage') return drawImage
      if (key === 'fillText') return fillText
      let fn = functions.get(key)
      if (!fn) {
        fn = vi.fn()
        functions.set(key, fn)
      }
      return fn
    },
    set() {
      return true
    },
  })
}

class FakeImage {
  static created: FakeImage[] = []
  src = ''
  crossOrigin = ''
  complete = false
  naturalWidth = 0
  naturalHeight = 0
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeImage.created.push(this)
  }
  load(width = 64, height = 64) {
    this.complete = true
    this.naturalWidth = width
    this.naturalHeight = height
    this.onload?.()
  }
}

const noop = () => undefined
const callbacks = {
  onObjectSelect: noop, onObjectDoubleClick: noop, onGroupDoubleClick: noop, onConnectionSelect: noop,
  onConnectionDoubleClick: noop, onConnectionLabelMove: noop, onConnectionWaypointsChange: noop,
  onConnectionStart: noop, onConnectionEnd: noop, onConnectionAnchorMove: noop, onZoom: noop,
  onCommentClick: noop, onCommentMove: noop, onContextMenu: noop, onGroupSelect: noop, onCopyApply: noop,
  onExpandClick: noop,
}

let contextSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetIconCatalogForTests()
  drawImage.mockClear()
  fillText.mockClear()
  addColorStop.mockClear()
  DrawingPath.paths = []
  FakeImage.created = []
  vi.stubGlobal('Image', FakeImage)
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal('Path2D', class Path2D {
    roundRect = noop
    ellipse = noop
  })
  contextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context())
  Object.defineProperty(document, 'fonts', { value: new EventTarget(), configurable: true })
})

afterEach(() => {
  contextSpy.mockRestore()
  vi.unstubAllGlobals()
  delete (document as unknown as { fonts?: unknown }).fonts
})

function engineWith(objects: C4Object[], theme: 'light' | 'dark' = 'light') {
  const canvas = document.createElement('canvas')
  canvas.width = 1600
  canvas.height = 900
  const engine = new CanvasEngine(canvas, callbacks)
  engine.setResolvedTheme(theme)
  engine.setData(objects, [])
  engine.setViewport({ x: 20, y: 200, scale: 1 })
  const render = () => (engine as unknown as { render: () => void }).render()
  return { engine, render }
}

describe('pinned local theme icons', () => {
  const pack = getThemeIconPacks().find(({ id }) => id === 'studio')!
  const mobile = pack.icons.find(({ glyph }) => glyph === 'mobile')!
  const usages = seededTechnologyUsages('api', ['Node.js'])
  const picked = selectGenericShapeIcon({ technologyUsages: usages }, {
    name: mobile.name, iconLightPath: mobile.iconLight,
  })

  it('draws the selected painter instead of inferring a symbol from the name or changing the usage', () => {
    const { engine, render } = engineWith([object('api', picked)])
    const draw = vi.spyOn(getTheme(pack.id)!.canvas2d!.art!, 'icon')
    try {
      expect(picked.technologyUsages).toEqual(usages)
      expect(picked.iconAssignment).toEqual({
        source: 'generic', mode: 'explicit', iconLightPath: mobile.iconLight, displayName: mobile.name,
      })
      render()
      expect(draw.mock.calls.map((args) => args[1])).toEqual(['mobile'])
      expect(FakeImage.created).toHaveLength(0)
    } finally {
      draw.mockRestore()
      engine.destroy()
    }
  })

  it.each(['automatic', 'pinned'])('places only the first logo beside the type with %s artwork', async (mode) => {
    await loadIconCatalog()
    vi.stubGlobal('Path2D', class Path2D { roundRect() { noop() } })
    const obj = object('api', mode === 'pinned' ? picked : { technologyUsages: usages })
    const { engine, render } = engineWith([obj])
    engine.setShowScenery(false)
    engine.setSkin(getTheme('studio')!.light)
    try {
      render()
      // Every Studio application uses the same light plate in a light app.
      const node = getIconByName('Node.js')!
      const image = FakeImage.created.find((img) => img.src === node.iconLight)
      expect(image).toBeDefined()
      image!.load()
      drawImage.mockClear()
      fillText.mockClear()
      render()
      expect(drawImage).toHaveBeenCalledTimes(1)
      const [logo, x, y, width, height] = drawImage.mock.calls[0]
      expect([logo, width, height]).toEqual([image, 14, 14])
      const type = fillText.mock.calls.find(([label]) => label === 'App')
      expect(type).toBeDefined()
      expect(x + width).toBeLessThan(type![1])
      // diagramText uses the alphabetic baseline, 3px below the optical centre in this context.
      expect(y + height / 2).toBeCloseTo(type![2] - 3)
      expect(fillText.mock.calls.map(([label]) => label).join(' ')).not.toMatch(/Node| · /)
    } finally {
      engine.destroy()
    }
  })

  it('fits the pinned storage illustration between the cylinder lid and the title', () => {
    vi.stubGlobal('Path2D', DrawingPath)
    const pack = getThemeIconPacks().find(({ id }) => id === 'c4')!
    const db = pack.icons.find(({ glyph }) => glyph === 'sql')!
    const theme = getTheme(pack.id)!
    const obj = object('orders', {
      type: 'store', name: 'Orders DB', size: { width: 188, height: 146 },
      ...selectGenericShapeIcon({}, { name: db.name, iconLightPath: db.iconLight }),
    })
    const { engine, render } = engineWith([obj])
    engine.setShowScenery(false)
    engine.setSkin(theme.light)
    const draw = vi.spyOn(theme.canvas2d!.art!, 'icon')
    try {
      render()
      const [, glyph, x, y, size] = draw.mock.calls[0]
      expect(glyph).toBe('sql')
      expect(size).toBeGreaterThan(36)
      expect(x).toBe(94)
      const lid = DrawingPath.paths.find(p => p.ellipse.mock.calls.length === 2)!
      const [, cy, , ry] = lid.ellipse.mock.calls[0]
      expect(y - size / 2).toBeGreaterThan(cy + ry)
      expect(y + size / 2).toBeLessThan(engine.getObjectTextBounds(obj.id)!.title.y)
    } finally {
      draw.mockRestore()
      engine.destroy()
    }
  })

  it('embeds a pinned theme picture and the first usage logo in the SVG without its name', async () => {
    const web = pack.icons.find(({ glyph }) => glyph === 'web')!
    const shape = object('service', selectGenericShapeIcon({ technologyUsages: usages }, {
      name: web.name, iconLightPath: web.iconLight,
    }))
    const url = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,Ag==')
    const fetchLogo = vi.fn(async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } }))
    try {
      const icons = await exportIconHrefs([shape], 'light', fetchLogo)
      expect(fetchLogo).toHaveBeenCalledTimes(1)
      expect(fetchLogo).toHaveBeenCalledWith(getIconByName('Node.js')!.iconLight)
      const svg = renderExportSvg({
        diagramName: 'Details', objects: [shape], groups: [], connections: [], connectionGeoms: [],
        skin: getTheme('default')!.light,
      }, { icons, measure: (text) => text.length * 6 })
      expect(svg.match(/<use href="#ms-icon-/g)).toHaveLength(2)
      expect(svg).toContain('scale(0.7)')
      expect(svg).toContain('>App</text>')
      expect(svg).not.toContain('Node.js')
    } finally {
      url.mockRestore()
    }
  })

  it('resolves the local reference for images and exports without putting image bytes in the assignment', () => {
    const url = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValueOnce('data:image/png;base64,AA==')
      .mockReturnValueOnce('data:image/png;base64,AQ==')
    try {
      expect(resolveTechnologyIconPath('light', mobile.iconLight)).toBe('data:image/png;base64,AA==')
      expect(artworkOf(object('api', picked), 'light')?.path).toBe('data:image/png;base64,AA==')
      expect(resolveTechnologyIconPath('dark', mobile.iconLight)).toBe('data:image/png;base64,AQ==')
      expect(resolveTechnologyIconPath('light', mobile.iconLight + '-unknown')).toBeUndefined()
      expect(url).toHaveBeenCalledTimes(2)
    } finally {
      url.mockRestore()
    }
  })
})

describe('illustrated card positions', () => {
  it.each(['studio', 'cyberpunk', 'graffiti', 'eightbit', 'c4'])('keeps the same system layout with a pinned logo in %s', id => {
    vi.stubGlobal('Path2D', DrawingPath)
    const obj = object('web', { type: 'system', name: 'SharePoint', shortDescription: 'Documents', size: { width: 200, height: 150 } })
    const logo = selectGenericShapeIcon({}, { name: 'React', iconLightPath: REACT_LIGHT, iconDarkPath: REACT_DARK })
    const { engine, render } = engineWith([])
    engine.setShowScenery(false)
    engine.setSkin(getTheme(id)!.dark)
    try {
      for (const compact of [true, false]) {
        engine.setData([obj], [], [], [], [], new Set(), compact)
        render()
        const before = engine.getObjectTextBounds(obj.id)!
        engine.setData([{ ...obj, ...logo }], [], [], [], [], new Set(), compact)
        render()
        const image = FakeImage.created.find(img => img.src === REACT_DARK || img.src === REACT_LIGHT)!
        image.load()
        drawImage.mockClear()
        render()
        expect(engine.getObjectTextBounds(obj.id)).toEqual(before)
        const [, x, y, width, height] = drawImage.mock.calls[0]
        expect(x + width / 2).toBeCloseTo(100)
        expect(y).toBeGreaterThan(0)
        expect(y + height).toBeLessThan(before.title.y)
      }
    } finally {
      engine.destroy()
    }
  })
})

describe('C4 Model illustrated cards', () => {
  beforeEach(() => { vi.stubGlobal('Path2D', DrawingPath) })
  const theme = getTheme('c4')!
  const logo = selectGenericShapeIcon({}, { name: 'React', iconLightPath: REACT_LIGHT, iconDarkPath: REACT_DARK })

  it('keeps the prototype summary size and closing bracket when long text is truncated', () => {
    const obj = object('orders', { type: 'store', size: { width: 200, height: 158 },
      shortDescription: 'Indexe les demandes de permis et les documents déposés',
      technologyUsages: seededTechnologyUsages('orders', ['A very long technology name used for storage']),
    })
    const { engine, render } = engineWith([obj])
    engine.setShowScenery(false)
    engine.setSkin(theme.dark)
    try {
      render()
      const labels = fillText.mock.calls.map(([label]) => label)
      expect(labels.some(text => /^\[.+…\]$/.test(text))).toBe(true)
      expect(labels.some(text => /^Indexe.*…$/.test(text))).toBe(true)
      expect(engine.getObjectTextBounds(obj.id)!.description!.fontSize).toBeCloseTo(13.55)
    } finally {
      engine.destroy()
    }
  })

  it.each(['system', 'store', 'app', 'component', 'actor'] as const)(
    'keeps the type above the separator and the editable description below it (%s)', (type) => {
      const obj = object('vis', { type, name: 'Orders', size: { width: 160, height: 100 }, shortDescription: 'Summary' })
      const { engine, render } = engineWith([])
      engine.setShowScenery(false)
      try {
        for (const skin of [theme.dark, theme.light]) {
          engine.setSkin(skin)
          for (const scope of ['internal', 'external'] as const) {
            for (const pin of [{}, logo]) {
              engine.setData([{ ...obj, scope, ...pin }], [], [], [], [], new Set(), true)
              DrawingPath.paths = []
              fillText.mockClear()
              addColorStop.mockClear()
              render()
              const { title, description } = engine.getObjectTextBounds(obj.id)!
              const labels = fillText.mock.calls.map(([text]) => text)
              const badge = fillText.mock.calls.find(([text]) => /^\[.+\]$/.test(text))!
              const rule = DrawingPath.paths.find(path => path.lineTo.mock.calls.length === 1
                && path.moveTo.mock.calls[0]?.[1] === path.lineTo.mock.calls[0][1])
              expect(rule, labels.join(' ')).toBeDefined()
              const ruleY = rule!.moveTo.mock.calls[0][1]
              expect(labels.indexOf(badge[0])).toBeLessThan(labels.indexOf('Summary'))
              expect(title.y + title.height).toBeLessThan(badge[2] - 3)
              expect(badge[2] - 3).toBeLessThanOrEqual(ruleY - 6)
              expect(description!.y).toBeGreaterThanOrEqual(ruleY + 3)
              expect(engine.objectTextBandAt(obj.id, 80, description!.y + 1)).toBe('description')
              if (type === 'system') {
                expect(addColorStop).toHaveBeenCalledWith(0, '#145a9f')
                expect(addColorStop).toHaveBeenCalledWith(1, '#084688')
              }
              if (type === 'app') {
                expect(addColorStop).toHaveBeenCalledWith(0, '#2580d2')
                expect(addColorStop).toHaveBeenCalledWith(1, '#126cbb')
              }
              if (type === 'store') {
                expect(DrawingPath.paths.filter(path => path.ellipse.mock.calls.length)).toHaveLength(3)
              }
            }
          }
        }
      } finally {
        engine.destroy()
      }
    },
  )

  it.each([[160, 100], [200, 158]])('positions both actions below the drawn %d × %d lid, above the title', (width, height) => {
    const obj = object('db', { type: 'store', size: { width, height }, links: [{ url: 'https://example.com', label: 'Docs' }] })
    const { engine, render } = engineWith([obj])
    engine.setShowScenery(false)
    engine.setSkin(theme.dark)
    engine.setRelatedDiagramObjectIds(new Set([obj.id]))
    const inside = engine as unknown as {
      renderExpandIcon: (ctx: CanvasRenderingContext2D, x: number, y: number) => void
      renderLinkIcon: (ctx: CanvasRenderingContext2D, x: number, y: number) => void
      isClickOnExpandIndicator: (obj: C4Object, x: number, y: number) => boolean
      isClickOnLinkIndicator: (obj: C4Object, x: number, y: number) => boolean
    }
    const expand = vi.spyOn(inside, 'renderExpandIcon')
    const link = vi.spyOn(inside, 'renderLinkIcon')
    try {
      render()
      const body = DrawingPath.paths.find(p => p.ellipse.mock.calls.length === 2)!
      const [, cy, , ry] = body.ellipse.mock.calls[0]
      const [, x, y] = expand.mock.calls[0]
      const [, lx, ly] = link.mock.calls[0]
      expect(ly).toBe(y)
      expect(y - 5).toBeGreaterThanOrEqual(cy + ry)
      expect(y + 5).toBeLessThan(engine.getObjectTextBounds(obj.id)!.title.y)
      expect(inside.isClickOnExpandIndicator(obj, x, y)).toBe(true)
      expect(inside.isClickOnLinkIndicator(obj, lx, ly)).toBe(true)
    } finally {
      engine.destroy()
    }
  })
})

describe('2D technology icon: catalog artwork for a bare icon name', () => {
  it.each(['studio', 'maplespire'] as const)('keeps a legacy icon and a missing icon fallback on %s cards', async (id) => {
    await loadIconCatalog()
    vi.stubGlobal('Path2D', class {
      roundRect() { noop() }
      ellipse = noop
      moveTo = noop
      lineTo = noop
      quadraticCurveTo = noop
      bezierCurveTo = noop
      closePath = noop
    })
    const { engine, render } = engineWith([
      object('web', { icon: 'React' }),
      object('cache', { icon: 'ZZ', position: { x: 250, y: 0 } }),
    ])
    engine.setShowScenery(false)
    engine.setSkin(getTheme(id)!.light)
    try {
      render()
      const image = FakeImage.created.find((img) => img.src === REACT_LIGHT)
      expect(image).toBeDefined()
      image!.load()
      drawImage.mockClear()
      fillText.mockClear()
      render()
      expect(drawImage.mock.calls.some(([img]) => img === image)).toBe(true)
      expect(fillText).toHaveBeenCalledWith('ZZ', expect.any(Number), expect.any(Number))
    } finally {
      engine.destroy()
    }
  })

  it('waits for the frame that requests the logo and the frame that paints it before exporting', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    const { engine } = engineWith([object('web', { icon: 'React' })])
    engine.setConnectionAnimationsEnabled(false)
    const next = () => frames.shift()!(0)
    try {
      next()
      expect(fillText).toHaveBeenCalledWith('R', expect.any(Number), expect.any(Number))
      const ready = vi.fn()
      const pending = engine.whenIconsSettled().then(ready)
      await loadIconCatalog()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      // The export check was queued before the catalog's repaint.
      next()
      await vi.advanceTimersByTimeAsync(100)
      expect(ready).not.toHaveBeenCalled()
      expect(FakeImage.created).toHaveLength(0)
      next()
      const image = FakeImage.created.find(img => img.src === REACT_LIGHT)!
      image.load()
      next()
      await vi.advanceTimersByTimeAsync(100)
      expect(ready).not.toHaveBeenCalled()
      next()
      expect(drawImage).toHaveBeenCalledWith(image, expect.any(Number), expect.any(Number), 20, 20)
      next()
      await pending
      expect(ready).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      engine.destroy()
    }
  })

  it('draws the catalog logo for an `icon` with no assignment, once the catalog has loaded', async () => {
    expect(REACT_LIGHT).toMatch(/^\/icons\//)
    expect(REACT_DARK).toMatch(/^\/icons\//)
    const { engine, render } = engineWith([object('web', { icon: 'React' })])
    render() // first frame: catalog not loaded yet → letter badge, load requested
    expect(fillText).toHaveBeenCalledWith('R', expect.any(Number), expect.any(Number))
    await loadIconCatalog()

    render() // catalog available → the logo is requested
    const image = FakeImage.created.find((img) => img.src === REACT_LIGHT)
    expect(image, `requested: ${FakeImage.created.map((i) => i.src).join(', ')}`).toBeDefined()
    image!.load()
    drawImage.mockClear()
    render()
    expect(drawImage).toHaveBeenCalledWith(image, expect.any(Number), expect.any(Number), 20, 20)
    engine.destroy()
  })

  // Regression, defect 2026-10-18: drawImage(img, x, y, 20, 20) stretched a
  // non-square logo into the square. It must be aspect-fit and centred.
  it('draws a non-square logo aspect-fit and centred in the 20 px box, never stretched', async () => {
    await loadIconCatalog()
    const { engine, render } = engineWith([object('web', { icon: 'React' })])
    render()
    const image = FakeImage.created.find((img) => img.src === REACT_LIGHT)!
    image.load(200, 50) // 4:1, as a wide wordmark upload
    drawImage.mockClear()
    render()
    expect(drawImage).toHaveBeenCalledTimes(1)
    const [drawn, x, y, width, height] = drawImage.mock.calls[0] as [unknown, number, number, number, number]
    expect(drawn).toBe(image)
    expect(width).toBe(20)
    expect(height).toBe(5)

    image.load(50, 200) // 1:4, tall
    drawImage.mockClear()
    render()
    const [, tx, ty, tw, th] = drawImage.mock.calls[0] as [unknown, number, number, number, number]
    expect([tw, th]).toEqual([5, 20])
    // Both fits share the box centre: the wide one is centred vertically, the
    // tall one horizontally.
    expect(x + width / 2).toBeCloseTo(tx + tw / 2)
    expect(y + height / 2).toBeCloseTo(ty + th / 2)
    expect(tx - x).toBeCloseTo(7.5)
    expect(y - ty).toBeCloseTo(7.5)
    engine.destroy()
  })

  it('uses the dark variant on a dark canvas', async () => {
    await loadIconCatalog()
    const { engine, render } = engineWith([object('web', { icon: 'React' })], 'dark')
    render()
    expect(FakeImage.created.map((img) => img.src)).toContain(REACT_DARK)
    engine.destroy()
  })

  it('keeps the letter badge for a name that is truly not in the catalog', async () => {
    await loadIconCatalog()
    const { engine, render } = engineWith([object('x', { icon: 'NotARealIconXYZ' })])
    render()
    expect(FakeImage.created).toHaveLength(0)
    expect(drawImage).not.toHaveBeenCalled()
    expect(fillText).toHaveBeenCalledWith('N', expect.any(Number), expect.any(Number))
    engine.destroy()
  })

  it.each(['light', 'dark'] as const)('keeps the %s Node.js logo when the picker reuses an imported usage', async (theme) => {
    const usages = seededTechnologyUsages('api', ['Node.js'])
    const imported = Object.values(usages)[0]
    const node = getIconByName('Node.js')!
    const picked = selectTechnologyAsIcon({ technologyUsages: usages }, {
      ...imported, id: 'picked', catalogRevision: 3,
      snapshot: { ...imported.snapshot, iconLightPath: node.iconLight, iconDarkPath: node.iconDark },
    })
    expect(picked.iconAssignment?.technologyUsageId).toBe(imported.id)
    const { engine, render } = engineWith([object('api', picked)], theme)
    render()
    await loadIconCatalog()
    render()
    const path = theme === 'dark' ? node.iconDark : node.iconLight
    const image = FakeImage.created.find((img) => img.src === path)
    expect(image).toBeDefined()
    image!.load()
    fillText.mockClear()
    drawImage.mockClear()
    render()
    expect(drawImage).toHaveBeenCalledWith(image, expect.any(Number), expect.any(Number), 20, 20)
    expect(fillText).not.toHaveBeenCalledWith('N', expect.any(Number), expect.any(Number))
    engine.destroy()
  })

  it('never lets the catalog override an assignment, even one without artwork', async () => {
    await loadIconCatalog()
    const { engine, render } = engineWith([object('svc', {
      icon: 'React',
      iconAssignment: { source: 'technology', mode: 'automatic', displayName: 'React', technologyUsageId: 'tu_1' },
    })])
    render()
    expect(FakeImage.created).toHaveLength(0)
    engine.destroy()
  })
})
