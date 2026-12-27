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
 * Reference JSON of the Structurizr corpus, produced by the official Java parser.
 *
 *   node scripts/structurizr-goldens.mjs           rewrite the committed goldens
 *   node scripts/structurizr-goldens.mjs --check   fail if they are stale
 *
 * `--corpus <dir> --out <dir>` points at another corpus: a private repository's
 * DSL must not be committed here, since this repository is mirrored in public.
 * Needs Docker, not Java.
 *
 * `<out>-marked` gets what the parser reads in the marked copy of each workspace
 * (`src/lib/structurizr/sync/locate.ts`), which the tests of that file compare.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOOL = path.join(ROOT, 'tools', 'structurizr-dsl-parser')
const IMAGE = 'maven:3.9-eclipse-temurin-21@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320'
const MAIN = 'com.maplespire.structurizr.ParseCorpus'

const { values: options } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    corpus: { type: 'string', default: path.join(ROOT, 'src/lib/structurizr/fixtures') },
    out: { type: 'string', default: path.join(ROOT, 'src/lib/structurizr/fixtures/goldens') },
  },
})
const corpus = path.resolve(options.corpus)
const committed = path.resolve(options.out)

const markedOf = (goldens) => `${goldens}-marked`

const docker = (...args) => execFileSync('docker', ['run', '--rm', ...args], { stdio: 'inherit' })

function filesUnder(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort()
}

const MAVEN = ['-v', 'maplespire-git-sync-m2:/root/.m2', '-v', `${TOOL}:/src`, '-w', '/src']

function parse(out, changes) {
  // The DSL is untrusted input: no network, and nothing to read but the corpus.
  // On Linux the output must belong to the caller, who deletes it.
  const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []
  docker(
    '--network', 'none', ...user, '-e', 'LANG=C.UTF-8',
    '-v', `${path.join(TOOL, 'target')}:/app:ro`, '-v', `${corpus}:/corpus:ro`, '-v', `${out}:/out`,
    ...(changes ? ['-v', `${changes}:/changes:ro`] : []),
    // !elements walks a HashSet of objects without hashCode: with the JVM's default,
    // its order depends on every file parsed before.
    IMAGE, 'java', '-XX:+UnlockExperimentalVMOptions', '-XX:hashCode=2', '-Dsun.jnu.encoding=UTF-8', '-cp', '/app/structurizr-dsl-parser.jar:/app/lib/*', MAIN, '/corpus', '/out',
    ...(changes ? ['/changes'] : []),
  )
}

function inTemporaryDirectory(use) {
  const dir = mkdtempSync(path.join(tmpdir(), 'structurizr-goldens-'))
  try {
    return use(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function generate(out) {
  docker(...MAVEN, IMAGE, 'mvn', '-q', '-B', 'package')
  parse(out)
  inTemporaryDirectory((changes) => {
    const mark = path.join(ROOT, 'scripts', 'structurizr-mark-corpus.mjs')
    execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', mark, corpus, out, changes], { stdio: 'inherit' })
    parse(markedOf(out), changes)
  })
}

/** The checksums in `.mvn` are only worth something while a wrong one stops the build. */
function checkPins() {
  const pins = path.join('.mvn', 'checksums', 'checksums.sha256')
  const lines = readFileSync(path.join(TOOL, pins), 'utf8').split('\n')
  const at = lines.findIndex((line) => /\/maven-compiler-plugin-[\d.]+\.jar$/.test(line))
  if (at < 0) throw new Error(`${pins}: maven-compiler-plugin is not pinned`)
  lines[at] = '0'.repeat(64) + lines[at].slice(64)
  inTemporaryDirectory((dir) => {
    writeFileSync(path.join(dir, 'wrong'), lines.join('\n'))
    const { status, stdout } = spawnSync('docker', ['run', '--rm', ...MAVEN,
      '-v', `${path.join(dir, 'wrong')}:/src/${pins.replaceAll('\\', '/')}:ro`, IMAGE, 'mvn', '-q', '-B', 'package'], { encoding: 'utf8' })
    if (status === 0 || !stdout.includes('trusted checksum mismatch')) {
      throw new Error(`Maven accepted a plugin whose checksum is wrong (exit ${status}):\n${stdout}`)
    }
  })
  console.log('Maven refuses a plugin whose checksum is wrong.')
}

if (!options.check) {
  for (const dir of [committed, markedOf(committed)]) {
    // Only what this script writes: a mistyped --out must not empty a directory.
    const foreign = filesUnder(dir).filter((file) => !file.endsWith('.dsl.json'))
    if (foreign.length > 0) throw new Error(`${dir} holds files this script did not write: ${foreign[0]}`)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  }
  generate(committed)
} else inTemporaryDirectory((dir) => {
  const fresh = path.join(dir, 'goldens')
  for (const made of [fresh, markedOf(fresh)]) mkdirSync(made)
  generate(fresh)
  checkPins()
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)
  for (const [now, before] of [[fresh, committed], [markedOf(fresh), markedOf(committed)]]) {
    const names = new Set([...filesUnder(now), ...filesUnder(before)])
    const stale = [...names].filter((name) => read(path.join(now, name)) !== read(path.join(before, name)))
    if (names.size === 0) throw new Error('No golden at all: wrong directory?')
    if (stale.length > 0) {
      console.error(`Stale in ${before} (${stale.length} of ${names.size}), run node scripts/structurizr-goldens.mjs:`)
      for (const name of stale) console.error(`  - ${name}`)
      process.exitCode = 1
    } else console.log(`${names.size} files of ${path.basename(before)} match the official parser.`)
  }
})
