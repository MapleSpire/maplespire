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
import { afterEach, describe, expect, it } from 'vitest'
import { PROFILE_LOCALES } from '../../../server/src/auth/profileLocale'
import { legalDocumentUrls } from '../legal'
import i18n, { applyServerLocale, LANGUAGES, LANGUAGE_STORAGE_KEY, normalizeLanguage } from './index'
import { documentLanguage } from './languages'

function messages(tree: unknown, prefix = ''): [string, string][] {
  if (typeof tree === 'string') return [[prefix, tree]]
  return Object.entries(tree as Record<string, unknown>).flatMap(([k, v]) =>
    messages(v, prefix ? `${prefix}.${k}` : k))
}

function slots(text: string): string {
  return (text.match(/\{\{[^{}]+\}\}|<\/?[\w]+>/g) ?? []).sort().join(' ')
}

const english = messages(i18n.getResourceBundle('en', 'translation'))

describe('bundled UI languages', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en')
    document.head.querySelector('meta[property="og:locale"]')?.remove()
    localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  })

  it('offers the same base codes as the profile endpoint', () => {
    expect(LANGUAGES.map(({ code }) => code).sort()).toEqual([...PROFILE_LOCALES].sort())
    expect(normalizeLanguage('pt-BR')).toBe('pt')
    expect(normalizeLanguage('zh-Hans-CN')).toBe('zh')
    expect(normalizeLanguage('AR-EG')).toBe('ar')
    expect(normalizeLanguage('unknown')).toBe('en')
  })

  it.each(LANGUAGES)('$name contains every message and preserves its variables and markup', ({ code }) => {
    // Inspect the actual bundle. Calling t() alone would hide omissions behind English fallback.
    const actual = new Map(messages(i18n.getResourceBundle(code, 'translation')))
    const mismatches = english.filter(([key, source]) => {
      const text = actual.get(key)
      return !text?.trim() || slots(text) !== slots(source)
    }).map(([key]) => key)
    expect(mismatches).toEqual([])
    if (code !== 'en') expect(actual.get('language.switchTo')).not.toBe('Change language')
  })

  it.each(LANGUAGES)('$name preserves the search syntax in Spotlight help', ({ code }) => {
    const tips = i18n.getResource(code, 'translation', 'spotlight.tips')
    for (const example of ['kind:object', 'kind:sys', 'kind:app,store']) expect(tips.kind).toContain(example)
    expect(tips.tech).toContain('tech:postgres')
    expect(tips.exclude).toContain('NOT legacy')
    expect(tips.or).toContain('OR')
    expect(tips.from).toContain('from:')
    expect(tips.from).toContain('to:')
  })

  it.each(LANGUAGES)('$name renders real line breaks and readable punctuation', ({ code }) => {
    const entries = messages(i18n.getResourceBundle(code, 'translation'))
    const garbled = entries.filter(([, value]) => /\uFFFD|â€|Ã[\u0080-\u00BF]|&#10;/.test(value))
    expect(garbled).toEqual([])
    const example = i18n.t('decisionRecords.editor.markdownPlaceholder', { lng: code })
    expect(example.split('\n\n')).toHaveLength(4)
  })

  it('distinguishes a system landscape from a landscape-format PDF', () => {
    const label = (key: string) => i18n.t(`shareExport.exportView.labels.${key}`, { lng: 'de' })
    expect(label('landscape')).toBe('Systemlandschaft')
    expect(label('landscapeOrientation')).toBe('Querformat')
    expect(label('portrait')).toBe('Hochformat')
  })

  it.each(LANGUAGES)('$name caches the account choice and updates document metadata', async ({ code, ogLocale }) => {
    document.head.insertAdjacentHTML('beforeend', '<meta property="og:locale">')
    await i18n.changeLanguage(code === 'ar' ? 'en' : 'ar')
    applyServerLocale(code)
    expect(i18n.resolvedLanguage).toBe(code)
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe(code)
    expect(document.documentElement.lang).toBe(documentLanguage(code))
    expect(document.documentElement.dir).toBe(code === 'ar' ? 'rtl' : 'ltr')
    expect(document.title).toContain(i18n.t('meta.titleLine1'))
    expect(document.querySelector('meta[property="og:locale"]')?.getAttribute('content')).toBe(ogLocale)
    expect(legalDocumentUrls(documentLanguage(code))).toEqual({
      terms: `https://maplespire.ca/${code}/termsofservice/`,
      privacy: `https://maplespire.ca/${code}/privacystatement/`,
    })
    applyServerLocale(null)
    expect(i18n.resolvedLanguage).toBe(code)
  })

  it('uses distinct Arabic forms and never appends an English plural suffix', () => {
    const label = (count: number) => i18n.t('modalsCore.import.generateDiagrams', { count, lng: 'ar' })
    expect(label(2)).toBe('إنشاء مخططين')
    expect(label(3)).toBe('إنشاء 3 مخططات')
    expect(label(11)).toBe('إنشاء 11 مخططًا')
    const steps = (count: number) => i18n.t('spotlight.counts.steps', { count, lng: 'ar' })
    expect(steps(2)).toBe('خطوتان')
    expect(steps(3)).toBe('3 خطوات')
    expect(steps(11)).toBe('11 خطوة')
  })

  it.each(LANGUAGES)('$name resolves counters in the selected language', ({ code }) => {
    const keys = english.filter(([key]) => key.endsWith('_other')).map(([key]) => key.slice(0, -6))
    expect(keys.length).toBeGreaterThan(0)
    for (const count of [0, 1, 2, 3, 11, 100, 1_000_000]) {
      const missing = keys.filter((key) =>
        i18n.t(key, { lng: code, count, returnDetails: true }).usedLng !== code)
      expect(missing, `${code} count=${count}`).toEqual([])
    }
  })
})
