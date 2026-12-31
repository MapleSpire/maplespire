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

import { expect, test, type Page } from '@playwright/test'
import { enterAppWorkspace } from './support/devLogin'

/**
 * The world of maplespire.ca around the diagram (Studio, Neon City, 8-Bit
 * Retro, Sketch and C4 Model): theme wave, cloud and building hover, orbit.
 *
 *   E2E_3D_URL=http://localhost:5191 npx playwright test e2e/view3d-sky.spec.ts --project=view3d
 */

const DSL = `workspace "Sky" {
  model {
    shop = softwareSystem "Shop" "System" {
      web = container "Web app" "Pages" "React"
      app = container "Mobile app" "Screens" "Swift"
      api = container "API" "Core" "Go"
      db = container "Orders" "Storage" "PostgreSQL"
    }
    web -> api "calls"
    app -> api "calls"
    api -> db "reads"
  }
  views {
    container shop { include * autoLayout }
  }
}`

async function landed(page: Page) {
  await page.waitForFunction(() => {
    const scene = window.__scene3d
    const sky = scene?.skyInfo()
    return !!scene && !scene.isCameraAnimating() && scene.nodeCount() > 0 && !!sky && sky.build! >= 1.3 && !sky.waving
  }, undefined, { timeout: 60_000 })
}

const pickTheme = (page: Page, theme: string) => page.getByTestId('diagram-skin-select').selectOption(theme)

async function openSky(page: Page, tag: string, reopen = false, source = DSL) {
  await enterAppWorkspace(page, `e2e-sky-${tag}-${Date.now()}@example.com`)
  await page.getByTestId('nav-menu').click()
  await page.getByTestId('nav-diagrams').click()
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-import').click()
  await page.getByTestId('import-textarea').fill(source)
  await page.getByTestId('import-parse').click()
  await page.getByTestId('import-generate').click()
  await page.waitForURL('**/diagram/**', { timeout: 60_000 })
  if (reopen) await page.reload()
  await page.getByTestId('view-3d').click()
  await pickTheme(page, 'studio')
  await landed(page)
  // coming from another world, the camera takes the opening shot of this one
  const { azimuth, polar, fov } = await page.evaluate(() => window.__scene3d!.getPose())
  expect([azimuth, polar, fov].map(Math.round)).toEqual([34, 52, 44])
}

/** The middle of a shape as the pointer meets it, and an empty place. */
async function places(page: Page) {
  const found = await page.evaluate(() => {
    const shapes: Record<string, [number, number][]> = {}
    let empty: [number, number] | null = null
    for (let y = 90; y < innerHeight - 200; y += 6) {
      for (let x = 350; x < innerWidth - 360; x += 6) {
        if (!document.elementFromPoint(x, y)?.closest('[data-testid="canvas-3d"]')) continue
        const hit = window.__scene3d!.pickAt(x, y)
        if (hit?.kind === 'object') shapes[hit.id] = [...(shapes[hit.id] ?? []), [x, y]]
        else if (!hit) empty ??= [x, y]
      }
    }
    const [id, points] = Object.entries(shapes).sort((a, b) => b[1].length - a[1].length)[0] ?? []
    if (!points || !empty) return null
    const mean = (k: 0 | 1) => points.reduce((sum, p) => sum + p[k], 0) / points.length
    return { id, x: mean(0), y: mean(1), empty }
  })
  if (!found) throw new Error('no shape or no empty place under the pointer')
  return found
}

test('another theme arrives by a wave that keeps drawing', async ({ page }) => {
  await openSky(page, 'wave')
  await pickTheme(page, 'cyberpunk')
  await page.waitForFunction(() => window.__scene3d!.skyInfo()?.waving === true, undefined, { timeout: 10_000 })
  // Shadows move during the whole wave. The first composed frame used to wait
  // for a frame without any, and the view stayed blank until the wave ended.
  await page.waitForFunction(() => {
    const scene = window.__scene3d!
    return !scene.perfInfo().postFirstPending && scene.skyInfo()?.waving === true
  }, undefined, { timeout: 10_000 })
  await landed(page)
  expect(await page.evaluate(() => window.__scene3d!.skyInfo()!.theme)).toBe(1)
})

test('Sketch and C4 Model keep the same live diagram across both waves', async ({ page }, info) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error' && /WebGL|shader|THREE/i.test(message.text())) errors.push(message.text())
  })
  await openSky(page, 'districts', true)
  const graph = () => page.evaluate(() => {
    const scene = window.__scene3d!
    return { count: scene.nodeCount(), edges: scene.connectionIds().slice().sort() }
  })
  const original = await graph()
  expect(original.edges.length).toBeGreaterThan(0)
  for (const [id, theme] of [['graffiti', 3], ['c4', 4]] as const) {
    await pickTheme(page, id)
    await page.waitForFunction(() => window.__scene3d!.skyInfo()?.waving)
    await landed(page)
    expect(await graph()).toEqual(original)
    expect(await page.evaluate(() => window.__scene3d!.skyInfo()!.theme)).toBe(theme)
    await page.screenshot({ path: info.outputPath(id + '.png') })
    const { x, y, empty } = await places(page)
    await page.mouse.move(x, y)
    await expect(page.locator('.sky-tag')).toHaveAttribute('data-lettering', String(theme))
    await expect(page.locator('.sky-tag')).toHaveAttribute('data-shown', 'true')
    await page.mouse.move(empty[0], empty[1])
    await expect(page.locator('.sky-tag')).toHaveAttribute('data-shown', 'false')
  }
  expect(errors).toEqual([])
})

test('Sketch keeps the sun between the panels and lowers the inked cloud beneath the pointer', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.emulateMedia({ colorScheme: 'light' })
  await openSky(page, 'sketch', true)
  await page.mouse.move(20, 20)
  await pickTheme(page, 'graffiti')
  await expect(page.getByTestId('diagram-skin-select').locator('option:checked')).toHaveText('Sketch')
  await page.waitForFunction(() => window.__scene3d!.skyInfo()?.waving)
  await landed(page)
  // Pull back to expose the foreground bank across the middle of the screen.
  await page.evaluate(() => {
    const scene = window.__scene3d!, pose = scene.getPose()
    scene.setPose({ ...pose, distance: pose.distance * 3 })
  })
  await landed(page)
  const landscape = async () => {
    const png = await page.screenshot({ scale: 'css' })
    return page.evaluate(async data => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + data
      await image.decode()
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height })
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(image, 0, 0)
      const sky = ctx.getImageData(390, 100, 210, 175).data
      let orange = 0
      for (let i = 0; i < sky.length; i += 4) {
        if (sky[i] > 235 && sky[i + 1] < 195 && sky[i + 2] < 115) orange++
      }
      // On the near bank the peach shadow gives way to cream with a sharp
      // pencil line. Average across the stroke to ignore grain and leaves.
      const bank = ctx.getImageData(625, 450, 30, 135).data
      const rows = Array.from({ length: 135 }, (_, y) => {
        let blue = 0
        for (let x = 0; x < 30; x++) blue += bank[(y * 30 + x) * 4 + 2]
        return blue / 30
      })
      const edge = rows.slice(6).map((v, i) => v - rows[i])
      const jump = Math.max(...edge)
      return { orange, jump, height: 450 + edge.indexOf(jump) }
    }, png.toString('base64'))
  }
  const resting = await landscape()
  expect(resting.orange).toBeGreaterThan(3000)
  expect(resting.jump).toBeGreaterThan(20)
  await page.mouse.move(640, resting.height)
  await expect.poll(async () => (await landscape()).height - resting.height).toBeGreaterThan(18)
  await page.mouse.move(20, 20)
  await expect.poll(async () => Math.abs((await landscape()).height - resting.height)).toBeLessThan(10)
  // Resizing a manually rotated view must leave the sun in the visible sky.
  // Use a real drag: a programmatic setPose still follows the active preset.
  await page.mouse.move(650, 157)
  await page.mouse.down()
  await page.mouse.move(781, 157, { steps: 10 })
  await page.mouse.up()
  await landed(page)
  const azimuth = () => page.evaluate(() => window.__scene3d!.getPose().azimuth)
  expect(await azimuth()).toBeCloseTo(0)
  await page.setViewportSize({ width: 1380, height: 720 })
  await expect.poll(async () => (await landscape()).orange).toBeGreaterThan(3000)
  expect(await azimuth()).toBeCloseTo(0)
})

test('a building opens under the pointer and shows its note, then closes', async ({ page }) => {
  await openSky(page, 'hover')
  const { id, x, y, empty } = await places(page)
  await page.mouse.move(x - 2, y)
  await page.mouse.move(x, y)
  await expect.poll(() => page.evaluate((id) => window.__scene3d!.skyInfo()!.open.find((o) => o.id === id)?.value ?? 0, id)).toBeGreaterThan(0.9)
  const name = await page.evaluate((id) => window.__modelStore!.getState().objects.find((o) => o.id === id)!.name, id)
  await expect(page.getByTestId('sky-tag-name')).toHaveText(name)
  await expect(page.locator('.sky-tag')).toHaveAttribute('data-shown', 'true')
  await page.mouse.move(empty[0], empty[1])
  await expect.poll(() => page.evaluate(() => window.__scene3d!.skyInfo()!.open.length)).toBe(0)
  await expect(page.locator('.sky-tag')).toHaveAttribute('data-shown', 'false')
})

test('a multiline cable caption appears once on hover, including over its plate', async ({ page }) => {
  await openSky(page, 'caption', true)
  const caption = 'Screenings\n(weekly)'
  const { empty } = await places(page)
  // Imported connections have no stable order. Pick a reachable cable, then
  // aim at its actual wire and plate again after editing changes the layout.
  const target = (kind: 'connection' | 'connLabel', id?: string) => page.evaluate(({ kind, id }) => {
    const scene = window.__scene3d!
    const paths = kind === 'connection'
      ? scene.connLabelStates().map(l => ({ id: l.connId, points: l.wire }))
      : scene.connLabelWireInfo().map(l => ({ id: l.connId, points: [l.centre] }))
    for (const path of paths) {
      if (id && path.id !== id) continue
      for (const { x, y } of scene.projectWorld(path.points)) {
        if (!document.elementFromPoint(x, y)?.closest('[data-testid="canvas-3d"]')) continue
        const hit = scene.pickAt(x, y)
        if (hit?.id === path.id && hit.kind === kind) return { x, y, id: path.id }
      }
    }
    return null
  }, { kind, id })
  const cable = await target('connection')
  if (!cable) throw new Error('no exposed cable')
  await page.mouse.click(cable.x, cable.y)
  await page.getByTestId('connection-label').fill(caption)
  const label = () => page.evaluate(id => window.__scene3d!.connLabelStates().find(l => l.connId === id), cable.id)
  await expect.poll(label).toMatchObject({ selected: true, drawn: true, shown: caption, textNow: caption })
  await page.mouse.click(...empty)
  await expect.poll(label).toMatchObject({ selected: false, hovered: false })
  for (const kind of ['connection', 'connLabel'] as const) {
    const point = await target(kind, cable.id)
    if (!point) throw new Error('no exposed ' + kind)
    await page.mouse.move(point.x, point.y)
    await expect.poll(label).toMatchObject({ hovered: true, drawn: true, textNow: caption })
    await page.waitForTimeout(450) // allow the delayed screen-space tooltip to appear
    await expect(page.getByTestId('board-name')).toHaveCount(0)
  }
})

test('a selection keeps one 3D signal per cable, in the style of the diagram', async ({ page }) => {
  await openSky(page, 'signals')
  const flow = () => page.evaluate(() => window.__scene3d!.flowInfo())
  expect((await flow()).units).toBe(0)
  const source = await page.evaluate(() => {
    const board = new Set(window.__scene3d!.connectionIds())
    const out = window.__modelStore!.getState().connections.filter((c) => board.has(c.id))
    return { id: out[0].fromId, count: out.filter((c) => c.fromId === out[0].fromId).length }
  })
  for (const style of ['traveling-dot', 'strands', 'lightning', 'none']) {
    await page.getByTestId(`anim-style-${style}`).click()
    await page.evaluate((id) => window.__modelStore!.getState().selectObjects([id]), source.id)
    // the flat dot of the 2D canvas used to run beside the pearl of the cable
    await expect.poll(async () => (await flow()).units).toBe(style === 'none' ? 0 : source.count)
    const { flat, kinds, phase } = await flow()
    expect(flat).toBe(0)
    if (style !== 'none') {
      expect(kinds[0]).toBe(style)
      await expect.poll(async () => (await flow()).phase).not.toBe(phase)
    }
    await page.evaluate(() => window.__modelStore!.getState().clearSelection())
    await expect.poll(async () => (await flow()).units).toBe(0)
  }
})

test('roof labels settle even when the first frame arrives after the whole camera tween', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('maplespire:3d-motion', 'paused'))
  await openSky(page, 'late-frame', true)
  const faces = () => page.evaluate(() => window.__scene3d!.nodeFaces())
  const initial = await faces()
  const pose = await page.evaluate(() => window.__scene3d!.getPose())
  // A tight fit can already show descriptions. Start the reset on the
  // opposite side of that threshold, regardless of the initial viewport.
  const zoom = (factor: number) => page.evaluate(distance => window.__scene3d!.setPose({ distance }), pose.distance * factor)
  await zoom(6)
  const far = await faces()
  await zoom(.25)
  const near = await faces()
  expect(near).not.toEqual(far)
  if (near.every((face, i) => face.badge?.scale === initial[i].badge?.scale)) await zoom(6)
  expect(await faces()).not.toEqual(initial)

  // As after a cold shader compile, no intermediate animation frame is available.
  const start = Date.now()
  await page.clock.install({ time: start })
  await page.clock.pauseAt(start + 1000)
  await page.getByTestId('camera-reset').dispatchEvent('click')
  await page.clock.fastForward(2000)
  await page.clock.resume()
  await landed(page)
  expect(await page.evaluate(() => window.__scene3d!.getPose().distance)).toBeCloseTo(pose.distance)
  expect(await faces()).toEqual(initial)
})

test('Neon placement preview follows the pointer and cancels without writing a layout', async ({ page }) => {
  await openSky(page, 'drag')
  await pickTheme(page, 'cyberpunk')
  await landed(page)
  const { x, y, id } = await places(page)
  const snapshot = () => page.evaluate(id => ({
    position: window.__scene3d!.nodeWorldPos(id)!,
    builds: window.__scene3d!.connLabelPerf().connBuilds,
    saved: window.__modelStore!.getState().getCurrentDiagram()!.layouts3d,
  }), id)
  await page.mouse.move(x, y)
  await page.mouse.down()
  const before = await snapshot()
  await page.mouse.move(x + 24, y, { steps: 24 })
  expect((await snapshot()).position).not.toEqual(before.position)
  await page.mouse.move(x + 80, y + 45, { steps: 12 })
  const held = await snapshot()
  expect(held.position).not.toEqual(before.position)
  expect(held.saved).toEqual(before.saved)
  expect(held.builds).toBe(before.builds)
  await page.evaluate(({ x, y }) => {
    document.elementFromPoint(x, y)!.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))
  }, { x, y })
  expect(await snapshot()).toEqual(before)
  await page.mouse.up()
  expect((await snapshot()).saved).toEqual(before.saved)
})

test('a Neon drop inside the board refreshes the ground without rebuilding the scene', async ({ page }) => {
  await openSky(page, 'drop')
  await pickTheme(page, 'cyberpunk')
  await landed(page)
  const { id, x, y } = await places(page)
  const snapshot = () => page.evaluate(id => {
    const scene = window.__scene3d!
    return {
      builds: scene.perfInfo().builds,
      routes: scene.connLabelPerf().connBuilds,
      position: scene.nodeWorldPos(id),
      saved: window.__modelStore!.getState().getCurrentDiagram()!.layouts3d?.[id]?.position,
    }
  }, id)
  const before = await snapshot()
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 18, y, { steps: 6 })
  await page.mouse.up()
  await page.waitForFunction(({ id, routes }) => {
    const scene = window.__scene3d!
    return window.__modelStore!.getState().getCurrentDiagram()!.layouts3d?.[id] &&
      scene.connLabelPerf().connBuilds > routes && !scene.decorInfo().refreshPending
  }, { id, routes: before.routes })
  const after = await snapshot()
  expect(after.position).not.toEqual(before.position)
  expect(after.position).toEqual(after.saved)
  expect(after.builds).toBe(before.builds)

  // The same placement action must still refit a board that is too small,
  // and release the extra space when the move is undone.
  const board = await page.evaluate(() => window.__scene3d!.boardInfo()!)
  await page.evaluate(({ id, board }) => {
    const position = { x: Math.ceil(board.x + 3 * board.w), y: 0 }
    window.__modelStore!.getState().updatePlacementsBatch({ objects: [{ id, position }] })
  }, { id, board })
  await expect.poll(() => page.evaluate(() => window.__scene3d!.boardInfo()!.w)).toBeGreaterThan(board.w * 2)
  await page.getByTestId('toolpill-undo').click()
  await expect.poll(() => page.evaluate(() => window.__scene3d!.boardInfo()!.w)).toBeLessThan(board.w * 1.5)
  expect((await snapshot()).position).toEqual(after.position)
})

test('3D auto-layout fits the new boxes without resizing the 2D diagram', async ({ page }) => {
  await openSky(page, 'layout')
  const original = await page.evaluate(() => window.__modelStore!.getState().getCurrentDiagram()!.layouts)
  await page.evaluate(() => window.__scene3d!.setPose({ targetX: 10000 }))
  await page.getByTestId('auto-layout').click()
  await page.waitForFunction(() => {
    const s = window.__scene3d!
    const placements = window.__modelStore!.getState().getCurrentDiagram()!.layouts3d
    return placements && Object.keys(placements).length >= 4 && !s.isCameraAnimating() && s.getPose().targetX !== 10000
  })
  const { layouts, inside } = await page.evaluate(() => ({
    layouts: window.__modelStore!.getState().getCurrentDiagram()!.layouts,
    inside: window.__scene3d!.nodeScreenBoxes().every(b =>
      b.x >= 0 && b.y >= 0 && b.x + b.w <= innerWidth && b.y + b.h <= innerHeight),
  }))
  expect(layouts).toEqual(original)
  expect(inside).toBe(true)
})

test('details on hover follow shapes and unlabelled cables on the 3D board', async ({ page }) => {
  await openSky(page, 'hover')
  const toggle = page.getByTestId('diagram-details-on-hover')
  const card = page.getByTestId('diagram-hover-card')
  const { x, y, id, empty } = await places(page)
  const name = await page.evaluate(id => window.__modelStore!.getState().objects.find(o => o.id === id)!.name, id)
  await page.mouse.move(x, y)
  await expect(card).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await page.mouse.move(x, y)
  await expect(card).toContainText(name)
  const bar = await page.getByTestId('pill-zone').boundingBox()
  const box = await card.boundingBox()
  expect(box!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height)
  expect(box!.y).toBeLessThan(bar!.y + bar!.height + 100)
  expect(Math.abs(box!.x + box!.width / 2 - bar!.x - bar!.width / 2)).toBeLessThan(2)
  await expect(page.locator('.sky-tag[data-shown="true"]')).toHaveCount(0)
  await page.mouse.move(...empty)
  await expect(card).toHaveCount(0)
  // The card closes immediately, but the building and camera keep moving.
  // Aim inside a visible cable once the building is back in place.
  await expect.poll(() => page.evaluate(() => window.__scene3d!.skyInfo()!.open.length)).toBe(0)
  const wire = await page.evaluate(() => {
    const s = window.__scene3d!
    const model = window.__modelStore!.getState()
    for (let y = 100; y < innerHeight - 135; y += 4) {
      for (let x = 350; x < innerWidth - 350; x += 5) {
        const hit = s.pickAt(x, y)
        if (hit?.kind !== 'connection' || document.elementFromPoint(x, y)?.tagName !== 'CANVAS') continue
        if (![[2, 0], [-2, 0], [0, 2], [0, -2]].every(([dx, dy]) => {
          const near = s.pickAt(x + dx, y + dy)
          return near?.kind === 'connection' && near.id === hit.id
        })) continue
        const line = model.connections.find(c => c.id === hit.id)!
        const name = (id: string) => model.objects.find(o => o.id === id)!.name
        return { x, y, title: name(line.fromId) + ' → ' + name(line.toId), label: line.label! }
      }
    }
  })
  if (!wire) throw new Error('No exposed cable')
  await page.mouse.move(wire.x, wire.y)
  await expect(card).toContainText(wire.title)
  await expect(card).toContainText(wire.label)
  await toggle.click()
  await page.mouse.move(x, y)
  await expect(card).toHaveCount(0)
})

test('Neon keeps known protocols on cables with details on hover, even at distant zoom', async ({ page }) => {
  await openSky(page, 'protocol', false, DSL.replace('web -> api "calls"', 'web -> api "calls" "HTTPS"'))
  await pickTheme(page, 'cyberpunk')
  await landed(page)
  const labels = () => page.evaluate(() => window.__scene3d!.connLabelStates()
    .filter(l => l.drawn).map(l => l.textNow))
  await expect.poll(labels).toContain('calls')
  const toggle = page.getByTestId('diagram-details-on-hover')
  await toggle.click()
  await expect.poll(labels).toEqual(['HTTPS'])
  const pose = await page.evaluate(() => window.__scene3d!.getPose())
  for (const factor of [8, 1]) {
    await page.evaluate(next => window.__scene3d!.setPose(next), { ...pose, distance: pose.distance * factor })
    await landed(page)
    await expect.poll(labels).toEqual(['HTTPS'])
  }
  await toggle.click()
  await expect.poll(labels).toContain('calls')
})

test('the type, mark and name stay on each roof at every zoom', async ({ page }) => {
  await openSky(page, 'roofs')
  const faces = () => page.evaluate(() => window.__scene3d!.nodeFaces())
  const pose = await page.evaluate(() => window.__scene3d!.getPose())
  let closer = 0
  for (const factor of [6, 1, 0.5, 0.25]) {
    await page.evaluate((next) => window.__scene3d!.setPose(next), { ...pose, distance: pose.distance * factor })
    const all = await faces()
    expect(all.length).toBeGreaterThan(0)
    for (const { id, title, badge, typeVisible } of all) {
      expect(typeVisible, `${id} at ${factor}`).toBe(true)
      expect(title?.visible, `${id} at ${factor}`).toBe(true)
      expect(badge?.visible, `${id} at ${factor}`).toBe(true)
    }
    // the mark leaves room for the description up close
    const card = all.find((f) => f.kind === 'card')!.badge!.scale
    if (closer) expect(card).toBeLessThanOrEqual(closer)
    else expect(card).toBeGreaterThan(1)
    closer = card
  }
})

/** The colour of the board where its picture is taken, on a grid of places. */
async function boardColours(page: Page) {
  const at = await page.evaluate(() => {
    const scene = window.__scene3d!, board = scene.boardInfo()!
    const grid: { x: number; y: number; z: number }[] = []
    for (let i = 1; i < 24; i++) for (let k = 1; k < 16; k++) grid.push({ x: board.x + (board.w * i) / 24, y: 0, z: board.z + (board.h * k) / 16 })
    return scene.projectWorld(grid).filter(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="canvas-3d"]'))
  })
  expect(at.length).toBeGreaterThan(80)
  const picture = (await page.screenshot()).toString('base64')
  return page.evaluate(async ({ at, picture }) => {
    const image = new Image()
    image.src = `data:image/png;base64,${picture}`
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width: innerWidth, height: innerHeight })
    const pen = canvas.getContext('2d', { willReadFrequently: true })!
    pen.drawImage(image, 0, 0, innerWidth, innerHeight)
    return at.map(({ x, y }) => {
      const { data } = pen.getImageData(Math.round(x) - 1, Math.round(y) - 1, 3, 3)
      return [0, 1, 2].map((c) => data.reduce((sum, v, i) => sum + (i % 4 === c ? v : 0), 0) / 9)
    })
  }, { at, picture })
}

test('the background never changes the shapes nor the board: only the theme does', async ({ page }) => {
  test.setTimeout(300_000)
  await page.addInitScript(() => localStorage.setItem('maplespire:3d-motion', 'paused'))
  await openSky(page, 'background')
  const seen: Record<string, number[][]> = {}
  for (const theme of ['studio', 'slate']) {
    await pickTheme(page, theme)
    await page.waitForFunction((own) => !!window.__scene3d!.skyInfo() === own, theme === 'studio', { timeout: 60_000 })
    let first: { colours: number[][]; board: unknown; pose: unknown } | null = null
    for (const background of ['sky', 'city', 'workbench', 'studio', 'void'] as const) {
      await page.evaluate((background) => {
        const model = window.__modelStore!.getState()
        model.setDiagramSceneDecor(model.currentDiagramId!, { background })
      }, background)
      await page.waitForFunction((name) => {
        const scene = window.__scene3d!
        return scene.decorInfo().world === name && !scene.isCameraAnimating()
      }, background, { timeout: 60_000 })
      // the scene comes to rest: programs linked, city built, names placed
      const frame = () => page.evaluate(() => window.__scene3d!.rendererInfo().frame)
      await expect.poll(async () => {
        const before = await frame()
        await page.waitForTimeout(1500)
        return (await frame()) - before
      }, { timeout: 60_000 }).toBe(0)
      const now = await page.evaluate(() => {
        const { x, z, w, h, topY } = window.__scene3d!.boardInfo()!
        return { board: { x, z, w, h, topY }, pose: window.__scene3d!.getPose() }
      })
      const colours = await boardColours(page)
      if (!first) {
        first = { ...now, colours }
        seen[theme] = colours
        continue
      }
      expect(now, `${theme} on ${background}`).toEqual({ board: first.board, pose: first.pose })
      const drift = colours.map((c, i) => Math.max(...c.map((v, k) => Math.abs(v - first!.colours[i][k])))).sort((a, b) => a - b)
      console.log('[BOARD]', theme, background, JSON.stringify({ median: drift[drift.length >> 1], p95: drift[Math.floor(drift.length * 0.95)] }))
      expect(drift[Math.floor(drift.length * 0.95)], `${theme} on ${background}`).toBeLessThan(8)
    }
  }
  // the measure sees a change of look: the two themes are far apart
  const apart = seen.studio.slice(0, seen.slate.length).map((c, i) => Math.abs(c[0] - seen.slate[i][0])).sort((a, b) => a - b)
  expect(apart[apart.length >> 1]).toBeGreaterThan(8)
})

test('the world comes back after the graphics context is lost', async ({ page }) => {
  await openSky(page, 'context')
  /** Different colours on a grid over the whole view: a blank one has a single one. */
  const colours = () => page.evaluate(() => {
    const seen = new Set<string>()
    for (let y = 80; y < innerHeight - 190; y += 40) {
      for (let x = 350; x < innerWidth - 360; x += 40) {
        const { r, g, b } = window.__scene3d!.readPixel(x, y)
        seen.add([r, g, b].map((v) => v >> 4).join())
      }
    }
    return seen.size
  })
  const before = await colours()
  expect(before).toBeGreaterThan(10)
  await page.evaluate(() => window.__scene3d!.forceContextLoss())
  await page.waitForFunction(() => window.__scene3d!.contextInfo().lost)
  await page.evaluate(() => window.__scene3d!.forceContextRestore())
  await page.waitForFunction(() => !window.__scene3d!.contextInfo().lost && window.__scene3d!.contextInfo().restores >= 1)
  await landed(page)
  await expect.poll(colours).toBeGreaterThan(before / 2)
})

test('Neon City restores its wet streets and closes without deleting resources from the lost context', async ({ page }) => {
  const errors: string[] = []
  page.on('console', message => {
    if (/INVALID_(OPERATION|VALUE)|does not belong to this context|THREE\.WebGLProgram: Shader Error/i.test(message.text())) {
      errors.push(message.text())
    }
  })
  await page.addInitScript(() => localStorage.setItem('maplespire:3d-motion', 'paused'))
  await openSky(page, 'neon-restore')
  await pickTheme(page, 'cyberpunk')
  await page.waitForFunction(() => window.__scene3d?.skyInfo()?.theme === 1)
  await landed(page)
  const state = () => page.evaluate(() => {
    const scene = window.__scene3d!
    const { textures, geometries, meshes } = scene.sceneStats()
    return { theme: scene.skyInfo()?.theme, nodes: scene.nodeCount(), textures, geometries, meshes }
  })
  const before = await state()
  expect(before.textures).toBeGreaterThan(0)
  await page.evaluate(() => window.__scene3d!.forceContextLoss())
  await page.waitForFunction(() => window.__scene3d!.contextInfo().lost)
  await page.evaluate(() => window.__scene3d!.forceContextRestore())
  await page.waitForFunction(() => window.__scene3d!.contextInfo().restores > 0)
  await landed(page)
  const { theme, nodes, textures, meshes } = before
  await expect.poll(state).toMatchObject({ theme, nodes, textures, meshes })
  // A direct restore in Neon has never drawn Studio's islands. Compare the
  // geometry cache only after both renderers have visited the same worlds.
  await pickTheme(page, 'studio')
  await page.waitForFunction(() => window.__scene3d?.skyInfo()?.theme === 0)
  await landed(page)
  await state()
  await pickTheme(page, 'cyberpunk')
  await page.waitForFunction(() => window.__scene3d?.skyInfo()?.theme === 1)
  await landed(page)
  await expect.poll(state, { timeout: 20_000 }).toEqual(before)
  await page.getByTestId('view-2d').click()
  await page.waitForFunction(() => !window.__scene3d)
  expect(errors.slice(0, 3)).toEqual([])
})

test('an orbit rests on a face or a diagonal and keeps the board in place', async ({ page }) => {
  await openSky(page, 'orbit')
  const { empty } = await places(page)
  const before = await page.evaluate(() => window.__scene3d!.getPose())
  await page.mouse.move(empty[0], empty[1])
  await page.mouse.down()
  // 131 px is 45.85 degrees: within the landing zone of the next face
  await page.mouse.move(empty[0] + 131, empty[1], { steps: 10 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => window.__scene3d!.isCameraAnimating())).toBe(false)
  const after = await page.evaluate(() => window.__scene3d!.getPose())
  expect(after.azimuth).toBeCloseTo(before.azimuth - 45, 5)
  expect([after.targetX, after.targetZ]).toEqual([before.targetX, before.targetZ])
})

test('a diagram opened straight in 3D can be edited', async ({ page }) => {
  await openSky(page, 'edit')
  await page.waitForTimeout(1500) // the skin reaches the server
  await page.reload()
  await landed(page)
  await expect(page.getByTestId('view-3d')).toBeEnabled()
  const { id, x, y } = await places(page)
  const at = () => page.evaluate((id) => window.__scene3d!.nodeWorldPos(id)!, id)
  const before = await at()
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 70, y + 20, { steps: 8 })
  await page.mouse.up()
  // it used to turn the board: the scene had kept the read-only state of the
  // moment when the diagram was still loading
  await expect.poll(async () => {
    const now = await at()
    return Math.hypot(now.x - before.x, now.y - before.y)
  }).toBeGreaterThan(20)
})

test('nothing is drawn while the scene is paused and the pointer rests', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('maplespire:3d-motion', 'paused'))
  await openSky(page, 'pause')
  const frames = () => page.evaluate(() => window.__scene3d!.rendererInfo().frame)
  await expect.poll(async () => {
    const before = await frames()
    await page.waitForTimeout(700)
    return (await frames()) - before
  }).toBe(0)
})

test('themes, worlds and 2D/3D trips give back what they allocate', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('maplespire:3d-motion', 'paused'))
  await openSky(page, 'leak', true)
  const held = () => page.evaluate(() => {
    const { geometries, textures } = window.__scene3d!.sceneStats()
    return { geometries, textures }
  })
  const decor = (background: 'city' | 'default') => page.evaluate((background) => {
    const model = window.__modelStore!.getState()
    model.setDiagramSceneDecor(model.currentDiagramId!, { background })
  }, background)
  const world = (name: string) => page.waitForFunction((name) => {
    const scene = window.__scene3d!
    return scene.decorInfo().world === name && !scene.isCameraAnimating()
  }, name, { timeout: 30_000 })
  /** Every theme once, the city and back: the caches are full after one. */
  const tour = async () => {
    for (const [skin, theme] of [['cyberpunk', 1], ['eightbit', 2], ['graffiti', 3], ['c4', 4], ['studio', 0]] as const) {
      await pickTheme(page, skin)
      await page.waitForFunction(index => window.__scene3d?.skyInfo()?.theme === index, theme)
      await landed(page)
      // A paused scene can still show the previous frame. Draw this theme
      // before switching again so its GPU resources enter the comparison.
      await held()
    }
    await decor('city')
    await world('city')
    await decor('default')
    await world('sky')
    await landed(page)
  }
  await tour()
  const base = await held()
  await tour()
  await tour()
  expect(await held()).toEqual(base)

  const residues: { geometries: number; textures: number }[] = []
  for (let i = 0; i < 3; i++) {
    await page.getByTestId('view-2d').click()
    await page.waitForFunction(() => !window.__scene3d && !!window.__scene3dDisposeResidue, undefined, { timeout: 15_000 })
    residues.push((await page.evaluate(() => window.__scene3dDisposeResidue))!)
    await page.getByTestId('view-3d').click()
    await landed(page)
  }
  console.log('[SKY LEAK]', JSON.stringify({ base, residues }))
  for (const { geometries, textures } of residues) {
    expect(geometries).toBeLessThanOrEqual(10)
    expect(textures).toBeLessThanOrEqual(10)
  }
  // it may shrink (the first trip had visited the city), never climb
  expect(residues[2].geometries).toBeLessThanOrEqual(residues[1].geometries)
  expect(residues[2].textures).toBeLessThanOrEqual(residues[1].textures)
})
