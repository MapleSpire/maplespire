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

import assert from 'node:assert/strict'
import test from 'node:test'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyAutomergePatchesAtInstallRoot, verifyAutomergePatchesAtInstallRoot } from './patch-automerge-peer-sync-state.mjs'
import { patchStorageSubsystemStoredHeadsSource, patchStorageSubsystemStoredHeadsTypesSource } from './patch-automerge-stored-heads.mjs'

test('another automerge-repo version, or a file without the patch, fails the install and the check', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'maplespire-storedheads-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const name of ['automerge', 'automerge-repo']) {
    await cp(new URL(`./node_modules/@automerge/${name}`, import.meta.url), join(root, 'node_modules/@automerge', name), { recursive: true })
  }
  assert.equal(await verifyAutomergePatchesAtInstallRoot(root), true)
  const inRepo = path => join(root, 'node_modules/@automerge/automerge-repo', path)

  for (const file of ['StorageSubsystem.js', 'StorageSubsystem.d.ts']) {
    const path = inRepo(`dist/storage/${file}`)
    const patched = await readFile(path, 'utf8')
    const start = file.endsWith('.js') ? patched.indexOf('    // maplespire: stored heads.') : patched.indexOf('\n    /** maplespire: stored heads:')
    const end = file.endsWith('.js') ? patched.indexOf('    async loadSyncState(') : patched.indexOf('branch: A.Doc<unknown>): Promise<void>;') + 'branch: A.Doc<unknown>): Promise<void>;'.length
    assert.ok(start > 0 && end > start, file)
    await writeFile(path, patched.slice(0, start) + patched.slice(end))
    await assert.rejects(verifyAutomergePatchesAtInstallRoot(root), new RegExp(`stale for ${file.replaceAll('.', '\\.')}`))
    assert.equal(await applyAutomergePatchesAtInstallRoot(root), true)
    assert.equal(await readFile(path, 'utf8'), patched)
  }

  const manifest = JSON.parse(await readFile(inRepo('package.json'), 'utf8'))
  await writeFile(inRepo('package.json'), JSON.stringify({ ...manifest, version: '2.6.0-alpha.3' }))
  await assert.rejects(applyAutomergePatchesAtInstallRoot(root), /reviewed against 2\.6\.0-alpha\.2/)
  await assert.rejects(verifyAutomergePatchesAtInstallRoot(root), /reviewed against 2\.6\.0-alpha\.2/)
})

for (const prefix of ['root', 'server']) {
  const modules = new URL(prefix === 'root' ? '../node_modules/' : './node_modules/', import.meta.url)
  const importModule = path => import(new URL(path, modules).href)
  const A = await importModule('@automerge/automerge/dist/mjs/entrypoints/fullfat_node.js')
  const { StorageSubsystem } = await importModule('@automerge/automerge-repo/dist/storage/StorageSubsystem.js')

  function memory() {
    const values = new Map()
    const adapter = {
      values, refuse: false,
      async save(key, data) {
        if (adapter.refuse) throw new Error('refused')
        values.set(JSON.stringify(key), data.slice())
      },
      async load(key) { return values.get(JSON.stringify(key)) },
      async remove(key) { values.delete(JSON.stringify(key)) },
      async loadRange(range) { return [...values].map(([key, data]) => ({ key: JSON.parse(key), data })).filter(row => range.every((p, i) => row.key[i] === p)) },
    }
    return adapter
  }

  test(`${prefix}: the patch is idempotent and refuses unknown or duplicated sources`, async () => {
    for (const [path, patch] of [
      ['storage/StorageSubsystem.js', patchStorageSubsystemStoredHeadsSource],
      ['storage/StorageSubsystem.d.ts', patchStorageSubsystemStoredHeadsTypesSource],
    ]) {
      const source = await readFile(new URL(`@automerge/automerge-repo/dist/${path}`, modules), 'utf8')
      assert.equal(patch(source).changed, false)
      assert.throws(() => patch(`${source}\n${source}`), /Ambiguous/)
      assert.throws(() => patch('unknown dependency'), /Unsupported/)
    }
  })

  test(`${prefix}: storedHeads moves on a successful save only`, async () => {
    const adapter = memory()
    const storage = new StorageSubsystem(adapter)
    const h0 = A.from({ n: 0 }), h1 = A.change(h0, doc => { doc.n = 1 })
    assert.equal(storage.storedHeads('d'), null)
    await storage.saveDoc('d', h0)
    assert.deepEqual(storage.storedHeads('d'), A.getHeads(h0))
    adapter.refuse = true
    await assert.rejects(storage.saveDoc('d', h1))
    assert.deepEqual(storage.storedHeads('d'), A.getHeads(h0))
    adapter.refuse = false
    await storage.saveDoc('d', h1)
    assert.deepEqual(storage.storedHeads('d'), A.getHeads(h1))
  })

  test(`${prefix}: a compaction by a document without the branch keeps the branch's chunk`, async () => {
    const adapter = memory()
    const storage = new StorageSubsystem(adapter)
    let live = A.from({ list: ['a'], text: 'x'.repeat(2_000) })
    await storage.saveDoc('d', live)
    const branch = A.change(A.clone(live), doc => { doc.list.push('branch') })
    await storage.saveBranch('d', branch)
    assert.deepEqual(storage.storedHeads('d'), A.getHeads(live), 'the live document has not got it')
    const snapshots = () => [...adapter.values.keys()].filter(key => key.includes('snapshot'))
    const [first] = snapshots()
    for (let i = 0; i < 40; i += 1) {
      live = A.change(live, doc => { doc[`k${i}`] = `${i}`.repeat(200) })
      await storage.saveDoc('d', live)
    }
    assert.ok(!snapshots().includes(first), 'no compaction ran: this case proves nothing')
    const loaded = await new StorageSubsystem(adapter).loadDoc('d')
    assert.deepEqual([...loaded.list], ['a', 'branch'])
    assert.equal(loaded.k39, '39'.repeat(200))
  })
}
