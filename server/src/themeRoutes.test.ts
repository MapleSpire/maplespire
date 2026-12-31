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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { RedisUnavailableError } from './runtime/redisErrors.js'

const queryMock = vi.fn()
const publishThemeMock = vi.fn()
const activityMock = vi.fn()
const rate = vi.hoisted(() => vi.fn())
vi.mock('./runtime/rateLimiter.js', () => ({ createDistributedRateLimiter: () => ({ consume: rate }) }))

vi.mock('./db.js', () => ({ pool: { query: (...a: unknown[]) => queryMock(...a) } }))
vi.mock('./themes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./themes.js')>()),
  publishTheme: (...a: unknown[]) => publishThemeMock(...a),
  recordThemeActivity: (...a: unknown[]) => activityMock(...a),
}))

const validTheme = {
  id: 'community:me:blue', name: 'Blue', author: 'me', version: '1.0.0', sdkVersion: '1.0.0',
  code: 'export default {}', baseConfig: {},
}

type Claims = { userId: string; orgId: string | null; isPlatformAdmin: boolean; epoch: number; imp?: { by: string } }

async function start(auth?: Claims): Promise<{ url: string; close: () => Promise<void> }> {
  const { registerThemeRoutes } = await import('./themeRoutes.js')
  const app = express()
  app.use(express.json())
  if (auth) app.use((req, _res, next) => { req.auth = auth; next() })
  registerThemeRoutes(app)
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

const post = (url: string, path: string, body?: unknown) =>
  fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })

describe('theme routes: publish authorization', () => {
  const savedAuth = process.env.AUTH
  beforeEach(() => {
    process.env.AUTH = 'on'
    queryMock.mockReset()
    rate.mockReset().mockResolvedValue({ allowed: true })
    activityMock.mockReset().mockResolvedValue(true)
    publishThemeMock.mockReset().mockResolvedValue({ id: validTheme.id })
  })
  afterEach(() => {
    if (savedAuth === undefined) delete process.env.AUTH
    else process.env.AUTH = savedAuth
  })

  it('does not cache a listing or disclose a hidden theme by id', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const { url, close } = await start({ userId: 'u', orgId: 'org', isPlatformAdmin: false, epoch: 1 })
    try {
      const list = await fetch(url + '/api/themes')
      expect(list.status).toBe(200)
      expect(list.headers.get('Cache-Control')).toContain('no-store')
      expect(await list.json()).toEqual({ themes: [] })
      const detail = await fetch(url + '/api/themes/' + encodeURIComponent(validTheme.id))
      expect(detail.status).toBe(404)
      expect(detail.headers.get('Cache-Control')).toContain('no-store')
      expect(await detail.json()).not.toHaveProperty('theme')
      expect(queryMock).toHaveBeenCalledTimes(2)
    } finally { await close() }
  })

  it('refuses publish from a plain org member and never reaches the upsert', async () => {
    queryMock.mockResolvedValue({ rows: [{ role: 'member', status: 'active' }] })
    const { url, close } = await start({ userId: 'u1', orgId: 'org1', isPlatformAdmin: false, epoch: 1 })
    try {
      const res = await post(url, '/api/themes', validTheme)
      expect(res.status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it.each(['active', 'suspended'])('refuses global publish from an org admin (org status %s)', async (status) => {
    // A personal org grants admin on first login. That role cannot authorize
    // either branch of the global upsert, even when the org is active.
    queryMock.mockResolvedValue({ rows: [{ role: 'admin', status }] })
    const { url, close } = await start({ userId: 'u1', orgId: 'org1', isPlatformAdmin: false, epoch: 1 })
    try {
      expect((await post(url, '/api/themes', validTheme)).status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it('fails closed without claims even when mounted without the global session middleware', async () => {
    const { url, close } = await start()
    try {
      expect((await post(url, '/api/themes', validTheme)).status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it('allows platform admins to publish valid themes without requiring an org', async () => {
    const admin = await start({ userId: 'platform', orgId: null, isPlatformAdmin: true, epoch: 1 })
    try {
      expect((await post(admin.url, '/api/themes', {})).status).toBe(400)
      expect((await post(admin.url, '/api/themes', validTheme)).status).toBe(200)
      expect(publishThemeMock).toHaveBeenCalledTimes(1)
      expect(publishThemeMock).toHaveBeenCalledWith(validTheme, 'platform')
    } finally { await admin.close() }
  })

  it.each(['off', 'dual'])('refuses unauthenticated gallery writes when AUTH=%s', async (stage) => {
    process.env.AUTH = stage
    const { url, close } = await start()
    try {
      expect((await post(url, '/api/themes', validTheme)).status).toBe(403)
      expect((await post(url, '/api/themes/x/report', { revision: 1 })).status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
      expect(activityMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it('keeps dual mode read-only even with platform admin claims', async () => {
    process.env.AUTH = 'dual'
    const { url, close } = await start({ userId: 'p', orgId: null, isPlatformAdmin: true, epoch: 1 })
    try {
      expect((await post(url, '/api/themes', validTheme)).status).toBe(403)
      expect((await post(url, '/api/themes/x/install', { revision: 1 })).status).toBe(403)
      expect((await post(url, '/api/themes/x/report', { revision: 1 })).status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
      expect(activityMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it('refuses an impersonated administrator and never lets a form choose its publisher', async () => {
    const admin = await start({ userId: 'u', orgId: null, isPlatformAdmin: true, epoch: 1, imp: { by: 'p' } })
    try {
      expect((await post(admin.url, '/api/themes', validTheme)).status).toBe(403)
      expect((await post(admin.url, '/api/themes/x/report', { revision: 1 })).status).toBe(403)
      expect(publishThemeMock).not.toHaveBeenCalled()
      expect(activityMock).not.toHaveBeenCalled()
    } finally { await admin.close() }
  })

  it('refuses when the admin has since been revoked or the theme is hidden', async () => {
    publishThemeMock.mockResolvedValueOnce(null)
    const { url, close } = await start({ userId: 'p', orgId: null, isPlatformAdmin: true, epoch: 1 })
    try {
      const payload = { ...validTheme, userId: 'u', publisher: 'other' }
      expect((await post(url, '/api/themes', payload)).status).toBe(403)
      expect(publishThemeMock).toHaveBeenCalledWith(payload, 'p')
    } finally { await close() }
  })

  it.each(['install', 'report'])('binds %s to the current session and the displayed revision', async (action) => {
    const { url, close } = await start({ userId: 'u2', orgId: 'org1', isPlatformAdmin: false, epoch: 1 })
    const path = '/api/themes/community:me:blue/' + action
    try {
      for (const revision of [undefined, 0, -1, 2.5, '1', 2 ** 31]) {
        expect((await post(url, path, { revision })).status).toBe(400)
      }
      expect(activityMock).not.toHaveBeenCalled()
      expect(await (await post(url, path, { revision: 2, userId: 'someone' })).json()).toEqual({ success: true })
      expect(activityMock).toHaveBeenCalledWith(action, validTheme.id, 'u2', 2)
      activityMock.mockResolvedValueOnce(false)
      expect((await post(url, path, { revision: 1 })).status).toBe(404)
      activityMock.mockRejectedValueOnce(new Error('database unavailable'))
      expect((await post(url, path, { revision: 2 })).status).toBe(500)
    } finally { await close() }
  })

  it('does not count reports if the distributed rate limiter is unavailable', async () => {
    rate.mockRejectedValueOnce(new RedisUnavailableError())
    const { url, close } = await start({ userId: 'u', orgId: 'org', isPlatformAdmin: false, epoch: 1 })
    try {
      const response = await post(url, '/api/themes/x/report', { revision: 1 })
      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('1')
      expect(await response.json()).toMatchObject({ error: 'rate_limit_unavailable', code: 'rate_limit_unavailable' })
      expect(activityMock).not.toHaveBeenCalled()
    } finally { await close() }
  })

  it('rate limits reports per authenticated account and returns the retry delay', async () => {
    rate.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 18 })
    const { url, close } = await start({ userId: 'u', orgId: 'org', isPlatformAdmin: false, epoch: 1 })
    try {
      const response = await post(url, '/api/themes/x/report', { revision: 1 })
      expect(response.status).toBe(429)
      expect(response.headers.get('Retry-After')).toBe('18')
      expect(rate).toHaveBeenCalledWith({ namespace: 'theme_report', identity: 'u', limit: 30, windowMs: 3600000 })
      expect(activityMock).not.toHaveBeenCalled()
    } finally { await close() }
  })
})
