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

// A save removes a stored chunk only if its content is in the document that
// was saved (patch-automerge-chunk-coverage.mjs). Run against the REAL
// StorageSubsystem of both installs (the browser's and the server's), over a
// memory adapter whose failures and interleavings are FORCED. The same paths
// through a whole Repo: server/src/automergeStorage.partialLoad.integration.test.ts
// (PostgreSQL) and src/lib/offline/partialLoadStorage.test.ts (IndexedDB).
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { patchStorageSubsystemChunkCoverageSource } from './patch-automerge-chunk-coverage.mjs'

const runtimes = await Promise.all(['root', 'server'].map(async prefix => {
  const modules = new URL(prefix === 'root' ? '../node_modules/' : './node_modules/', import.meta.url)
  const importModule = path => import(new URL(path, modules).href)
  const A = await importModule('@automerge/automerge/dist/mjs/entrypoints/fullfat_node.js')
  const { StorageSubsystem } = await importModule('@automerge/automerge-repo/dist/storage/StorageSubsystem.js')
  const { keyHash } = await importModule('@automerge/automerge-repo/dist/storage/keyHash.js')
  return { prefix, modules, A, StorageSubsystem, keyHash }
}))

/** Sorted key/value storage. `failRange` makes the next range read of that
 * kind throw; `afterRange.run` runs after each range read of that kind was
 * sampled, `times` times; `duringSave` runs once, inside the next snapshot
 * save, `duringLoad` inside the next single read, its bytes already sampled;
 * `failRemove` makes the next removal throw, `failSave` the next save of that
 * kind; `ops` lists the saves and removals, `reads` counts the range reads. */
function memory(rows = new Map()) {
  const storage = {
    rows,
    failRange: null,
    afterRange: null,
    failRemove: false,
    failSave: null,
    ops: [],
    reads: 0,
    duringSave: null,
    duringLoad: null,
    beforeRemove: null,
    async load(key) {
      const data = rows.get(key.join('/'))
      if (storage.duringLoad) { const run = storage.duringLoad; storage.duringLoad = null; await run() }
      return data
    },
    async save(key, data) {
      if (storage.failSave === key[1]) { storage.failSave = null; throw new Error('save failed') }
      storage.ops.push(`save ${key[1]}`)
      rows.set(key.join('/'), data)
      if (storage.duringSave && key[1] === 'snapshot') { const run = storage.duringSave; storage.duringSave = null; await run() }
    },
    async remove(key) {
      if (storage.failRemove) { storage.failRemove = false; throw new Error('remove failed') }
      storage.ops.push(`remove ${key[1]}`)
      if (storage.beforeRemove) await storage.beforeRemove(key.join('/'))
      rows.delete(key.join('/'))
    },
    async removeRange(prefix) {
      for (const key of [...rows.keys()]) if (key.startsWith(`${prefix.join('/')}/`)) rows.delete(key)
    },
    async loadRange(prefix) {
      storage.reads += 1
      if (storage.failRange === prefix[1]) { storage.failRange = null; throw new Error('storage read failed') }
      const chunks = [...rows].filter(([key]) => key.startsWith(`${prefix.join('/')}/`))
        .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, data]) => ({ key: key.split('/'), data }))
      if (storage.afterRange?.kind === prefix[1] && storage.afterRange.times-- > 0) await storage.afterRange.run()
      return chunks
    },
  }
  return storage
}

const ID = 'doc'
const cut = bytes => bytes.subarray(0, bytes.length - 5)
const flip = bytes => { const out = bytes.slice(); out[out.length - 3] ^= 0xff; return out }
const GARBAGE = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
const put = (storage, kind, name, bytes) => storage.rows.set(`${ID}/${kind}/${name}`, bytes)
const has = (storage, bytes) => [...storage.rows.values()].some(row => Buffer.from(row).equals(Buffer.from(bytes)))
const kinds = (storage, kind) => [...storage.rows.keys()].filter(key => key.startsWith(`${ID}/${kind}/`)).length

/** Everything console.warn / console.error said while `run` ran. */
async function captured(run) {
  const { warn, error } = console
  const lines = []
  console.warn = (...args) => { lines.push(args.map(String).join(' ')) }
  console.error = (...args) => { lines.push(args.map(String).join(' ')) }
  try { return { result: await run(), lines } } finally { console.warn = warn; console.error = error }
}
const quietly = async run => (await captured(run)).result
/** Text above 1 kB: the edits of such a document are saved as increments. */
const long = (n = 400) => Array.from({ length: n }, (_, i) => `${i * 7919}`).join('-')

// A patch file missing from an image's COPY breaks its `npm ci`, and only there.
test('both images copy every Automerge patch before they install', async () => {
  const patches = (await readdir(new URL('.', import.meta.url))).filter(name => /^patch-automerge-.*(?<!\.test)\.mjs$/.test(name))
  assert.ok(patches.includes('patch-automerge-chunk-coverage.mjs'))
  for (const [file, installs] of [['./Dockerfile', 2], ['../docker/nginx/Dockerfile', 1]]) {
    // Stage by stage: every patch is copied, by its exact name, above `npm ci`.
    const stages = (await readFile(new URL(file, import.meta.url), 'utf8')).split(/^FROM /m).filter(stage => /^RUN npm ci/m.test(stage))
    assert.equal(stages.length, installs, file)
    for (const stage of stages) {
      const copied = stage.slice(0, stage.search(/^RUN npm ci/m)).split('\n').filter(line => line.startsWith('COPY '))
        .flatMap(line => line.split(/\s+/)).map(path => path.split('/').pop())
      for (const name of patches) assert.ok(copied.includes(name), `${file}: ${name}`)
    }
  }
})

for (const { prefix, modules, A, StorageSubsystem, keyHash } of runtimes) {
  const heads = doc => A.getHeads(doc)
  /** The bytes left the range that is loaded and are kept beside it. */
  const setAside = (storage, bytes) => {
    const key = [...storage.rows].find(([, row]) => Buffer.from(row).equals(Buffer.from(bytes)))?.[0]
    return key !== undefined && key.startsWith(`${ID}/unreadable/`)
  }
  const edit = (doc, key, value = 1) => A.change(A.clone(doc), d => { d[key] = value })
  /** d0 -> d1 -> d2 -> d3, S0 the snapshot of d0, i1..i3 the incrementals. */
  const history = () => {
    const d0 = A.from({ a: 1 })
    const d1 = edit(d0, 'one'); const d2 = edit(d1, 'two'); const d3 = edit(d2, 'three')
    return { d0, d1, d2, d3, S0: A.save(d0), i1: A.saveSince(d1, heads(d0)), i2: A.saveSince(d2, heads(d1)), i3: A.saveSince(d3, heads(d2)) }
  }
  const seeded = f => { const s = memory(); put(s, 'snapshot', 's0', f.S0); put(s, 'incremental', 'i1', f.i1); return s }
  /** A COLD reader (a restart) opens the document and holds these heads. */
  const coldHolds = async (storage, wanted) => {
    const doc = await quietly(() => new StorageSubsystem(memory(new Map(storage.rows))).loadDoc(ID))
    return doc !== null && A.hasHeads(doc, wanted)
  }
  const t = (name, run) => test(`${prefix}: ${name}`, run)

  t('the patch is installed, idempotent, and refuses partial, duplicated or unknown sources', async () => {
    const source = await readFile(new URL('@automerge/automerge-repo/dist/storage/StorageSubsystem.js', modules), 'utf8')
    assert.equal(patchStorageSubsystemChunkCoverageSource(source).changed, false, 'installed source must already be patched')
    assert.throws(() => patchStorageSubsystemChunkCoverageSource(`${source}\n${source}`), /Ambiguous/)
    assert.throws(() => patchStorageSubsystemChunkCoverageSource('unknown dependency'), /Unsupported/)
    const partial = source.replace('covered = this.#coveredChunks(pinned, new Set(orphans), [...source, ...healthyParts])', 'covered = new Set(source)')
    assert.notEqual(partial, source)
    assert.throws(() => patchStorageSubsystemChunkCoverageSource(partial), /Ambiguous/)
  })

  // ---- what only storage holds survives ----

  for (const kind of ['snapshot', 'incremental']) {
    t(`loaded, dropped, then the ${kind} read fails: a save of a peer's older copy keeps what only storage holds`, async () => {
      const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
      await subsystem.loadDoc(ID)
      storage.failRange = kind
      const { lines } = await captured(() => assert.rejects(subsystem.loadDoc(ID), /storage read failed/))
      assert.ok(lines.some(line => line.includes(ID)), 'the failed read names the document')
      const partial = edit(f.d0, 'peer')
      await quietly(() => subsystem.saveDoc(ID, partial))
      assert.ok(await coldHolds(storage, heads(f.d1)), 'the change only storage held')
      assert.ok(await coldHolds(storage, heads(partial)), 'the saved change')
    })
  }

  t('the same with an EMPTY document and one local edit', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    await subsystem.loadDoc(ID)
    storage.failRange = 'snapshot'
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    await quietly(() => subsystem.saveDoc(ID, A.from({ mine: 1 })))
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('a save between the read and the merge into the handle keeps the chunks just read', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    const loaded = await subsystem.loadDoc(ID)
    assert.ok(A.hasHeads(loaded, heads(f.d1)))
    await quietly(() => subsystem.saveDoc(ID, edit(f.d0, 'peer'))) // a copy that never merged `loaded`
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('an older copy saved after a newer one (the armed save of a dropped handle) keeps the newer one', async () => {
    const f = history(); const storage = memory(); const subsystem = new StorageSubsystem(storage)
    await subsystem.saveDoc(ID, f.d0)
    const newer = edit(f.d0, 'new handle'); const older = edit(f.d0, 'old handle')
    await subsystem.saveDoc(ID, newer)
    await quietly(() => subsystem.saveDoc(ID, older))
    assert.ok(await coldHolds(storage, heads(newer)))
    assert.ok(await coldHolds(storage, heads(older)))
  })

  // The snapshots and the increments are two reads: S0, then [] or i2 on S1.
  const compactedBetweenReads = f => {
    const storage = memory(); put(storage, 'snapshot', 's0', f.S0)
    storage.afterRange = { kind: 'snapshot', times: 1, run() {
      storage.rows.clear(); put(storage, 'snapshot', 's1', A.save(f.d1)); put(storage, 'incremental', 'i2', f.i2)
    } }
    return storage
  }

  t('another writer compacts between the two range reads: one re-read serves the whole document', async () => {
    const f = history(); const storage = compactedBetweenReads(f)
    const loaded = await quietly(() => new StorageSubsystem(storage).loadDoc(ID))
    assert.deepEqual(heads(loaded), heads(f.d2))
  })

  t('a change whose dependency was not read stays, though the merge into the handle drops it', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'i2', f.i2)
    const subsystem = new StorageSubsystem(storage)
    const { result: loaded, lines } = await captured(() => subsystem.loadDoc(ID))
    assert.equal(A.getMissingDeps(loaded, []).length, 1, 'precondition: a hole was read')
    assert.ok(lines.some(line => line.includes(ID) && line.includes('depends on')), 'and reported')
    const merged = A.merge(edit(f.d0, 'peer'), loaded)
    assert.equal(A.getMissingDeps(merged, []).length, 0, 'precondition: the merge dropped the orphan')
    await quietly(() => subsystem.saveDoc(ID, merged))
    assert.ok(has(storage, f.i2))
    put(storage, 'incremental', 'i1', f.i1)
    assert.ok(await coldHolds(storage, heads(f.d2)))
  })

  t('a change merged into the document WHILE its snapshot is written: the chunk that holds it stays', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    const loaded = await subsystem.loadDoc(ID)
    let doc = edit(f.d0, 'peer')
    storage.duringSave = () => { doc = A.merge(doc, loaded) } // the storage source's merge, same underlying document
    await quietly(() => subsystem.saveDoc(ID, doc))
    assert.ok(A.hasHeads(doc, heads(f.d1)), 'precondition: merged during the save')
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('an OUTDATED document is saved as what its heads say, not as what it became', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage)
    const outdated = A.from({ a: 1 })
    A.change(outdated, d => { d.b = 2 })
    await subsystem.saveDoc(ID, outdated)
    assert.deepEqual(heads(A.load([...storage.rows.values()][0])), heads(outdated))
  })

  t('a snapshot is never written over a readable one that holds more under the same heads', async () => {
    const f = history(); const storage = memory(); const subsystem = new StorageSubsystem(storage)
    // d0 plus the orphan i2: the heads of d0. Stored under d0's own key, as
    // every version before this patch named it.
    await subsystem.saveDoc(ID, f.d0)
    const [key] = [...storage.rows.keys()]
    const hole = A.save(A.load(new Uint8Array([...f.S0, ...f.i2])))
    storage.rows.set(key, hole)
    const next = new StorageSubsystem(storage)
    await quietly(() => next.loadDoc(ID))
    await quietly(async () => { await next.saveDoc(ID, edit(f.d0, 'x')); await next.saveDoc(ID, f.d0) })
    assert.ok(has(storage, hole))
    // And a document that carries an orphan is not stored under its heads' key.
    const other = memory()
    await quietly(() => new StorageSubsystem(other).saveDoc(ID, A.load(hole)))
    assert.notDeepEqual([...other.rows.keys()], [key])
  })

  t('a chunk saved while a load is running is still tracked, and compacted later', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    const theirs = edit(f.d0, 'during the load')
    storage.afterRange = { kind: 'incremental', times: 1, run: () => subsystem.saveDoc(ID, theirs) }
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    assert.equal(kinds(storage, 'snapshot'), 2, 'precondition: saved during the load')
    await subsystem.saveDoc(ID, edit(A.merge(loaded, A.clone(theirs)), 'after'))
    assert.equal(storage.rows.size, 1, `${[...storage.rows.keys()]}`)
  })

  t('an increment of another branch survives a stale full save in the same session', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage); const base = A.from({ text: long() })
    await subsystem.saveDoc(ID, base)
    const newer = edit(base, 'new'); let older = edit(base, 'old', long(1500))
    await subsystem.saveDoc(ID, newer); await subsystem.saveDoc(ID, older)
    older = edit(older, 'again')
    await quietly(() => subsystem.saveDoc(ID, older))
    assert.equal(kinds(storage, 'snapshot'), 1); assert.ok(await coldHolds(storage, [...heads(newer), ...heads(older)]))
  })

  t('an OUTDATED document saved as an increment: the bytes and the heads of one state', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage); const base = A.from({ text: long() })
    await subsystem.saveDoc(ID, base)
    const outdated = edit(base, 'x'); A.change(outdated, d => { d.future = 1 })
    await subsystem.saveDoc(ID, outdated)
    assert.equal(kinds(storage, 'incremental'), 1, 'precondition: an increment')
    assert.deepEqual(heads(await new StorageSubsystem(storage).loadDoc(ID)), heads(outdated))
  })

  t('two orphans in the saved bytes: a later document that holds only one of them deletes neither', async () => {
    const f = history(); const p = edit(f.d0, 'p'); const q = edit(p, 'q')
    const orphans = [f.i2, A.saveSince(q, heads(p))]
    for (const have of [f.d2, q]) {
      const storage = memory(); const subsystem = new StorageSubsystem(storage)
      await quietly(() => subsystem.saveDoc(ID, A.load(new Uint8Array([...f.S0, ...orphans[0], ...orphans[1]]))))
      await quietly(() => subsystem.saveDoc(ID, edit(have, 'later')))
      put(storage, 'incremental', 'i1', f.i1); put(storage, 'incremental', 'p1', A.saveSince(p, heads(f.d0)))
      assert.ok(await coldHolds(storage, [...heads(f.d2), ...heads(q)]))
    }
  })

  t('a kept snapshot saved again at its own heads is not removed by that save', async () => {
    const f = history(); const storage = memory()
    await new StorageSubsystem(storage).saveDoc(ID, f.d1)
    const subsystem = new StorageSubsystem(storage)
    await subsystem.loadDoc(ID)
    await quietly(async () => { await subsystem.saveDoc(ID, f.d0); await subsystem.saveDoc(ID, f.d1) })
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('a row read back EMPTY for a moment is not taken for covered', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    storage.rows.set(`${ID}/incremental/i1`, new Uint8Array())
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    put(storage, 'incremental', 'i1', f.i1)
    await quietly(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('a whole document is read once, an incomplete one twice', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0)
    await new StorageSubsystem(storage).loadDoc(ID)
    assert.equal(storage.reads, 2, 'one read of each range')
    put(storage, 'incremental', 'i2', f.i2)
    await quietly(() => new StorageSubsystem(storage).loadDoc(ID))
    assert.equal(storage.reads, 6)
  })

  // ---- unreadable bytes ----

  t('unreadable bytes are copied, and logged, before anything is written or removed', async () => {
    const f = history(); const storage = seeded(f); const other = GARBAGE.map(byte => byte + 1)
    put(storage, 'incremental', 'b1', GARBAGE); put(storage, 'incremental', 'b2', other)
    const subsystem = new StorageSubsystem(storage)
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    const { lines } = await captured(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.deepEqual(storage.ops.slice(0, 3), ['save unreadable', 'save unreadable', 'save snapshot'])
    assert.ok(setAside(storage, GARBAGE) && setAside(storage, other), 'both')
    assert.equal(lines.filter(line => line.includes('set aside')).length, 2)
    assert.ok(!lines.some(line => line.includes('kept')))
  })

  t('the copy of unreadable bytes fails: nothing is written or removed, and the next save does it', async () => {
    const f = history(); const storage = seeded(f); put(storage, 'incremental', 'b1', GARBAGE)
    const before = new Map(storage.rows); const subsystem = new StorageSubsystem(storage)
    const mine = edit(await quietly(() => subsystem.loadDoc(ID)), 'mine')
    storage.failSave = 'unreadable'
    await quietly(() => assert.rejects(subsystem.saveDoc(ID, mine), /save failed/))
    assert.deepEqual(storage.rows, before)
    await quietly(() => subsystem.saveDoc(ID, edit(mine, 'again')))
    assert.ok(setAside(storage, GARBAGE))
  })

  t('in a large document, ONE edit moves unreadable bytes out of the loaded range', async () => {
    const storage = memory(); put(storage, 'snapshot', 's0', A.save(A.from({ text: long() }))); put(storage, 'incremental', 'b1', GARBAGE)
    const subsystem = new StorageSubsystem(storage)
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    await quietly(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.ok(setAside(storage, GARBAGE))
  })

  t('an unreadable row that another writer already removed does not fail the save', async () => {
    const f = history(); const storage = seeded(f); put(storage, 'incremental', 'b1', GARBAGE)
    const subsystem = new StorageSubsystem(storage)
    const mine = edit(await quietly(() => subsystem.loadDoc(ID)), 'mine')
    storage.rows.delete(`${ID}/incremental/b1`)
    await quietly(() => subsystem.saveDoc(ID, mine))
    assert.ok(await coldHolds(storage, heads(mine)))
  })

  t('other bytes of the SAME length written again under an unreadable key are not removed', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'i1', flip(f.i1))
    const subsystem = new StorageSubsystem(storage)
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    put(storage, 'incremental', 'i1', f.i1)
    await quietly(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('a flipped byte that still decodes as a change is unreadable all the same', async () => {
    const d0 = A.from({ a: 1 }); const bad = A.saveSince(edit(d0, 'x', 'hello world'), heads(d0)).slice()
    bad[Buffer.from(bad).indexOf('hello')] ^= 1
    const storage = memory(); put(storage, 'snapshot', 's0', A.save(d0)); put(storage, 'incremental', 'f', bad)
    const subsystem = new StorageSubsystem(storage)
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    await quietly(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.ok(setAside(storage, bad))
  })

  t('a base found unreadable while ANOTHER document is being compacted takes no increment', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage); let doc = A.from({ text: long() })
    await subsystem.saveDoc(ID, doc)
    const [key] = [...storage.rows.keys()]; storage.rows.set(key, cut(storage.rows.get(key)))
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    let release; storage.duringSave = () => new Promise(resolve => { release = resolve })
    const other = subsystem.saveDoc('other', A.from({ z: 1 }))
    assert.ok(release, 'precondition: the other document is being compacted')
    doc = edit(doc, 'after')
    await quietly(() => subsystem.saveDoc(ID, doc))
    release(); await other
    assert.ok(await coldHolds(storage, heads(doc)))
  })

  t('a truncated snapshot: the load rejects and names it; a save of a peer copy keeps every byte', async () => {
    const f = history(); const storage = memory(); const bad = cut(f.S0)
    put(storage, 'snapshot', '0bad', bad); put(storage, 'incremental', 'i1', f.i1)
    const subsystem = new StorageSubsystem(storage)
    const { lines } = await captured(() => assert.rejects(subsystem.loadDoc(ID), RangeError))
    assert.ok(lines.some(line => line.includes(ID) && line.includes('0bad')), `names the chunk: ${lines}`)
    const peer = edit(f.d0, 'peer')
    await quietly(() => subsystem.saveDoc(ID, peer))
    assert.ok(setAside(storage, bad), 'the unreadable bytes'); assert.ok(has(storage, f.i1), 'the healthy increment')
    // And what was saved AFTER the damage opens after a restart, whatever the
    // order of the two snapshot keys, with the healthy increment.
    assert.ok(await coldHolds(storage, [...heads(peer), ...heads(f.d1)]))
  })

  for (const [name, damage] of [['truncated', cut], ['bit-flipped', flip], ['garbage', () => GARBAGE]]) {
    t(`one ${name} increment among healthy ones: the healthy ones are served and kept, the bytes kept and reported`, async () => {
      const f = history(); const storage = memory(); const bad = damage(f.i3)
      put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', '0', bad)
      put(storage, 'incremental', 'i1', f.i1); put(storage, 'incremental', 'i2', f.i2)
      const subsystem = new StorageSubsystem(storage)
      const { result: doc, lines } = await captured(() => subsystem.loadDoc(ID))
      assert.ok(lines.some(line => line.includes(ID) && line.includes('incremental/0')), `names the chunk: ${lines}`)
      assert.deepEqual(heads(doc), heads(f.d2), 'every readable change is served')
      const mine = edit(doc, 'mine')
      await quietly(() => subsystem.saveDoc(ID, mine))
      assert.ok(setAside(storage, bad), 'the unreadable bytes')
      assert.ok(await coldHolds(storage, heads(mine)), 'the edit and the healthy increments')
      assert.equal(has(storage, f.i1), false, 'the healthy increments are compacted')
    })
  }

  t('healthy changes before garbage INSIDE one chunk are served, and that chunk is kept whole', async () => {
    const f = history(); const storage = memory()
    const mixed = new Uint8Array([...f.i1, ...GARBAGE])
    put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'm', mixed)
    const subsystem = new StorageSubsystem(storage)
    const doc = await quietly(() => subsystem.loadDoc(ID))
    assert.deepEqual(heads(doc), heads(f.d1))
    await quietly(() => subsystem.saveDoc(ID, edit(doc, 'mine')))
    assert.ok(setAside(storage, mixed))
  })

  t('a base found unreadable on a re-read: the next save writes the whole document, not an increment on it', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage)
    let doc = A.from({ text: Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-') }) // > 1 kB: increments
    await subsystem.saveDoc(ID, doc)
    const [key] = [...storage.rows.keys()]
    storage.rows.set(key, cut(storage.rows.get(key)))
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    doc = edit(doc, 'after')
    await quietly(() => subsystem.saveDoc(ID, doc))
    assert.ok(await coldHolds(storage, heads(doc)))
  })

  t('reading alone never writes: an unreadable chunk is moved by a save only', async () => {
    const f = history(); const storage = seeded(f); put(storage, 'incremental', '0', GARBAGE)
    const before = new Map(storage.rows)
    const subsystem = new StorageSubsystem(storage)
    const doc = await quietly(() => subsystem.loadDoc(ID))
    await quietly(() => subsystem.saveDoc(ID, doc)) // nothing changed
    assert.deepEqual(storage.rows, before)
  })

  t('a chunk written again under an unreadable chunk\'s key is not removed with it', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'i1', cut(f.i1))
    const subsystem = new StorageSubsystem(storage)
    const doc = await quietly(() => subsystem.loadDoc(ID))
    put(storage, 'incremental', 'i1', f.i1) // another tab or cell repaired it
    await quietly(() => subsystem.saveDoc(ID, edit(doc, 'mine')))
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  // The first save checks that the damaged bytes are still there, then removes
  // the row: a second save of the same document must not land on that key.
  t('a second full save during the removal of a damaged snapshot is not removed with it', async () => {
    const f = history(); const scratch = memory(); await new StorageSubsystem(scratch).saveDoc(ID, f.d2)
    const [key] = [...scratch.rows.keys()] // the key of a snapshot at the heads of d2
    const storage = memory(); storage.rows.set(key, cut(scratch.rows.get(key)))
    const subsystem = new StorageSubsystem(storage)
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    let second
    storage.duringLoad = () => { second = subsystem.saveDoc(ID, f.d2); return new Promise(resolve => setTimeout(resolve, 5)) }
    await quietly(() => subsystem.saveDoc(ID, f.d1))
    assert.ok(second, 'precondition: the second save ran during the first')
    await second
    assert.ok(await coldHolds(storage, heads(f.d2)))
  })

  t('nor is a THIRD save, once the first of two removals of that key has finished', async () => {
    const f = history(); const scratch = memory(); await new StorageSubsystem(scratch).saveDoc(ID, f.d2)
    const [key] = [...scratch.rows.keys()]
    const storage = memory(); storage.rows.set(key, cut(scratch.rows.get(key)))
    const subsystem = new StorageSubsystem(storage)
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    let release, removals = 0
    const pending = new Promise(resolve => {
      storage.beforeRemove = name => {
        if (name !== key) return undefined
        removals += 1
        // Saves of one document resolve together, so time orders these two:
        // the first waits until the second has checked the same bytes.
        if (removals === 1) return new Promise(go => setTimeout(go, 10))
        resolve(); return new Promise(go => { release = go })
      }
    })
    await quietly(async () => {
      const first = subsystem.saveDoc(ID, f.d0); const second = subsystem.saveDoc(ID, f.d1)
      await pending
      while (storage.rows.has(key)) await new Promise(resolve => setTimeout(resolve, 1)) // the first removed it
      const third = subsystem.saveDoc(ID, f.d2)
      while (!has(storage, A.save(f.d2))) await new Promise(resolve => setTimeout(resolve, 1)) // the third wrote
      await new Promise(resolve => setTimeout(resolve, 5)) // and removed what it covers
      release(); await Promise.all([first, second, third])
    })
    assert.equal(removals, 2, 'precondition: both saves removed the damaged key')
    assert.ok(await coldHolds(storage, heads(f.d2)))
  })

  t('nor is an increment with the very bytes of the damaged one', async () => {
    const scratch = memory(); const writer = new StorageSubsystem(scratch)
    const base = A.from({ text: Array.from({ length: 400 }, (_, i) => `${i * 7919}`).join('-') }) // > 1 kB
    const next = edit(base, 'next')
    await writer.saveDoc(ID, base); await writer.saveDoc(ID, next)
    const key = [...scratch.rows.keys()].find(name => name.includes('/incremental/'))
    const storage = memory(new Map(scratch.rows)); storage.rows.set(key, cut(scratch.rows.get(key)))
    const subsystem = new StorageSubsystem(storage)
    const loaded = await quietly(() => subsystem.loadDoc(ID))
    let second
    storage.duringLoad = () => { second = subsystem.saveDoc(ID, next); return new Promise(resolve => setTimeout(resolve, 5)) }
    await quietly(() => subsystem.saveDoc(ID, edit(loaded, 'mine')))
    assert.ok(second, 'precondition: the second save ran during the first')
    await second
    assert.ok(await coldHolds(storage, heads(next)))
  })

  t('the healthy part of a damaged chunk stays loadable when the saved document lacks it', async () => {
    const f = history(); const storage = memory(); const mixed = new Uint8Array([...f.i1, ...cut(f.i2)])
    put(storage, 'snapshot', '0bad', cut(f.S0)); put(storage, 'incremental', 'm', mixed)
    const subsystem = new StorageSubsystem(storage)
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    const peer = edit(f.d0, 'peer')
    await quietly(() => subsystem.saveDoc(ID, peer))
    assert.ok(setAside(storage, mixed))
    assert.ok(await coldHolds(storage, [...heads(peer), ...heads(f.d1)]))
    // And goes like any other chunk once the document holds it.
    await subsystem.saveDoc(ID, edit(A.merge(peer, A.clone(f.d1)), 'later'))
    assert.deepEqual([kinds(storage, 'snapshot'), kinds(storage, 'incremental'), kinds(storage, 'unreadable')], [1, 0, 2])
  })

  t('readable parts that contradict each other leave the document the fallback decoder gives', async () => {
    const actor = 'aa'.repeat(16)
    const base = A.from({ a: 1 }, actor); const S = A.save(base)
    const fork = key => A.saveSince(A.change(A.load(S, { actor }), d => { d[key] = 1 }), heads(base))
    const storage = memory(); const [x, y] = [fork('x'), fork('y')] // one actor, one seq, twice
    put(storage, 'snapshot', 's', S); put(storage, 'incremental', '0', GARBAGE); put(storage, 'incremental', 'x', x); put(storage, 'incremental', 'y', y)
    const subsystem = new StorageSubsystem(storage)
    const doc = await quietly(() => subsystem.loadDoc(ID))
    assert.deepEqual(heads(doc), heads(base))
    await quietly(() => subsystem.saveDoc(ID, edit(doc, 'mine')))
    assert.ok(has(storage, x) && has(storage, y))
  })

  t('deleting a document deletes what was set aside', async () => {
    const f = history(); const storage = seeded(f); put(storage, 'incremental', '0', GARBAGE)
    const subsystem = new StorageSubsystem(storage)
    const doc = await quietly(() => subsystem.loadDoc(ID))
    await quietly(() => subsystem.saveDoc(ID, edit(doc, 'mine')))
    assert.ok(setAside(storage, GARBAGE), 'precondition')
    await subsystem.removeDoc(ID)
    assert.equal(storage.rows.size, 0)
  })

  // ---- and storage does not grow ----

  t('forty edits in one session are compacted as they come', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage); let doc = A.from({ text: long(300) })
    let compacted; subsystem.on('doc-compacted', event => { compacted = event })
    await subsystem.saveDoc(ID, doc)
    assert.deepEqual(compacted.savedHeads, heads(doc))
    for (let i = 0; i < 40; i += 1) { doc = edit(doc, `k${i}`, long(20)); await subsystem.saveDoc(ID, doc) }
    assert.equal(kinds(storage, 'snapshot'), 1); assert.ok(storage.rows.size < 30, `${storage.rows.size}`)
  })

  t('a chunk saved WHILE a snapshot is written stays tracked, and is compacted later', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage)
    let doc = edit(A.from({ text: long(300) }), 'fat', long(2000)); await subsystem.saveDoc(ID, doc)
    let late, saving
    doc = edit(doc, 'fatter', long(6000)); await subsystem.saveDoc(ID, doc); doc = edit(doc, 'more')
    storage.duringSave = async () => { late = edit(doc, 'late'); saving = subsystem.saveDoc(ID, late); await new Promise(resolve => setTimeout(resolve, 5)) }
    await subsystem.saveDoc(ID, doc); await saving
    assert.equal(storage.rows.size, 2, 'precondition: an increment was saved during the snapshot')
    doc = edit(late, 'fattest', long(20000)); await subsystem.saveDoc(ID, doc); doc = edit(doc, 'end'); await subsystem.saveDoc(ID, doc)
    assert.equal(storage.rows.size, 1, `${[...storage.rows.keys()]}`)
  })

  t('a chunk kept across several full saves is reported once', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    await subsystem.loadDoc(ID)
    let doc = f.d0
    const { lines } = await captured(async () => { for (let i = 0; i < 4; i += 1) { doc = edit(doc, `p${i}`); await subsystem.saveDoc(ID, doc) } })
    assert.equal(lines.filter(line => line.includes('kept')).length, 1, `${lines}`)
  })

  t('control: a clean load then an edit leaves ONE chunk', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    const doc = edit(await subsystem.loadDoc(ID), 'mine')
    await subsystem.saveDoc(ID, doc)
    assert.deepEqual([kinds(storage, 'snapshot'), kinds(storage, 'incremental')], [1, 0])
    assert.ok(await coldHolds(storage, heads(doc)))
  })

  t('a kept chunk goes as soon as the document holds its content', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    await subsystem.loadDoc(ID)
    storage.failRange = 'snapshot'
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    let doc = edit(f.d0, 'peer')
    await quietly(() => subsystem.saveDoc(ID, doc))
    assert.ok(storage.rows.size > 1, 'precondition: something was kept')
    doc = edit(A.merge(doc, A.clone(f.d1)), 'later')
    await subsystem.saveDoc(ID, doc)
    assert.equal(storage.rows.size, 1)
    assert.ok(await coldHolds(storage, heads(doc)))
  })

  t('kept chunks are reported once, and do not turn every later save into a compaction', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage)
    const base = A.from({ text: Array.from({ length: 900 }, (_, i) => `${i * 7919}`).join('-') })
    const stored = edit(base, 'only', 'y'.repeat(50))
    put(storage, 'snapshot', 's0', A.save(base)); put(storage, 'incremental', 'i1', A.saveSince(stored, heads(base)))
    // Increments outweighing the snapshot, all unknown to the peer's copy.
    let ahead = stored
    for (let i = 0; i < 60; i += 1) { const next = edit(ahead, `k${i}`, 'z'.repeat(80) + i); put(storage, 'incremental', `x${i}`, A.saveSince(next, heads(ahead))); ahead = next }
    await subsystem.loadDoc(ID)
    storage.failRange = 'snapshot'
    await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
    let compactions = 0
    subsystem.on('doc-compacted', () => { compactions += 1 })
    let doc = base
    const { lines } = await captured(async () => {
      for (let i = 0; i < 12; i += 1) { doc = edit(doc, `p${i}`); await subsystem.saveDoc(ID, doc) }
    })
    assert.equal(compactions, 1)
    assert.equal(lines.filter(line => line.includes('kept')).length, 1, `${lines}`)
    assert.ok(await coldHolds(storage, [...heads(ahead), ...heads(doc)]))
  })

  /** `rounds` restarts, each: a cold load, an edit, a save. */
  const restarts = async (storage, rounds, start) => {
    const sizes = []
    let doc = start
    for (let i = 0; i < rounds; i += 1) {
      const subsystem = new StorageSubsystem(storage)
      const loaded = await quietly(() => subsystem.loadDoc(ID).catch(() => null))
      doc = edit(loaded ? A.merge(A.clone(doc), loaded) : doc, `r${i}`)
      await quietly(() => subsystem.saveDoc(ID, doc))
      sizes.push(storage.rows.size)
    }
    assert.ok(await coldHolds(storage, heads(doc)))
    return sizes
  }

  // ---- a change queued in the document without its dependency (an orphan) ----

  /** heads {h}, with `o` queued: `dep`, which it depends on, is not there. */
  const queued = () => {
    const base = A.from({ a: 1 }); const dep = edit(base, 'dep'); const o = edit(dep, 'o'); const h = edit(base, 'h')
    const [holding] = A.applyChanges(A.clone(h), [A.getLastLocalChange(o)])
    assert.equal(A.getMissingDeps(holding, []).length, 1)
    return { base, dep, o, h, holding }
  }

  t('a document with an orphan is never named like the complete document that has it as a head', async () => {
    // The names collided only when the head sorts before the orphan.
    const orders = new Set()
    for (let i = 0; i < 200 && !(orders.size === 2 && i >= 8); i += 1) {
      const { dep, o, h, holding } = queued(); const storage = memory()
      orders.add(heads(h)[0] < heads(o)[0])
      await new StorageSubsystem(storage).saveDoc(ID, A.merge(A.clone(o), h))
      await quietly(() => new StorageSubsystem(storage).saveDoc(ID, holding))
      assert.ok(await coldHolds(storage, [...heads(dep), ...heads(o)]))
    }
    assert.equal(orders.size, 2)
  })

  t('an orphan does not answer for a chunk that also holds what it depends on', async () => {
    const { dep, o, h, holding } = queued(); const storage = memory(); const subsystem = new StorageSubsystem(storage)
    await subsystem.saveDoc(ID, o)
    await quietly(() => subsystem.saveDoc(ID, holding))
    assert.ok(await coldHolds(storage, [...heads(dep), ...heads(o), ...heads(h)]))
    // And the chunk goes with the first document that holds it.
    await quietly(() => subsystem.saveDoc(ID, edit(A.merge(A.clone(o), h), 'later')))
    assert.equal(storage.rows.size, 1, `${[...storage.rows.keys()]}`)
  })

  /** Every way a chunk's contents become known must record heads AS heads. */
  for (const [route, damaged] of [['a cold load', false], ['a load that inspected each chunk', true]]) {
    t(`nor for one known from ${route}`, async () => {
      const { dep, o, holding } = queued(); const storage = memory(); const subsystem = new StorageSubsystem(storage)
      put(storage, 'snapshot', 's', A.save(o))
      if (damaged) put(storage, 'incremental', 'x', GARBAGE)
      await quietly(async () => { await subsystem.loadDoc(ID); await subsystem.saveDoc(ID, holding) })
      assert.ok(await coldHolds(storage, heads(dep)))
    })
  }

  t('nor for an increment this session wrote', async () => {
    const base = A.from({ text: long() }); const dep = edit(base, 'dep'); const o = edit(dep, 'o')
    const storage = memory(); const subsystem = new StorageSubsystem(storage)
    await subsystem.saveDoc(ID, base); await subsystem.saveDoc(ID, o)
    assert.equal(kinds(storage, 'incremental'), 1)
    let compactions = 0; subsystem.on('doc-compacted', () => { compactions += 1 })
    let doc = edit(base, 'h', long(3000))
    await quietly(async () => {
      for (let i = 0; i < 2; i += 1) {
        ;[doc] = A.applyChanges(edit(doc, `k${i}`), [A.getLastLocalChange(o)])
        await subsystem.saveDoc(ID, doc)
      }
    })
    assert.ok(compactions > 0)
    assert.ok(await coldHolds(storage, heads(dep)))
  })

  t('two writers with the same orphan and other heads do not share a name', async () => {
    const { base, o } = queued(); const storage = memory(); const ends = [edit(base, 'p'), edit(base, 'q')]
    for (const doc of ends) await quietly(() => new StorageSubsystem(storage).saveDoc(ID, A.applyChanges(A.clone(doc), [A.getLastLocalChange(o)])[0]))
    assert.ok(await coldHolds(storage, ends.flatMap(heads)))
  })

  t('a document with ONE of two orphans does not take the name of the one with both', async () => {
    // Eight rounds: which orphan comes first depends on the hashes.
    for (let round = 0; round < 8; round += 1) for (const kept of [0, 1]) {
      const base = A.from({ a: 1 }); const storage = memory()
      const orphans = ['x', 'y'].map(key => A.getLastLocalChange(edit(edit(base, key), `${key}2`)))
      for (const carried of [orphans, [orphans[kept]]]) {
        await quietly(() => new StorageSubsystem(storage).saveDoc(ID, A.applyChanges(A.clone(base), carried)[0]))
      }
      const stored = Buffer.concat([...storage.rows.values()].map(row => Buffer.from(row)))
      for (const change of orphans) assert.ok(stored.includes(Buffer.from(change)))
    }
  })

  t('a full save that failed is written when the same document is saved again', async () => {
    const storage = memory(); const subsystem = new StorageSubsystem(storage); const doc = A.from({ a: 1 })
    storage.failSave = 'snapshot'
    await assert.rejects(subsystem.saveDoc(ID, doc), /save failed/)
    await subsystem.saveDoc(ID, doc)
    assert.ok(await coldHolds(storage, heads(doc)))
  })

  t('coverage is asked of the state that is saved, not of what an outdated document became', async () => {
    const base = A.from({ a: 1 }); const newer = edit(base, 'n'); const storage = memory(); const subsystem = new StorageSubsystem(storage)
    put(storage, 'snapshot', 'n', A.save(newer)); await subsystem.loadDoc(ID)
    const outdated = edit(base, 'o'); A.applyChanges(outdated, [A.getLastLocalChange(newer)])
    await quietly(() => subsystem.saveDoc(ID, outdated))
    assert.ok(await coldHolds(storage, heads(newer)))
  })

  t('no key ever found unreadable is written again: two in one load, or one in each of two', async () => {
    const base = A.from({ text: long() }); const docs = [edit(base, 'x'), edit(base, 'y')]
    const rows = docs.map(doc => { const bytes = A.saveSince(doc, heads(base)); return [`${ID}/incremental/${keyHash(bytes)}`, bytes] })
    for (const loads of [[[0, 1]], [[0], [1]]]) for (const again of [0, 1]) {
      const storage = memory(); const subsystem = new StorageSubsystem(storage); put(storage, 'snapshot', 's', A.save(base))
      await quietly(async () => {
        for (const damaged of loads) {
          for (const i of damaged) storage.rows.set(rows[i][0], cut(rows[i][1]))
          await subsystem.loadDoc(ID)
          for (const i of damaged) storage.rows.delete(rows[i][0])
        }
        await subsystem.loadDoc(ID)
        await subsystem.saveDoc(ID, docs[again])
      })
      assert.ok(!storage.rows.has(rows[again][0]))
      assert.ok(await coldHolds(storage, heads(docs[again])))
    }
  })

  t('a document that keeps an orphan stays ONE row, save after save', async () => {
    const { base, o } = queued(); const storage = memory(); const subsystem = new StorageSubsystem(storage)
    let doc = base
    for (let i = 0; i < 12; i += 1) {
      ;[doc] = A.applyChanges(edit(doc, `k${i}`), [A.getLastLocalChange(o)])
      await subsystem.saveDoc(ID, doc)
      assert.equal(storage.rows.size, 1, `save ${i}`)
    }
  })

  t('nor does it pile up over restarts that edit it as loaded', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'i2', f.i2)
    for (let i = 0; i < 6; i += 1) {
      const subsystem = new StorageSubsystem(storage)
      await quietly(async () => subsystem.saveDoc(ID, edit(await subsystem.loadDoc(ID), `r${i}`)))
      assert.equal(storage.rows.size, 1, `restart ${i}: ${[...storage.rows.keys()]}`)
    }
    put(storage, 'incremental', 'i1', f.i1)
    assert.ok(await coldHolds(storage, heads(f.d2)))
  })

  // ---- the readable start of a damaged row ----

  const damagedAfter = bytes => new Uint8Array([...bytes, ...GARBAGE])

  t('the readable starts of two damaged rows, one with two changes, all stay loadable', async () => {
    const f = history(); const storage = memory(); const x = edit(f.d0, 'x')
    put(storage, 'snapshot', 's0', f.S0)
    put(storage, 'incremental', 'm', damagedAfter(A.saveSince(f.d2, heads(f.d0))))
    put(storage, 'incremental', 'n', damagedAfter(A.saveSince(x, heads(f.d0))))
    const subsystem = new StorageSubsystem(storage)
    await quietly(async () => { await subsystem.loadDoc(ID); await subsystem.saveDoc(ID, edit(f.d0, 'peer')) })
    assert.ok(await coldHolds(storage, [...heads(f.d2), ...heads(x)]))
  })

  t('a readable start is stored before its damaged row goes, even when the snapshot save fails', async () => {
    const f = history(); const storage = memory()
    put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'm', damagedAfter(f.i1))
    const subsystem = new StorageSubsystem(storage)
    let storedAtRemoval = null
    storage.beforeRemove = () => { storedAtRemoval ??= has(storage, f.i1) }
    await quietly(async () => {
      await subsystem.loadDoc(ID)
      storage.failSave = 'snapshot'
      await assert.rejects(subsystem.saveDoc(ID, edit(f.d0, 'peer')), /save failed/)
      assert.ok(await coldHolds(storage, heads(f.d1)))
      await subsystem.saveDoc(ID, edit(f.d0, 'peer2'))
    })
    assert.equal(storedAtRemoval, true)
    assert.ok(await coldHolds(storage, heads(f.d1)))
  })

  t('a readable start the saved document holds leaves no row of its own', async () => {
    const f = history(); const storage = memory()
    put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'm', damagedAfter(f.i1))
    const subsystem = new StorageSubsystem(storage)
    await quietly(async () => subsystem.saveDoc(ID, edit(await subsystem.loadDoc(ID), 'x')))
    assert.deepEqual([kinds(storage, 'snapshot'), kinds(storage, 'incremental'), kinds(storage, 'unreadable')], [1, 0, 1])
  })

  t('bytes added after an increment under its REAL key: its readable start, stored on that key, stays', async () => {
    const storage = memory(); const base = A.from({ text: long() }); const next = edit(base, 'new')
    const writer = new StorageSubsystem(storage); await writer.saveDoc(ID, base); await writer.saveDoc(ID, next)
    const key = [...storage.rows.keys()].find(row => row.includes('/incremental/'))
    storage.rows.set(key, damagedAfter(storage.rows.get(key)))
    const subsystem = new StorageSubsystem(storage)
    await quietly(async () => { await subsystem.loadDoc(ID); await subsystem.saveDoc(ID, edit(base, 'peer')) })
    assert.ok(storage.rows.has(key))
    assert.ok(await coldHolds(storage, heads(next)))
  })

  t('20 restarts over an unreadable snapshot do not pile up snapshots', async () => {
    const f = history(); const storage = memory(); const bad = cut(f.S0); put(storage, 'snapshot', '0bad', bad)
    const sizes = await restarts(storage, 20, f.d0)
    assert.ok(Math.max(...sizes) <= 2, `${sizes}`)
    assert.ok(setAside(storage, bad))
  })

  t('20 restarts over a change whose dependency is missing do not pile up snapshots', async () => {
    const f = history(); const storage = memory(); put(storage, 'snapshot', 's0', f.S0); put(storage, 'incremental', 'i2', f.i2)
    const sizes = await restarts(storage, 20, f.d0)
    assert.ok(Math.max(...sizes) <= 2, `${sizes}`)
    // The day the dependency arrives, the change applies.
    put(storage, 'incremental', 'i1', f.i1)
    assert.ok(await coldHolds(storage, heads(f.d2)))
  })

  t('20 dropped handles whose re-read fails do not pile up snapshots', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    await subsystem.loadDoc(ID)
    let doc = f.d0
    for (let i = 0; i < 20; i += 1) {
      storage.failRange = i % 2 ? 'snapshot' : 'incremental'
      await quietly(() => assert.rejects(subsystem.loadDoc(ID)))
      doc = edit(doc, `r${i}`)
      await quietly(() => subsystem.saveDoc(ID, doc))
      assert.ok(storage.rows.size <= 3, `${[...storage.rows.keys()]}`)
    }
    assert.ok(await coldHolds(storage, [...heads(doc), ...heads(f.d1)]))
  })

  t('a removal that fails leaves nothing untracked: the next compaction removes it', async () => {
    const f = history(); const storage = seeded(f); const subsystem = new StorageSubsystem(storage)
    let doc = edit(await subsystem.loadDoc(ID), 'x')
    storage.failRemove = true
    await quietly(() => assert.rejects(subsystem.saveDoc(ID, doc), /remove failed/))
    doc = edit(doc, 'y')
    await subsystem.saveDoc(ID, doc)
    assert.equal(storage.rows.size, 1, `${[...storage.rows.keys()]}`)
  })
}
