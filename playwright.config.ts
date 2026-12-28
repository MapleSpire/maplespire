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

import { defineConfig, devices } from '@playwright/test'

const SYNC_CELL_FAILOVER_SPECS = ['**/workspace-move-retryable.spec.ts', '**/sync-cell-offline-replay.spec.ts', '**/sync-cell-born-summary.spec.ts', '**/sync-cell-enterprise-qualification.spec.ts']
// Specs that need AUTH=on + AUTH_DEV_LOGIN=on: they act as a dev-login user.
// tag-perspective-new-group administers its own org: the Tag catalog is
// org-scoped, so an AUTH=off stack has no org and offers no "New group"
// (`canCreateGroup` needs an orgId) — by design, not a defect.
// canvas-undo-clipboard signs each test in with a fresh dev-login email for
// an empty personal workspace; at AUTH=off `/` is the landing page, no login
// form appears and every test times out waiting for /app/landscape/… (6/6,
// measured 2026-10-25 on an isolated AUTH-off stack).
// auth-admin-permissions additionally needs AUTH_PASSWORD_LOGIN=on, and skips its
// optional cases when E2E_AUTH_PLATFORM_EMAIL / E2E_AUTH_DATABASE_URL are absent (header of the spec).
const AUTH_DEV_LOGIN_SPECS = [
  '**/tag-perspective-new-group.spec.ts',
  '**/canvas-undo-clipboard.spec.ts',
  '**/auth-admin-permissions.spec.ts',
  '**/server-dsl-import.spec.ts',
  // The account menu exists only for a signed-in user.
  '**/menu-layout.spec.ts',
]

// E2E tests drive the REAL app (two isolated browser contexts) against the
// running dev stack (`npm run dev:local`). They are NOT run by `npm test`
// (that's vitest) — run them with `npx playwright test`.
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000, // boot tests do 2 real reloads each + server-sync polls; headroom for the full serial suite
  expect: { timeout: 25_000 },
  fullyParallel: false, // shared backend — keep tests sequential
  workers: 1,
  // The boot suite drives a REAL stateful singleton (canvas pixel-clicking + 2 reloads/test +
  // a background read-model index build). It is designed to pass at retries=0 on a FRESH seed
  // (`npm run dev:boot:fresh`) — interaction races are handled at the source (combined
  // server polls, deterministic re-selects, index-build settle in enterBootApp, zoomToFit
  // before pixel picks), not papered over with retries. Keep ONE retry only as a safety net
  // for rare live-backend infra hiccups (a GC pause / socket blip), not as a flake crutch.
  retries: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5174',
    headless: true,
    trace: 'retain-on-failure',
    actionTimeout: 15_000,
  },
  projects: [
    // Checks ONCE, before any test, that the demo the server seeded is durable
    // and boots in a fresh context; see e2e/chromium.setup.ts for the measured
    // poisoning this guards against. No retry: a second attempt on a partially
    // seeded database cannot succeed, and its failure message says so.
    {
      name: 'chromium-seed',
      testMatch: '**/chromium.setup.ts',
      retries: 0,
      use: { ...devices['Desktop Chrome'], locale: 'en-US' },
    },
    // Default-mode sync tests (demo seed) against `npm run dev:local` on :5174.
    // `locale` is pinned because the specs select English labels and headless
    // Chromium otherwise takes the OS language (French on a French machine:
    // every spec then failed at the landing page's first button).
    {
      name: 'chromium',
      dependencies: ['chromium-seed'],
      testIgnore: [
        '**/boot/**', '**/view3d*.spec.ts', '**/model-read-cache-scale.spec.ts',
        // Pixel baselines, platform-specific: the `visual` project below (docs/visual-tests.md).
        '**/visual/**',
        // Needs its own stack and two client builds: playwright.compat.config.ts.
        '**/compat-n-1.spec.ts',
        // Needs AM_MODEL_EPOCHS=on and a SQL helper on its own database:
        // playwright.epochs.config.ts, through scripts/e2e-epochs.mjs.
        '**/epochs/**',
        ...SYNC_CELL_FAILOVER_SPECS, ...AUTH_DEV_LOGIN_SPECS,
      ],
      use: { ...devices['Desktop Chrome'], locale: 'en-US' },
    },
    // A dev:local stack started with AUTH=on AUTH_DEV_LOGIN=on AUTH_SECRET=…
    // (see docs/auth-setup.md), on its own ports:
    //   E2E_AUTH_BASE_URL=http://localhost:<port> npx playwright test --project=chromium-auth
    {
      name: 'chromium-auth',
      testMatch: AUTH_DEV_LOGIN_SPECS,
      use: { ...devices['Desktop Chrome'], locale: 'en-US', baseURL: process.env.E2E_AUTH_BASE_URL ?? 'http://localhost:5174' },
    },
    // Specs that need the two-partition bench `infra/compose/sync-cell-failover.yml`
    // (dev login, two sync cells behind the WebSocket router), not dev:local.
    // sync-cell-offline-replay drives `docker compose` on that project itself
    // and signs in through the REQUIRED dev-login form; workspace-move-retryable
    // also requires that form and fails at AUTH=off by design. Against
    // dev:local both can only fail, so they are not part of `chromium`.
    //   E2E_BASE_URL=http://127.0.0.1:<bench frontend port> npx playwright test --project=sync-cell-failover
    {
      name: 'sync-cell-failover',
      testMatch: SYNC_CELL_FAILOVER_SPECS,
      use: { ...devices['Desktop Chrome'], locale: 'en-US' },
    },
    // 3D board suite against the isolated 3D stack (scripts/dev3d-*.mjs) on :5191.
    // SwiftShader args keep WebGL deterministic on GPU-less runners; the frontend
    // must be a Vite DEV server (the __scene3d probe is dev-only) with
    // AUTH_DEV_LOGIN=on (or AUTH=off — the spec handles both).
    {
      name: 'view3d',
      testMatch: '**/view3d*.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.E2E_3D_URL ?? 'http://localhost:5191',
        launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] },
      },
    },
    // Boot-from-server CRUD/persistence tests against `npm run dev:boot` on :5180
    // (windowed store + server read model). Run with: npx playwright test --project=boot
    {
      name: 'boot',
      testMatch: '**/boot/**/*.spec.ts',
      // The load suite is SLOW by construction (N real contexts, N real
      // sign-ins) and slowness in the default suite is how a suite stops
      // being run. Its own project, run on demand.
      testIgnore: ['**/boot/load/**'],
      use: { ...devices['Desktop Chrome'], baseURL: process.env.E2E_BOOT_URL ?? 'http://localhost:5180' },
    },
    // Concurrency gates. The classic boot of the 3 000-diagram
    // landscape fails 0/51 at ONE client and 3/40 at eight simultaneous ones,
    // so a single-client suite cannot see this class of defect at all.
    //   npx playwright test --project=boot-load
    //   E2E_RUSH_LANDSCAPE=<id> E2E_RUSH_JOINERS=8 npx playwright test --project=boot-load
    {
      name: 'boot-load',
      testMatch: '**/boot/load/*.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: process.env.E2E_BOOT_URL ?? 'http://localhost:5180' },
    },
    // Visual-comparison gallery: `toHaveScreenshot` / text snapshots against
    // an AUTH-off dev:local stack. Read docs/visual-tests.md before touching it.
    //   E2E_VISUAL_URL=http://localhost:<port> npm run e2e:visual
    //   E2E_VISUAL_URL=http://localhost:<port> npm run e2e:visual:update
    // Baselines are PER PLATFORM (`{platform}` in the path: darwin/ and linux/) because glyph
    // rasterisation differs between CoreText and FreeType. Not part of the required CI job
    // until linux baselines are committed (docs/visual-tests.md).
    {
      name: 'visual',
      testMatch: '**/visual/**/*.spec.ts',
      retries: 0, // a retry would hide exactly the nondeterminism this project exists to expose
      snapshotPathTemplate: '{testDir}/visual/__snapshots__/{platform}/{arg}{ext}',
      expect: {
        timeout: 30_000,
        toHaveScreenshot: {
          animations: 'disabled',
          caret: 'hide',
          scale: 'css',
          // Per-pixel colour tolerance stays tight (0.1) so a recoloured 1 px connection counts
          // as a different pixel; the ratio budget absorbs only anti-aliasing noise.
          threshold: 0.1,
          maxDiffPixelRatio: 0.0001,
        },
      },
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.E2E_VISUAL_URL ?? 'http://localhost:5174',
        locale: 'en-US',
        timezoneId: 'UTC',
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
        contextOptions: { reducedMotion: 'reduce' },
        colorScheme: 'light',
        launchOptions: {
          // Same glyph raster on every run: no subpixel positioning, no LCD text, sRGB output.
          args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu'],
        },
      },
    },
  ],
})
