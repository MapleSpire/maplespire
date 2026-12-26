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

import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.route('**/tabletop-test', route => route.fulfill({
    contentType: 'text/html',
    body: '<body style="margin:0"><canvas width="800" height="480"></canvas></body>',
  }))
  await page.goto('/tabletop-test')
})

test('Studio, Slate and C4 buildings keep level roofs across IDs, types, selection and camera presets', async ({ page }) => {
  const heights = await page.evaluate(async () => {
    const moduleAt = (path: string) => import(path)
    const { Scene3D } = await moduleAt('/src/canvas3d/Scene3D.ts')
    const { themeFor3d } = await moduleAt('/src/plugins/theme3d.ts')
    const { skinVariants } = await moduleAt('/src/skins/variants.ts')
    const s = new Scene3D(document.querySelector('canvas'), {})
    const nodes = ['app', 'app', 'system', 'component', 'app'].map((type, i) => ({
      id: 'n' + i, name: 'Service ' + i, type, scope: i === 3 ? 'external' : 'internal',
      position: { x: 240 * i, y: 0 }, size: i === 4 ? { width: 72, height: 54 } : { width: 176, height: 100 },
      description: '', status: 'live', tagOrder: [], tagAssignments: {}, properties: {},
    }))
    const result: Record<string, number[]> = {}
    try {
      for (const theme of ['studio', 'slate', 'c4']) {
        for (const preset of ['iso', 'tilt']) {
          const skin = skinVariants[theme][preset === 'iso' ? 'light' : 'dark']
          s.batch(() => {
            s.setSize(800, 480)
            s.setSkin(skin)
            s.setTheme3d(themeFor3d(skin))
            s.setData(nodes, [], [])
            s.setCameraPreset(preset)
          })
          for (const selection of [[], ['n0', 'n4']]) {
            s.setSelection(selection)
            result[[theme, preset, ...selection].join('-')] = nodes.map(({ id }) => {
              const { topY, baseY } = s.nodeGroups.get(id).userData
              return topY - baseY
            })
          }
        }
      }
      return result
    } finally {
      s.dispose()
    }
  })
  for (const [state, roofs] of Object.entries(heights)) {
    // two floors and their roof in the district of Studio, the plates of the others
    const height = state.startsWith('studio') ? 56.544 : 36
    expect.soft(roofs.map((h) => Number(h.toFixed(3))), state).toEqual(Array(5).fill(height))
  }
})

test('Neon City orbit, printed lines, type badges and playback without tray buttons', async ({ page }) => {
  test.setTimeout(150_000)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('console', msg => { if (/GL_INVALID|WebGL.*(?:error|failed)|context lost/i.test(msg.text())) errors.push(msg.text()) })
  const scene = await page.evaluateHandle(async () => {
    const moduleAt = (path: string) => import(path)
    const { Scene3D } = await moduleAt('/src/canvas3d/Scene3D.ts')
    const { themeFor3d } = await moduleAt('/src/plugins/theme3d.ts')
    const { skinVariants } = await moduleAt('/src/skins/variants.ts')
    const skin = skinVariants.cyberpunk.dark
    const s = new Scene3D(document.querySelector('canvas'), {})
    s.batch(() => {
      s.setSize(800, 480)
      s.setSkin(skin)
      s.setTheme3d(themeFor3d(skin))
      s.setResolvedTheme('dark')
      s.setSceneDecor({ background: 'city', seed: 42 })
      s.setData(['app', 'system', 'store'].map((type, i) => ({
        id: 'n' + i, name: 'Service ' + i, type, scope: 'internal',
        position: { x: 380*i, y: 120*i }, size: { width: 176, height: 100 },
        description: 'Optional details', status: 'live', tagOrder: [], tagAssignments: {}, properties: {},
      })), [
        { id: 'a', fromId: 'n0', toId: 'n1', type: 'solid' },
        { id: 'b', fromId: 'n1', toId: 'n2', type: 'solid', label: 'Stores' },
      ], [
        { id: 'g', objectIds: ['n0', 'n1'], name: 'Internal', position: { x: -30, y: -40 },
          size: { width: 610, height: 290 }, autoSize: false },
      ])
      s.setCameraPreset('iso')
      s.setQualityTier('high')
    })
    s.frame(false, {})
    return s
  })
  try {
    await expect.poll(() => scene.evaluate(s => !!s.post && !s.rig.isAnimating()), { timeout: 45_000 }).toBe(true)
    const frames = await scene.evaluate(s => {
      const base = s.rig.getPose()
      const gl: WebGL2RenderingContext = s.renderer.getContext()
      const width = gl.drawingBufferWidth
      // The black tray trim can span a scanline. Look for solid rectangles
      // rather than counting the natural edges of the model as blackouts.
      const pixels = new Uint8Array(width * 4 * 8)
      let longest = 0, worst = ''
      let previous = 0
      for (let i = 0; i < 36; i++) {
        s.rig.setPose({ ...base, polar: 72, azimuth: 3.271 + i * 10, distance: base.distance * 1.27 })
        s.renderFrameInner()
        for (const y of [.25, .5, .75]) {
          gl.readPixels(0, Math.floor(gl.drawingBufferHeight*y), width, 8, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
          let run = 0
          for (let x = 0; x < width * 4; x += 4) {
            let black = true
            for (let j = x; j < pixels.length; j += width*4) {
              if (pixels[j] || pixels[j+1] || pixels[j+2]) {
                black = false
                break
              }
            }
            run = black ? run + 1 : 0
            longest = Math.max(run, longest)
          }
        }
        if (longest > previous && longest > width*.08) {
          worst = s.canvas.toDataURL()
          previous = longest
        }
      }
      s.rig.setPose(base)
      return { worst, black: longest / width, error: gl.getError(), tier: s.qualityTier }
    })
    if (frames.worst) {
      await test.info().attach('worst', { body: Buffer.from(frames.worst.split(',')[1], 'base64'), contentType: 'image/png' })
    }
    expect(frames.error).toBe(0)
    expect(frames.tier).toBe('high')
    expect(frames.black).toBeLessThan(.08)

    const planes = await scene.evaluate(s => {
      const pose = s.rig.getPose()
      s.setCableMode(false)
      // near enough for the type to join the name on the roof (sky/roof.ts)
      s.rig.setPose({ ...pose, distance: pose.distance * .6 })
      s.updateNodeLod()
      const chips = ['n0','n1'].map(id => {
        const unit = s.nodeGroups.get(id)
        const get = (role: string) => unit.children.find((child: { userData: { cardContentRole: string } }) =>
          child.userData.cardContentRole === role)
        const chip = get('typeBadge'), text = get('typeBadgeText'), title = get('title')
        return {
          visible: chip.visible && text.visible && title.visible,
          gap: chip.position.z - (title.position.z + title.userData.titleSpace.height * title.scale.y / 2),
          scale: chip.scale.x,
        }
      })
      const y = s.connLayer.position.y
      const platform = s.groupPlates.get('g').userData.topY
      const count = s.connLines.size
      // At the steepest angle the ink sits less than half a unit above
      // the group. Picking the line must still select the connection.
      const route = s.connLines.get('a')
      const mid = route[Math.floor(route.length / 2)]
      s.rig.setPose({ ...pose, polar: 12, azimuth: 0, targetX: mid.x, targetZ: mid.z })
      s.rig.camera.updateMatrixWorld()
      const point = s.rig.camera.position.clone().set(mid.x, y, mid.z).project(s.rig.camera)
      const rect = s.canvas.getBoundingClientRect()
      const picked = s.pickClient(rect.left + rect.width * (1 + point.x) / 2,
        rect.top + rect.height * (1 - point.y) / 2)?.target
      // Orbit around the target. A roof can hide the direction on the far
      // side, but the near side must not grow a second arrow.
      const markers = []
      for (const azimuth of [0, 45, 90, 135, 180, 225, 270, 315]) {
        s.rig.setPose({ ...pose, azimuth, polar: 61 })
        s.resolveConnLabelVisibility()
        const geometry = s.arrowDebug[0].direction[0]
        markers.push(geometry.drawRange.count === geometry.index.count)
      }
      s.setCableMode(true)
      s.rig.setPose(pose)
      s.updateNodeLod()
      s.requestRender()
      return { y, platform, count, picked, markers, raised: s.groupPlates.get('g').userData.topY, cables: s.cables.size, chips }
    })
    expect(planes.y).toBeGreaterThan(planes.platform)
    expect(planes.y).toBeLessThan(1)
    expect(planes.count).toBe(2)
    expect(planes.picked).toEqual({ kind: 'connection', id: 'a' })
    // in a district the group stays an area of the pavement
    expect(planes.raised).toBe(planes.platform)
    expect(planes.cables).toBe(2)
    expect(planes.markers).toContain(true)
    expect(planes.markers).toContain(false)
    for (const chip of planes.chips) {
      expect(chip.visible).toBe(true)
      expect(chip.gap).toBeGreaterThan(3)
      expect(chip.scale).toBeGreaterThanOrEqual(1)
    }

    const buttons = await scene.evaluate(s =>
      ['tray-motion', 'tray-lights'].filter(name => s.root.getObjectByName(name)))
    expect(buttons).toEqual([])
    const playback = (enabled: boolean) => scene.evaluate((s, on) => {
      s.setSceneMotion(on)
      s.setDecorLights(on)
    }, enabled)
    const read = () => scene.evaluate(s => ({
      playing: s.sceneMotion, time: s.sceneTime.value,
      power: s.root.getObjectByName('neon-district').material.uniforms.uPower.value,
    }))
    await playback(false)
    const paused = await read()
    expect(paused.playing).toBe(false)
    expect(paused.power).toBe(0)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await read()).toEqual(paused)
    await playback(true)
    await expect.poll(async () => (await read()).time).toBeGreaterThan(paused.time)
    expect((await read()).power).toBe(1)
    expect(errors).toEqual([])
  } finally {
    await scene.evaluate(s => s.dispose())
    await scene.dispose()
  }
})
