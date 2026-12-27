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
 * A ROUTE THAT REACHES THE PROCESS'S AUTOMERGE REPO IS NOT "GLOBAL"
 * WITHOUT SAYING SO.
 *
 * The defect this exists for: `PUT …/default-version`
 * was classified global — any cell may answer it — while its effect stayed in
 * the process that answered. Its author had classified it; a declared field
 * would have said "no" just as confidently. So this is a DETECTOR, not a
 * declaration: the TypeScript checker follows every handler of every route,
 * through the functions and methods it calls, and reports each route that
 * reaches a value typed `Repo` or `DocHandle` (the process's in-memory
 * document state). Such a route may be `global` only if its row states the
 * limit accepted (`processLocal` + `acceptedLimit`).
 *
 * WHAT IT CANNOT SEE, stated so nobody reads it as more:
 *  - a call through an INTERFACE or a function-typed parameter (`deps.run()`)
 *    has no body to follow; what the handler passes it is still visited, so a
 *    `repo` handed in is seen, a `repo` captured elsewhere is not;
 *  - process state that is not a Repo, a DocHandle or an installed hook (a
 *    module-level `let` holding a function) — sockets, in-memory locks,
 *    local caches, a hook kept in an object property. That defect is caught through
 *    its installed hook (`announceDefaultVersionRepoint`), and through
 *    nothing else: with the hook moved into an object, it
 *    went unseen (the replayed default-version arm then fails, as it must);
 *  - a getter read through an element access (`box['value']`): only
 *    `box.value` follows the accessor;
 *  - a value typed `any`, a `Pick<Repo, …>` or `Repo['handles']`, a call
 *    through `Reflect.get`, `globalThis`, an EventEmitter or a Map of
 *    handlers (each tried, none seen);
 *  - depth: the walk stops at {@link MAX_DEPTH} calls (the fixture pins 12
 *    seen, 13 not).
 * The control arm proves it can say "reached" and "not reached" at all.
 */
import { METHODS } from 'node:http'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROUTE_TABLE, routeKey, type RouteEntry } from './routeClasses.js'
import { parseWorkspaceHttpRoute } from './workspaceHttpRoute.js'

/** A row whose request may run on a cell that does not own what it names: an
 *  E-corps dry run, and every route a cell never relays (`unrelayedRoutes.ts`). */
const partlyUnplacedRow = (row: RouteEntry): boolean => row.class === 'workspace-body' || row.class === 'mixed'
  || parseWorkspaceHttpRoute(row.path.replace(/:[A-Za-z]+/g, 'x'), row.method).kind === 'unrelayed'

const SERVER = path.resolve(import.meta.dirname, '../..')
const SRC = path.join(SERVER, 'src')
// The verbs the gate wraps, so a route registered with any of them is walked.
const VERBS = new Set([...METHODS.map((method) => method.toLowerCase()), 'all', 'use'])
const SINK_TYPES = new Set(['Repo', 'DocHandle'])
const MAX_DEPTH = 12

interface Reach { route: string; where: string; via: string[] }

function buildProgram(): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(SERVER, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(String(diagnostic.messageText)) },
  })
  if (!config) throw new Error('no tsconfig')
  return ts.createProgram({ rootNames: config.fileNames.filter((file) => !file.endsWith('.test.ts')), options: { ...config.options, noEmit: true } })
}

// TypeScript names every file with `/`, whatever the platform.
const SRC_PREFIX = `${SRC.replaceAll('\\', '/')}/`
const inSource = (file: string): boolean => file.startsWith(SRC_PREFIX) && !file.endsWith('.d.ts') && !file.includes('node_modules')

function isSinkType(type: ts.Type): boolean {
  const symbol = type.aliasSymbol ?? type.getSymbol()
  if (symbol && SINK_TYPES.has(symbol.getName())) {
    return (symbol.getDeclarations() ?? []).some((declaration) => declaration.getSourceFile().fileName.includes('automerge-repo'))
  }
  if (type.isUnion()) return type.types.some(isSinkType)
  return false
}

function isSinkOrSubtype(checker: ts.TypeChecker, type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (isSinkType(type)) return true
  if (seen.has(type)) return false
  seen.add(type)
  if (type.isUnion()) return type.types.some((member) => isSinkOrSubtype(checker, member, seen))
  // `GenRepo<string>` is a reference to the generic class: its bases are the
  // target's (measured on a fixture).
  const declared = type.flags & ts.TypeFlags.Object && (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
    ? (type as ts.TypeReference).target
    : type
  if (!declared.isClassOrInterface()) return false
  return checker.getBaseTypes(declared).some((base) => isSinkOrSubtype(checker, base, seen))
}

/**
 * THE SECOND SINK: a hook installed into THIS process — a module-level `let`
 * holding a function (`installDefaultVersionRepointHandler` sets one, and
 * `announceDefaultVersionRepoint` calls it). Whatever it does, it does to the
 * process that installed it, and the call graph cannot follow it there. That
 * defect's drain is behind exactly such a hook.
 */
function isInstalledHook(checker: ts.TypeChecker, identifier: ts.Identifier): boolean {
  const symbol = checker.getSymbolAtLocation(identifier)
  const declaration = symbol?.valueDeclaration
  if (!declaration || !ts.isVariableDeclaration(declaration)) return false
  const list = declaration.parent
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Let)) return false
  if (!ts.isVariableStatement(list.parent) || !ts.isSourceFile(list.parent.parent)) return false
  if (!inSource(declaration.getSourceFile().fileName)) return false
  const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol!, declaration))
  return type.getCallSignatures().length > 0
}

/**
 * Every route registration's handlers, and whether each reaches a sink.
 * `reached` caches per function body so the whole tree costs one walk.
 */
function detect(program: ts.Program): { reaches: Map<string, Reach>; routesSeen: Set<string> } {
  const checker = program.getTypeChecker()
  const memo = new Map<ts.Node, string[] | null>()
  const constants = new Map<string, string>()

  // Body of whatever a call resolves to, inside the source tree.
  const bodyOf = (call: ts.CallExpression | ts.NewExpression): ts.Node | null => {
    const signature = checker.getResolvedSignature(call)
    const declaration = signature?.getDeclaration()
    if (!declaration || !inSource(declaration.getSourceFile().fileName)) return null
    if ((ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration) || ts.isFunctionExpression(declaration)
      || ts.isArrowFunction(declaration) || ts.isConstructorDeclaration(declaration)) && declaration.body) {
      return declaration.body
    }
    return null
  }

  // A function passed BY REFERENCE (`setTimeout(flush)`, `items.map(project)`)
  // is not a call here, so its body is followed from the reference.
  const referencedBody = (identifier: ts.Identifier): ts.Node | null => {
    let symbol = checker.getSymbolAtLocation(identifier)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
    const declaration = symbol?.valueDeclaration
    if (!declaration || !inSource(declaration.getSourceFile().fileName)) return null
    if ((ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) && declaration.body) return declaration.body
    if (ts.isVariableDeclaration(declaration) && declaration.initializer
      && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
      return declaration.initializer.body
    }
    return null
  }

  const inProgress = new Set<ts.Node>()

  /**
   * A path to a sink from this node, or null. `complete` is false when the
   * walk below was cut — by a cycle back into a body still being walked, or by
   * {@link MAX_DEPTH} — and an incomplete "not reached" is NOT memoised: a
   * body first met deep in the walk, or inside a cycle, must not answer "no"
   * for ever to a route that meets it at the top.
   */
  const reach = (node: ts.Node, depth: number, label: string): { found: string[] | null; complete: boolean } => {
    if (memo.has(node)) return { found: memo.get(node) ?? null, complete: true }
    if (inProgress.has(node)) return { found: null, complete: false }
    inProgress.add(node)
    let found: string[] | null = null
    let complete = true
    const descend = (body: ts.Node, name: string): void => {
      if (depth >= MAX_DEPTH) { complete = false; return }
      const below = reach(body, depth + 1, name)
      if (!below.complete) complete = false
      if (below.found) found = [`${label} → ${name}`, ...below.found]
    }
    const visit = (child: ts.Node): void => {
      if (found) return
      if (ts.isIdentifier(child) || ts.isPropertyAccessExpression(child)) {
        try {
          if (isSinkOrSubtype(checker, checker.getTypeAtLocation(child)) || (ts.isIdentifier(child) && isInstalledHook(checker, child))) {
            const file = child.getSourceFile()
            found = [`${label}: ${child.getText()} @ ${path.relative(SRC, file.fileName)}:${file.getLineAndCharacterOfPosition(child.getStart()).line + 1}`]
            return
          }
        } catch { /* a node the checker cannot type is not a sink */ }
      }
      if (ts.isIdentifier(child)) {
        const body = referencedBody(child)
        if (body && body !== node) { descend(body, child.text); if (found) return }
      }
      if (ts.isPropertyAccessExpression(child)) {
        const accessor = checker.getSymbolAtLocation(child.name)?.getDeclarations()
          ?.find((declaration): declaration is ts.GetAccessorDeclaration => ts.isGetAccessorDeclaration(declaration))
        if (accessor?.body && inSource(accessor.getSourceFile().fileName)) {
          descend(accessor.body, `get ${child.name.text}`); if (found) return
        }
      }
      if (ts.isCallExpression(child) || ts.isNewExpression(child)) {
        const body = bodyOf(child)
        if (body) { descend(body, child.expression.getText().slice(0, 60)); if (found) return }
      }
      ts.forEachChild(child, visit)
    }
    visit(node)
    inProgress.delete(node)
    if (found || complete) memo.set(node, found)
    return { found, complete }
  }

  for (const file of program.getSourceFiles()) {
    if (!inSource(file.fileName)) continue
    for (const statement of file.statements) {
      if (!ts.isVariableStatement(statement)) continue
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteralLike(declaration.initializer)) {
          constants.set(declaration.name.text, declaration.initializer.text)
        }
      }
    }
  }

  const reaches = new Map<string, Reach>()
  const routesSeen = new Set<string>()
  for (const file of program.getSourceFiles()) {
    if (!inSource(file.fileName) || file.fileName.endsWith('.test.ts')) continue
    const visit = (node: ts.Node): void => {
      const callee = ts.isCallExpression(node) ? node.expression : null
      const verbName = callee && ts.isPropertyAccessExpression(callee) ? callee.name.text
        : callee && ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
          ? callee.argumentExpression.text : null
      if (ts.isCallExpression(node) && verbName !== null && VERBS.has(verbName)) {
        const [first, ...handlers] = node.arguments
        const pathname = first && ts.isStringLiteralLike(first) ? first.text
          : first && ts.isIdentifier(first) ? constants.get(first.text) : undefined
        if (pathname?.startsWith('/')) {
          const key = routeKey(verbName === 'use' ? 'USE' : verbName, pathname)
          routesSeen.add(key)
          for (const handler of handlers) {
            const target = ts.isIdentifier(handler) || ts.isPropertyAccessExpression(handler)
              ? checker.getSymbolAtLocation(handler)?.valueDeclaration ?? handler
              : handler
            const { found } = reach(target, 0, key)
            if (found && !reaches.has(key)) {
              reaches.set(key, { route: key, where: `${path.relative(SRC, file.fileName)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, via: found })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return { reaches, routesSeen }
}

/** The verdict of the gate, as a function so a control can hand it a table
 *  that differs by one row. */
function silentGlobals(reaches: Map<string, Reach>, table: readonly RouteEntry[]): string[] {
  const rows = new Map(table.map((entry) => [routeKey(entry.method, entry.path), entry]))
  const silent: string[] = []
  for (const reach of reaches.values()) {
    const row = rows.get(reach.route)
    if (!row) continue // the source scan in routeClasses.test.ts owns "unclassified"
    // A GLOBAL row lands on any cell; so does the part of a row that is not
    // placed (an E-corps dry run, a mixed call naming no workspace, a
    // draft diff no router placed). A global row must state the limit it accepts;
    // the others must at least NAME the process state they read.
    if (row.class !== 'global' && !partlyUnplacedRow(row)) continue
    if (row.class === 'global' ? row.processLocal && row.acceptedLimit : row.processLocal) continue
    silent.push(`${reach.route} (${reach.where})\n      ${reach.via.join('\n      ')}`)
  }
  return silent
}

/**
 * The fixture program: one virtual file INSIDE `src/` (so the walk treats it as
 * source), typed against the real `@automerge/automerge-repo`. Each route is
 * one shape a handler can reach the Repo by — or one it cannot.
 */
const FIXTURE = path.join(SRC, '__rc34_virtual__', 'fixture.ts')
const FIXTURE_TEXT = [
  "import { Repo } from '@automerge/automerge-repo'",
  "interface App {",
  "  get(path: string, ...handlers: unknown[]): void",
  "  options(path: string, ...handlers: unknown[]): void",
  "}",
  "declare const app: App",
  "declare const held: Repo",
  "declare const maybe: Repo | undefined",
  "let installed: ((value: string) => void) | null = null",
  "export function install(hook: (value: string) => void): void { installed = hook }",
  "class Store { constructor(private readonly repo: Repo) {} read(): number { return this.repo.handles ? 1 : 0 } }",
  "class Opener { readonly count: number; constructor() { this.count = Object.keys(held.handles).length } }",
  "class Box { get value(): number { return Object.keys(held.handles).length } }",
  "const box = new Box()",
  "class LocalRepo extends Repo {}",
  "declare const local: LocalRepo",
  "class GenRepo<T> extends Repo { tag?: T }",
  "declare const generic: GenRepo<string>",
  "class Leaf extends GenRepo<number> {}",
  "declare const leaf: Leaf",
  "interface StoreLike { read(): number }",
  "function later(run: () => void): void { run() }",
  "function viaHelper(repo: Repo): number { return Object.keys(repo.handles).length }",
  "function shared(): number { return Object.keys(held.handles).length }",
  "function cycleX(): number { cycleY(); return Object.keys(held.handles).length }",
  "function cycleY(): number { return cycleX() }",
  "function deep1(): number { return deep2() }",
  "function deep2(): number { return deep3() }",
  "function deep3(): number { return deep4() }",
  "function deep4(): number { return deep5() }",
  "function deep5(): number { return deep6() }",
  "function deep6(): number { return deep7() }",
  "function deep7(): number { return deep8() }",
  "function deep8(): number { return deep9() }",
  "function deep9(): number { return deep10() }",
  "function deep10(): number { return deep11() }",
  "function deep11(): number { return deep12() }",
  "function deep12(): number { return Object.keys(held.handles).length }",
  "function deeper1(): number { return deeper2() }",
  "function deeper2(): number { return deeper3() }",
  "function deeper3(): number { return deeper4() }",
  "function deeper4(): number { return deeper5() }",
  "function deeper5(): number { return deeper6() }",
  "function deeper6(): number { return deeper7() }",
  "function deeper7(): number { return deeper8() }",
  "function deeper8(): number { return deeper9() }",
  "function deeper9(): number { return deeper10() }",
  "function deeper10(): number { return deeper11() }",
  "function deeper11(): number { return deeper12() }",
  "function deeper12(): number { return deeper13() }",
  "function deeper13(): number { return Object.keys(held.handles).length }",
  "export function register(repo: Repo, store: Store, like: StoreLike, sql: () => number): void {",
  "  const touch = (): void => { void repo.handles }",
  "  app.get('/direct', () => repo.handles)",
  "  app.get('/helper', () => viaHelper(repo))",
  "  app.get('/inline-callback', () => later(() => { void repo.handles }))",
  "  app.get('/callback-by-reference', () => later(touch))",
  "  app.get('/method-of-a-class', () => store.read())",
  "  app.get('/installed-hook', () => installed?.('x'))",
  "  app.get('/union', () => maybe?.handles)",
  "  app.get('/constructor', () => new Opener().count)",
  "  app.get('/getter', () => box.value)",
  "  app.get('/subclass', () => local.handles)",
  "  app.get('/generic-subclass', () => generic.handles)",
  "  app.get('/leaf-of-a-generic', () => leaf.handles)",
  "  app.get('/shared-a', () => shared())",
  "  app.get('/shared-b', () => shared())",
  "  app['get']('/element-access', () => held.handles)",
  "  app.options('/options-verb', () => held.handles)",
  "  app.get('/depth-12', () => deep1())",
  "  app.get('/depth-13', () => deeper1())",
  "  app.get('/reuse-after-cut', () => deeper12())",
  "  app.get('/reuse-above-cut', () => deeper2())",
  "  app.get('/cycle-x', () => cycleX())",
  "  app.get('/cycle-y', () => cycleY())",
  "  app.get('/method-of-an-interface', () => like.read())",
  "  app.get('/sql-only', () => sql())",
  "}",
  "",
].join('\n')

function fixtureProgram(): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(SERVER, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(String(diagnostic.messageText)) },
  })!
  const options = { ...config.options, noEmit: true }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (file, language, ...rest) => (path.resolve(file) === FIXTURE
    ? ts.createSourceFile(file, FIXTURE_TEXT, language, true)
    : getSourceFile(file, language, ...rest))
  const fileExists = host.fileExists.bind(host)
  host.fileExists = (file) => path.resolve(file) === FIXTURE || fileExists(file)
  return ts.createProgram({ rootNames: [FIXTURE], options, host })
}

describe('the detector on shapes chosen to fool it (fixture program)', () => {
  const { reaches, routesSeen } = detect(fixtureProgram())
  const reached = (route: string) => reaches.has(`GET ${route}`)

  it('the fixture compiled into the walk (vacuity)', () => {
    expect(routesSeen.size).toBe(24)
  })

  it('SEES: direct, through a helper, an inline callback, a callback BY REFERENCE, a method of a class, an installed hook', () => {
    for (const route of ['/direct', '/helper', '/inline-callback', '/callback-by-reference', '/method-of-a-class', '/installed-hook']) {
      expect(reached(route), route).toBe(true)
    }
  })

  it('SEES: a union, a constructor, a getter, a subclass, any verb, an element access, a helper shared by two routes', () => {
    for (const route of ['/union', '/constructor', '/getter', '/subclass', '/generic-subclass', '/leaf-of-a-generic', '/shared-a', '/shared-b', '/element-access']) {
      expect(reached(route), route).toBe(true)
    }
    expect(reaches.has('OPTIONS /options-verb'), 'OPTIONS /options-verb').toBe(true)
  })

  it('its depth is twelve calls: seen at twelve, not at thirteen', () => {
    expect(reached('/depth-12')).toBe(true)
    expect(reached('/depth-13')).toBe(false)
    // The body /depth-13 cut off is met again near the top by a later route:
    // the cut answer was not memoised, so it is reached (a
    // mutant survived without this).
    expect(reached('/reuse-after-cut')).toBe(true)
    // …and so is a body ABOVE the cut: an incomplete walk below makes the
    // whole chain incomplete, none of it memoised (a mutant survived
    // /reuse-after-cut alone).
    expect(reached('/reuse-above-cut')).toBe(true)
    // A CYCLE cut is a cut too: walking /cycle-x meets cycleY, whose call back
    // into cycleX (still being walked) is cut; cycleY must not be memoised as
    // "not reached", or /cycle-y, which reaches the Repo through cycleX, goes
    // unseen (a mutant survived).
    expect(reached('/cycle-x')).toBe(true)
    expect(reached('/cycle-y')).toBe(true)
  })

  it('DOES NOT see a method called through an INTERFACE, nor a function parameter — the written limit', () => {
    // If this goes red because the detector learned to follow these, good:
    // move them to the arm above and drop the limit noted here.
    expect(reached('/method-of-an-interface')).toBe(false)
    expect(reached('/sql-only')).toBe(false)
  })
})

describe('process-local effects: the Repo detector', () => {
  const program = buildProgram()
  const { reaches, routesSeen } = detect(program)

  it('REPLAYED: the change of default version classified GLOBAL goes red', () => {
    // The defect this gate exists for, put back in the table: the same row,
    // class `global`, no stated limit.
    const n1 = ROUTE_TABLE.map((entry) => (entry.path === '/api/landscapes/:landscapeId/default-version'
      ? { method: entry.method, path: entry.path, class: 'global' as const, replayable: entry.replayable }
      : entry))
    const silent = silentGlobals(reaches, n1)
    expect(silent.some((line) => line.startsWith('PUT /api/landscapes/:landscapeId/default-version')), silent.join('\n')).toBe(true)
  })

  it('REPLAYED: a workspace-body, mixed or unrelayed row that reaches the Repo and stops naming it goes red', () => {
    const partly = ROUTE_TABLE.filter((entry) => partlyUnplacedRow(entry)
      && reaches.has(routeKey(entry.method, entry.path)))
    expect(partly.length, 'the real tree has such rows (vacuity)').toBeGreaterThan(0)
    expect(partly.some((entry) => entry.path.endsWith('/drafts/:draftId/changes')), 'the draft diff is still judged').toBe(true)
    for (const row of partly) {
      const key = routeKey(row.method, row.path)
      const silenced = ROUTE_TABLE.map((entry) => (entry === row ? { ...entry, processLocal: undefined } : entry))
      expect(silentGlobals(reaches, silenced).some((line) => line.startsWith(`${key} `)), key).toBe(true)
    }
  })

  it('every exemption is counted: global rows that reach this process’s state and accept it', () => {
    // The number is pinned: a new exemption changes it here first.
    const exempt = ROUTE_TABLE.filter((entry) => entry.class === 'global' && entry.processLocal && entry.acceptedLimit)
    expect(exempt.map((entry) => routeKey(entry.method, entry.path)).sort()).toMatchInlineSnapshot(`
      [
        "DELETE /api/ai/conversations/:id",
        "GET /api/ai/conversations",
        "GET /api/ai/conversations/:id",
        "GET /api/ai/status",
        "GET /api/auth/callback/:provider",
        "GET /api/platform/reference-integrity",
        "POST /api/auth/dev-login",
        "POST /api/auth/password-login",
        "POST /api/auth/register",
        "POST /api/auth/resend-verification",
        "POST /api/automerge/reap-minted-orphans",
        "POST /api/landscapes",
        "POST /api/orgs",
        "POST /api/orgs/:orgId/invites",
        "POST /api/orgs/:orgId/seed",
      ]
    `)
  })

  it('CONTROL — it walks the routes, and says both "reached" and "not reached"', () => {
    expect(routesSeen.size, 'it found the registrations').toBeGreaterThan(200)
    // A route whose handler reads the Repo directly, and one that is SQL only.
    expect(reaches.has('GET /api/automerge/stats'), 'stats reads this process’s Repo').toBe(true)
    expect(reaches.has('GET /api/orgs/:orgId/members'), 'members is PostgreSQL only').toBe(false)
    // The default-version route itself, reached through the calls it makes.
    expect(reaches.has('PUT /api/landscapes/:landscapeId/default-version'), 'N1 is reached').toBe(true)
  })

  it('NO global row reaches the process’s Repo without stating the limit it accepts', () => {
    const silent = silentGlobals(reaches, ROUTE_TABLE)
    expect(
      silent,
      'these GLOBAL routes reach the Automerge Repo of the process that answers them, so any cell answering '
      + 'them answers from its own memory. Place them, or say in their row (processLocal + acceptedLimit) why '
      + 'that is accepted',
    ).toEqual([])
  })
})
