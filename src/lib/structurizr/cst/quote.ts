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
 * Writes a value as a quoted DSL string, or returns undefined when the official
 * parser has no spelling for it. The caller then leaves the field alone.
 *
 * `\"` and `\n` are the only escapes. Doubling a backslash would store two of
 * them, so a lone backslash is written as is, and three values cannot be written:
 *
 * - a backslash followed by the letter n (`C:\new`), which reads as a line end;
 * - a final backslash, which escapes the closing quote;
 * - `{` alone, which the parser cannot tell from the start of a block.
 *
 * `${` is refused too: whether it stays literal depends on the constants in
 * scope, which this function does not see.
 */
export function dslQuote(value: string): string | undefined {
  const text = value.replace(/\r\n?/g, '\n')
  // Of the control characters, only a line end has an escape. A raw tab is legal.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f\u0085\u2028\u2029]/.test(text)) return undefined
  if (text.includes('\\n') || text.endsWith('\\') || text === '{' || text.includes('${')) return undefined
  return `"${text.replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`
}
