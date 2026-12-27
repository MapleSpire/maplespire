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

/** A file of a repository that can be the root of a link. */
export interface FoundWorkspace { root: string; name?: string }

/**
 * The files that open a `workspace` themselves; the others are parts that they include.
 * Only the start of each file is read: whether its DSL is valid is said by the sync.
 */
export function workspacesIn(files: ReadonlyMap<string, Buffer>): FoundWorkspace[] {
  return [...files].flatMap(([root, content]) => {
    const opening = openingOf(content.toString('utf8'))
    return opening ? [{ root, ...opening }] : []
  }).sort((a, b) => (a.root < b.root ? -1 : 1))
}

function openingOf(text: string): { name?: string } | undefined {
  // What may come before: a byte order mark, comments, and directives such as `!const`, one per line.
  const start = /^(?:\uFEFF|\s+|\/\*[\s\S]*?\*\/|\/\/.*|#.*|!.*)*/.exec(text)![0].length
  const words = /^workspace(?=[\s{]|$)[ \t]*(extends\b)?[ \t]*(?:"((?:[^"\\\r\n]|\\.)*)"|([^\s"{]+))?/i.exec(text.slice(start))
  if (!words) return undefined
  const [, extended, quoted, bare] = words
  const name = extended ? undefined : (quoted?.replace(/\\(["\\])/g, '$1') ?? bare)?.trim()
  return name ? { name } : {}
}
