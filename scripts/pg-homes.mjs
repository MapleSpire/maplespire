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

// the static detector for the PostgreSQL
// home separation. The target is "one database per cell plus one GLOBAL database";
// the home rule forbids, from now on, (1) multi-workspace statements outside
// the affinity groups, (2) a statement or transaction that combines a GLOBAL
// table with a CELL table, (3) a foreign key, trigger or NOTIFY channel that
// crosses the two homes, (4) a fallback that answers "empty" or "off" when a
// table of the other home is missing, (5) a table created without a declared
// home. A written rule does not protect itself; this module is the detector.
//
// Inputs:
//   - `server/src/db/tableHomes.json`: the registry, one home per table and
//     per NOTIFY channel, each with its reason;
//   - `server/src/db/tableHomes.allowlist.json`: the violations that already
//     existed on 2026-12-14, inventoried by the router workspace directory sweep, each dated and
//     justified. An entry is (rule, file, key) with an EXACT count: one more
//     site of the same key in the same file fails, and so does a fixed one
//     whose entry was not lowered. It is a ratchet on counts, not on sites:
//     deleting one allowlisted statement and writing another with the same
//     key in the same file stays green.
//
// What it reads: every non-test `.ts`/`.mts`/`.mjs`/`.js`/`.cjs` file under
// `server/src` and `server/scripts` (not `server/qa`). String literals are
// extracted by a small lexer (comments skipped, template `${…}` replaced by
// `__EXPR__`, then constants and local `const` fragments inlined); SQL is
// recognised by UPPER-CASE keywords only, which is the convention of this tree
// and keeps prose in log messages out. A transaction is seen when it is a
// BEGIN…COMMIT in one file, or the arguments of a call of a helper whose body
// sends BEGIN (found by the scan, two hops of wrapping); work done in another
// function called from there is not. What it does NOT see is listed, with
// the probes that showed it, in an internal measurement record
// (`whatIsNotCovered`).
//
// Entry points: `analyzeTree()` (library) and `node scripts/pg-homes.mjs`
// (prints the findings and exits 1 on any, 0 on none — and 2 if the scan
// itself saw nothing, because a gate that scanned nothing has not agreed).
// Gate: `scripts/pg-homes.test.mjs`, inside `test:ci-diagnostics`.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REGISTRY_PATH = 'server/src/db/tableHomes.json'
export const ALLOWLIST_PATH = 'server/src/db/tableHomes.allowlist.json'
export const SCAN_DIRS = ['server/src', 'server/scripts']

/** The homes. SPLIT (only `versions` today) is GLOBAL for every rule: it is
 * one global table until the planned database split, and every join of it with a
 * CELL table is exactly the coupling that split has to remove. PER_DB tables
 * exist in every database and never cross anything. */
export const HOMES = ['GLOBAL', 'CELL', 'SPLIT', 'PER_DB']
const SIDE = { GLOBAL: 'G', SPLIT: 'G', CELL: 'C', PER_DB: null }

export const RULES = [
  'unregistered-table', // a CREATE TABLE whose table has no home
  'dynamic-create', // a CREATE TABLE whose name is computed at run time
  'stale-registry', // a registry table that no CREATE TABLE creates any more
  'bad-registry', // a registry entry with no valid home or no reason
  'fk', // a foreign key from one home to the other
  'trigger', // a trigger whose function touches the other home, or that cannot be checked (computed table/function, function not found)
  'notify', // a NOTIFY emitted alongside tables of another home than its channel's
  'unregistered-channel', // a NOTIFY/LISTEN channel with no home
  'unresolved-channel', // a NOTIFY/LISTEN channel computed at run time
  'mix', // one SQL literal (one statement, or one implicit transaction) touching both homes
  'txn', // a BEGIN…COMMIT span in one file, or a transaction helper's call, touching both homes
  'missing-relation', // a probe for a missing relation: '42P01', to_regclass, relationExists/tableExists, a catalogue lookup by name, a call of a short helper holding one
  'allowlist-mismatch', // an allowlisted count that no longer matches the tree
  'bad-allowlist', // an allowlist entry without a date or a reason
  'empty-scan', // the scan saw no files, no SQL or no CREATE TABLE
]

// ---------------------------------------------------------------------------
// Lexer: string literals of a JS/TS source, with their line numbers.

const REGEX_PRECEDERS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^'])
const REGEX_KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await'])

/**
 * Returns `{ literals: [{ value, line, end, exprs }], ok }`. Template
 * substitutions become `__EXPR__` and their source text is kept in `exprs`
 * so a channel held in a constant can be resolved. `ok` is false when the
 * lexer ended inside a literal or a comment: the caller must treat that file
 * as unscanned (a lexer that loses sync silently drops findings).
 */
export function lexStrings(text) {
  const literals = []
  const blanks = [] // [from, to) ranges that are not code: comments, regexes, literals
  const n = text.length
  let i = 0
  let line = 1

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < n; k += 1) {
      if (text[i] === '\n') line += 1
      i += 1
    }
  }

  const readQuoted = (quote) => {
    const startLine = line
    advance() // opening quote
    let value = ''
    while (i < n) {
      const c = text[i]
      if (c === '\\') { value += text.slice(i, i + 2); advance(2); continue }
      if (c === quote) { advance(); return { value, line: startLine } }
      if (c === '\n') return null // unterminated single-line string
      value += c
      advance()
    }
    return null
  }

  // A template literal at a backtick. Substitutions are scanned as code by
  // `scanCode(true)`, which records the literals nested in them.
  const readTemplate = () => {
    const startLine = line
    advance() // backtick
    let value = ''
    const exprs = []
    while (i < n) {
      const c = text[i]
      if (c === '\\') { value += text.slice(i, i + 2); advance(2); continue }
      if (c === '`') { advance(); return { value, line: startLine, exprs } }
      if (c === '$' && text[i + 1] === '{') {
        advance(2)
        const exprStart = i
        if (!scanCode(true)) return null
        exprs.push(text.slice(exprStart, i - 1).trim())
        value += '__EXPR__'
        continue
      }
      value += c
      advance()
    }
    return null
  }

  // Scans code. With `untilBrace`, stops after the `}` that closes a template
  // substitution and returns true; at top level, returns true at end of
  // input. Returns false when the input ends inside a literal, a comment or a
  // regex: the lexer lost sync and the file must count as unscanned.
  const scanCode = (untilBrace) => {
    let depth = 0
    let lastSignificant = ''
    let lastWord = ''
    while (i < n) {
      const c = text[i]
      if (c === '/' && text[i + 1] === '/') { const from = i; while (i < n && text[i] !== '\n') advance(); blanks.push([from, i]); continue }
      if (c === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2)
        if (close < 0) return false
        blanks.push([i, close + 2])
        advance(close + 2 - i)
        continue
      }
      if (c === '\'' || c === '"') {
        const start = i
        const lit = readQuoted(c)
        if (!lit) return false
        literals.push({ value: lit.value, line: lit.line, start, end: i, exprs: [] })
        blanks.push([start, i])
        lastSignificant = c; lastWord = ''
        continue
      }
      if (c === '`') {
        const start = i
        const lit = readTemplate()
        if (!lit) return false
        literals.push({ value: lit.value, line: lit.line, start, end: i, exprs: lit.exprs })
        blanks.push([start, i])
        lastSignificant = '`'; lastWord = ''
        continue
      }
      if (c === '/') {
        const regexContext = lastSignificant === '' || REGEX_PRECEDERS.has(lastSignificant) || REGEX_KEYWORDS.has(lastWord)
        if (regexContext) {
          const from = i
          advance()
          let inClass = false
          let closed = false
          while (i < n) {
            const r = text[i]
            if (r === '\n') return false
            if (r === '\\') { advance(2); continue }
            if (r === '[') inClass = true
            else if (r === ']') inClass = false
            else if (r === '/' && !inClass) { advance(); closed = true; break }
            advance()
          }
          if (!closed) return false
          while (i < n && /[a-z]/i.test(text[i])) advance() // flags
          blanks.push([from, i])
          lastSignificant = ')'; lastWord = ''
          continue
        }
      }
      if (c === '{') { depth += 1; lastSignificant = c; lastWord = ''; advance(); continue }
      if (c === '}') {
        if (untilBrace && depth === 0) { advance(); return true }
        depth -= 1; lastSignificant = c; lastWord = ''; advance(); continue
      }
      if (/\s/.test(c)) { advance(); continue }
      if (/[A-Za-z_$0-9]/.test(c)) {
        let word = ''
        while (i < n && /[A-Za-z_$0-9]/.test(text[i])) { word += text[i]; advance() }
        lastWord = word
        lastSignificant = 'w'
        continue
      }
      // TypeScript's postfix non-null assertion (`used! / total`) ends an
      // operand: a `/` after it divides. A prefix `!` (`return !/x/.test(s)`)
      // still precedes a regex.
      if (c === '!' && text[i + 1] !== '=' &&
        (lastSignificant === ')' || lastSignificant === ']' || (lastSignificant === 'w' && !REGEX_KEYWORDS.has(lastWord)))) {
        lastSignificant = ')'; lastWord = ''; advance(); continue
      }
      lastSignificant = c
      lastWord = ''
      advance()
    }
    return !untilBrace
  }

  const ok = scanCode(false)
  return { literals, blanks, ok }
}

/** The source with every comment, regex and string literal replaced by
 * spaces (newlines kept), so brackets can be matched on code alone. */
export function codeOnly(text, blanks) {
  const chars = text.split('')
  for (const [from, to] of blanks) for (let k = from; k < to; k += 1) if (chars[k] !== '\n') chars[k] = ' '
  return chars.join('')
}

/** Index just past the bracket that closes the one at `open`, or the end of
 * the text when it never closes (over-inclusive on purpose: a span that is
 * too wide reports more, never less). */
export function closingBracket(code, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' }
  const stack = []
  for (let k = open; k < code.length; k += 1) {
    const c = code[k]
    if (pairs[c]) stack.push(pairs[c])
    else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) return code.length
      if (stack.length === 0) return k + 1
    }
  }
  return code.length
}

// ---------------------------------------------------------------------------
// SQL recognition.

const SQL_SIGNAL = /\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM|CREATE|ALTER\s+TABLE|DROP|TRUNCATE|NOTIFY|LISTEN|pg_notify|to_regclass|REFERENCES|WITH)\b/
const IDENT = '"?([A-Za-z_][A-Za-z0-9_]*)"?'
const SCHEMA = '(?:"?[A-Za-z_][A-Za-z0-9_]*"?\\.)?'

/** A literal is SQL when it carries an upper-case SQL keyword. */
export function isSql(value) {
  return SQL_SIGNAL.test(value)
}

/**
 * Names that follow a table-introducing keyword. Lower-cased. A FROM list
 * `FROM a x, b y` yields both. Unregistered names (CTEs, aliases, functions)
 * are returned too and ignored by the caller.
 */
export function tableRefs(sql) {
  const out = new Set()
  const keyword = new RegExp(
    `\\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES|USING|TRUNCATE)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(?:ONLY\\s+)?(?:LATERAL\\s+)?${SCHEMA}${IDENT}`,
    'g',
  )
  for (const match of sql.matchAll(keyword)) {
    out.add(match[1].toLowerCase())
    // FROM-list continuation: `, name [AS] alias`
    let rest = sql.slice(match.index + match[0].length)
    const cont = new RegExp(`^(?:\\s+(?:AS\\s+)?[a-z_][a-z0-9_]*)?\\s*,\\s*${SCHEMA}${IDENT}`)
    for (let guard = 0; guard < 32; guard += 1) {
      const next = rest.match(cont)
      if (!next) break
      const name = next[1]
      // A select list such as `SELECT a, b FROM` never reaches here (we only
      // continue after a table keyword); a column after a comma inside a
      // parenthesis would — stop on keywords that cannot be tables.
      if (/^(SELECT|WHERE|ON|AND|OR|SET|VALUES|LIMIT|ORDER|GROUP)$/i.test(name)) break
      out.add(name.toLowerCase())
      rest = rest.slice(next[0].length)
    }
  }
  // `CREATE TRIGGER … ON t`, `CREATE INDEX … ON t`, `LOCK TABLE t` (via TABLE).
  for (const match of sql.matchAll(new RegExp(`\\bON\\s+(?:ONLY\\s+)?${SCHEMA}${IDENT}`, 'g'))) {
    out.add(match[1].toLowerCase())
  }
  return out
}

/** `CREATE [UNLOGGED] TABLE [IF NOT EXISTS] name`. TEMP tables are session
 * scratch and never named in the registry. `__expr__` marks a dynamic name. */
export function createdTables(sql) {
  const out = []
  const re = new RegExp(`\\bCREATE\\s+(UNLOGGED\\s+|TEMP\\s+|TEMPORARY\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${SCHEMA}${IDENT}`, 'g')
  for (const match of sql.matchAll(re)) {
    if (match[1] && /TEMP/.test(match[1])) continue
    out.push({ name: match[2].toLowerCase(), index: match.index })
  }
  return out
}

/** Splits a SQL literal into statements on `;` outside quotes and
 * dollar-quoted bodies. */
export function splitStatements(sql) {
  const parts = []
  let current = ''
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    if (c === '\'') {
      const close = sql.indexOf('\'', i + 1)
      const end = close < 0 ? sql.length : close + 1
      current += sql.slice(i, end); i = end; continue
    }
    if (c === '$') {
      const tag = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length)
        const end = close < 0 ? sql.length : close + tag[0].length
        current += sql.slice(i, end); i = end; continue
      }
    }
    if (c === ';') { parts.push(current); current = ''; i += 1; continue }
    current += c
    i += 1
  }
  if (current.trim()) parts.push(current)
  return parts
}

/** Foreign keys declared by one statement: `{ owner, target }`. The owner is
 * the table being created or altered; inline and table-level REFERENCES both
 * count. */
export function foreignKeys(statement) {
  const owner = statement.match(new RegExp(`\\b(?:CREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?|ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?)${SCHEMA}${IDENT}`))
  if (!owner) return []
  const out = []
  for (const match of statement.matchAll(new RegExp(`\\bREFERENCES\\s+${SCHEMA}${IDENT}`, 'g'))) {
    out.push({ owner: owner[1].toLowerCase(), target: match[1].toLowerCase() })
  }
  return out
}

/** `CREATE [OR REPLACE] FUNCTION name(` with its body (the whole statement). */
export function functionDefinition(statement) {
  const match = statement.match(new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+${SCHEMA}${IDENT}\\s*\\(`))
  return match ? match[1].toLowerCase() : null
}

/** `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER … ON table … EXECUTE FUNCTION|PROCEDURE fn(`. */
export function triggerDefinition(statement) {
  if (!/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b/.test(statement)) return null
  const on = statement.match(new RegExp(`\\bON\\s+${SCHEMA}${IDENT}`))
  const fn = statement.match(new RegExp(`\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${SCHEMA}${IDENT}\\s*\\(`))
  if (!on || !fn) return { table: on ? on[1].toLowerCase() : null, fn: fn ? fn[1].toLowerCase() : null, unparsed: true }
  return { table: on[1].toLowerCase(), fn: fn[1].toLowerCase(), unparsed: false }
}

/** NOTIFY/LISTEN/pg_notify channels in one literal. `null` = computed. */
export function channels(sql) {
  const out = []
  for (const match of sql.matchAll(/\bpg_notify\s*\(\s*(?:'([^']*)'|([^,)]*))/g)) {
    out.push({ kind: 'notify', name: match[1] ?? null, expr: match[1] ? null : match[2].trim() })
  }
  // A NOTIFY/LISTEN COMMAND starts a statement: the literal's, a line, or one
  // after `;`/THEN/ELSE/LOOP/BEGIN inside a plpgsql body. Anchoring keeps log
  // prose such as '[ws-auth] LISTEN client error' out. UNLISTEN is not a
  // channel use.
  for (const match of sql.matchAll(/(?:^|[;\n]|\b(?:THEN|ELSE|LOOP|BEGIN)\b)[ \t]*(NOTIFY|LISTEN)\s+("?[A-Za-z_][A-Za-z0-9_]*"?|__EXPR__)/g)) {
    const raw = match[2].replace(/"/g, '')
    out.push({ kind: match[1] === 'NOTIFY' ? 'notify' : 'listen', name: raw === '__EXPR__' ? null : raw.toLowerCase(), expr: raw === '__EXPR__' ? '__EXPR__' : null })
  }
  return out
}

/** Catalogue lookups by name: `pg_class … relname = 'x'`,
 * `information_schema.tables … table_name = 'x'`, `pg_tables … tablename`.
 * Returns the names, `(computed)` for a parameter or a list. */
export function catalogueProbes(sql) {
  if (!/\b(pg_class|pg_tables|information_schema\.tables)\b/.test(sql)) return []
  const out = []
  for (const match of sql.matchAll(/\b(?:c\.|t\.)?(relname|table_name|tablename)\s*(=|IN\b|=\s*ANY\b)\s*(?:\(\s*)?(?:'([A-Za-z_][A-Za-z0-9_]*)'|(\S+))/g)) {
    out.push(match[3] ? match[3].toLowerCase() : '(computed)')
  }
  return out
}

/** Relations probed for absence by `to_regclass('x')`. (A `'x'::regclass`
 * cast is not a probe: it raises 42P01 when x is missing, and a catch on that
 * code is what the `'42P01'` rule sees.) */
export function regclassProbes(sql) {
  const out = []
  for (const match of sql.matchAll(/\bto_regclass\s*\(\s*(?:'(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)'|([^)]*))/g)) {
    out.push(match[1] ? match[1].toLowerCase() : '(computed)')
  }
  return out
}

// ---------------------------------------------------------------------------
// The tree.

const isExcluded = (rel) =>
  /\.(test|spec|integration\.test)\.[mc]?[jt]s$/.test(rel) ||
  /\.test-support\.[mc]?[jt]s$/.test(rel) ||
  /\.testFixture\.[mc]?[jt]s$/.test(rel) ||
  rel.includes('/testing/') ||
  rel.includes('/fixtures/') ||
  rel.endsWith('.d.ts')

export function listSourceFiles(root = ROOT, dirs = SCAN_DIRS) {
  const out = []
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries.sort()) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (/\.(ts|mts|mjs|js|cjs)$/.test(name)) {
        const rel = path.relative(root, full).split(path.sep).join('/')
        if (!isExcluded(rel)) out.push(rel)
      }
    }
  }
  for (const dir of dirs) walk(path.join(root, dir))
  return out
}

/**
 * Loads `{ files: [{ path, text }] }` from disk. Tests pass a synthetic
 * corpus to `analyze()` directly instead.
 */
export function loadTree(root = ROOT) {
  return listSourceFiles(root).map((rel) => ({ path: rel, text: readFileSync(path.join(root, rel), 'utf8') }))
}

export function loadJson(root, rel) {
  const full = path.join(root, rel)
  if (!existsSync(full)) return null
  return JSON.parse(readFileSync(full, 'utf8'))
}

const sortedKey = (items) => [...new Set(items)].sort()

/**
 * `name -> literals of its initializer` for `const|let name = …` in one file.
 * The initializer ends at the first later line indented no deeper than the
 * declaration that does not continue an expression (`?`, `:`, `+`, `.`, `)`,
 * `|`, `&`, a backtick). A name declared twice in the file maps to the
 * union of both initializers: which declaration a `${name}` means is a scope
 * question this does not answer, so it reads as if it could be either (over-
 * inclusive, like both arms of a ternary).
 */
export function localFragments(text, literals) {
  const out = new Map()
  const lineStarts = [0]
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') lineStarts.push(i + 1)
  for (const m of text.matchAll(/^([ \t]*)(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=\n]+)?=(?!=|>)/gm)) {
    const indent = m[1].length
    const from = m.index + m[0].length
    let end = text.length
    for (const ls of lineStarts) {
      if (ls <= from) continue
      const lineText = text.slice(ls, text.indexOf('\n', ls) < 0 ? text.length : text.indexOf('\n', ls))
      if (!lineText.trim()) continue
      const lineIndent = lineText.length - lineText.trimStart().length
      const head = lineText.trimStart()
      const continues = /^[?:+.|&`]/.test(head) || (lineIndent === indent && /^[)\]}]/.test(head))
      if (lineIndent <= indent && !continues) { end = ls; break }
    }
    const init = literals.filter((l) => l.start >= from && l.start < end)
    out.set(m[2], [...(out.get(m[2]) ?? []), ...init])
  }
  return out
}

const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'await', 'typeof', 'new', 'super', 'constructor'])

/**
 * Function-like declarations in masked code (see `codeOnly`):
 * `function name(`, a method `name(…) {`, `const name = (…) =>`.
 * Each is `{ name, exported, at, params: [from, to), body: [from, to) }`.
 * Approximate by design — a return type holding `{` ends the body early —
 * and used only to find helpers, never to clear a site.
 */
export function declarations(code) {
  const out = []
  const re = /(\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\()|(^[ \t]*(?:(?:export|async|private|public|protected|static|readonly|override)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\()|(\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:<[^>\n]*>)?\s*\()/gm
  for (const m of code.matchAll(re)) {
    const name = m[2] ?? m[4] ?? m[6]
    if (NOT_A_NAME.has(name)) continue
    const open = m.index + m[0].length - 1
    const paramsEnd = closingBracket(code, open)
    const after = code.slice(paramsEnd, paramsEnd + 400)
    let bodyOpen = -1
    if (m[5]) {
      const arrow = after.match(/^\s*(?::[^=\n]*)?=>\s*/)
      if (!arrow) continue
      const at = paramsEnd + arrow[0].length
      bodyOpen = code[at] === '{' ? at : -1
      if (bodyOpen < 0) {
        // Expression body: up to the end of the statement.
        const end = code.slice(at).search(/\n[ \t]*\S/)
        out.push({ name, exported: /\bexport\b/.test(m[0]), at: m.index, params: [open, paramsEnd], body: [at, end < 0 ? code.length : at + end] })
        continue
      }
    } else {
      const brace = after.match(/^[^;{}=]*\{/)
      if (!brace) continue
      bodyOpen = paramsEnd + brace[0].length - 1
    }
    const lineStart = code.lastIndexOf('\n', m.index) + 1
    out.push({
      name,
      exported: /\bexport\b/.test(code.slice(lineStart, m.index + m[0].length)),
      at: m.index,
      params: [open, paramsEnd],
      body: [bodyOpen, closingBracket(code, bodyOpen)],
    })
  }
  return out
}

/** Call sites `name(` / `name<T>(` / `.name(` in masked code, with the
 * position of their `(`. A declaration of the name is not a call. */
export function callSites(code, name, decls) {
  const out = []
  const declaredAt = new Set(decls.filter((d) => d.name === name).map((d) => d.params[0]))
  for (const m of code.matchAll(new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*(?:<[^>\\n]*>)?\\s*\\(`, 'g'))) {
    const open = m.index + m[0].length - 1
    if (declaredAt.has(open)) continue
    out.push({ at: m.index, open })
  }
  return out
}

/** The plain parameter names of a declaration (destructured ones skipped). */
export function paramNames(code, d) {
  const params = code.slice(d.params[0] + 1, d.params[1] - 1)
  return [...params.matchAll(/(?:^|,)\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
}

/** True when a parameter is typed as a function or called in the body. */
export function callsAParameter(code, d) {
  if (code.slice(d.params[0], d.params[1]).includes('=>')) return true
  const body = code.slice(d.body[0], d.body[1])
  return paramNames(code, d).some((p) => new RegExp(`(?<![\\w$.])${p.replace(/\$/g, '\\$')}\\s*\\(`).test(body))
}

// Line starts of the last text asked about (files are walked one at a time).
let lineStarts = { text: null, list: [0] }
const lineAt = (text, pos) => {
  if (lineStarts.text !== text) {
    const list = [0]
    for (let k = 0; k < text.length; k += 1) if (text[k] === '\n') list.push(k + 1)
    lineStarts = { text, list }
  }
  const starts = lineStarts
  let lo = 0
  let hi = starts.list.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts.list[mid] <= pos) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

const BEGIN_RE = /^\s*(BEGIN|START\s+TRANSACTION)\b/i
const END_RE = /^\s*(COMMIT|ROLLBACK|END)\s*;?\s*$/i

/**
 * Pure analysis. `files`: [{ path, text }]; `registry`: tableHomes.json;
 * returns `{ observations, stats }` where each observation is a potential
 * violation BEFORE the allowlist is applied:
 *   { rule, file, line, key: {...}, detail }
 */
export function analyze({ files, registry }) {
  const tables = registry?.tables ?? {}
  const channelHomes = registry?.channels ?? {}
  const homeOf = (name) => tables[name]?.home ?? null
  const sideOf = (name) => (homeOf(name) ? SIDE[homeOf(name)] ?? null : null)
  const observations = []
  const stats = { files: files.length, unlexable: [], sqlLiterals: 0, createSites: 0, createdTables: new Set() }
  const functionsByName = new Map() // fn -> { file, line, tables:Set, notifies:[] }
  const triggers = [] // { file, line, table, fn }
  const notifySites = [] // { file, line, channel, tables, fnName }
  const constants = new Map() // IDENT -> string value, repo-wide, ambiguous names dropped

  // Pass 0: repo-wide string constants, to resolve channels held in a const.
  for (const file of files) {
    for (const match of file.text.matchAll(/\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[A-Za-z_]+\s*)?=\s*'([A-Za-z_][A-Za-z0-9_]*)'/g)) {
      const prior = constants.get(match[1])
      constants.set(match[1], prior !== undefined && prior !== match[2] ? null : match[2])
    }
  }
  const resolveExpr = (expr) => {
    if (!expr) return null
    const id = expr.replace(/^this\./, '').trim()
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(id) && constants.get(id)) return constants.get(id)
    return null
  }

  // Pass 1: lex every file once; find the helpers a call site stands for.
  //   - a TRANSACTION helper: a function whose body sends a BEGIN literal and
  //     whose parameters take a callback (`inTransaction(db, iso, work)`,
  //     `withReadModelProjectionTransaction(…)`, `this.transaction(run)`): the
  //     arguments of each call run inside that transaction;
  //   - a BEGIN helper: a function that sends BEGIN, takes no callback and
  //     sends no COMMIT (`beginBoundedTransaction(client)`): a call opens a
  //     span in source order, like a BEGIN literal;
  //   - a PROBE helper: a short function (at most 25 lines) holding a
  //     missing-relation probe (`isUndefinedTableError`): each call is a probe.
  // A helper that is not exported counts in its own file only.
  const lexedFiles = new Map()
  const txnHelpers = new Map() // name -> [{ file, exported, kind }]
  const probeHelpers = new Map()
  const addHelper = (map, name, entry) => map.set(name, [...(map.get(name) ?? []), entry])
  const PROBE_CALL = /\b(relationExists|tableExists)\s*\(\s*[A-Za-z_$][\w$.]*\s*,\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|([^,)]+))/g
  for (const file of files) {
    const lexed = lexStrings(file.text)
    if (!lexed.ok) continue
    const code = codeOnly(file.text, lexed.blanks)
    const decls = declarations(code)
    lexedFiles.set(file.path, { lexed, code, decls })
    const probeAt = []
    for (const lit of lexed.literals) {
      if (lit.value === '42P01') probeAt.push(lit.start)
      else if (isSql(lit.value) && (regclassProbes(lit.value).length || catalogueProbes(lit.value).length)) probeAt.push(lit.start)
    }
    for (const m of code.matchAll(PROBE_CALL)) probeAt.push(m.index)
    for (const d of decls) {
      const inBody = (pos) => pos > d.body[0] && pos < d.body[1]
      const bodyLits = lexed.literals.filter((l) => inBody(l.start))
      if (bodyLits.some((l) => BEGIN_RE.test(l.value))) {
        const takesCallback = callsAParameter(code, d)
        const commits = bodyLits.some((l) => END_RE.test(l.value) && /COMMIT|END/i.test(l.value))
        if (takesCallback) addHelper(txnHelpers, d.name, { file: file.path, exported: d.exported, kind: 'callback' })
        else if (!commits) addHelper(txnHelpers, d.name, { file: file.path, exported: d.exported, kind: 'begin' })
      }
      const lines = lineAt(code, d.body[1]) - lineAt(code, d.body[0])
      if (lines <= 25 && probeAt.some(inBody)) addHelper(probeHelpers, d.name, { file: file.path, exported: d.exported })
    }
  }
  const helperIn = (map, name, filePath) => (map.get(name) ?? []).filter((h) => h.exported || h.file === filePath)
  // A function that takes a callback and calls a transaction helper is one
  // too (`idempotentTransaction(run)` → `this.transaction(…)`). Two hops.
  for (let hop = 0; hop < 2; hop += 1) {
    for (const [filePath, { code, decls }] of lexedFiles) {
      const sitesOf = new Map()
      const sites = (name) => {
        if (!sitesOf.has(name)) sitesOf.set(name, callSites(code, name, decls))
        return sitesOf.get(name)
      }
      const visible = [...txnHelpers.keys()].filter((name) => helperIn(txnHelpers, name, filePath).some((h) => h.kind === 'callback'))
      for (const d of decls) {
        if (helperIn(txnHelpers, d.name, filePath).length) continue
        // …and hands one of its own parameters to it (or calls one inside).
        const names = paramNames(code, d)
        if (!names.length) continue
        const passes = (args) => names.some((p) => new RegExp(`(?<![\\w$.])${p.replace(/\$/g, '\\$')}(?![\\w$])`).test(args))
        const viaHelper = visible.some((name) => name !== d.name &&
          sites(name).some((c) => c.at > d.body[0] && c.at < d.body[1] &&
            passes(code.slice(c.open, closingBracket(code, c.open)))))
        if (viaHelper) addHelper(txnHelpers, d.name, { file: filePath, exported: d.exported, kind: 'callback' })
      }
    }
  }

  for (const file of files) {
    const pre = lexedFiles.get(file.path)
    if (!pre) { stats.unlexable.push(file.path); continue }
    const { lexed, code, decls } = pre
    // Inline `${CONST}` substitutions whose constant is a plain identifier
    // string (a table or channel name held in a constant); others stay
    // `__EXPR__`, which no rule mistakes for a registered name.
    //
    // Then inline LOCAL fragments: `${name}` where `const|let name = …` in the
    // same file has string literals in its initializer (a CTE held in a
    // variable, `cond ? 'WITH … ' : ''`). All the initializer's literals are
    // inlined, both arms of a ternary included: the union is what the
    // statement may touch. One level of nesting per pass, three passes.
    const fragments = localFragments(file.text, lexed.literals)
    const inline = (lit, depth) => {
      if (!lit.exprs.length) return lit.value
      let k = 0
      return lit.value.replace(/__EXPR__/g, () => {
        const expr = lit.exprs[k++]
        // A local fragment wins over a same-named constant of another file.
        const frag = depth < 3 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expr ?? '') ? fragments.get(expr) : null
        if (frag && frag.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(frag[0].value)) return frag[0].value // a name held in a const
        if (frag && frag.length) return ` ${frag.map((f) => inline(f, depth + 1)).join(' ')} `
        const constant = resolveExpr(expr)
        if (constant) return constant
        return '__EXPR__'
      })
    }
    const literals = lexed.literals.map((lit) => (lit.exprs.length ? { ...lit, value: inline(lit, 0) } : lit))
    // Probes in code: `relationExists(db, 'table')`, `tableExists(db, name)`.
    // Matched on the masked code, so the argument literal is blank there:
    // read it back from the source text at the same offsets.
    for (const match of code.matchAll(PROBE_CALL)) {
      const arg = file.text.slice(match.index, match.index + match[0].length).match(/,\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*$/)
      const target = arg ? arg[1].toLowerCase() : '(computed)'
      observations.push({ rule: 'missing-relation', file: file.path, line: lineAt(file.text, match.index), key: { probe: `${match[1]}:${target}` }, detail: `${match[1]}(${target}) probe` })
    }
    // Calls of a probe helper: each is a probe of its own.
    for (const name of probeHelpers.keys()) {
      if (!helperIn(probeHelpers, name, file.path).length) continue
      for (const call of callSites(code, name, decls)) {
        observations.push({ rule: 'missing-relation', file: file.path, line: lineAt(file.text, call.at), key: { probe: `via:${name}` }, detail: `call of ${name}(), which probes for a missing relation` })
      }
    }
    const sqlLits = []
    for (const lit of literals) {
      if (lit.value === '42P01') {
        observations.push({ rule: 'missing-relation', file: file.path, line: lit.line, key: { probe: '42P01' }, detail: "catch on SQLSTATE '42P01' (undefined_table)" })
      }
      if (!isSql(lit.value)) continue
      stats.sqlLiterals += 1
      sqlLits.push(lit)
      const sql = lit.value

      for (const probe of regclassProbes(sql)) {
        observations.push({ rule: 'missing-relation', file: file.path, line: lit.line, key: { probe: `to_regclass:${probe}` }, detail: `to_regclass('${probe}') probe` })
      }
      for (const probe of catalogueProbes(sql)) {
        observations.push({ rule: 'missing-relation', file: file.path, line: lit.line, key: { probe: `catalogue:${probe}` }, detail: `catalogue lookup of ${probe}` })
      }

      // (5) tables created without a home, and dynamic names.
      for (const created of createdTables(sql)) {
        stats.createSites += 1
        if (created.name === '__expr__') {
          observations.push({ rule: 'dynamic-create', file: file.path, line: lit.line, key: {}, detail: 'CREATE TABLE with a name computed at run time' })
          continue
        }
        stats.createdTables.add(created.name)
        if (!homeOf(created.name)) {
          observations.push({ rule: 'unregistered-table', file: file.path, line: lit.line, key: { table: created.name }, detail: `CREATE TABLE ${created.name} has no home in ${REGISTRY_PATH}` })
        }
      }

      // (2) one literal = one statement or one implicit transaction.
      const refs = [...tableRefs(sql)].filter((t) => sideOf(t))
      const sides = new Set(refs.map(sideOf))
      if (sides.has('G') && sides.has('C')) {
        observations.push({ rule: 'mix', file: file.path, line: lit.line, key: { tables: sortedKey(refs) }, detail: `one SQL literal touches GLOBAL and CELL tables: ${sortedKey(refs).join(', ')}` })
      }

      for (const statement of splitStatements(sql)) {
        // (3) foreign keys.
        for (const fk of foreignKeys(statement)) {
          const a = sideOf(fk.owner)
          const b = sideOf(fk.target)
          if (a && b && a !== b) {
            observations.push({ rule: 'fk', file: file.path, line: lit.line, key: { from: fk.owner, to: fk.target }, detail: `FOREIGN KEY ${fk.owner} (${homeOf(fk.owner)}) -> ${fk.target} (${homeOf(fk.target)})` })
          }
        }
        const fn = functionDefinition(statement)
        if (fn) {
          const entry = functionsByName.get(fn) ?? { file: file.path, line: lit.line, tables: new Set() }
          for (const t of tableRefs(statement)) if (sideOf(t)) entry.tables.add(t)
          functionsByName.set(fn, entry)
        }
        const trig = triggerDefinition(statement)
        if (trig) triggers.push({ file: file.path, line: lit.line, ...trig })
        for (const ch of channels(statement)) {
          const name = ch.name ?? resolveExpr(ch.expr === '__EXPR__' ? lit.exprs[0] : ch.expr)
          notifySites.push({ file: file.path, line: lit.line, kind: ch.kind, channel: name, fn, tables: new Set([...tableRefs(statement)].filter((t) => sideOf(t))) })
        }
      }
    }

    // `SELECT pg_notify($1, …)` with the channel in the params array: resolve
    // the first element of the array that follows the literal.
    for (const site of notifySites) {
      if (site.file !== file.path || site.channel || site.kind !== 'notify') continue
      const lit = sqlLits.find((l) => l.line === site.line)
      if (!lit) continue
      const after = file.text.slice(lit.end, lit.end + 200).match(/^\s*,\s*\[\s*([A-Za-z_$][A-Za-z0-9_$.]*)/)
      if (after) site.channel = resolveExpr(after[1])
    }

    // Transactions (1): BEGIN … COMMIT spans in source order. A BEGIN is a
    // literal or a call of a BEGIN helper; the span closes on a literal that
    // is exactly COMMIT, ROLLBACK or END (a `ROLLBACK TO SAVEPOINT` does not).
    const mixedTxn = (refs, line, detail, via) => {
      const sides = new Set(refs.map(sideOf))
      if (sides.has('G') && sides.has('C')) {
        observations.push({ rule: 'txn', file: file.path, line, key: via ? { tables: sortedKey(refs), via } : { tables: sortedKey(refs) }, detail: `${detail} spans GLOBAL and CELL tables: ${sortedKey(refs).join(', ')}` })
      }
    }
    const events = literals.map((lit) => ({ pos: lit.start, lit }))
    for (const name of txnHelpers.keys()) {
      if (!helperIn(txnHelpers, name, file.path).some((h) => h.kind === 'begin')) continue
      for (const call of callSites(code, name, decls)) events.push({ pos: call.at, begin: name })
    }
    events.sort((a, b) => a.pos - b.pos)
    let open = null
    for (const ev of events) {
      if (ev.begin || BEGIN_RE.test(ev.lit.value)) { open = { line: lineAt(file.text, ev.pos), tables: new Set() }; continue }
      if (open && END_RE.test(ev.lit.value)) {
        mixedTxn([...open.tables], open.line, `BEGIN at line ${open.line} … COMMIT`)
        open = null
        continue
      }
      if (open && isSql(ev.lit.value)) for (const t of tableRefs(ev.lit.value)) if (sideOf(t)) open.tables.add(t)
    }
    // Transactions (2): the arguments of a call of a transaction helper run
    // inside its transaction: every SQL literal between its parentheses.
    for (const name of txnHelpers.keys()) {
      if (!helperIn(txnHelpers, name, file.path).some((h) => h.kind === 'callback')) continue
      for (const call of callSites(code, name, decls)) {
        const close = closingBracket(code, call.open)
        const refs = new Set()
        for (const lit of literals) {
          if (lit.start > call.open && lit.start < close && isSql(lit.value)) for (const t of tableRefs(lit.value)) if (sideOf(t)) refs.add(t)
        }
        mixedTxn([...refs], lineAt(file.text, call.at), `${name}(…) at line ${lineAt(file.text, call.at)}`, name)
      }
    }
  }

  // Triggers: the trigger's table and every table its function touches.
  for (const trig of triggers) {
    if (trig.unparsed) {
      observations.push({ rule: 'trigger', file: trig.file, line: trig.line, key: { table: trig.table ?? '?', fn: trig.fn ?? '?' }, detail: 'CREATE TRIGGER whose table or function could not be parsed' })
      continue
    }
    const fn = functionsByName.get(trig.fn)
    // A trigger that cannot be checked is reported, not passed: a table or
    // function computed at run time, or a function defined nowhere scanned.
    const unchecked = trig.table === '__expr__' ? 'its table is computed at run time'
      : trig.fn === '__expr__' ? 'its function is computed at run time'
        : !fn ? `${trig.fn}() is defined in no scanned file`
          : null
    if (unchecked) {
      observations.push({ rule: 'trigger', file: trig.file, line: trig.line, key: { table: trig.table, fn: trig.fn, unchecked: true }, detail: `CREATE TRIGGER that cannot be checked: ${unchecked}` })
      continue
    }
    const touched = [...fn.tables]
    const sides = new Set([sideOf(trig.table), ...touched.map(sideOf)].filter(Boolean))
    if (sides.size > 1) {
      observations.push({ rule: 'trigger', file: trig.file, line: trig.line, key: { table: trig.table, fn: trig.fn }, detail: `trigger on ${trig.table} (${homeOf(trig.table)}) runs ${trig.fn}(), which touches ${touched.join(', ')}` })
    }
  }

  // Channels: declared, and only emitted next to tables of the channel's home.
  const triggerTablesOf = (fnName) => triggers.filter((t) => t.fn === fnName && t.table).map((t) => t.table)
  for (const site of notifySites) {
    if (!site.channel) {
      observations.push({ rule: 'unresolved-channel', file: site.file, line: site.line, key: { kind: site.kind }, detail: `${site.kind.toUpperCase()} on a channel computed at run time` })
      continue
    }
    const declared = channelHomes[site.channel]
    if (!declared) {
      observations.push({ rule: 'unregistered-channel', file: site.file, line: site.line, key: { channel: site.channel }, detail: `channel ${site.channel} has no home in ${REGISTRY_PATH}` })
      continue
    }
    if (site.kind !== 'notify') continue
    const tablesSeen = [...site.tables, ...(site.fn ? triggerTablesOf(site.fn) : [])]
    const channelSide = SIDE[declared.home]
    const foreign = tablesSeen.filter((t) => sideOf(t) && sideOf(t) !== channelSide)
    if (foreign.length) {
      observations.push({ rule: 'notify', file: site.file, line: site.line, key: { channel: site.channel, tables: sortedKey(foreign) }, detail: `NOTIFY ${site.channel} (${declared.home}) emitted beside ${sortedKey(foreign).join(', ')}` })
    }
  }

  return { observations, stats, triggers, functionsByName, txnHelpers, probeHelpers }
}

/** Registry-level checks: every created table is registered (done in
 * `analyze`), every registered table is still created, every entry valid. */
export function checkRegistry({ registry, stats }) {
  const findings = []
  if (!registry || typeof registry !== 'object' || !registry.tables || Object.keys(registry.tables).length === 0) {
    findings.push({ rule: 'bad-registry', file: REGISTRY_PATH, line: 0, detail: 'the registry is missing or declares no table' })
    return findings
  }
  for (const [name, entry] of Object.entries(registry.tables)) {
    if (!HOMES.includes(entry?.home)) findings.push({ rule: 'bad-registry', file: REGISTRY_PATH, line: 0, detail: `${name}: home ${JSON.stringify(entry?.home)} is not one of ${HOMES.join(', ')}` })
    if (typeof entry?.why !== 'string' || entry.why.trim().length < 12) findings.push({ rule: 'bad-registry', file: REGISTRY_PATH, line: 0, detail: `${name}: no reason given` })
    if (!stats.createdTables.has(name)) findings.push({ rule: 'stale-registry', file: REGISTRY_PATH, line: 0, detail: `${name} is in the registry but no scanned CREATE TABLE creates it` })
  }
  for (const [name, entry] of Object.entries(registry.channels ?? {})) {
    if (!['GLOBAL', 'CELL'].includes(entry?.home)) findings.push({ rule: 'bad-registry', file: REGISTRY_PATH, line: 0, detail: `channel ${name}: home must be GLOBAL or CELL` })
    if (typeof entry?.why !== 'string' || entry.why.trim().length < 12) findings.push({ rule: 'bad-registry', file: REGISTRY_PATH, line: 0, detail: `channel ${name}: no reason given` })
  }
  return findings
}

/** Canonical identity of an allowlist entry or an observation group. */
export const groupKey = (rule, file, key) => JSON.stringify([rule, file, key ?? {}])

/**
 * Applies the allowlist. Observations are grouped by (rule, file, key); a
 * group is allowed only if an entry with the same identity declares exactly
 * its count. Returns the findings that remain.
 */
export function applyAllowlist(observations, allowlist) {
  const findings = []
  const groups = new Map()
  for (const o of observations) {
    const k = groupKey(o.rule, o.file, o.key)
    const g = groups.get(k) ?? { rule: o.rule, file: o.file, key: o.key, sites: [] }
    g.sites.push(o)
    groups.set(k, g)
  }
  const entries = Array.isArray(allowlist?.entries) ? allowlist.entries : []
  const seen = new Set()
  for (const entry of entries) {
    const k = groupKey(entry.rule, entry.file, entry.key)
    if (seen.has(k)) findings.push({ rule: 'bad-allowlist', file: ALLOWLIST_PATH, line: 0, detail: `duplicate entry ${k}` })
    seen.add(k)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.since ?? '')) findings.push({ rule: 'bad-allowlist', file: ALLOWLIST_PATH, line: 0, detail: `${k}: no 'since' date` })
    if (typeof entry.why !== 'string' || entry.why.trim().length < 20) findings.push({ rule: 'bad-allowlist', file: ALLOWLIST_PATH, line: 0, detail: `${k}: no reason given` })
    if (!Number.isInteger(entry.count) || entry.count < 1) findings.push({ rule: 'bad-allowlist', file: ALLOWLIST_PATH, line: 0, detail: `${k}: count must be a positive integer` })
    const g = groups.get(k)
    const actual = g ? g.sites.length : 0
    if (actual !== entry.count) {
      findings.push({
        rule: 'allowlist-mismatch',
        file: entry.file,
        line: g?.sites[0]?.line ?? 0,
        detail: actual > entry.count
          ? `${entry.rule} ${JSON.stringify(entry.key)}: ${actual} sites, ${entry.count} allowed — a NEW violation (lines ${g.sites.map((s) => s.line).join(', ')})`
          : `${entry.rule} ${JSON.stringify(entry.key)}: ${actual} sites, ${entry.count} allowed — fixed or moved; lower the count or remove the entry`,
      })
    }
  }
  for (const [k, g] of groups) {
    if (seen.has(k)) continue
    for (const site of g.sites) findings.push({ rule: site.rule, file: site.file, line: site.line, detail: site.detail })
  }
  return findings
}

/** The whole gate. A scan that saw nothing is a finding, never a pass. */
export function analyzeTree({ files, registry, allowlist }) {
  const { observations, stats } = analyze({ files, registry })
  const findings = []
  if (stats.files === 0) findings.push({ rule: 'empty-scan', file: '.', line: 0, detail: 'no source file was scanned' })
  if (stats.sqlLiterals === 0) findings.push({ rule: 'empty-scan', file: '.', line: 0, detail: 'no SQL literal was found' })
  if (stats.createSites === 0) findings.push({ rule: 'empty-scan', file: '.', line: 0, detail: 'no CREATE TABLE was found' })
  for (const file of stats.unlexable) findings.push({ rule: 'empty-scan', file, line: 0, detail: 'the lexer lost sync in this file; it was not scanned' })
  findings.push(...checkRegistry({ registry, stats }))
  findings.push(...applyAllowlist(observations, allowlist))
  return { findings, observations, stats }
}

/** Groups observations into allowlist-shaped entries (for the initial
 * inventory and for reviewing a change); reasons are NOT invented here. */
export function inventory(observations) {
  const groups = new Map()
  for (const o of observations) {
    const k = groupKey(o.rule, o.file, o.key)
    const g = groups.get(k) ?? { rule: o.rule, file: o.file, key: o.key, count: 0, lines: [] }
    g.count += 1
    g.lines.push(o.line)
    groups.set(k, g)
  }
  return [...groups.values()].sort((a, b) => (a.file + a.rule).localeCompare(b.file + b.rule))
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  // `--root <dir>` scans another checkout (the CLI's own test uses it).
  const rootArg = process.argv.indexOf('--root')
  const root = rootArg > 0 ? path.resolve(process.argv[rootArg + 1]) : ROOT
  const files = loadTree(root)
  const registry = loadJson(root, REGISTRY_PATH)
  const allowlist = loadJson(root, ALLOWLIST_PATH)
  const { findings, observations, stats } = analyzeTree({ files, registry, allowlist })
  if (process.argv.includes('--inventory')) {
    process.stdout.write(`${JSON.stringify(inventory(observations), null, 2)}\n`)
  } else {
    for (const f of findings) process.stdout.write(`${f.rule}\t${f.file}:${f.line}\t${f.detail}\n`)
    process.stdout.write(`pg-homes: ${stats.files} files, ${stats.sqlLiterals} SQL literals, ${stats.createdTables.size} tables created, ${observations.length} observations, ${findings.length} findings\n`)
  }
  const empty = findings.some((f) => f.rule === 'empty-scan')
  process.exit(empty ? 2 : findings.length ? 1 : 0)
}
