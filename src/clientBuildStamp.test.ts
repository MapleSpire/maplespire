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

// The build a tab compares with the one the server hands out.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, loadConfigFromFile, type Plugin } from 'vite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const root = resolve(__dirname, '..')

/** The plugin as the shipped configuration holds it. */
async function stampPlugin(): Promise<Plugin> {
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, resolve(root, 'vite.config.ts'), root)
  const found = (loaded?.config.plugins ?? []).flat(3 as 1).find((plugin) => (plugin as Plugin | null)?.name === 'maplespire:client-build-stamp')
  expect(found, 'vite.config.ts no longer stamps the client').toBeTruthy()
  return found as Plugin
}

describe('the stamp of a client build', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'rc52-')) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  async function stamped(script: string, css = 'p{color:red}', title = 'x') {
    await writeFile(join(dir, 'index.html'), `<!doctype html><html><head><title>${title}</title></head><body><script type="module" src="/main.js"></script></body></html>`)
    await writeFile(join(dir, 'main.js'), `import './main.css'\nimport('./lazy.js')\nconsole.log('main')`)
    await writeFile(join(dir, 'lazy.js'), script)
    await writeFile(join(dir, 'main.css'), css)
    await build({ root: dir, configFile: false, logLevel: 'silent', plugins: [await stampPlugin()], build: { outDir: 'dist', emptyOutDir: true } })
    const [file, html] = await Promise.all([readFile(join(dir, 'dist/version.json'), 'utf8'), readFile(join(dir, 'dist/index.html'), 'utf8')])
    return { file, html, build: (JSON.parse(file) as { build: string }).build }
  }

  it('is the same in the page and in version.json, and says nothing else', async () => {
    const { file, html, build: stamp } = await stamped('console.log(1)')
    expect(file).toMatch(/^\{"build":"[0-9a-f]{16}"\}\n$/)
    expect(html).toContain(`<meta name="maplespire-build" content="${stamp}" />`)
  })

  it('same content, same stamp; a change in a lazy chunk, a style or the page itself, another', async () => {
    const first = (await stamped('console.log(1)')).build
    expect((await stamped('console.log(1)')).build).toBe(first)
    const others = [
      (await stamped('console.log(2)')).build,
      (await stamped('console.log(1)', 'p{color:blue}')).build,
      (await stamped('console.log(1)', undefined, 'y')).build,
    ]
    expect(new Set([first, ...others]).size).toBe(4)
  })
})

describe('version.json at the edge', () => {
  it('nginx: never cached, and a missing file is not the page of the app', async () => {
    const nginx = await readFile(resolve(root, 'docker/nginx/nginx.conf'), 'utf8')
    const start = nginx.indexOf('    location = /version.json {')
    expect(start).toBeGreaterThanOrEqual(0)
    const block = nginx.slice(start, nginx.indexOf('\n    }', start))
    expect(block).toContain('add_header Cache-Control "no-store" always;')
    expect(block).toContain('try_files $uri =404;')
    expect(block).not.toMatch(/index\.html|expires/)
  })
})
