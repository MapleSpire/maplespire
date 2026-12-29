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

import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { builtinThemes } from './registry'

/**
 * Only `src/themes/` knows the built-in themes by name. Anywhere else, code
 * reads what a look declares, so a theme can come or go without touching it.
 * The historical id "default" (Clean) is also a language keyword and the
 * name of the generic base skin. Check all other ids, including Studio.
 */
const src = join(import.meta.dirname, '..')
const ids = builtinThemes.map((theme) => theme.plugin.meta.id).filter((id) => id !== 'default')

/**
 * Theme ids that are also ordinary words, and the files that use the word. A new
 * theme with an ordinary name, or a new use of the word, needs a line here.
 */
const HOMONYMS: Record<string, { meaning: string; files: string[] }> = {
  c4: { meaning: 'the C4 model', files: [] },
  maplespire: {
    meaning: 'the application and its clipboard and import formats',
    files: ['lib/clipboard/canvasClipboard.ts', 'lib/structurizr/json/parse.ts'],
  },
  slate: { meaning: 'a stone', files: ['canvas3d/decor/backgrounds.ts'] },
  studio: {
    meaning: 'a light rig, and a paper background of the 3D board',
    files: ['canvas3d/Scene3D.ts', 'canvas3d/specs.ts', 'canvas3d/decor/decorSpec.ts', 'canvas3d/decor/placement.ts', 'canvas3d/decor/registry.ts'],
  },
}
/** A name that means nothing but the theme. */
const proper = ids.find((id) => !(id in HOMONYMS))!

/** Is the id a word, or several words in a row, of this text? isEightBit is, heightbits is not. */
function mentions(text: string, id: string): boolean {
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
  return words.some((_, i) => {
    let joined = ''
    for (let j = i; j < words.length && joined.length < id.length; j++) joined += words[j]
    return joined === id
  })
}
const THEME_ID = /\b\w*(skin|theme|meta)\w*[!?)]*\.id\b|\b(skin|theme)Id\b/i

/** Every place of a source file that names a theme. */
function themeNames(file: string, text: string): string[] {
  const named = ids.filter((id) => text.toLowerCase().replace(/[^a-z0-9]/g, '').includes(id))
  if (named.length === 0) return []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const found: string[] = []
  /** The whole expression a node belongs to, up to its statement. */
  const around = (node: ts.Node): string => {
    let top = node
    while (ts.isExpression(top.parent) || ts.isObjectLiteralElement(top.parent) || ts.isTemplateSpan(top.parent)) top = top.parent
    return ts.isCaseClause(top.parent) ? top.parent.parent.parent.expression.getText() : top.getText()
  }
  const names = (node: ts.Node, id: string): boolean => {
    const key = ts.isPropertyAssignment(node.parent) && node.parent.name === node
    if (ts.isIdentifier(node)) {
      if (!(id in HOMONYMS)) return mentions(node.text, id)
      if (!key || node.text !== id) return false
      const keys = node.parent.parent.getChildren().flatMap((list) => list.getChildren()).filter(ts.isPropertyAssignment)
      return THEME_ID.test(around(node)) || keys.filter((property) => ids.includes(property.name.getText())).length > 1
    }
    if (!ts.isStringLiteralLike(node) && !ts.isTemplateLiteralToken(node) && !ts.isRegularExpressionLiteral(node)) return false
    if (new RegExp(`themes/${id}(/|$)`).test(node.text)) return true
    if (!(id in HOMONYMS)) return mentions(node.text, id)
    return node.text === id && (!HOMONYMS[id].files.includes(file) || THEME_ID.test(around(node)))
  }
  const visit = (node: ts.Node) => {
    if (named.some((id) => names(node, id))) {
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 60)}`)
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source, visit)
  return found
}

const files = readdirSync(src, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.'))
  .map((entry) => relative(src, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .filter((file) => !file.startsWith('themes/'))
const read = (file: string) => readFileSync(join(src, file), 'utf8')

describe('theme names', () => {
  it('stay in src/themes', () => {
    expect(files).toContain('canvas3d/Scene3D.ts') // control: the scan reaches the engines
    expect(files).toContain('canvas/engine/CanvasEngine.ts')
    expect(files.flatMap((file) => themeNames(file, read(file)))).toEqual([])
  })

  it.each([
    ["if (skin.id === 'studio') {}", 'canvas3d/Scene3D.ts'],
    ["if ('studio' !== theme!.plugin.meta.id) {}", 'canvas3d/Scene3D.ts'],
    ["switch (this.skin.id) { case 'studio': break }", 'canvas3d/Scene3D.ts'],
    ["if (['studio'].includes(this.skin.id)) {}", 'canvas3d/Scene3D.ts'],
    ["const lift = { studio: 1 }[skin.id]", 'canvas3d/Scene3D.ts'],
    ["const LIFT = { studio: 1, slate: 2 }", 'canvas3d/Scene3D.ts'],
    ["const only = new Set(['c4'])", 'canvas3d/Scene3D.ts'],
    ["const x = skinId === 'slate' ? 1 : 2", 'components/a.tsx'],
    [`const is_${proper.toUpperCase()} = true`, 'a.ts'],
    [`const PALETTE = { ${proper}: 1 }`, 'a.ts'],
    [`const mode = '${proper}-dark'`, 'a.ts'],
    ['const key = `' + proper + ':${mode}`', 'a.ts'],
    [`if (/${proper}/.test(name)) {}`, 'a.ts'],
    ["import { c4Skin } from '../themes/c4/light'", 'a.ts'],
    ["const m = import('../themes/studio')", 'canvas3d/Scene3D.ts'],
  ])('are caught in %s', (code, file) => {
    expect(themeNames(file, code)).not.toEqual([])
  })

  it.each([
    [`// drawn for ${proper}\nconst a = 1`, 'a.ts'],
    ["if (world === 'studio') {}", 'canvas3d/Scene3D.ts'],
    ["const heightbits = 2", 'a.ts'],
    ["const isC4Object = (c4: C4Object) => c4.type === 'app'", 'a.ts'],
    ["import { defaultSkin } from '../themes/default/light'", 'a.ts'],
  ])('are not seen in %s', (code, file) => {
    expect(themeNames(file, code)).toEqual([])
  })

  it('the list of ordinary uses has no entry left over', () => {
    for (const [id, { files: users }] of Object.entries(HOMONYMS)) {
      expect(ids).toContain(id)
      for (const file of users) expect(read(file), `${id} in ${file}`).toMatch(new RegExp(`['"\`]${id}['"\`]`))
    }
  })
})
