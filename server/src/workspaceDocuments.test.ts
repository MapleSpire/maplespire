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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Repo } from '@automerge/automerge-repo'
import { findReadyDocument } from './automergeRepoCompat.js'
import { createWorkspaceDocuments, type WorkspaceContent } from './workspaceDocuments.js'

type Doc = Record<string, unknown>

const ids = (n: number, prefix: string) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { id: `${prefix}${i}` }]))

async function build(content?: WorkspaceContent) {
  const repo = new Repo({ network: [] })
  const read = async (url: string) => (await findReadyDocument<Doc>(repo, url)).doc() as Doc
  const root = (await createWorkspaceDocuments((value) => repo.create(value), content)).doc() as {
    modelMetaUrl: string; shardUrls: string[]
  }
  const meta = await read(root.modelMetaUrl) as { objectShardUrls: string[]; connectionShardUrls: string[] }
  return {
    objects: (await Promise.all(meta.objectShardUrls.map(read))).map((s) => Object.keys(s.objects as Doc)),
    connections: (await Promise.all(meta.connectionShardUrls.map(read))).map((s) => Object.keys(s.connections as Doc)),
    registry: (await Promise.all(root.shardUrls.map(read))).map((s) => Object.keys(s.diagrams as Doc)),
  }
}

const diagram = (id: string) => ({
  meta: { id, name: id, type: 'context', objectIds: [], connectionIds: [], groupIds: [] },
  doc: { name: id },
})

describe('createWorkspaceDocuments', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('splits the content by shard size; the empty write head stays last', async () => {
    vi.stubEnv('AM_MODEL_SHARD_SIZE', '2')
    vi.stubEnv('AM_SHARD_SIZE', '3')
    const seen = await build({
      model: { objects: ids(5, 'o'), connections: ids(4, 'c') },
      diagrams: ['a', 'b', 'c', 'd'].map(diagram),
    })
    expect(seen.objects).toEqual([['o0', 'o1'], ['o2', 'o3'], ['o4'], []])
    expect(seen.connections).toEqual([['c0', 'c1'], ['c2', 'c3'], []])
    expect(seen.registry).toEqual([['a', 'b', 'c'], ['d']])
  })

  it('holds 512 objects and 200 diagrams per shard by default, and with a blank or zero setting', async () => {
    const content = { model: { objects: ids(513, 'o') }, diagrams: Array.from({ length: 201 }, (_, i) => diagram(`d${i}`)) }
    // Zero would never finish cutting the content.
    for (const setting of [undefined, '', '0']) {
      if (setting !== undefined) { vi.stubEnv('AM_MODEL_SHARD_SIZE', setting); vi.stubEnv('AM_SHARD_SIZE', setting) }
      const seen = await build(content)
      expect(seen.objects.map((s) => s.length)).toEqual([512, 1, 0])
      expect(seen.registry.map((s) => s.length)).toEqual([200, 1])
    }
  })

  it('without content: the two write heads and one registry shard, all empty', async () => {
    expect(await build()).toEqual({ objects: [[]], connections: [[]], registry: [[]] })
  })
})
