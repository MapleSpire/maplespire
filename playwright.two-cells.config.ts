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

/**
 * Browser scenarios against the SHIPPED two-cell stack, started by the caller.
 * How to start it: the header of `e2e/two-cells/default-version.spec.ts`.
 */
export default defineConfig({
  testDir: './e2e/two-cells',
  timeout: 360_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  // A retry would restart cells under a second attempt and hide the first.
  retries: 0,
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: process.env.TWO_CELLS_URL ?? 'http://localhost:18088',
    locale: 'en-US',
    headless: true,
    trace: 'retain-on-failure',
    actionTimeout: 15_000,
  },
})
