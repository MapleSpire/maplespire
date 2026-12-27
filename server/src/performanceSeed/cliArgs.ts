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
 * `--flag=value` takes any non-empty value. `--flag value` refuses one that
 * starts with `--`, which is how a missing value is caught; a generated id can
 * start that way, so a caller that passes one uses the first form.
 */
export function valueAfter(args: string[], flag: string): string | null {
  const index = args.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`))
  if (index < 0) return null
  const inline = args[index] !== flag
  const value = inline ? args[index].slice(flag.length + 1) : args[index + 1]
  if (!value || (!inline && value.startsWith('--'))) throw new Error(`${flag} requires a value`)
  return value
}

export function hasFlag(args: string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
}
