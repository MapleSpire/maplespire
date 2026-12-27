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

/** The files of a repository, by path from its root, with `/` separators. */
export interface DslSource {
  /** Text of a file, or undefined when `path` is not a file. */
  read(path: string): string | undefined
  /** Names inside a directory, or undefined when `path` is not one. */
  list(path: string): string[] | undefined
}

/**
 * The files that `!include target`, written in the file `from`, reads.
 * Undefined when the path leaves the repository. A path that does not exist is
 * returned as is: reading it is what fails.
 */
export function includedPaths(from: string, target: string, source: DslSource): string[] | undefined {
  // The parser skips dot files, and tests the name as written.
  if (baseName(target).startsWith('.')) return []
  const path = joinPath(from, target)
  if (path === undefined) return undefined
  const found: string[] = []
  const visit = (at: string) => {
    if (baseName(at).startsWith('.')) return
    const names = source.list(at)
    if (names) for (const child of [...names].sort()) visit(at === '' ? child : `${at}/${child}`)
    else found.push(at)
  }
  visit(path)
  return found
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Resolves `target` next to the file `from`; undefined above the root. */
function joinPath(from: string, target: string): string | undefined {
  const parts = from.split('/').slice(0, -1)
  for (const part of target.split('/')) {
    if (part === '..') {
      if (parts.pop() === undefined) return undefined
    } else if (part !== '' && part !== '.') parts.push(part)
  }
  return parts.join('/')
}
