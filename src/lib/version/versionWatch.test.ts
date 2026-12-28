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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownClientBuild, readClientBuild, readServerBuild, startVersionWatch, type VersionWatch } from './versionWatch'

const OLD = 'aaaaaaaaaaaaaaaa'
const NEW = 'bbbbbbbbbbbbbbbb'
const [S1, S2] = ['1111111111111111', '2222222222222222']

// Times are written out: a bound taken from the constants would agree with any value.
const MINUTE = 60_000

describe('versionWatch', () => {
  let client: () => string | null
  let server: () => string | null
  let online: boolean
  let watch: VersionWatch
  const onChange = vi.fn()
  const asked = { client: 0, server: 0 }

  const start = () => {
    watch = startVersionWatch({
      own: OLD,
      readClient: async () => { asked.client += 1; return client() },
      readServer: async () => { asked.server += 1; return server() },
      online: () => online,
      onChange,
    })
  }
  const after = (ms: number) => vi.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    vi.useFakeTimers()
    onChange.mockReset()
    Object.assign(asked, { client: 0, server: 0 })
    client = () => OLD
    server = () => S1
    online = true
  })
  afterEach(() => { watch.stop(); vi.useRealTimers() })

  it('says nothing while the version is the same, and asks one small question every five minutes', async () => {
    start()
    await after(60 * MINUTE)
    expect(onChange).not.toHaveBeenCalled()
    expect(asked).toEqual({ client: 13, server: 0 })
  })

  it('announces a new version once it has held for a minute, and only once', async () => {
    client = () => NEW
    start()
    await after(59_000)
    expect(onChange).not.toHaveBeenCalled()
    await after(2_000)
    expect(onChange.mock.calls).toEqual([[true]])
    await after(30 * MINUTE)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('an answer lost while nothing is in progress keeps the pace of five minutes', async () => {
    client = () => null
    start()
    await after(60 * MINUTE)
    expect(asked.client).toBe(13)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('one lost answer during a confirmation costs a new count, not five minutes', async () => {
    client = () => NEW
    start()
    await after(25_000)
    client = () => null
    await after(20_000)
    client = () => NEW
    await after(59_000 + 15_000)
    expect(onChange).not.toHaveBeenCalled()
    await after(2_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('two servers of different versions, served in turn: nothing, for as long as it lasts', async () => {
    let turn = 0
    client = () => NEW
    server = () => (turn++ % 2 ? S1 : S2)
    start()
    await after(60 * MINUTE)
    // Ten minutes at three rounds a minute, then one round every five minutes.
    expect(asked.server).toBeGreaterThan(90)
    expect(asked.server).toBeLessThan(130)
    expect(onChange).not.toHaveBeenCalled()
    // The update ends: every server is the new one.
    server = () => S2
    await after(6.5 * MINUTE)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('two web servers of different versions: nothing', async () => {
    let turn = 0
    client = () => (turn++ % 2 ? OLD : NEW)
    start()
    await after(60 * MINUTE)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a server replaced between two rounds starts the count again', async () => {
    client = () => NEW
    start()
    await after(45_000) // three rounds seen: 0, 20 and 40 s
    server = () => S2
    await after(60_000) // rounds at 60, 80 and 100 s
    expect(onChange).not.toHaveBeenCalled()
    await after(20_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('another new client between two rounds starts the count again', async () => {
    client = () => NEW
    start()
    await after(45_000)
    client = () => 'cccccccccccccccc'
    await after(60_000)
    expect(onChange).not.toHaveBeenCalled()
    await after(20_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('a server without a build (an older one, or a development one) proves nothing', async () => {
    client = () => NEW
    server = () => null
    start()
    await after(60 * MINUTE)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a client build that cannot be read proves nothing', async () => {
    client = () => null
    start()
    await after(60 * MINUTE)
    expect(onChange).not.toHaveBeenCalled()
    expect(asked.server).toBe(0)
  })

  it('an answer missing in one round starts the count again', async () => {
    client = () => NEW
    start()
    await after(45_000)
    server = () => null
    await after(20_000)
    server = () => S1
    await after(60_000)
    expect(onChange).not.toHaveBeenCalled()
    await after(20_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('withdraws the news when the update is taken back', async () => {
    client = () => NEW
    start()
    await after(61_000)
    client = () => OLD
    await after(5 * MINUTE)
    expect(onChange.mock.calls).toEqual([[true], [false]])
  })

  it('keeps the news when the server no longer answers', async () => {
    client = () => NEW
    start()
    await after(61_000)
    client = () => null
    await after(30 * MINUTE)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('asks nothing offline, and at once when told that the network is back', async () => {
    online = false
    start()
    await after(20 * MINUTE)
    expect(asked.client).toBe(0)
    online = true
    client = () => NEW
    watch.poke()
    await after(61_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('offline in the middle of a confirmation: the count starts again', async () => {
    client = () => NEW
    start()
    await after(45_000)
    online = false
    await after(20_000)
    online = true
    watch.poke()
    await after(59_000)
    expect(onChange).not.toHaveBeenCalled()
    await after(2_000)
    expect(onChange.mock.calls).toEqual([[true]])
  })

  it('a poke does not hurry a confirmation, nor ask more than once a minute', async () => {
    start()
    await after(0)
    for (let i = 0; i < 20; i += 1) { watch.poke(); await after(1_000) }
    expect(asked.client).toBe(1)
    client = () => NEW
    await after(41_000)
    watch.poke()
    await after(0)
    for (let i = 0; i < 20; i += 1) { watch.poke(); await after(100) }
    expect(onChange).not.toHaveBeenCalled()
  })

  it('stopped while an answer is on its way: silent, and no timer left', async () => {
    client = () => NEW
    start()
    await after(41_000)
    await after(18_999)
    watch.stop()
    await after(10 * MINUTE)
    expect(onChange).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the build of a page and of a server', () => {
  afterEach(() => { vi.unstubAllGlobals(); document.head.innerHTML = '' })
  const answers = (body: unknown, ok = true) => {
    const fetched = vi.fn(async () => ({ ok, json: async () => { if (body instanceof Error) throw body; return body } }))
    vi.stubGlobal('fetch', fetched)
    return fetched
  }

  it('is read past every cache', async () => {
    const fetched = answers({ build: NEW })
    expect(await readClientBuild()).toBe(NEW)
    expect(await readServerBuild()).toBe(NEW)
    expect(fetched.mock.calls.map((call) => (call as unknown[])[0])).toEqual(['/version.json', '/api/health'])
    for (const call of fetched.mock.calls) expect((call as unknown[])[1]).toMatchObject({ cache: 'no-store', credentials: 'omit' })
  })

  it.each([
    ['no build', { status: 'ok' }], ['null', { build: null }], ['a page instead of JSON', new SyntaxError('<')],
    ['something else than a digest', { build: 'v1.2.3' }], ['null body', null],
  ])('%s: unknown', async (_name, body) => {
    answers(body)
    expect(await readClientBuild()).toBeNull()
  })

  it('a refusal, or no network: unknown', async () => {
    answers({ build: NEW }, false)
    expect(await readClientBuild()).toBeNull()
    vi.stubGlobal('fetch', async () => { throw new TypeError('offline') })
    expect(await readServerBuild()).toBeNull()
  })

  it('of this tab: from its page, none on a dev server', () => {
    expect(ownClientBuild()).toBeNull()
    document.head.innerHTML = `<meta name="maplespire-build" content="${OLD}">`
    expect(ownClientBuild()).toBe(OLD)
  })
})
