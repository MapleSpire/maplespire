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

import { expect, type Page } from '@playwright/test'

/** Settled: synchronized, or an edit the new version kept out awaits its
 * author (the badge then says `review`, never `ready`). */
export async function settled(page: Page): Promise<void> {
  await expect(page.getByTestId('ws-sync-status')).toHaveAttribute('data-status', /^(ready|review)$/, { timeout: 120_000 })
}

/**
 * A value typed in the version left after the copy, not
 * yet confirmed there when the tab follows, is not written into the new version
 * (which still holds the value of its birth): it is OFFERED to its author in the
 * re-apply panel. The announcement of the change makes that common: the tab follows ~0.2 s after the
 * commit, while the last keystroke may still be in flight, where before it
 * followed at the 6 s cut, once the version left had confirmed it. Measured
 * 2026-12-20: three editors, each value typed ~35 ms before the
 * announcement, all three offered. Not lost: kept for its author. Read here,
 * not re-applied (the spec of the carry itself, default-version.spec.ts, re-applies).
 */
export async function offeredForReview(page: Page, typed: string | null): Promise<{ review: boolean; offered: boolean }> {
  const badge = page.getByTestId('ws-sync-status')
  if ((await badge.getAttribute('data-status')) !== 'review' || typed === null) return { review: false, offered: false }
  await expect.poll(async () => { await badge.click(); return page.getByTestId('epoch-overrides-panel').isVisible() },
    { timeout: 30_000, intervals: [1_000] }).toBe(true)
  const yours = await page.locator('[data-testid^="override-yours-"]')
    .evaluateAll((spans) => spans.map((span) => span.getAttribute('title') ?? span.textContent ?? ''))
  await page.getByTestId('epoch-overrides-close').click().catch(() => undefined)
  return { review: true, offered: yours.some((value) => value.includes(typed)) }
}
