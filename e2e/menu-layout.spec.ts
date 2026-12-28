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

import { test, expect, type Locator, type Page } from '@playwright/test'
import { enterAppWorkspace } from './support/devLogin'

// Only a real browser lays text out, so only it can see these two reported
// defects: a horizontal scrollbar in the mega menu, and uneven spacing around
// the pill of a segmented control. Both showed in French first, whose labels
// are the longest.

const LONG = 'Plateforme de commerce international et de logistique de la région nord'

async function openIn(page: Page, language: 'fr' | 'en') {
  await page.addInitScript((code) => localStorage.setItem('maplespire:language', code), language)
  await enterAppWorkspace(page, `e2e-menu-layout-${Date.now().toString(36)}@example.com`)
  await expect(page.getByTestId('pill-zone')).toBeVisible({ timeout: 60_000 })
  // A new account lands in the editor. Under 900 px its panels start closed.
  if (page.viewportSize()!.width < 900) await page.getByTestId('show-shapes-panel').click()
  await expect(page.getByTestId('nav-menu').first()).toBeVisible()
}

/** The buttons and fields one cannot click: off the window, or under something. */
const unreachable = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLElement>('button, input')].flatMap((control) => {
    const box = control.getBoundingClientRect()
    if (!box.width || control.closest('[inert]')) return []
    const name = control.dataset.testid || control.title || control.getAttribute('aria-label') || control.textContent
    if (box.left < 0 || box.right > innerWidth) return [`off the window: ${name}`]
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2]
    // Further down the page: one scrolls to it.
    if (y < 0 || y > innerHeight) return []
    const top = document.elementFromPoint(x, y)
    return top && (control.contains(top) || top.contains(control)) ? [] : [`covered: ${name}`]
  }))

/** Everything inside `root` that scrolls, or could be scrolled, sideways. */
const sidewaysScrollers = (root: Locator) => root.evaluate((el) =>
  [el, ...el.querySelectorAll<HTMLElement>('*')]
    .filter((node) => {
      const { overflowX, textOverflow } = getComputedStyle(node)
      // A label cut with an ellipsis is wider inside by design.
      return node.scrollWidth > node.clientWidth && textOverflow !== 'ellipsis' && overflowX !== 'visible' && node.clientWidth > 0
    })
    .map((node) => `${node.tagName} ${node.className} ${node.scrollWidth} > ${node.clientWidth}`))

test.describe('menus', () => {
  for (const width of [1440, 1024, 480]) {
    test(`the mega menu never scrolls sideways at ${width} px, even with a long name`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await openIn(page, 'fr')
      await page.getByTestId('nav-menu').first().click()
      const menu = page.getByTestId('mega-menu')
      await expect(menu).toBeVisible()

      const row = menu.locator('[data-testid^="landscape-row-"]').first()
      await row.hover()
      await row.getByRole('button').nth(1).click()
      await row.getByRole('textbox').fill(LONG)
      await row.getByRole('textbox').press('Enter')
      await expect(row).toContainText(LONG)

      expect(await sidewaysScrollers(menu)).toEqual([])
      const box = (await menu.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width)
    })
  }

  // Reported: under about 900 px the search bar covered the button of the mega
  // menu. In the editor the tool bar covered the panels' own buttons up to 1024.
  test('no bar covers a button, whatever the width of the window', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 })
    await openIn(page, 'fr')
    const everyWidth = async (where: string) => {
      for (const width of [390, 480, 600, 768, 900, 1024, 1200]) {
        await page.setViewportSize({ width, height: 800 })
        // The panels slide: measure where they stop.
        await expect.poll(() => unreachable(page), { message: `${where} at ${width} px`, timeout: 5_000 }).toEqual([])
      }
      await page.setViewportSize({ width: 1440, height: 800 })
      await expect(page.getByTestId('nav-menu').first()).toBeVisible()
    }
    await everyWidth('editor')
    await page.getByTestId('nav-menu').first().click()
    await page.getByTestId('nav-diagrams').click()
    await expect(page.getByTestId('create-diagram-button')).toBeVisible()
    await everyWidth('diagrams')
    await page.getByTestId('ws-nav-model-objects').click()
    await expect(page.getByTestId('mo-add-object')).toBeVisible()
    await everyWidth('model objects')
    // Its filters are taller than the window: they scroll instead of leaving it.
    const filter = page.getByRole('button', { name: /^Filtrer/ })
    await filter.click()
    const filters = page.getByTestId('pill-zone').locator('.ms-pop')
    await expect(filters).toBeVisible()
    await expect.poll(async () => { const box = (await filters.boundingBox())!; return box.y + box.height }).toBeLessThanOrEqual(800)
    await filter.click()
    await expect(filters).toHaveCount(0)
    await page.getByTestId('ws-nav-decision-records').click()
    await expect(page.getByTestId('adr-create')).toBeVisible()
    await everyWidth('decision records')
  })

  // They were drawn behind the bar: nobody could read what the click would do.
  test('the hint of a tool shows under the bar, on one line or two', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 })
    await openIn(page, 'fr')
    const lowestTool = async () => Math.max(...await page.getByTestId('pill-zone').locator('[data-testid^="tool-"], [data-testid="add-shape-button"]')
      .evaluateAll((tools) => tools.map((tool) => tool.getBoundingClientRect().bottom)))
    for (const [tool, text] of [['tool-connection', 'Mode connexion'], ['tool-pan', 'Mode déplacement'], ['comment-mode-toggle', 'placer un commentaire']]) {
      await page.getByTestId(tool).click()
      const hint = page.getByText(text)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 800 })
        await expect(hint).toBeVisible()
        await expect.poll(async () => (await hint.boundingBox())!.y - await lowestTool(), { message: `${tool} at ${width} px` }).toBeGreaterThan(0)
      }
      await page.setViewportSize({ width: 1440, height: 800 })
      await page.getByTestId('tool-select').click()
    }
  })

  // Reported: the yellow messages were centered on the window, and lay over a
  // side panel, while the blue one hung from the bar. The one about a theme was
  // never drawn at all.
  test('every message hangs from the bar, one under the other', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 })
    await openIn(page, 'fr')
    // The server says that a part of the diagram is lost. It is asked again
    // within five seconds.
    await page.route(/view=stored-state/, (route) => route.fulfill({
      json: { incomplete: true },
      headers: { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true' },
    }))
    await expect(page.getByTestId('incomplete-diagram-notice')).toBeVisible({ timeout: 15_000 })
    await page.waitForFunction(() => '__canvasEngine' in window)
    // A theme that hangs: the app turns it off, and says so for six seconds.
    const hangTheme = () => page.evaluate(async (code) => {
      const registry = '/src/themes/registry.ts'
      const { addTheme, themeSkin } = await import(/* @vite-ignore */ registry) as typeof import('../src/themes/registry')
      const meta = { id: 'community:test', name: 'Test', version: '1.0.0', trust: 'community' as const }
      const look = { ...themeSkin('', 'light'), id: meta.id }
      addTheme({ plugin: { code, meta }, light: look, dark: look })
      ;(window as unknown as { __canvasEngine: { setSkin(skin: typeof look): void } }).__canvasEngine.setSkin(look)
    }, `import { defineTheme } from '@theme/sdk'
       export default defineTheme({
         meta: { id: 'community:test', name: 'Test', version: '1.0.0', trust: 'community', sdkVersion: '1.0.0' },
         background: { mode: 'replace', draw() { for (;;) {} } },
       })`)
    const misplaced = (messages: string[]) => page.evaluate((ids) => {
      const boxOf = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect()
      const bar = document.querySelector('[data-testid="tool-select"]')!.parentElement!.getBoundingClientRect()
      const panels = ['left-sidebar-shell', 'right-sidebar-shell'].map(boxOf).filter((box) => box && box.width > 0)
      let above = bar
      return ids.flatMap((id) => {
        const box = boxOf(id)
        if (!box) return [`${id}: absent`]
        const wrong: string[] = []
        const shift = (box.left + box.right - bar.left - bar.right) / 2
        if (Math.abs(shift) > 1) wrong.push(`${id}: ${Math.round(shift)} px beside the middle of the bar`)
        if (Math.abs(box.top - above.bottom - 8) > 1) wrong.push(`${id}: ${Math.round(box.top - above.bottom)} px under what is above it`)
        if (box.left < 0 || box.right > innerWidth) wrong.push(`${id}: off the window`)
        if (panels.some((panel) => box.left < panel!.right && panel!.left < box.right)) wrong.push(`${id}: over a side panel`)
        above = box
        return wrong
      })
    }, messages)
    for (const width of [1440, 1100, 1024, 950, 600, 390]) {
      await page.setViewportSize({ width, height: 800 })
      await expect.poll(() => misplaced(['incomplete-diagram-notice']), { message: `alone at ${width} px`, timeout: 5_000 }).toEqual([])
      await hangTheme()
      await expect.poll(() => misplaced(['incomplete-diagram-notice', 'theme-notice']), { message: `both at ${width} px`, timeout: 5_000 }).toEqual([])
    }
    await expect(page.getByTestId('theme-notice')).toHaveText('Le thème « Test » a cessé de fonctionner. Le thème par défaut est de retour.')
    await expect(page.getByTestId('theme-notice')).toHaveCount(0, { timeout: 8_000 })
  })

  test('on a narrow window a panel lies over the page, and leaves with a click beside it', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 800 })
    await openIn(page, 'fr')
    const scrim = page.getByTestId('side-panel-scrim')
    await scrim.click({ position: { x: 560, y: 600 } })
    await expect(scrim).toHaveCount(0)
    await expect(page.getByTestId('nav-menu').first()).toBeHidden()

    // Going somewhere from a panel shows the place, on a page too.
    await page.getByTestId('show-shapes-panel').click()
    await page.getByTestId('nav-menu').first().click()
    await page.getByTestId('nav-diagrams').click()
    await expect(page.getByTestId('create-diagram-button')).toBeVisible()
    await expect(scrim).toHaveCount(0)
    await page.getByTestId('show-navigation').click()
    await page.getByTestId('ws-nav-model-objects').click()
    await expect(page.getByTestId('mo-add-object')).toBeVisible()
    await expect(scrim).toHaveCount(0)
  })

  test('a segmented control leaves the same gap on the four sides of its pill', async ({ page }) => {
    await openIn(page, 'fr')
    await page.getByTestId('account-badge').click()
    const control = page.getByTestId('account-appearance')
    await expect(control).toBeVisible()
    const gaps = async () => control.evaluate((track) => {
      const outer = track.getBoundingClientRect()
      const pill = track.querySelector('.ms-seg__pill')!.getBoundingClientRect()
      return { top: pill.top - outer.top, bottom: outer.bottom - pill.bottom, left: pill.left - outer.left, right: outer.right - pill.right }
    })
    // The pill slides: read it where it stops.
    await page.getByTestId('account-appearance-light').click()
    await expect.poll(async () => (await gaps()).left).toBeCloseTo(3, 1)
    const first = await gaps()
    expect(first.top).toBeCloseTo(3, 1)
    expect(first.bottom).toBeCloseTo(3, 1)
    await page.getByTestId('account-appearance-system').click()
    await expect.poll(async () => (await gaps()).right).toBeCloseTo(3, 1)
  })

  test('language and organization open as lists beside the account menu', async ({ page }) => {
    await openIn(page, 'fr')
    await page.getByTestId('account-badge').click()
    const language = page.getByTestId('account-language')
    await expect(language).toContainText('Français')

    await language.press('ArrowRight')
    const languages = page.getByTestId('account-language-list')
    await expect(languages.getByRole('menuitemradio', { name: 'Français' })).toBeChecked()
    // One level at a time: Escape gives the account menu back.
    await page.keyboard.press('Escape')
    await expect(languages).toHaveCount(0)
    await expect(language).toBeFocused()

    await page.getByTestId('account-organization').click()
    const organizations = page.getByTestId('account-organization-list')
    await expect(organizations.locator('[data-testid^="account-org-"]').first()).toBeVisible()
    expect(await sidewaysScrollers(organizations)).toEqual([])

    await language.click()
    await expect(organizations).toHaveCount(0)
    await page.getByTestId('account-language-en').click()
    await expect(language).toContainText('English')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  })
})
