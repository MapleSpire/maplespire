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
 * Judges the trials of `aiWrites.sh`.
 *
 *   node qa/routerEdge/aiWritesVerdict.mjs <directory> <kind>:<breaks>...
 *
 * The corrected arm passes with no announced write missing, none doubled, and
 * every named one accepted in the end. The current code must LOSE writes in each
 * kind of trial: a trial it passes proves nothing of the correction. Except `stop`,
 * the ordinary stops: the current code may lose nothing there.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const AI = ['space', 'mcp']
const lastVerify = (state) => state?.results?.findLast(({ name }) => name === 'verify')

/** What is wrong with one kind of trial, `breaks` times in each arm. Empty: proven. */
export function judge(kind, breaks, control, fixed) {
  const wrong = []
  for (const [arm, state] of [['control', control], ['fixed', fixed]]) {
    const verify = lastVerify(state)
    if (!verify) { wrong.push(`${arm}: never verified`); continue }
    const failed = [...new Set([...verify.failed ?? [], ...state.results.filter(({ failure }) => failure).map(({ name }) => name)])]
    if (failed.length) wrong.push(`${arm}: a break did not happen in ${failed.join(', ')}`)
    if (verify.control?.absent !== 0 || verify.control?.seenTwice !== 2) wrong.push(`${arm}: the count is blind`)
    if (kind === 'stop') {
      const stops = state.results.flatMap(({ marks }) => marks ?? []).filter(({ label }) => label.startsWith('stop ')).length
      if (stops !== breaks) wrong.push(`${arm}: ${stops} stops counted, ${breaks} expected`)
    } else for (const door of AI) {
      const seen = (verify.aroundTheKills?.[door] ?? []).filter((stretch) => stretch.kind)
      if (seen.length !== breaks) wrong.push(`${arm}: ${seen.length} breaks counted on ${door}, ${breaks} expected`)
      const idle = seen.filter(({ answeredInTheLast5s }) => !answeredInTheLast5s).length
      if (idle) wrong.push(`${arm}: ${idle} breaks with no answer on ${door} in the 5 s before`)
    }
    const missing = AI.reduce((sum, door) => sum + (verify.verdict?.[door]?.missing.length ?? 0), 0)
    if (arm === 'control' && kind !== 'stop' && !missing) wrong.push('control: the current code lost nothing, so this trial proves nothing')
    if (arm === 'fixed') {
      for (const [door, { missing: lost, twice, acknowledged }] of Object.entries(verify.verdict ?? {})) {
        if (!acknowledged) wrong.push(`fixed: nothing acknowledged on ${door}`)
        if (lost.length) wrong.push(`fixed: ${lost.length} announced writes missing on ${door}`)
        if (twice.length) wrong.push(`fixed: ${twice.length} writes doubled on ${door}`)
      }
      if (verify.verdict?.mcp?.failed) wrong.push(`fixed: ${verify.verdict.mcp.failed} named writes never accepted`)
    }
  }
  return wrong.map((text) => `${kind}: ${text}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, ...kinds] = process.argv.slice(2)
  if (!directory || !kinds.length) throw new Error('usage: aiWritesVerdict.mjs <directory> <kind>:<breaks>...')
  const read = (arm, kind) => { try { return JSON.parse(readFileSync(join(directory, arm, kind, 'state.json'), 'utf8')) } catch { return undefined } }
  let wrong = []
  for (const entry of kinds) {
    const [kind, breaks] = entry.split(':')
    const arms = ['control', 'fixed'].map((arm) => read(arm, kind))
    wrong = wrong.concat(judge(kind, Number(breaks), ...arms))
    const counts = arms.map((state) => Object.fromEntries(Object.entries(lastVerify(state)?.verdict ?? {})
      .map(([door, { acknowledged, missing, twice, failed }]) => [door, { acknowledged, missing: missing.length, twice: twice.length, failed }])))
    console.log(JSON.stringify({ kind, breaks: Number(breaks), control: counts[0], fixed: counts[1] }))
  }
  for (const text of wrong) console.log(`NOT PROVEN ${text}`)
  console.log(wrong.length ? 'verdict: NOT PROVEN' : 'verdict: proven')
  process.exitCode = wrong.length ? 1 : 0
}
