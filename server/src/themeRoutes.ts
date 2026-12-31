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

import type { Express, Request, Response } from 'express'
import { authStage } from './auth/middleware.js'
import { createDistributedRateLimiter } from './runtime/rateLimiter.js'
import { sendDependencyOutage } from './runtime/dependencyOutageResponse.js'
import { listThemes, getTheme, publishTheme, recordThemeActivity, validateThemePayload } from './themes.js'

const reportLimiter = createDistributedRateLimiter({ maxMemoryKeys: 25_000 })

async function activity(kind: 'report' | 'install', req: Request<{ id: string }>, res: Response): Promise<void> {
  if (authStage() !== 'on' || !req.auth || req.auth.imp) {
    res.status(403).json({ error: 'forbidden' })
    return
  }
  const revision = req.body?.revision
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > 2_147_483_647) {
    res.status(400).json({ error: 'A valid theme revision is required' })
    return
  }
  try {
    const { userId } = req.auth
    if (kind === 'report') {
      const limit = await reportLimiter.consume({
        namespace: 'theme_report', identity: userId, limit: 30, windowMs: 60 * 60 * 1000,
      })
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSeconds))
        res.status(429).json({ error: 'rate_limited' })
        return
      }
    }
    if (!await recordThemeActivity(kind, req.params.id, userId, revision)) {
      res.status(404).json({ error: 'Theme revision unavailable' })
      return
    }
    res.json({ success: true })
  } catch (err) {
    if (sendDependencyOutage(res, err)) return
    console.error('Theme activity error:', err)
    res.status(500).json({ error: 'Failed to record theme activity' })
  }
}

/** The global session middleware protects reads when authentication is on.
 * Publishing executable content and recording user actions require an
 * enforced session even on a server running in a compatibility mode. */
export function registerThemeRoutes(app: Express): void {
  app.get('/api/themes', async (_req, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      res.json({ themes: await listThemes() })
    } catch (err) {
      console.error('List themes error:', err)
      res.status(500).json({ error: 'Failed to list themes' })
    }
  })

  app.get('/api/themes/:id', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store')
      const theme = await getTheme(req.params.id)
      if (!theme) {
        res.status(404).json({ error: 'Theme not found' })
        return
      }
      res.json({ theme })
    } catch (err) {
      console.error('Get theme error:', err)
      res.status(500).json({ error: 'Failed to get theme' })
    }
  })

  app.post('/api/themes', async (req, res) => {
    try {
      if (authStage() !== 'on' || !req.auth?.isPlatformAdmin || req.auth.imp) {
        res.status(403).json({ error: 'forbidden' })
        return
      }
      const error = validateThemePayload(req.body)
      if (error) {
        res.status(400).json({ error })
        return
      }
      const theme = await publishTheme(req.body, req.auth.userId)
      if (!theme) {
        res.status(403).json({ error: 'forbidden' })
        return
      }
      res.json({ theme })
    } catch (err) {
      console.error('Publish theme error:', err)
      res.status(500).json({ error: 'Failed to publish theme' })
    }
  })

  app.post('/api/themes/:id/install', (req, res) => activity('install', req, res))
  app.post('/api/themes/:id/report', (req, res) => activity('report', req, res))
}
