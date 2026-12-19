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
import { afterEach, describe, expect, it, vi } from 'vitest'

// the default-version carry work freeze 7 (decision O1): each page takes, at module load, the lifetime
// Web Lock that tells its siblings it is alive. Without it every sibling sees
// this tab as gone and carries its holds a second time (measured in the
// browser before the lock existed: 5 double carries out of 5).
describe('the tab-alive Web Lock', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('is requested once at load, exclusive, under this tab\'s id, and never released', async () => {
    const request = vi.fn((_name: string, _options: LockOptions, _callback: () => Promise<void>) => Promise.resolve())
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: { request, query: async () => ({ held: [], pending: [] }) } })
    vi.resetModules()
    const module = await import('./entityIntents')
    expect(request).toHaveBeenCalledTimes(1)
    const [name, options, callback] = request.mock.calls[0]
    expect(name).toBe(module.TAB_ALIVE_LOCK_PREFIX + module.entityIntentTabId)
    expect(options).toEqual({ mode: 'exclusive' })
    const settled = await Promise.race([callback().then(() => 'released'), new Promise((resolve) => setTimeout(() => resolve('held'), 50))])
    expect(settled, 'the lock callback never settles while the page lives').toBe('held')
  })

  it('without Web Locks nothing is requested and no tab is known alive', async () => {
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: undefined })
    vi.resetModules()
    const module = await import('./entityIntents')
    expect(await module.liveEntityIntentTabs()).toEqual(new Set())
  })
})
