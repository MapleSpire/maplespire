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

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** A digest of a built server: its files and its locked dependencies. Opaque:
 * no commit, date or path can be read from it. */
export function stampOf(dist: string): string {
  const digest = createHash('sha256')
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ path, name: relative(dist, path).split(sep).join('/') }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const { path, name } of files) digest.update(`${name}\0`).update(readFileSync(path)).update('\0')
  const lockfile = join(dist, '..', 'package-lock.json')
  if (existsSync(lockfile)) digest.update(readFileSync(lockfile))
  return digest.digest('hex').slice(0, 16)
}

/** Read once, at start. Null from the sources (`tsx`), whose content moves under
 * the process, and when it cannot be read: a tab then compares nothing. */
export function serverBuildStamp(moduleUrl: string = import.meta.url): string | null {
  const file = fileURLToPath(moduleUrl)
  if (!file.endsWith('.js')) return null
  try {
    return stampOf(resolve(dirname(file), '..'))
  } catch (error) {
    console.warn('[version] the build of this server could not be read; open tabs will announce no new version:', error)
    return null
  }
}
