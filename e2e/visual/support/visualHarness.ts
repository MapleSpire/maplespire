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

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test as base, expect, type BrowserContext, type Locator, type Page } from '@playwright/test'

export type Theme = 'light' | 'dark'

const require = createRequire(import.meta.url)

/** The font files the app serves for plain Latin text, with the weights of src/fonts.css. */
const LATIN_FONTS = [
  { family: 'Inter', weights: [400, 500, 600, 700], file: '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2' },
  { family: 'JetBrains Mono', weights: [400, 500], file: '@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2' },
]

/**
 * The app's fonts as self-contained CSS, for a page that is NOT the app: an exported SVG names
 * `Inter` and carries no font. Inside the app nothing is needed, it serves its own files.
 */
export function standaloneFontCss(): string {
  return LATIN_FONTS.flatMap(({ family, weights, file }) => {
    const data = readFileSync(require.resolve(file)).toString('base64')
    return weights.map(
      (weight) =>
        `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:block;` +
        `src:url(data:font/woff2;base64,${data}) format('woff2');}`,
    )
  }).join('\n')
}

/** CSS injected into every document: no transitions, no animations, no caret, no smooth scroll. */
const FREEZE_CSS = `*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}`

/** Theme and frozen motion for one context. Call before the first navigation. */
export async function installDeterminism(context: BrowserContext, theme: Theme): Promise<void> {
  await context.addInitScript(
    ({ themeName, css }) => {
      try {
        localStorage.setItem('maplespire:theme', themeName)
      } catch {
        /* storage blocked: the page then follows prefers-color-scheme, which the project pins to light */
      }
      const inject = () => {
        const style = document.createElement('style')
        style.textContent = css
        document.documentElement.appendChild(style)
      }
      if (document.documentElement) inject()
      else document.addEventListener('DOMContentLoaded', inject, { once: true })
    },
    { themeName: theme, css: FREEZE_CSS },
  )
}

/** Resolves once every declared face has loaded: canvas text drawn earlier would use a fallback. */
export async function fontsSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await Promise.all(
      ['400 14px Inter', '500 14px Inter', '600 14px Inter', '700 14px Inter', '400 12px "JetBrains Mono"'].map((f) =>
        document.fonts.load(f),
      ),
    )
    await document.fonts.ready
  })
}

export const test = base.extend<{ theme: Theme }>({
  theme: ['light', { option: true }],
  context: async ({ context, theme }, provide) => {
    await installDeterminism(context, theme)
    await provide(context)
  },
})

export { expect }

/**
 * Regions whose pixels legitimately differ run to run: the sync clock/status, presence avatars,
 * toasts and the user/account chip. Masked with a flat colour, not removed, so layout is unchanged.
 */
export function volatileMasks(page: Page): Locator[] {
  return [
    page.locator('#sync-status'),
    page.getByTestId('ws-sync-status'),
    page.locator('[data-testid*="avatar"]'),
    page.locator('[data-testid*="presence"]'),
    page.locator('[data-testid="export-toast"]'),
    page.getByTestId('account-menu'),
  ]
}
