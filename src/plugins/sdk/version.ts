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
 * Version of the Theme SDK that the host implements. Community themes declare
 * the `sdkVersion` they target. Bump the MAJOR when the SDK makes a breaking
 * change to the contract a theme's render code relies on.
 */
export const SDK_VERSION = '1.0.0'

/**
 * Shared semver helpers for theme compatibility. Lives in the SDK layer (no app
 * deps) so both the gallery client and the worker runtime can use them without a
 * circular import.
 */

/** The SDK and the gallery accept a numeric core with optional prerelease tags. */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

export function isVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION.test(value)
}

export function compareSemver(a: string, b: string): number {
  const left = VERSION.exec(a)
  const right = VERSION.exec(b)
  if (!left || !right) return 0
  for (let i = 1; i <= 3; i++) {
    const diff = Number(left[i]) - Number(right[i])
    if (diff) return diff
  }
  if (!left[4] || !right[4]) return Number(!!right[4]) - Number(!!left[4])
  const x = left[4].split('.')
  const y = right[4].split('.')
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i])
    if (nx && ny) return Number(x[i]) - Number(y[i])
    if (nx !== ny) return nx ? -1 : 1
    return x[i] < y[i] ? -1 : 1
  }
  return x.length - y.length
}

/** Old local themes may omit sdkVersion. The gallery requires it. */
export function isSdkCompatible(themeSdkVersion: string): boolean {
  return isVersion(themeSdkVersion) && Number(themeSdkVersion.split('.')[0]) <= Number(SDK_VERSION.split('.')[0])
}
