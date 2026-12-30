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

/** Menu order and endonyms from maplespire.ca. Stored preferences use the base code. */
export const LANGUAGES = [
  { code: 'fr', name: 'Français', ogLocale: 'fr_CA' },
  { code: 'en', name: 'English', ogLocale: 'en_CA' },
  { code: 'es', name: 'Español', ogLocale: 'es_ES' },
  { code: 'pt', name: 'Português', ogLocale: 'pt_BR' },
  { code: 'it', name: 'Italiano', ogLocale: 'it_IT' },
  { code: 'de', name: 'Deutsch', ogLocale: 'de_DE' },
  { code: 'zh', name: '简体中文', ogLocale: 'zh_CN' },
  { code: 'ja', name: '日本語', ogLocale: 'ja_JP' },
  { code: 'ko', name: '한국어', ogLocale: 'ko_KR' },
  { code: 'hi', name: 'हिन्दी', ogLocale: 'hi_IN' },
  { code: 'ar', name: 'العربية', ogLocale: 'ar_AR' },
] as const

export type AppLanguage = (typeof LANGUAGES)[number]['code']
export const FALLBACK_LANGUAGE: AppLanguage = 'en'

export function normalizeLanguage(raw: string | null | undefined): AppLanguage {
  const base = raw?.trim().toLowerCase().split('-')[0]
  return LANGUAGES.find(({ code }) => code === base)?.code ?? FALLBACK_LANGUAGE
}

export function languageName(code: AppLanguage): string {
  return LANGUAGES.find((l) => l.code === code)?.name ?? code
}

export function documentLanguage(code: AppLanguage): string {
  if (code === 'zh') return 'zh-Hans'
  if (code === 'pt') return 'pt-BR'
  return code
}
