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

// The server is built without the frontend sources. languages.test.ts checks
// this allowlist against the language picker.
export const PROFILE_LOCALES = ['fr', 'en', 'es', 'pt', 'it', 'de', 'zh', 'ja', 'ko', 'hi', 'ar'] as const

/** PATCH /api/me accepts a base code, an explicit reset, or no change. */
export function normalizeProfileLocale(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') throw new Error('"locale" must be a string')
  const locale = value.trim().toLowerCase()
  if (!locale) return null
  if (!PROFILE_LOCALES.some((code) => code === locale)) {
    throw new Error(`"locale" must be one of: ${PROFILE_LOCALES.join(', ')}`)
  }
  return locale
}
