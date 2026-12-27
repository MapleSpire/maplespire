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

// Usage: node compare.mjs <corpus> <jvm out> <proof.js>
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
const [corpus, jvm, js] = process.argv.slice(2)
const t0 = performance.now()
const { write, parse } = await import(pathToFileURL(js).href)
console.log('load ms', (performance.now() - t0).toFixed(0), 'bytes', statSync(js).size, 'gzip', gzipSync(readFileSync(js)).length)
const all = readdirSync(corpus, { recursive: true, encoding: 'utf8' }).map((f) => f.replaceAll('\\', '/')).filter((f) => !f.startsWith('goldens') && statSync(path.join(corpus, f)).isFile())
for (const f of all) write('/corpus/' + f, readFileSync(path.join(corpus, f)).toString('base64'))
let same = 0, sameModels = 0, facts = 0
const diffs = []
for (const f of all.filter((x) => x.endsWith('.dsl')).sort()) {
  const want = readFileSync(path.join(jvm, f + '.txt'), 'utf8')
  let got
  try { got = parse('/corpus/' + f) } catch (e) { got = 'THROW ' + e }
  if (got === want) { same++; if (!want.startsWith('ERROR')) { sameModels++; facts += want.split('\n').length } }
  else {
    const a = want.split('\n'), b = got.split('\n')
    const i = a.findIndex((l, k) => l !== b[k])
    diffs.push(`${f}\n   jvm ${(a[i] ?? '').slice(0, 260)}\n   js  ${(b[i] ?? '').slice(0, 260)}`)
  }
}
console.log({ same, sameModels, facts, different: diffs.length })
console.log(diffs.join('\n'))
for (const f of ['upstream/big-bank-plc.dsl', 'escaping-generated.dsl']) {
  const times = []
  for (let i = 0; i < 20; i++) { const t = performance.now(); parse('/corpus/' + f); times.push(performance.now() - t) }
  times.sort((x, y) => x - y)
  console.log(f, 'parse ms median', times[10].toFixed(1), 'max', times[19].toFixed(1))
}
