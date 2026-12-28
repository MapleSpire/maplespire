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

// 2D theme gallery: shoots the scenes of bench/canvas2d/gallery.ts in every
// theme and appearance, with the real CanvasEngine. No server is needed.
//
//   npx vite --port 5287 --strictPort
//   node scripts/view2d-quality/run.mjs --url http://localhost:5287 --out reports/view2d-quality/<tag>
//
//   --only a,b     skins (default: all)
//   --scenes a,b   board,wires (default: both)
//   --dpr n        device pixel ratio (default 1)
import { chromium } from 'playwright'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'

const argv = process.argv.slice(2)
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : def
}
const base = arg('url', 'http://localhost:5287')
const out = resolve(arg('out', 'reports/view2d-quality/latest'))
const scenes = arg('scenes', 'board,wires').split(',')
const only = arg('only', '').split(',').filter(Boolean)
mkdirSync(out, { recursive: true })

const browser = await chromium.launch()
try {
  const open = async () => {
    const page = await browser.newPage({
      viewport: { width: 1600, height: 1000 },
      deviceScaleFactor: Number(arg('dpr', '1')),
    })
    page.on('pageerror', (error) => {
      console.error('page error:', error.message)
      process.exitCode = 1
    })
    await page.goto(`${base}/bench/canvas2d/gallery.html`)
    await page.waitForFunction(() => Boolean(window.__gallery))
    return page
  }
  const first = await open()
  const skins = only.length ? only : await first.evaluate(() => window.__gallery.skins)
  const jobs = skins.flatMap((skin) =>
    ['light', 'dark'].flatMap((theme) => scenes.map((scene) => ({ skin, theme, scene }))))
  const pages = [first, ...(await Promise.all([open(), open(), open()]))]
  let shot = 0
  await Promise.all(pages.map(async (page) => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      await page.evaluate((options) => window.__gallery.show(options), job)
      await page.locator('#stage').screenshot({ path: resolve(out, `${job.scene}-${job.skin}-${job.theme}.png`) })
      shot += 1
    }
  }))
  console.log(`${shot} image(s) in ${out}`)
  if (shot === 0) process.exitCode = 1
} finally {
  await browser.close()
}
