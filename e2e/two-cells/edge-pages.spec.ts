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

/**
 * The shipped stack, where nginx knows two routers and no cell, seen by a
 * user: sign up and in, import a model through the server, its canvas, then Model
 * Objects, Model Connections and Dependencies in a COLD browser context, whose
 * totals are those of the read model. No answer of the API may be a 5xx, but the
 * 503 of a read model being built for the first time.
 *
 * What happens in a browser while a router or a cell is down is not covered here.
 *
 * Start the stack as `connection-fallback.spec.ts` says, with `sync-ws-router-b`,
 * the web image built by Compose: without its build arguments the pages count the
 * local model instead.
 *   npx playwright test -c playwright.two-cells.config.ts edge-pages
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test, type Page, type Response } from '@playwright/test'

const PROJECT = process.env.TWO_CELLS_PROJECT ?? ''
const PASSWORD = process.env.TWO_CELLS_PASSWORD ?? ''
const DSL = readFileSync(new URL('../../src/lib/structurizr/fixtures/pret.dsl', import.meta.url), 'utf8')

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim()

async function submitPassword(page: Page, email: string): Promise<void> {
  await page.getByTestId('password-login-email').fill(email)
  await page.getByTestId('password-login-password').fill(PASSWORD)
  await page.getByTestId('password-login-submit').click()
}

async function signUp(page: Page, email: string): Promise<void> {
  await page.goto('/login')
  await page.getByTestId('legal-acceptance').check()
  await page.getByRole('button', { name: 'Create an account with email' }).click()
  await submitPassword(page, email)
  await expect(page.getByTestId('confirmation-sent')).toBeVisible()
  const mail = docker('exec', `${PROJECT}-api-1`, 'sh', '-c', `cat $(grep -l '${email}' /tmp/maplespire-outbox/*.json | tail -1)`)
  const link = /https?:\/\/[^\s"<>\\]*verify-email\?token=[^\s"<>\\&]+/.exec(mail)?.[0]
  expect(link, 'the confirmation mail must carry a link').toBeTruthy()
  await page.goto(link!)
  await page.getByTestId('legal-acceptance').check()
  await submitPassword(page, email)
  await page.waitForURL(/\/app(\/|$)/, { timeout: 60_000 })
}

/** The menu closes by itself while a page settles: opened until the entry shows. */
async function go(page: Page, entry: string): Promise<void> {
  const link = page.getByTestId(entry)
  await expect(async () => {
    if (!await link.isVisible()) await page.getByTestId('nav-menu').click({ timeout: 5_000 })
    await link.click({ timeout: 5_000 })
  }).toPass({ timeout: 60_000 })
}

const synced = (page: Page): Promise<void> =>
  expect(page.locator('[data-testid="ws-sync-status"], #sync-status').first()).toHaveAttribute('data-status', 'ready', { timeout: 120_000 })

test('two routers behind nginx: sign-in, import, canvas and the three global pages', async ({ browser }, info) => {
  expect(PROJECT, 'TWO_CELLS_PROJECT').not.toBe('')
  expect(PASSWORD, 'TWO_CELLS_PASSWORD').not.toBe('')
  const failures: string[] = []
  const reads: Array<Promise<void>> = []
  const inspect = async (response: Response): Promise<void> => {
    const body = await response.text().catch(() => '')
    if (response.status() === 503 && /"read model warming up"/.test(body)) { console.log(`warming up: ${new URL(response.url()).pathname}`); return }
    failures.push(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname} ${body.slice(0, 120)}`)
  }
  const watch = (page: Page) => page.on('response', (response) => { if (response.status() >= 500) reads.push(inspect(response)) })

  const first = await browser.newContext()
  const page = await first.newPage()
  watch(page)
  await signUp(page, `edge-${Date.now()}@example.com`)
  const answer = await page.request.get('/api/landscapes')
  const { landscapes } = await answer.json() as { landscapes: Array<{ id: string, defaultVersionId: string }> }
  const [landscapeId, versionId] = [landscapes[0]!.id, landscapes[0]!.defaultVersionId]

  await go(page, 'nav-diagrams')
  await page.getByTestId('create-diagram-button').click()
  await page.getByTestId('create-import').click()
  await page.getByTestId('import-textarea').fill(DSL)
  await page.getByTestId('import-parse').click()
  await expect(page.getByTestId('import-preview')).toBeVisible({ timeout: 120_000 })
  const started = page.waitForResponse((response) => response.request().method() === 'POST' && /\/imports$/.test(new URL(response.url()).pathname))
  await page.getByTestId('import-generate').click()
  expect((await started).status(), 'the server took the import').toBe(202)
  await expect(page.getByTestId('server-import-banner')).toHaveAttribute('data-state', 'applied', { timeout: 300_000 })

  const count = (table: string) => Number(docker('exec', `${PROJECT}-postgres-1`, 'psql', '-U', 'maplespire', '-d', 'maplespire', '-Atc',
    `SELECT count(*) FROM ${table} WHERE landscape_id = '${landscapeId}' AND version_id = '${versionId}'`))
  const expected = { objects: count('ro_objects') + count('ro_groups'), connections: count('ro_connections') }
  expect(expected.objects).toBeGreaterThan(20)
  expect(expected.connections).toBeGreaterThan(20)
  const diagram = docker('exec', `${PROJECT}-postgres-1`, 'psql', '-U', 'maplespire', '-d', 'maplespire', '-Atc',
    `SELECT id FROM ro_diagrams WHERE landscape_id = '${landscapeId}' AND version_id = '${versionId}' ORDER BY cardinality(object_ids) DESC, id LIMIT 1`)

  // Nothing local: only the session.
  const cold = await browser.newContext({ storageState: { cookies: await first.cookies(), origins: [] } })
  const reader = await cold.newPage()
  watch(reader)
  await reader.goto(`/app/landscape/${landscapeId}/version/${versionId}/diagram/${encodeURIComponent(diagram)}`)
  await expect(reader.getByTestId('canvas-2d')).toBeVisible({ timeout: 60_000 })
  await synced(reader)
  await reader.getByTestId('canvas-zoom-fit').click()
  await reader.waitForTimeout(1_000)
  await reader.screenshot({ path: info.outputPath('canvas.png') })

  const total = async (footer: string) => Number((await reader.getByTestId(footer).innerText()).replace(/[^\d]/g, ''))
  await go(reader, 'nav-model-objects')
  await expect.poll(() => total('ws-footer-total-objects'), { timeout: 60_000, message: 'Model Objects' }).toBe(expected.objects)
  await reader.screenshot({ path: info.outputPath('model-objects.png') })
  await go(reader, 'nav-connections')
  await expect.poll(() => total('ws-footer-total-connections'), { timeout: 60_000, message: 'Model Connections' }).toBe(expected.connections)
  await reader.screenshot({ path: info.outputPath('model-connections.png') })
  await go(reader, 'nav-dependencies')
  await expect(reader.getByTestId('dep-card-focus')).toBeVisible({ timeout: 60_000 })
  await reader.screenshot({ path: info.outputPath('dependencies.png') })

  await Promise.all(reads)
  expect(failures, 'no 5xx from the API').toEqual([])
  await cold.close()
  await first.close()
})
