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

import { describe, expect, it } from 'vitest'
import { workspacesIn } from './discover.js'

const found = (text: string) => workspacesIn(new Map([['a.dsl', Buffer.from(text)]]))

describe('the workspaces of a repository', () => {
  it.each([
    ['its name', 'workspace "Shop" "Sells things" {\n}', 'Shop'],
    ['a name without quotes', 'workspace Shop {\n}', 'Shop'],
    ['a quote in the name', 'workspace "The \\"Shop\\"" {', 'The "Shop"'],
    ['what comes before', '\uFEFF/* workspace "Old" {\n*/\r\n// note\n# note\n!const A "b"\n\n  WORKSPACE "Shop" {', 'Shop'],
  ])('are read with %s', (_what, text, name) => { expect(found(text)).toEqual([{ root: 'a.dsl', name }]) })

  it.each([['no name', 'workspace {\n}'], ['a brace on it', 'workspace{'], ['a base', 'workspace extends "../base.dsl" {'], ['nothing after', 'workspace']])(
    'are read with %s', (_what, text) => { expect(found(text)).toEqual([{ root: 'a.dsl' }]) })

  it.each([
    ['a part of a model', 'shop = softwareSystem "Shop"'], ['a comment', '// workspace "Shop" {'], ['another word', 'workspaces "Shop" {'],
    ['a workspace further down', 'model {\n}\nworkspace "Shop" {'], ['an empty file', ''], ['a comment that never ends', '/* workspace "Shop" {'],
  ])('are not %s', (_what, text) => { expect(found(text)).toEqual([]) })

  it('come in the order of their paths', () => {
    expect(workspacesIn(new Map(['b/x.dsl', 'a.dsl', 'part.dsl'].map((path) => [path, Buffer.from(path === 'part.dsl' ? 'model {' : 'workspace {')]))).map(({ root }) => root)).toEqual(['a.dsl', 'b/x.dsl'])
  })

  it('takes a long run of comments without slowing down', () => {
    const start = performance.now()
    expect(found(`${'  // note\n'.repeat(50_000)}model {`)).toEqual([])
    expect(performance.now() - start).toBeLessThan(1_000)
  })
})
