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

// The editor workflow is covered by view3d-decor.spec.ts. This isolated
// renderer exercise controls GLB arrival and counts actual mesh disposals
// (geometry counts alone do not track per-instance GPU allocations).
test('delayed scenery, superseded packs and repeated decoration refreshes', async ({ page }) => {
  test.setTimeout(120_000)
  let resume!: () => void
  const parked = new Promise<void>((resolve) => { resume = resolve })
  let releaseLeaf!: () => void
  const leaf = new Promise<void>((resolve) => { releaseLeaf = resolve })
  await page.route('**/maple-leaf.glb', async (route) => {
    await leaf
    await route.continue()
  })
  const errors: string[] = []
  const models: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('request', (request) => {
    const url = request.url()
    if (url.endsWith('.glb')) models.push(url.split('/').pop()!)
  })
  await page.route('**/mont-royal.glb', async (route) => {
    await parked
    await route.continue()
  })
  await page.route('**/decor-test', (route) => route.fulfill({
    contentType: 'text/html', body: '<canvas width="720" height="480"></canvas>',
  }))
  await page.goto('/decor-test')
  const scene = await page.evaluateHandle(async () => {
    const moduleAt = (path: string) => import(path)
    const { Scene3D } = await moduleAt('/src/canvas3d/Scene3D.ts')
    const { themeFor3d } = await moduleAt('/src/plugins/theme3d.ts')
    const { studioSkin } = await moduleAt('/src/themes/studio/light.ts')
    const s = new Scene3D(document.querySelector('canvas'), {})
    s.batch(() => {
      s.setSize(720, 480)
      s.setSkin(studioSkin)
      s.setTheme3d(themeFor3d(studioSkin))
      s.setSceneDecor({ background: 'city', seed: 42 })
      s.setData([0, 1].map((i) => ({
        id: 'node' + i, name: 'Service ' + i, type: 'app', scope: 'internal',
        position: { x: i * 590, y: i * 360 }, size: { width: 176, height: 100 },
        description: '', status: 'live', tagOrder: [], tagAssignments: {}, properties: {},
      })), [], [])
      s.setCameraPreset('iso')
    })
    s.frame(false, {})
    return s
  })
  try {
    await page.waitForFunction(() => window.__scene3d?.cityMountInfo()?.source === 'procedural')
    expect(models).toEqual(['mont-royal.glb'])
    resume()
    await page.waitForFunction(() => window.__scene3d?.cityMountInfo()?.source === 'glb')
    const result = await scene.evaluate(async (s) => {
      await s.whenCompiled()
      // setSceneDecor coalesces changes until the next animation frame.
      const applied = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      s.setSceneDecor({ background: 'city', packId: 'canadiana', seed: 42 })
      await applied()
      const fetching = s.decorAssetsPending !== null
      s.setSceneDecor({ background: 'city', seed: 42 })
      await applied()
      const cleared = s.decorAssetsPending === null
      s.setSceneDecor({ background: 'city', packId: 'datacenter', seed: 42, density: 'rich' })
      await applied()
      await s.whenCompiled()
      const start = s.floorFade.length
      let registered = 0, disposed = 0
      for (let i = 0; i < 6; i++) {
        s.decorBuild.group.traverse((obj: { isInstancedMesh?: boolean; addEventListener(type: string, fn: () => void): void }) => {
          if (!obj.isInstancedMesh) return
          registered++
          obj.addEventListener('dispose', () => { disposed++ })
        })
        s.buildDecor()
      }
      return { fetching, cleared, start, end: s.floorFade.length, registered, disposed }
    })
    expect(result.fetching).toBe(true)
    expect(result.cleared).toBe(true)
    expect(result.registered).toBeGreaterThan(0)
    expect(result.disposed).toEqual(result.registered)
    expect(result.end).toBe(result.start)
    expect(models.filter((name) => name === 'mont-royal.glb')).toHaveLength(1)
    expect(models.some((name) => name.startsWith('desk-'))).toBe(false)
    expect(errors).toEqual([])
  } finally {
    resume()
    releaseLeaf()
    await scene.evaluate((s) => s.dispose())
    await scene.dispose()
  }
})
