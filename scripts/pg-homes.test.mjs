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

// the PostgreSQL home guards gate: the PostgreSQL home separation, enforced on the tree.
// The real tree is clean BY CONSTRUCTION (its existing violations are the
// allowlist), and on a clean tree a working rule and one that returns `[]`
// look identical — so every rule is first exercised on a synthetic corpus
// that CONTAINS the defect, beside a control that must stay green.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ALLOWLIST_PATH, REGISTRY_PATH, ROOT, analyze, analyzeTree, lexStrings, loadJson, loadTree,
} from './pg-homes.mjs'

const REGISTRY = {
  tables: {
    users: { home: 'GLOBAL', why: 'identity, keyed by user' },
    versions: { home: 'SPLIT', why: 'catalogue plus descriptor' },
    landscapes: { home: 'GLOBAL', why: 'catalogue keyed by landscape' },
    ro_objects: { home: 'CELL', why: 'projection rows per workspace' },
    read_model_projection_state: { home: 'CELL', why: 'projection state per workspace' },
    schema_migrations: { home: 'PER_DB', why: 'every database has its own ledger' },
  },
  channels: {
    auth_epoch: { home: 'GLOBAL', why: 'session epoch bump on auth tables' },
    rm_change: { home: 'CELL', why: 'projection wake-up per workspace' },
  },
}

// The DDL every synthetic corpus carries, so registry staleness stays quiet
// unless a test removes it on purpose.
const DDL = `
export async function ddl(db) {
  await db.query(\`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY)\`)
  await db.query(\`CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY)\`)
  await db.query(\`CREATE TABLE IF NOT EXISTS landscapes (id TEXT PRIMARY KEY)\`)
  await db.query(\`CREATE TABLE IF NOT EXISTS ro_objects (landscape_id TEXT, version_id TEXT)\`)
  await db.query(\`CREATE TABLE IF NOT EXISTS read_model_projection_state (landscape_id TEXT, version_id TEXT)\`)
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY)')
}
`

const corpus = (...bodies) => [
  { path: 'server/src/ddl.ts', text: DDL },
  ...bodies.map((text, i) => ({ path: `server/src/case${i}.ts`, text })),
]
const run = (files, { registry = REGISTRY, allowlist = { entries: [] } } = {}) =>
  analyzeTree({ files, registry, allowlist }).findings
const rulesOf = (findings) => findings.map((f) => f.rule).sort()

test('control: the synthetic DDL alone is clean (so every red below is the defect, not the corpus)', () => {
  assert.deepEqual(run(corpus()), [])
})

test('an empty tree, an empty registry and a missing registry all fail — never green on nothing', () => {
  const empty = run([])
  assert.ok(empty.some((f) => f.rule === 'empty-scan' && /no source file/.test(f.detail)))
  assert.ok(empty.some((f) => f.rule === 'empty-scan' && /no CREATE TABLE/.test(f.detail)))
  const noSql = run([{ path: 'server/src/a.ts', text: 'export const a = 1\n' }])
  assert.ok(noSql.some((f) => f.rule === 'empty-scan' && /no SQL literal/.test(f.detail)))
  const emptyRegistry = run(corpus(), { registry: { tables: {} } })
  assert.ok(emptyRegistry.some((f) => f.rule === 'bad-registry'))
  assert.equal(emptyRegistry.filter((f) => f.rule === 'unregistered-table').length, 6)
  assert.ok(run(corpus(), { registry: null }).some((f) => f.rule === 'bad-registry'))
})

test('rule 5: a CREATE TABLE without a home fails; a dynamic name fails; TEMP tables are exempt', () => {
  assert.deepEqual(rulesOf(run(corpus("await db.query('CREATE TABLE new_thing (id INT)')"))), ['unregistered-table'])
  assert.deepEqual(rulesOf(run(corpus('await db.query(`CREATE UNLOGGED TABLE IF NOT EXISTS public."other" (id INT)`)'))), ['unregistered-table'])
  assert.deepEqual(rulesOf(run(corpus('await db.query(`CREATE TABLE ${name()} (id INT)`)'))), ['dynamic-create'])
  assert.deepEqual(run(corpus("await db.query('CREATE TEMP TABLE scratch (id INT)')")), [])
  // A table name held in a constant is resolved, not treated as dynamic.
  assert.deepEqual(run(corpus("const T = 'held_in_const'\nawait db.query(`CREATE TABLE ${T} (id INT)`)")).map((f) => f.detail).join(),
    `CREATE TABLE held_in_const has no home in ${REGISTRY_PATH}`)
})

test('a registry entry with no CREATE TABLE left, no valid home or no reason fails', () => {
  const stale = { tables: { ...REGISTRY.tables, gone: { home: 'CELL', why: 'was dropped long ago' } }, channels: REGISTRY.channels }
  assert.deepEqual(rulesOf(run(corpus(), { registry: stale })), ['stale-registry'])
  const badHome = { tables: { ...REGISTRY.tables, users: { home: 'global', why: 'lower-case home' } }, channels: REGISTRY.channels }
  assert.deepEqual(rulesOf(run(corpus(), { registry: badHome })), ['bad-registry'])
  const noWhy = { tables: { ...REGISTRY.tables, users: { home: 'GLOBAL', why: '' } }, channels: REGISTRY.channels }
  assert.deepEqual(rulesOf(run(corpus(), { registry: noWhy })), ['bad-registry'])
})

test('rule 2: one statement that combines GLOBAL and CELL tables fails, in every shape the rule names', () => {
  const shapes = [
    'SELECT o.id FROM ro_objects o JOIN versions v ON v.id = o.version_id',
    'DELETE FROM ro_objects o WHERE NOT EXISTS (SELECT 1 FROM versions v WHERE v.id = o.version_id)',
    'SELECT (SELECT root_url FROM versions WHERE id = $1) AS r, count(*) FROM ro_objects',
    'SELECT 1 FROM ro_objects o, users u WHERE u.id = o.owner',
    'UPDATE ro_objects SET x = 1 FROM landscapes l WHERE l.id = landscape_id',
    'INSERT INTO ro_objects SELECT * FROM users',
    'WITH v AS (SELECT id FROM versions) DELETE FROM ro_objects USING v WHERE v.id = version_id',
    'DELETE FROM ro_objects o USING users u WHERE u.id = o.owner',
  ]
  for (const sql of shapes) {
    assert.deepEqual(rulesOf(run(corpus(`await db.query(\`${sql}\`)`))), ['mix'], sql)
  }
  // Two statements in ONE literal run as one implicit transaction.
  assert.deepEqual(rulesOf(run(corpus("await db.query('DELETE FROM users; DELETE FROM ro_objects')"))), ['mix'])
  // A CTE held in a local variable and a ternary fragment are inlined.
  assert.deepEqual(rulesOf(run(corpus([
    'const cte = `WITH s AS (SELECT id FROM versions)`',
    'await db.query(`${cte} SELECT * FROM ro_objects`)',
  ].join('\n')))), ['mix'])
  assert.deepEqual(rulesOf(run(corpus([
    'const clear = present',
    "  ? 'WITH c AS (DELETE FROM users RETURNING id)'",
    "  : ''",
    'await db.query(`${clear} UPDATE ro_objects SET x = 1`)',
  ].join('\n')))), ['mix'])
  // A table name held in a constant, as `${TABLE}`.
  assert.deepEqual(rulesOf(run(corpus("const TABLE = 'versions'\nawait db.query(`SELECT 1 FROM ro_objects JOIN ${TABLE} t ON true`)"))), ['mix'])
})

test('rule 2 controls: same home, PER_DB, prose and lower-case text stay green', () => {
  for (const body of [
    "await db.query('SELECT 1 FROM ro_objects JOIN read_model_projection_state p ON true')",
    "await db.query('SELECT 1 FROM users JOIN versions v ON true JOIN landscapes l ON true')",
    "await db.query('INSERT INTO schema_migrations SELECT id FROM ro_objects')",
    "await db.query('INSERT INTO schema_migrations SELECT id FROM users')",
    "throw new Error('could not read from users and ro_objects')",
    "log.warn('SELECT failed: from versions join ro_objects')",
  ]) assert.deepEqual(run(corpus(body)), [], body)
})

test('rule 3: a foreign key across the homes fails, inline or added later; same-home and PER_DB keys pass', () => {
  assert.deepEqual(rulesOf(run(corpus(
    "await db.query('CREATE TABLE IF NOT EXISTS ro_tags (version_id TEXT REFERENCES versions(id) ON DELETE CASCADE)')",
  ), { registry: { ...REGISTRY, tables: { ...REGISTRY.tables, ro_tags: { home: 'CELL', why: 'projection rows per workspace' } } } })), ['fk', 'mix'])
  assert.deepEqual(rulesOf(run(corpus(
    "await db.query('ALTER TABLE ro_objects ADD CONSTRAINT fk_u FOREIGN KEY (owner) REFERENCES public.users(id)')",
  ))), ['fk', 'mix'])
  assert.deepEqual(run(corpus("await db.query('ALTER TABLE ro_objects ADD CONSTRAINT k FOREIGN KEY (a) REFERENCES read_model_projection_state(a)')")), [])
  assert.deepEqual(run(corpus("await db.query('ALTER TABLE versions ADD CONSTRAINT k FOREIGN KEY (l) REFERENCES landscapes(id)')")), [])
})

test('rule 3: a trigger whose function touches the other home fails, even when defined in another literal', () => {
  const fn = `await db.query(\`CREATE OR REPLACE FUNCTION copy_user() RETURNS trigger AS $$
    BEGIN INSERT INTO ro_objects (landscape_id) VALUES (NEW.id); RETURN NULL; END; $$ LANGUAGE plpgsql\`)`
  const trig = "await db.query('CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION copy_user()')"
  assert.deepEqual(rulesOf(run(corpus(fn, trig))), ['trigger'])
  const sameHome = "await db.query('CREATE TRIGGER t AFTER INSERT ON read_model_projection_state FOR EACH ROW EXECUTE FUNCTION copy_user()')"
  assert.deepEqual(run(corpus(fn, sameHome)), [])
})

test('rule 3: NOTIFY channels need a home and may only be emitted beside tables of that home', () => {
  const notifyFn = (channel) => `await db.query(\`CREATE OR REPLACE FUNCTION n() RETURNS trigger AS $$
    BEGIN PERFORM pg_notify('${channel}', NEW.id); RETURN NULL; END; $$ LANGUAGE plpgsql\`)`
  const onUsers = "await db.query('CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION n()')"
  assert.deepEqual(run(corpus(notifyFn('auth_epoch'), onUsers)), [])
  assert.deepEqual(rulesOf(run(corpus(notifyFn('rm_change'), onUsers))), ['notify'])
  assert.deepEqual(rulesOf(run(corpus(notifyFn('undeclared'), onUsers))), ['unregistered-channel'])
  // Channel in the parameter array, resolved through a constant.
  const viaParam = "const CH = 'rm_change'\nawait db.query('SELECT pg_notify($1, $2)', [CH, payload])"
  assert.deepEqual(run(corpus(viaParam)), [])
  assert.deepEqual(rulesOf(run(corpus("const CH = 'nobody'\nawait db.query('SELECT pg_notify($1, $2)', [CH, p])"))), ['unregistered-channel'])
  assert.deepEqual(rulesOf(run(corpus('await client.query(`LISTEN ${channelFromCaller}`)'))), ['unresolved-channel'])
  assert.deepEqual(rulesOf(run(corpus("await client.query('LISTEN nobody')"))), ['unregistered-channel'])
  // Prose naming LISTEN is not a channel.
  assert.deepEqual(run(corpus("log.warn('[x] LISTEN client error, will reconnect')")), [])
})

test('rule 2 across a BEGIN … COMMIT span in one file, in source order', () => {
  const body = [
    "await c.query('BEGIN')",
    "await c.query('DELETE FROM versions WHERE id = $1', [id])",
    "await c.query('DELETE FROM ro_objects WHERE version_id = $1', [id])",
    "await c.query('COMMIT')",
  ].join('\n')
  assert.deepEqual(rulesOf(run(corpus(body))), ['txn'])
  assert.deepEqual(run(corpus(body.replace('DELETE FROM versions', 'DELETE FROM read_model_projection_state'))), [])
})

test('rule 4: every missing-relation probe is an observation (42P01, to_regclass, relationExists)', () => {
  assert.deepEqual(rulesOf(run(corpus("if (error.code === '42P01') return []"))), ['missing-relation'])
  assert.deepEqual(rulesOf(run(corpus("await db.query(`SELECT to_regclass('public.users') IS NOT NULL AS present`)"))), ['missing-relation'])
  assert.deepEqual(rulesOf(run(corpus("if (!(await relationExists(db, 'users'))) return []"))), ['missing-relation'])
})

test('the allowlist: exact counts, a date and a reason; a new site and a fixed one both fail', () => {
  const body = "await db.query('SELECT 1 FROM ro_objects JOIN versions v ON true')"
  const entry = { rule: 'mix', file: 'server/src/case0.ts', key: { tables: ['ro_objects', 'versions'] }, count: 1, since: '2026-12-14', why: 'inventoried existing violation, O-something' }
  assert.deepEqual(run(corpus(body), { allowlist: { entries: [entry] } }), [])
  const twice = run(corpus(`${body}\n${body}`), { allowlist: { entries: [entry] } })
  assert.deepEqual(rulesOf(twice), ['allowlist-mismatch'])
  assert.match(twice[0].detail, /NEW violation/)
  const fixed = run(corpus(), { allowlist: { entries: [entry] } })
  assert.deepEqual(rulesOf(fixed), ['allowlist-mismatch'])
  assert.match(fixed[0].detail, /fixed or moved/)
  assert.ok(rulesOf(run(corpus(body), { allowlist: { entries: [{ ...entry, since: '' }] } })).includes('bad-allowlist'))
  assert.ok(rulesOf(run(corpus(body), { allowlist: { entries: [{ ...entry, why: 'x' }] } })).includes('bad-allowlist'))
  assert.ok(rulesOf(run(corpus(body), { allowlist: { entries: [entry, entry] } })).includes('bad-allowlist'))
  // Another file, or another table set, is a different violation.
  assert.deepEqual(rulesOf(run(corpus(body), { allowlist: { entries: [{ ...entry, file: 'server/src/other.ts' }] } })), ['allowlist-mismatch', 'mix'])
  assert.deepEqual(rulesOf(run(corpus(body.replace('versions v', 'users v')), { allowlist: { entries: [entry] } })), ['allowlist-mismatch', 'mix'])
})

test('the lexer keeps sync through regexes, nested templates and comments, and reports when it cannot', () => {
  const tricky = [
    'const a = s.replace(/\'/g, "\'\'") // a quote inside a regex',
    'const b = `x${c.replace(/`/g, "")}y`',
    'const d = `${e ? ` (${f})` : \'\'} tail`',
    '/* a ` backtick in a comment */',
    "function quoted(s) { return /'/.test(s) }",
    "const sql = 'SELECT 1 FROM users'",
  ].join('\n')
  const { literals, ok } = lexStrings(tricky)
  assert.equal(ok, true)
  assert.ok(literals.some((l) => l.value === 'SELECT 1 FROM users' && l.line === 6))
  assert.equal(lexStrings('const s = `never closed').ok, false)
  assert.equal(lexStrings("const s = 'never closed\nnext").ok, false)
  // An unlexable file is a finding, not a silent skip.
  assert.ok(run([...corpus(), { path: 'server/src/broken.ts', text: 'const s = `open' }]).some((f) => f.rule === 'empty-scan' && f.file === 'server/src/broken.ts'))
})

test('rule 2 through transaction helpers: the arguments of a helper call run in its transaction', () => {
  const helper = [
    'async function inTx(db, work) {',
    '  const c = await db.connect()',
    "  await c.query('BEGIN')",
    '  try { const r = await work(c); await c.query(\'COMMIT\'); return r } finally { c.release() }',
    '}',
  ].join('\n')
  const mixed = "await inTx(db, async (c) => {\n  await c.query('DELETE FROM versions')\n  await c.query('DELETE FROM ro_objects')\n})"
  assert.deepEqual(rulesOf(run(corpus(`${helper}\n${mixed}`))), ['txn'])
  assert.deepEqual(run(corpus(`${helper}\n${mixed.replace('FROM versions', 'FROM read_model_projection_state')}`)), [])
  // Wrapped once more (`idempotent(run)` calls the helper with its callback).
  const wrapper = 'async function idempotent(run) {\n  return inTx(pool, run)\n}'
  assert.deepEqual(rulesOf(run(corpus(`${helper}\n${wrapper}\n${mixed.replace('inTx(db, ', 'idempotent(')}`))), ['txn'])
  // A private method `this.transaction(run)`.
  const method = [
    'class Repo {',
    '  private async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {',
    "    const c = await this.pool.connect(); await c.query('BEGIN')",
    "    try { const r = await run(c); await c.query('COMMIT'); return r } finally { c.release() }",
    '  }',
    '  async drop(id) {',
    "    await this.transaction(async (client) => { await client.query('DELETE FROM users WHERE id = $1', [id]); await client.query('DELETE FROM ro_objects') })",
    '  }',
    '}',
  ].join('\n')
  assert.deepEqual(rulesOf(run(corpus(method))), ['txn'])
  // An exported helper counts in other files; a private one only in its own.
  const exported = helper.replace('async function', 'export async function')
  assert.deepEqual(rulesOf(run(corpus(exported, mixed))), ['txn'])
  assert.deepEqual(run(corpus(helper, mixed)), [])
  // A BEGIN helper (no callback, no COMMIT) opens a span like a BEGIN literal,
  // and `ROLLBACK TO SAVEPOINT` does not close it.
  const beginHelper = "async function beginBounded(c) {\n  await c.query(`BEGIN; SET LOCAL lock_timeout = '1s'`)\n}"
  const span = [
    'await beginBounded(c)',
    "await c.query('ROLLBACK TO SAVEPOINT s')",
    "await c.query('UPDATE versions SET x = 1')",
    "await c.query('UPDATE ro_objects SET x = 1')",
    "await c.query('COMMIT')",
  ].join('\n')
  assert.deepEqual(rulesOf(run(corpus(`${beginHelper}\n${span}`))), ['txn'])
  // START TRANSACTION and a lower-case begin open a span too.
  for (const opener of ["'START TRANSACTION'", "'begin'"]) {
    const body = `await c.query(${opener})\nawait c.query('UPDATE versions SET x = 1')\nawait c.query('UPDATE ro_objects SET x = 1')\nawait c.query('COMMIT')`
    assert.deepEqual(rulesOf(run(corpus(body))), ['txn'], opener)
  }
})

test('rule 3: a trigger the gate cannot check is reported, never passed', () => {
  const fn = `await db.query(\`CREATE OR REPLACE FUNCTION copy_user() RETURNS trigger AS $$
    BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql\`)`
  for (const trig of [
    'await db.query(`CREATE TRIGGER t AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION copy_user()`)',
    'await db.query(`CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION ${fn}()`)',
    "await db.query('CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION nowhere_defined()')",
    "await db.query('CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE copy_user')",
  ]) assert.deepEqual(rulesOf(run(corpus(fn, trig))), ['trigger'], trig)
  // A body whose cross-home write follows a `;`, and a `$b1$` dollar tag.
  for (const tag of ['$$', '$b1$']) {
    const later = `await db.query(\`CREATE OR REPLACE FUNCTION copy_user() RETURNS trigger AS ${tag}
      BEGIN PERFORM 1; INSERT INTO ro_objects (landscape_id) VALUES (NEW.id); RETURN NULL; END; ${tag} LANGUAGE plpgsql\`)`
    const onUsers = "await db.query('CREATE TRIGGER t AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION copy_user()')"
    assert.deepEqual(rulesOf(run(corpus(later, onUsers))), ['trigger'], tag)
  }
})

test('rule 3: a NOTIFY inside a plpgsql body is a channel use', () => {
  const body = (channel) => `await db.query(\`CREATE OR REPLACE FUNCTION n() RETURNS trigger AS $$
    BEGIN
      NOTIFY ${channel};
      RETURN NULL;
    END; $$ LANGUAGE plpgsql\`)`
  const onObjects = "await db.query('CREATE TRIGGER t AFTER INSERT ON ro_objects FOR EACH ROW EXECUTE FUNCTION n()')"
  assert.deepEqual(rulesOf(run(corpus(body('auth_epoch'), onObjects))), ['notify'])
  assert.deepEqual(rulesOf(run(corpus(body('brand_new_channel'), onObjects))), ['unregistered-channel'])
  assert.deepEqual(run(corpus(body('rm_change'), onObjects)), [])
})

test('rule 4: catalogue lookups, computed arguments and calls of a probe helper are probes too', () => {
  const probes = (body) => run(corpus(body)).filter((f) => f.rule === 'missing-relation').length
  assert.equal(probes("await db.query(`SELECT 1 FROM pg_class WHERE relname = 'users'`)"), 1)
  assert.equal(probes('await db.query(`SELECT 1 FROM information_schema.tables WHERE table_name = $1`, [t])'), 1)
  assert.equal(probes('if (!(await relationExists(db, `${schema}.users`))) return []'), 1)
  // A helper holding the probe: the helper's own probe, plus each call.
  const helper = "function isMissing(e) {\n  return e?.code === '42P01'\n}"
  assert.equal(probes(`${helper}\ntry { a() } catch (e) { if (isMissing(e)) return [] }\ntry { b() } catch (e) { if (isMissing(e)) return [] }`), 3)
  // A private helper of another file is not this file's.
  assert.equal(run(corpus(helper, 'try { a() } catch (e) { if (isMissing(e)) return [] }')).filter((f) => f.rule === 'missing-relation').length, 1)
})

test('fragments and lexing: a local fragment beats a constant of another file; a non-null `!` divides', () => {
  const other = "export const join = 'inner'"
  const local = "const join = 'JOIN versions v ON true'\nawait db.query(`SELECT 1 FROM ro_objects ${join}`)"
  assert.deepEqual(rulesOf(run(corpus(other, local))), ['mix'])
  const bang = "const ratio = used! / total\nawait db.query('SELECT 1 FROM ro_objects JOIN versions v ON true') // a/b"
  assert.deepEqual(rulesOf(run(corpus(bang))), ['mix'])
  // A name declared in two functions: either declaration may be the one used.
  const twice = [
    'function a() {',
    "  const join = 'JOIN versions v ON true'",
    '  return db.query(`SELECT 1 FROM ro_objects ${join}`)',
    '}',
    'function b() {',
    "  const join = 'JOIN read_model_projection_state p ON true'",
    '  return db.query(`SELECT 1 FROM ro_objects ${join}`)',
    '}',
  ].join('\n')
  assert.ok(rulesOf(run(corpus(twice))).includes('mix'))
  const swapped = twice.replace('JOIN versions v', 'JOIN @@').replace('JOIN read_model_projection_state p', 'JOIN versions v').replace('JOIN @@', 'JOIN read_model_projection_state p')
  assert.ok(rulesOf(run(corpus(swapped))).includes('mix'))
  // A fragment built from another fragment.
  const nested = "const join = 'JOIN versions v ON true'\nconst tail = `${join} WHERE true`\nawait db.query(`SELECT 1 FROM ro_objects ${tail}`)"
  assert.deepEqual(rulesOf(run(corpus(nested))), ['mix'])
  // A FROM list of three tables: the third is read too.
  assert.deepEqual(rulesOf(run(corpus("await db.query('SELECT 1 FROM read_model_projection_state p, ro_objects o, users u')"))), ['mix'])
  // A `;` inside a quoted default does not split the statement.
  assert.deepEqual(rulesOf(run(corpus(
    "await db.query(`CREATE TABLE IF NOT EXISTS ro_tags (note TEXT DEFAULT 'a;b', owner TEXT REFERENCES users(id))`)",
  ), { registry: { ...REGISTRY, tables: { ...REGISTRY.tables, ro_tags: { home: 'CELL', why: 'projection rows per workspace' } } } })), ['fk', 'mix'])
})

test('the registry: a channel with no valid home or no reason fails', () => {
  assert.ok(rulesOf(run(corpus(), { registry: { ...REGISTRY, channels: { x: { home: 'SPLIT', why: 'a reason that is long enough' } } } })).includes('bad-registry'))
  assert.ok(rulesOf(run(corpus(), { registry: { ...REGISTRY, channels: { x: { home: 'CELL' } } } })).includes('bad-registry'))
})

// ---------------------------------------------------------------------------
// The real tree.

const realFiles = loadTree(ROOT)
const realRegistry = loadJson(ROOT, REGISTRY_PATH)
const realAllowlist = loadJson(ROOT, ALLOWLIST_PATH)

test('the real tree: every created table has a home, every home has a table, and the allowlist matches exactly', () => {
  const { findings, stats } = analyzeTree({ files: realFiles, registry: realRegistry, allowlist: realAllowlist })
  assert.deepEqual(findings, [])
  // The scan really saw the server: these floors are far below today's
  // numbers (541 files, about 2 400 SQL literals, 142 tables) and far above
  // what a broken walk or lexer would report.
  assert.ok(stats.files > 300, `files ${stats.files}`)
  assert.ok(stats.sqlLiterals > 1500, `sql ${stats.sqlLiterals}`)
  assert.equal(stats.createdTables.size, Object.keys(realRegistry.tables).length)
  assert.deepEqual(stats.unlexable, [])
})

test('the real tree: a new violation added to a real file is caught (the gate is not green by construction)', () => {
  const target = 'server/src/readModel/queries.ts'
  const mutate = (suffix) => realFiles.map((f) => (f.path === target ? { ...f, text: `${f.text}\n${suffix}\n` } : f))
  const cases = [
    ['mix', "export const X = 'SELECT 1 FROM ro_objects o JOIN users u ON u.id = o.owner'"],
    ['unregistered-table', "export const X = 'CREATE TABLE IF NOT EXISTS fresh_table (id INT)'"],
    ['fk', "export const X = 'ALTER TABLE ro_objects ADD CONSTRAINT k FOREIGN KEY (o) REFERENCES users(id)'"],
    ['missing-relation', "export const X = (e) => e.code === '42P01'"],
  ]
  for (const [rule, suffix] of cases) {
    const { findings } = analyzeTree({ files: mutate(suffix), registry: realRegistry, allowlist: realAllowlist })
    assert.ok(findings.some((f) => f.rule === rule || f.rule === 'allowlist-mismatch'), `${rule} not caught: ${JSON.stringify(findings)}`)
  }
  // Dropping a registry entry for a real table is caught, by name.
  const { [Object.keys(realRegistry.tables)[0]]: _dropped, ...rest } = realRegistry.tables
  const { findings } = analyzeTree({ files: realFiles, registry: { ...realRegistry, tables: rest }, allowlist: realAllowlist })
  assert.ok(findings.some((f) => f.rule === 'unregistered-table'))
})

test('the real registry: the declared homes hold for the tables they name', () => {
  const home = (t) => realRegistry.tables[t]?.home
  assert.equal(home('versions'), 'SPLIT')
  for (const t of ['users', 'orgs', 'landscapes', 'workspace_placement', 'tags', 'technology_identities', 'scopes']) assert.equal(home(t), 'GLOBAL', t)
  for (const t of ['automerge_storage', 'automerge_document_workspace', 'sync_workspace_ownership', 'ro_objects', 'read_model_projection_state', 'read_model_version_copy_chunks']) assert.equal(home(t), 'CELL', t)
  assert.equal(home('schema_migrations'), 'PER_DB')
})

test('the CLI exits 1 on findings and 2 on a tree it could not scan', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pg-homes-cli-'))
  try {
    mkdirSync(path.join(dir, 'server', 'src', 'db'), { recursive: true })
    writeFileSync(path.join(dir, 'server', 'src', 'a.ts'), "await db.query('CREATE TABLE homeless (id INT)')\n")
    writeFileSync(path.join(dir, 'server', 'src', 'b.ts'), "await db.query('CREATE TABLE housed (id INT)')\n")
    // Exactly ONE finding: the exit code must not depend on there being several.
    writeFileSync(path.join(dir, REGISTRY_PATH), JSON.stringify({ tables: { housed: { home: 'CELL', why: 'a table that has its home' } } }))
    const failing = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pg-homes.mjs'), '--root', dir], { encoding: 'utf8' })
    assert.equal(failing.status, 1, failing.stdout + failing.stderr)
    assert.match(failing.stdout, /unregistered-table\tserver\/src\/a\.ts:1/)
    assert.match(failing.stdout, / 1 findings\n$/)
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'pg-homes-empty-'))
    const empty = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pg-homes.mjs'), '--root', emptyDir], { encoding: 'utf8' })
    rmSync(emptyDir, { recursive: true, force: true })
    assert.equal(empty.status, 2, empty.stdout + empty.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the CLI exits 0 on the real tree and prints what it scanned', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'pg-homes.mjs')], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // As many tables created as the registry houses (a stale or missing entry
  // is a finding of its own); more than a hundred, so a scan that found
  // almost nothing cannot pass.
  const housed = Object.keys(realRegistry.tables).length
  assert.ok(housed > 100, `registry houses ${housed} tables`)
  assert.match(result.stdout, new RegExp(`pg-homes: \\d+ files, \\d+ SQL literals, ${housed} tables created, \\d+ observations, 0 findings`))
})

test('analyze() on the real tree is not trivially empty: it observes the inventoried violations', () => {
  const { observations } = analyze({ files: realFiles, registry: realRegistry })
  const rules = new Set(observations.map((o) => o.rule))
  for (const rule of ['mix', 'fk', 'trigger', 'missing-relation']) assert.ok(rules.has(rule), rule)
})
