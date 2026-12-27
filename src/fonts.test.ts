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
 * The page must never wait for a font host.
 *
 * `index.html` asked Google for three families. On a network that drops the
 * request the page stayed white for 30 s or 75 s, because a stylesheet in the
 * head blocks the first paint.
 *
 * Any other family may be added, from any package or from `public/fonts`: what
 * is refused is a font or a stylesheet on another host. The sweep reads text, so
 * an address put together at run time escapes it.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (relative: string) => readFileSync(path.join(root, relative), 'utf8')
const self = path.relative(root, fileURLToPath(import.meta.url))

const FONT_HOSTS = /fonts\.(?:googleapis|gstatic)\.com|fonts\.bunny\.net|use\.typekit\.net/i
/** A stylesheet from another host blocks the first paint, whatever it holds. */
const EXTERNAL_STYLESHEET = /<link\b(?=[^>]*\brel=["'{]*stylesheet)[^>]*\bhref=["'{]*(?:https?:)?\/\/|@import\s+(?:url\(\s*)?["']?(?:https?:)?\/\//i
/** A font file on another host, from CSS or from `new FontFace`. */
const EXTERNAL_FONT_FILE = /(?:https?:)?\/\/[^\s"'`()<>]+\.(?:woff2?|ttf|otf)\b/i
const refuses = (text: string) => [FONT_HOSTS, EXTERNAL_STYLESHEET, EXTERNAL_FONT_FILE].some((pattern) => pattern.test(text))

/** Everything the browser can receive: the page, the sources, the public files, the bench page. */
function shippedTextFiles(): string[] {
  const found = ['index.html']
  for (const directory of ['src', 'public', 'bench']) {
    for (const entry of readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:html|css|m?[jt]sx?|svg|json|webmanifest)$/.test(entry.name)) continue
      found.push(path.relative(root, path.join(entry.parentPath, entry.name)))
    }
  }
  return found.filter((file) => file !== self)
}

const css = read('src/fonts.css')
const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => ({
  family: /font-family:\s*'([^']+)'/.exec(body)?.[1] ?? '',
  weight: /font-weight:\s*([^;]+);/.exec(body)?.[1] ?? '',
  file: /url\('([^']+)'\)/.exec(body)?.[1] ?? '',
  range: /unicode-range:\s*([^;]+);/.exec(body)?.[1] ?? '',
}))
const packageOf = (file: string) => file.split('/').slice(0, 2).join('/')

describe('fonts are served by the app', () => {
  it('calls no font host and no stylesheet on another host', () => {
    const files = shippedTextFiles()
    // The sweep really reached the files that matter.
    for (const file of ['index.html', 'src/index.css', 'src/fonts.css', 'src/main.tsx', 'bench/canvas2d/index.html']) {
      expect(files).toContain(path.normalize(file))
    }
    expect(files.filter((file) => refuses(read(file)))).toEqual([])
  })

  it('recognises the calls it must refuse, and only those', () => {
    const refused = [
      '<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">',
      '<link rel="stylesheet" href="//cdn.example.com/a.css">',
      "@import url('https://cdn.example.com/a.css');",
      '@import "https://cdn.example.com/a.css";',
      'url(https://fonts.gstatic.com/s/inter/v21/a.woff2)',
      "@font-face { src: url('https://cdn.example.com/inter.woff2') format('woff2'); }",
      "new FontFace('Inter', 'url(//cdn.example.com/inter.ttf)')",
    ]
    for (const text of refused) expect(refuses(text), text).toBe(true)
    const allowed = [
      '<link rel="canonical" href="https://app.maplespire.ca/" />',
      '<link rel="stylesheet" href="/assets/index.css">',
      '<link rel="preconnect" href="https://api.example.com">',
      '@import "./fonts.css";',
      "@font-face { font-family: 'Rajdhani'; src: url('@fontsource/rajdhani/files/rajdhani-latin-600-normal.woff2') format('woff2'); }",
    ]
    for (const text of allowed) expect(refuses(text), text).toBe(false)
  })

  it('declares the three families the app names, with the weights the page used to ask for', () => {
    expect(read('src/index.css')).toMatch(/@import ["']\.\/fonts\.css["'];/)
    const weights = (family: string) => [...new Set(faces.filter((f) => f.family === family).map((f) => f.weight))]
    // One by one, never a range, and no 600 for JetBrains Mono: see src/fonts.css.
    expect(weights('Inter')).toEqual(['400', '500', '600', '700'])
    expect(weights('JetBrains Mono')).toEqual(['400', '500'])
    expect(weights('Press Start 2P')).toEqual(['400'])
    for (const family of ['Inter', 'JetBrains Mono', 'Press Start 2P']) {
      const latin = faces.filter((f) => f.family === family && f.range.includes('U+0000-00FF'))
      expect(latin.map((f) => f.weight), family).toEqual(weights(family))
    }
  })

  it('points at files that exist, each with its licence beside the app', () => {
    const require = createRequire(import.meta.url)
    const licences = readdirSync(path.join(root, 'public/fonts/licenses')).map((name) => read(`public/fonts/licenses/${name}`))
    expect(faces.length).toBeGreaterThan(0)
    for (const { file } of faces) {
      expect(readFileSync(require.resolve(file)).subarray(0, 4).toString('latin1'), file).toBe('wOF2')
    }
    for (const name of new Set(faces.map((f) => packageOf(f.file)))) {
      const text = readFileSync(require.resolve(`${name}/LICENSE`), 'utf8')
      expect(text).toContain('SIL Open Font License, Version 1.1')
      expect(licences, `${name}: its LICENSE must be copied to public/fonts/licenses`).toContain(text)
    }
  })
})
