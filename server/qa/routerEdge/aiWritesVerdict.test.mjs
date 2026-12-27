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

import assert from 'node:assert/strict'
import test from 'node:test'
import { judge } from './aiWritesVerdict.mjs'

/** The state of a trial of two breaks that went well; `change` spoils it. */
function trial(missing, change = () => {}) {
  const door = () => ({ acknowledged: 40, missing: [...missing], twice: [], failed: 0 })
  const stretch = (kind) => ({ kind, acknowledged: 20, answeredInTheLast5s: 9 })
  const around = () => [stretch('kill'), stretch('kill'), stretch(undefined)]
  const verify = { name: 'verify', failed: [], control: { absent: 0, seenTwice: 2 },
    verdict: { global: { acknowledged: 5, missing: [], twice: [], failed: 0 }, space: door(), mcp: door() },
    aroundTheKills: { space: around(), mcp: around() } }
  const state = { results: [{ name: 'ai-kill' }, verify] }
  change(verify, state)
  return state
}
const wrong = (control, fixed) => judge('kill', 2, control, fixed)

test('proven: the current code loses, the corrected one does not', () => {
  assert.deepEqual(wrong(trial([3]), trial([])), [])
})

test('a trial the current code passes proves nothing', () => {
  assert.match(wrong(trial([]), trial([])).join(), /proves nothing/)
})

for (const [name, change, said] of [
  ['a missing write', (v) => { v.verdict.space.missing.push(7) }, /1 announced writes missing on space/],
  ['a write missing on another door', (v) => { v.verdict.global.missing.push(7) }, /missing on global/],
  ['a doubled write', (v) => { v.verdict.mcp.twice.push(7) }, /1 writes doubled on mcp/],
  ['a named write never accepted', (v) => { v.verdict.mcp.failed = 1 }, /never accepted/],
  ['nothing acknowledged', (v) => { v.verdict.space.acknowledged = 0 }, /nothing acknowledged on space/],
  ['a break fewer', (v) => { v.aroundTheKills.mcp.shift() }, /1 breaks counted on mcp/],
  ['a break nobody was writing at', (v) => { v.aroundTheKills.space[1].answeredInTheLast5s = 0 }, /1 breaks with no answer on space/],
  ['a break that did not happen', (v) => { v.failed.push('ai-kill') }, /did not happen in ai-kill/],
  ['a failed run that verify did not name', (_v, s) => { s.results[0].failure = 'not frozen' }, /did not happen in ai-kill/],
  ['a blind count', (v) => { v.control.seenTwice = 1 }, /blind/],
  ['no verification', (_v, s) => { s.results.pop() }, /never verified/],
]) {
  test(`refused in the corrected arm: ${name}`, () => {
    assert.match(wrong(trial([3]), trial([], change)).join(), said)
  })
}

test('ordinary stops: the current code may lose nothing, the corrected one still must not', () => {
  const stops = (missing, count = 2) => trial(missing, (v, s) => {
    v.aroundTheKills = {}
    s.results[0].marks = Array.from({ length: count }, () => [{ label: 'stop api' }, { label: '  done' }, { label: 'start api' }]).flat()
  })
  assert.deepEqual(judge('stop', 2, stops([]), stops([])), [])
  assert.match(judge('stop', 2, stops([]), stops([7])).join(), /1 announced writes missing on space/)
  assert.match(judge('stop', 2, stops([]), stops([], 1)).join(), /fixed: 1 stops counted, 2 expected/)
})

test('the control arm is held to the same breaks', () => {
  assert.match(wrong(trial([3], (v) => { v.aroundTheKills.space.shift() }), trial([])).join(), /control: 1 breaks counted/)
  assert.match(wrong(undefined, trial([])).join(), /control: never verified/)
})
